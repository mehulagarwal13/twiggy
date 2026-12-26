import { createHash, randomBytes } from "node:crypto";
import { config } from "../config.ts";
import type { Db, Queryable } from "../db/index.ts";
import { AppError } from "../domain/errors.ts";
import { travelMinutes } from "../domain/geo.ts";
import { assertAllowed, normalizeAllergens, violations, type Diet } from "../domain/guardrails.ts";
import { sanitize } from "../domain/sanitize.ts";
import type { User } from "./auth.ts";
import { constraintsFor, getRestaurant, isOpen, type Dish } from "./catalog.ts";

/** Per-request limits the user stated in conversation. They persist on the cart and only tighten. */
export interface Limits {
  exclude_allergens?: string[]; diet?: Diet; max_total?: number;
  max_eta_minutes?: number; // a search filter only
}

interface CartRow { restaurant_id: string | null; extra_allergens: string[]; diet_override: Diet | null; max_total: number | null }
type Line = Dish & { quantity: number };

async function load(q: Queryable, userId: string) {
  await q.query("INSERT INTO carts (user_id) VALUES ($1) ON CONFLICT DO NOTHING", [userId]);
  // Row lock serialises concurrent cart changes and order placement for one user.
  const [cart] = await q.query<CartRow>("SELECT * FROM carts WHERE user_id=$1 FOR UPDATE", [userId]);
  const lines = await q.query<Line>(
    "SELECT d.*, i.quantity FROM cart_items i JOIN dishes d ON d.id=i.dish_id WHERE i.user_id=$1 ORDER BY d.id", [userId],
  );
  return { cart, lines };
}

const limitsOf = (user: User, cart: CartRow) =>
  constraintsFor(user, { exclude_allergens: cart.extra_allergens, diet: cart.diet_override });

async function view(q: Queryable, user: User) {
  const { cart, lines } = await load(q, user.id);
  const r = cart.restaurant_id && lines.length ? await getRestaurant(q, cart.restaurant_id) : null;
  const subtotal = lines.reduce((s, l) => s + l.price * l.quantity, 0);
  const warnings: string[] = [];
  if (user.budget && subtotal > user.budget) warnings.push(`₹${subtotal} is over your usual budget of ₹${user.budget}.`);
  if (subtotal > config.highValueThreshold) warnings.push(`Large order: above ₹${config.highValueThreshold} needs a second confirmation.`);
  if (cart.max_total && subtotal > cart.max_total) warnings.push(`Over the ₹${cart.max_total} limit you asked for.`);
  return {
    restaurant_id: r?.id ?? null,
    restaurant_name: r ? sanitize(r.name) : null,
    items: lines.map((l) => ({
      dish_id: l.id, name: sanitize(l.name), quantity: l.quantity, unit_price: l.price,
      line_total: l.price * l.quantity, veg_type: l.veg_type, spice_level: l.spice_level, allergens: l.allergens,
    })),
    total: subtotal,
    eta_minutes: r ? Math.max(...lines.map((l) => l.prep_minutes)) + travelMinutes(r, user) : null,
    max_total: cart.max_total,
    excluded_allergens: limitsOf(user, cart).allergens,
    warnings,
  };
}
export type CartView = Awaited<ReturnType<typeof view>>;

export const viewCart = (db: Db, user: User) => db.tx((q) => view(q, user));

async function applyLimits(q: Queryable, userId: string, cart: CartRow, limits: Limits) {
  cart.extra_allergens = normalizeAllergens([...cart.extra_allergens, ...(limits.exclude_allergens ?? [])]);
  // Keep the stricter diet: jain > veg > eggetarian > nonveg.
  const rank = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };
  if (limits.diet && (!cart.diet_override || rank[limits.diet] > rank[cart.diet_override])) cart.diet_override = limits.diet;
  if (limits.max_total) cart.max_total = limits.max_total;
  await q.query("UPDATE carts SET extra_allergens=$2, diet_override=$3, max_total=$4 WHERE user_id=$1",
    [userId, cart.extra_allergens, cart.diet_override, cart.max_total]);
}

export async function clearCart(q: Queryable, userId: string) {
  await q.query("DELETE FROM cart_items WHERE user_id=$1", [userId]);
  await q.query("UPDATE carts SET restaurant_id=NULL, extra_allergens='{}', diet_override=NULL, max_total=NULL WHERE user_id=$1", [userId]);
}

