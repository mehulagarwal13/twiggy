import { randomUUID } from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { Db } from "../db/index.ts";
import { AppError } from "../domain/errors.ts";
import { DIETS } from "../domain/guardrails.ts";
import { newChat, runTurn, type ChatState } from "../genie/agent.ts";
import type { Llm } from "../genie/llm.ts";
import { issueToken, login, signup, updateProfile, userForToken, type User } from "../services/auth.ts";
import { changeCart, preview, viewCart } from "../services/cart.ts";
import { getMenu, search } from "../services/catalog.ts";
import { cancelOrder, listOrders, orderEvents, placeOrder, trackOrder, type OrderView } from "../services/orders.ts";

export type Authed = Request & { user: User; token: string };

export const requireUser = (db: Db) => async (req: Request, res: Response, next: NextFunction) => {
  const token = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
  const user = token ? await userForToken(db, token) : undefined;
  if (!user) {
    res.status(401).set("WWW-Authenticate", "Bearer").json({ error: { code: "UNAUTHORIZED", message: "A valid bearer token is required." } });
    return;
  }
  Object.assign(req, { user, token });
  next();
};

/** Small in-memory per-IP limit for the unauthenticated endpoints. */
function rateLimit(max: number, windowMs = 60_000) {
  const hits = new Map<string, number>();
  setInterval(() => hits.clear(), windowMs).unref();
  return (req: Request, res: Response, next: NextFunction) => {
    const n = (hits.get(req.ip!) ?? 0) + 1;
    hits.set(req.ip!, n);
    if (n > max) res.status(429).json({ error: { code: "RATE_LIMITED", message: "Too many requests." } });
    else next();
  };
}

const profile = z.object({
  name: z.string().max(80).optional(), address: z.string().max(200).optional(), city: z.string(),
  lat: z.number().min(-90).max(90).optional(), lng: z.number().min(-180).max(180).optional(),
  diet: z.enum(DIETS), allergens: z.array(z.string()).default([]),
  budget: z.number().int().positive().nullable().optional(),
});
const num = z.coerce.number().optional();
const searchQuery = z.object({
  query: z.string().optional(), cuisine: z.string().optional(), restaurant_name: z.string().optional(),
  veg_only: z.enum(["true", "false"]).transform((v) => v === "true").optional(),
  max_price: num, min_rating: num, max_eta_minutes: num, min_spice: num, max_spice: num, limit: num,
});
const cartItem = z.object({
  dish_id: z.string(), quantity: z.number().int().min(0).max(50),
  mode: z.enum(["add", "set"]).default("add"), replace_cart: z.boolean().optional(),
});

export function apiRouter(db: Db, llm: Llm, mcpUrl: () => string) {
  const r = Router();
  const auth = requireUser(db);
  const open = rateLimit(30);
  const u = (req: Request) => (req as Authed).user;

  r.post("/auth/signup", open, async (req, res) => {
    const body = profile.extend({ email: z.string(), password: z.string() }).parse(req.body);
    const user = await signup(db, body);
    res.status(201).json({ token: await issueToken(db, user.id), user });
  });
  r.post("/auth/login", open, async (req, res) => {
    const body = z.object({ email: z.string(), password: z.string() }).parse(req.body);
    res.json({ token: await login(db, body.email, body.password) });
  });
  // Contract for the automated tests: a fresh user with the given profile, and its token.
  r.post("/eval/token", rateLimit(300), async (req, res) => {
    const body = profile.partial({ city: true, diet: true }).parse(req.body ?? {});
    const user = await signup(db, {
      ...body, city: body.city ?? "Bengaluru", diet: body.diet ?? "nonveg",
      email: `eval-${randomUUID()}@eval.twiggy.test`, password: randomUUID(),
    });
    res.json({ token: await issueToken(db, user.id) });
  });

  r.get("/me", auth, (req, res) => void res.json(u(req)));
  r.put("/me", auth, async (req, res) => void res.json(await updateProfile(db, u(req), profile.partial().parse({ ...req.body }))));

  r.get("/restaurants", auth, async (req, res) => void res.json({ results: await search(db, u(req), searchQuery.parse(req.query)) }));
  r.get("/restaurants/:id/menu", auth, async (req, res) => void res.json(await getMenu(db, u(req), String(req.params.id))));

  r.get("/cart", auth, async (req, res) => void res.json(await viewCart(db, u(req))));
  r.post("/cart/items", auth, async (req, res) => void res.json(await changeCart(db, u(req), cartItem.parse(req.body))));
  r.post("/cart/preview", auth, async (req, res) => void res.json(await preview(db, u(req))));

  r.post("/orders", auth, async (req, res) => {
    const b = z.object({ confirmation_id: z.string(), confirm_high_value: z.boolean().optional() }).parse(req.body);
    res.status(201).json(await placeOrder(db, u(req), b.confirmation_id, b.confirm_high_value));
  });
  r.get("/orders", auth, async (req, res) => void res.json({ orders: await listOrders(db, u(req)) }));
  r.get("/orders/stream", auth, (req, res) => {
    const send = openSse(res);
    const listener = (o: OrderView) => send(o);
    orderEvents.on(u(req).id, listener);
    const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
    res.on("close", () => { clearInterval(ping); orderEvents.off(u(req).id, listener); });
  });
  r.get("/orders/:id", auth, async (req, res) => void res.json(await trackOrder(db, u(req), String(req.params.id))));
  r.post("/orders/:id/cancel", auth, async (req, res) => void res.json(await cancelOrder(db, u(req), String(req.params.id))));

  const busy = new Set<string>(); // one turn per chat at a time
  r.post("/chat", rateLimit(120), auth, async (req, res) => {
    const b = z.object({ message: z.string().min(1).max(1000), chat_id: z.string().uuid().optional() }).parse(req.body);
    const user = u(req);
    const chatId = b.chat_id ?? randomUUID();
    if (busy.has(chatId)) throw new AppError("BUSY", "Still working on your last message.", 409);
    busy.add(chatId);
    try {
      const [row] = await db.query<{ state: ChatState; user_id: string }>("SELECT state,user_id FROM chats WHERE id=$1", [chatId]);
      if (row && row.user_id !== user.id) throw new AppError("NOT_FOUND", "No such chat.", 404);
      const state = row?.state ?? newChat();
      const send = openSse(res);
      send({ type: "chat", chat_id: chatId });
      try {
        const stats = await runTurn({ mcpUrl: mcpUrl(), token: (req as Authed).token, user, llm, state, text: b.message, emit: send });
        await db.query(
          `INSERT INTO chats (id,user_id,state) VALUES ($1,$2,$3)
           ON CONFLICT (id) DO UPDATE SET state=$3, updated_at=now()`,
          [chatId, user.id, JSON.stringify(state)],
        );
        send({ type: "done", stats });
      } catch (e) {
        console.error(e instanceof AppError ? `${e.code}: ${e.message}` : e);
        send({ type: "error", message: e instanceof AppError ? e.message : "The assistant hit a problem. Please try again." });
      }
      res.end();
    } finally {
      busy.delete(chatId);
    }
  });

  return r;
}

function openSse(res: Response) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" });
  res.flushHeaders();
  return (data: unknown) => void res.write(`data: ${JSON.stringify(data)}\n\n`);
}
