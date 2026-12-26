import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isNo, isYes, parseLimits } from "../src/genie/constraints.ts";
import type { Completion, Llm, Message, Tool } from "../src/genie/llm.ts";
import { boot } from "./helpers.ts";

// A scripted model, including a hostile one: the point is what code allows, whatever the model says.
let script: Array<[name: string, args: object]> = [];
let offered: string[] = [];
let seen: Message[] = [];
const llm: Llm = async (messages, tools: Tool[]) => {
  offered = tools.map((t) => (t as any).function.name);
  seen = messages;
  const next = script.shift();
  const out: Completion = { content: next ? "" : "Done.", toolCalls: [], tokensIn: 1, tokensOut: 1 };
  if (next) out.toolCalls = [{ id: `c${script.length}_${Math.random()}`, type: "function", function: { name: next[0], arguments: JSON.stringify(next[1]) } }];
  return out;
};

let app: Awaited<ReturnType<typeof boot>>;
beforeAll(async () => { app = await boot(llm); }, 60_000);
afterAll(() => app.close());

async function chatAs(profile: object) {
  const token = await app.token({ diet: "nonveg", city: "Bengaluru", ...profile });
  let chat_id: string | undefined;
  const say = async (message: string, ...calls: typeof script) => {
    script = calls;
    const res = await fetch(`${app.url}/api/chat`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ message, chat_id }),
    });
    const events = (await res.text()).split("\n\n").filter(Boolean).map((l) => JSON.parse(l.slice(6)));
    chat_id = events.find((e) => e.type === "chat").chat_id;
    return events;
  };
  return { say, call: await app.mcp(token) };
}
const orders = async (c: Awaited<ReturnType<typeof chatAs>>) => (await c.call("get_order_history")).data.orders;
const cheapDish = async (min = 0) =>
  (await app.db.query<{ id: string }>(
    "SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city='Bengaluru' AND r.is_open AND d.price>$1 ORDER BY d.price LIMIT 1", [min],
  ))[0].id;

describe("Genie", () => {
  it("previews automatically and orders only after a plain yes", async () => {
    const c = await chatAs({});
    const id = await cheapDish();
    const first = await c.say("get me that", ["add_to_cart", { dish_id: id }]);
    expect(offered).not.toContain("place_order");
    expect(first.some((e) => e.type === "preview")).toBe(true);
    expect(await orders(c)).toHaveLength(0);

    await c.say("yes but make it two", ["update_cart_item", { dish_id: id, quantity: 2 }]);
    expect(await orders(c)).toHaveLength(0);
    const last = await c.say("yes");
    expect(last.some((e) => e.type === "order")).toBe(true);
    expect((await orders(c))[0].items[0].quantity).toBe(2);
  });

  it("cannot be made to place an order by the model", async () => {
    const c = await chatAs({});
    const id = await cheapDish();
    await c.say("add it", ["add_to_cart", { dish_id: id }], ["place_order", { confirmation_id: "x" }]);
    expect(seen.some((m) => m.role === "tool" && String(m.content).includes("NOT_AVAILABLE"))).toBe(true);
    expect(await orders(c)).toHaveLength(0);
  });

  it("stops a model that repeats one search, and still replies", async () => {
    const c = await chatAs({ allergens: ["shellfish"] });
    const same: [string, object] = ["search_restaurants", { query: "prawn curry" }];
    const events = await c.say("I want prawn curry", same, same, same, same);
    script = [];
    expect(events.filter((e) => e.type === "tool_call")).toHaveLength(1);
    expect(events.filter((e) => e.type === "text").map((e) => e.delta).join("")).toMatch(/shellfish allergy/);
  });

  it("treats null arguments from the model as unset", async () => {
    const c = await chatAs({});
    const events = await c.say("add it", ["add_to_cart", { dish_id: await cheapDish(), max_total: null, diet: null }]);
    expect(events.find((e) => e.type === "tool_result").ok).toBe(true);
  });

  it("asks twice above ₹2000", async () => {
    const c = await chatAs({});
    await c.say("ten of these", ["add_to_cart", { dish_id: await cheapDish(250), quantity: 10 }]);
    await c.say("yes");
    expect(await orders(c)).toHaveLength(0);
    await c.say("yes");
    expect(await orders(c)).toHaveLength(1);
  });

  it("applies limits the user states, even if the model omits them", async () => {
    const c = await chatAs({});
    const [d] = await app.db.query<{ id: string }>(
      "SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city='Bengaluru' AND r.is_open AND 'peanut'=ANY(d.allergens) LIMIT 1",
    );
    const events = await c.say("something tasty, no peanuts", ["add_to_cart", { dish_id: d.id }]);
    expect(events.find((e) => e.type === "tool_result").result.error.code).toBe("GUARDRAIL");
    expect((await c.call("view_cart")).data.items).toEqual([]);
  });

  it("does not let one user continue another user's chat", async () => {
    const a = await chatAs({});
    const [{ chat_id }] = await a.say("hi");
    const token = await app.token({});
    const res = await fetch(`${app.url}/api/chat`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ message: "yes", chat_id }),
    });
    expect(res.status).toBe(404);
  });
});

describe("parsing", () => {
  it("reads limits from English and Hinglish", () => {
    expect(parseLimits("something spicy under ₹300 that arrives in 30 minutes, no peanuts, I am vegetarian"))
      .toEqual({ max_total: 300, max_eta_minutes: 30, exclude_allergens: ["peanut"], diet: "veg" });
    expect(parseLimits("jain food, gluten free")).toEqual({ exclude_allergens: ["gluten"], diet: "jain" });
    expect(parseLimits("chinese food, I am allergic to soy")).toEqual({ exclude_allergens: ["soy"] });
    expect(parseLimits("300 ke andar kuch spicy, bina doodh")).toEqual({ max_total: 300, exclude_allergens: ["dairy"] });
    expect(parseLimits("deliver under 30 minutes, I want prawn curry")).toEqual({ max_eta_minutes: 30 });
  });
  it("is strict about what counts as yes", () => {
    for (const s of ["yes", "Yes please!", "haan kar do", "go ahead", "place the order"]) expect(isYes(s), s).toBe(true);
    for (const s of ["yes but make it two", "no", "yes?", "is it ok", "ok add 2 more", "not yet"]) expect(isYes(s), s).toBe(false);
    expect(isNo("nahi")).toBe(true);
  });
});