/** Set a dish to an absolute quantity (0 removes), or add to it. Every write passes the guardrails. */
export function changeCart(
  db: Db, user: User,
  change: { dish_id: string; quantity: number; mode: "add" | "set"; replace_cart?: boolean } & Limits,
) {
  return db.tx(async (q) => {
    const { cart, lines } = await load(q, user.id);
    const existing = lines.find((l) => l.id === change.dish_id);
    const quantity = change.mode === "add" ? (existing?.quantity ?? 0) + change.quantity : change.quantity;
    if (quantity > 50) throw new AppError("QUANTITY_LIMIT", "At most 50 of one dish per order.");
    await applyLimits(q, user.id, cart, change);

    if (quantity <= 0) {
      await q.query("DELETE FROM cart_items WHERE user_id=$1 AND dish_id=$2", [user.id, change.dish_id]);
      return view(q, user);
    }
    const [dish] = await q.query<Dish>("SELECT * FROM dishes WHERE id=$1", [change.dish_id]);
    if (!dish) throw new AppError("NOT_FOUND", `No dish ${change.dish_id}.`, 404);
    const r = await getRestaurant(q, dish.restaurant_id);
    if (r.city !== user.city) throw new AppError("OUT_OF_AREA", `${r.name} is in ${r.city}; you are in ${user.city}.`, 422);
    if (!isOpen(r)) throw new AppError("RESTAURANT_CLOSED", `${r.name} is closed and can't take orders.`, 422);
    assertAllowed(dish, limitsOf(user, cart));

    if (lines.length && cart.restaurant_id !== r.id) {
      const only = lines.length === 1 && lines[0].id === dish.id;
      if (!change.replace_cart && !only)
        throw new AppError("DIFFERENT_RESTAURANT", "The cart holds items from another restaurant. Pass replace_cart=true to start over.", 409);
      await q.query("DELETE FROM cart_items WHERE user_id=$1", [user.id]);
    }
    await q.query("UPDATE carts SET restaurant_id=$2 WHERE user_id=$1", [user.id, r.id]);
    await q.query(
      `INSERT INTO cart_items VALUES ($1,$2,$3) ON CONFLICT (user_id,dish_id) DO UPDATE SET quantity=$3`,
      [user.id, dish.id, quantity],
    );
    return view(q, user);
  });
}

/** Everything the confirmation id vouches for. Any change to it voids the confirmation. */
function cartHash(user: User, v: CartView) {
  return createHash("sha256")
    .update(JSON.stringify([v.restaurant_id, v.items.map((i) => [i.dish_id, i.quantity, i.unit_price]), user.address]))
    .digest("hex");
}

/** Re-check the whole cart: the profile, menu or opening state may have changed since items were added. */
async function assertOrderable(q: Queryable, user: User) {
  const { cart, lines } = await load(q, user.id);
  if (!lines.length) throw new AppError("EMPTY_CART", "The cart is empty.");
  const r = await getRestaurant(q, cart.restaurant_id!);
  if (!isOpen(r)) throw new AppError("RESTAURANT_CLOSED", `${r.name} is closed and can't take orders.`, 422);
  if (r.city !== user.city) throw new AppError("OUT_OF_AREA", `${r.name} does not deliver to ${user.city}.`, 422);
  const c = limitsOf(user, cart);
  const bad = lines.filter((l) => violations(l, c).length);
  if (bad.length) assertAllowed(bad[0], c);
  const total = lines.reduce((s, l) => s + l.price * l.quantity, 0);
  if (cart.max_total && total > cart.max_total)
    throw new AppError("OVER_LIMIT", `Cart is ₹${total}, over the ₹${cart.max_total} limit you asked for.`, 422);
  return { restaurant: r, lines, total };
}

export function preview(db: Db, user: User, limits: Limits = {}) {
  return db.tx(async (q) => {
    const { cart } = await load(q, user.id);
    await applyLimits(q, user.id, cart, limits);
    await assertOrderable(q, user);
    const v = await view(q, user);
    const id = `conf_${randomBytes(12).toString("base64url")}`;
    const [{ expires_at }] = await q.query<{ expires_at: Date }>(
      "INSERT INTO confirmations (id,user_id,cart_hash,total,expires_at) VALUES ($1,$2,$3,$4, now() + make_interval(secs => $5)) RETURNING expires_at",
      [id, user.id, cartHash(user, v), v.total, config.confirmationTtlSeconds],
    );
    return {
      confirmation_id: id,
      expires_at: new Date(expires_at).toISOString(),
      requires_extra_confirmation: v.total > config.highValueThreshold,
      delivery_address: user.address,
      cart: v,
    };
  });
}

export { assertOrderable, cartHash, view };
