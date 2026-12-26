import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { config } from "../config.ts";
import type { Db } from "../db/index.ts";
import { AppError } from "../domain/errors.ts";
import { sanitize } from "../domain/sanitize.ts";
import type { User } from "./auth.ts";
import { assertOrderable, cartHash, clearCart, view } from "./cart.ts";

export const orderEvents = new EventEmitter().setMaxListeners(0);

const FLOW = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;

interface OrderRow {
  id: string; user_id: string; restaurant_id: string; restaurant_name: string; items: any[]; total: number;
  address: string; eta_minutes: number; status: string; created_at: Date;
}
const orderView = (o: OrderRow) => ({
  order_id: o.id, restaurant_id: o.restaurant_id, restaurant_name: sanitize(o.restaurant_name),
  items: o.items, total: o.total, delivery_address: o.address, eta_minutes: o.eta_minutes,
  status: o.status, placed_at: new Date(o.created_at).toISOString(),
});
export type OrderView = ReturnType<typeof orderView>;

const SELECT = "SELECT o.*, r.name AS restaurant_name FROM orders o JOIN restaurants r ON r.id=o.restaurant_id";

export async function listOrders(db: Db, user: User, limit = 10) {
  const rows = await db.query<OrderRow>(`${SELECT} WHERE o.user_id=$1 ORDER BY o.created_at DESC LIMIT $2`, [user.id, limit]);
  return rows.map(orderView);
}

/** Always scoped by user, so one user can never see another's order. Defaults to the latest. */
export async function trackOrder(db: Db, user: User, orderId?: string) {
  const [o] = orderId
    ? await db.query<OrderRow>(`${SELECT} WHERE o.id=$1 AND o.user_id=$2`, [orderId, user.id])
    : await db.query<OrderRow>(`${SELECT} WHERE o.user_id=$1 ORDER BY o.created_at DESC LIMIT 1`, [user.id]);
  if (!o) throw new AppError("NOT_FOUND", "No such order.", 404);
  return orderView(o);
}

export async function placeOrder(db: Db, user: User, confirmationId: string, confirmHighValue = false) {
  const id = await db.tx(async (q) => {
    const current = await view(q, user); // locks the cart row
    const [conf] = await q.query<{ cart_hash: string; used_at: Date | null; expired: boolean }>(
      "SELECT cart_hash, used_at, expires_at <= now() AS expired FROM confirmations WHERE id=$1 AND user_id=$2 FOR UPDATE",
      [confirmationId, user.id],
    );
    const invalid = (why: string) => new AppError("INVALID_CONFIRMATION", `${why} Call preview_order again.`, 409);
    if (!conf) throw invalid("Unknown confirmation id.");
    if (conf.used_at) throw invalid("This confirmation id was already used.");
    if (conf.expired) throw invalid("This confirmation id has expired.");
    if (conf.cart_hash !== cartHash(user, current)) throw invalid("The cart or address changed since the preview.");

    const { restaurant, lines, total } = await assertOrderable(q, user);
    if (total > config.highValueThreshold && !confirmHighValue)
      throw new AppError("NEEDS_EXTRA_CONFIRMATION",
        `This order is ₹${total}. Ask the user to confirm the amount again, then retry with confirm_high_value=true.`, 409);

    await q.query("UPDATE confirmations SET used_at=now() WHERE id=$1", [confirmationId]);
    const orderId = `ord_${randomBytes(9).toString("base64url")}`;
    await q.query(
      `INSERT INTO orders (id,user_id,restaurant_id,items,total,address,eta_minutes,status,confirmation_id,next_transition_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'PLACED',$8, now() + make_interval(secs => $9))`,
      [orderId, user.id, restaurant.id,
       JSON.stringify(lines.map((l) => ({ dish_id: l.id, name: sanitize(l.name), quantity: l.quantity, unit_price: l.price }))),
       total, user.address, current.eta_minutes, confirmationId, config.simStepSeconds],
    );
    await clearCart(q, user.id);
    return orderId;
  });
  return trackOrder(db, user, id);
}

export async function cancelOrder(db: Db, user: User, orderId: string) {
  const [hit] = await db.query(
    `UPDATE orders SET status='CANCELLED', next_transition_at=NULL
     WHERE id=$1 AND user_id=$2 AND status IN ('PLACED','ACCEPTED') RETURNING id`,
    [orderId, user.id],
  );
  const order = await trackOrder(db, user, orderId);
  if (!hit) throw new AppError("NOT_CANCELLABLE", `Order is ${order.status}; it can only be cancelled before preparation starts.`, 409);
  orderEvents.emit(user.id, order);
  return order;
}

/** Advance every due order by one step. The WHERE clause makes it safe with several instances. */
export async function tick(db: Db) {
  const due = await db.query<{ id: string; user_id: string; status: string }>(
    "SELECT id,user_id,status FROM orders WHERE next_transition_at <= now()",
  );
  for (const o of due) {
    const next = FLOW[FLOW.indexOf(o.status as (typeof FLOW)[number]) + 1];
    const [moved] = await db.query(
      `UPDATE orders SET status=$2,
         next_transition_at = CASE WHEN $2='DELIVERED' THEN NULL ELSE now() + make_interval(secs => $4) END
       WHERE id=$1 AND status=$3 RETURNING id`,
      [o.id, next, o.status, config.simStepSeconds],
    );
    if (moved) orderEvents.emit(o.user_id, await trackOrder(db, { id: o.user_id } as User, o.id));
  }
}

export function startSimulator(db: Db) {
  const timer = setInterval(() => tick(db).catch((e) => console.error("simulator", e)), 1000);
  timer.unref();
  return () => clearInterval(timer);
}
