import { config } from "../config.ts";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../domain/errors.ts";
import { distanceKm, travelMinutes, withinOpenHours } from "../domain/geo.ts";
import { dietAllows, normalizeAllergens, violations, type Constraints, type Diet } from "../domain/guardrails.ts";
import { sanitize } from "../domain/sanitize.ts";
import type { User } from "./auth.ts";

export interface Restaurant {
  id: string; name: string; city: string; cuisine: string; description: string;
  lat: number; lng: number; rating: number; open_hours: string; is_open: boolean; price_band: number;
}
export interface Dish {
  id: string; restaurant_id: string; name: string; veg_type: "veg" | "egg" | "nonveg"; jain_friendly: boolean;
  spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number;
}

export interface SearchFilters {
  query?: string; cuisine?: string; restaurant_name?: string; veg_only?: boolean;
  max_price?: number; min_rating?: number; max_eta_minutes?: number;
  min_spice?: number; max_spice?: number; exclude_allergens?: string[]; diet?: Diet; limit?: number;
}

export const isOpen = (r: Restaurant) => r.is_open && (!config.enforceOpenHours || withinOpenHours(r.open_hours));

/** Profile constraints, plus any tighter ones for this request. Never looser. */
export function constraintsFor(user: User, extra: { exclude_allergens?: string[]; diet?: Diet | null } = {}): Constraints {
  return {
    diets: extra.diet ? [user.diet, extra.diet] : [user.diet],
    allergens: normalizeAllergens([...user.allergens, ...(extra.exclude_allergens ?? [])]),
  };
}

const dishView = (d: Dish) => ({
  dish_id: d.id, name: sanitize(d.name), price: d.price, veg_type: d.veg_type, jain_friendly: d.jain_friendly,
  spice_level: d.spice_level, allergens: d.allergens, prep_minutes: d.prep_minutes, rating: round(d.rating),
});
const round = (n: number) => Math.round(n * 10) / 10;

const restaurantView = (r: Restaurant, user: User) => ({
  restaurant_id: r.id, name: sanitize(r.name), city: r.city, cuisine: r.cuisine,
  description: sanitize(r.description), rating: round(r.rating), price_band: r.price_band,
  is_open: isOpen(r), distance_km: round(distanceKm(r, user)),
});

/** Restaurants in the user's city that have at least one dish this user can eat and that matches. */
export async function search(db: Queryable, user: User, f: SearchFilters) {
  const c = constraintsFor(user, f);
  const restaurants = await db.query<Restaurant>("SELECT * FROM restaurants WHERE city=$1", [user.city]);
  const dishes = await db.query<Dish>(
    "SELECT d.* FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city=$1", [user.city],
  );
  const words = (f.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const byRestaurant = Map.groupBy(dishes, (d) => d.restaurant_id);

  const results = restaurants.flatMap((r) => {
    if (!isOpen(r)) return [];
    if (f.cuisine && r.cuisine.toLowerCase() !== f.cuisine.toLowerCase()) return [];
    if (f.restaurant_name && !r.name.toLowerCase().includes(f.restaurant_name.toLowerCase())) return [];
    if (f.min_rating && r.rating < f.min_rating - 1e-6) return [];
    const travel = travelMinutes(r, user);
    const matches = (byRestaurant.get(r.id) ?? [])
      .filter(
        (d) =>
          violations(d, c).length === 0 &&
          (!f.veg_only || dietAllows("veg", d)) &&
          (f.max_price == null || d.price <= f.max_price) &&
          (f.min_spice == null || d.spice_level >= f.min_spice) &&
          (f.max_spice == null || d.spice_level <= f.max_spice) &&
          (f.max_eta_minutes == null || d.prep_minutes + travel <= f.max_eta_minutes) &&
          words.every((w) => d.name.toLowerCase().includes(w)),
      )
      .sort((a, b) => b.rating - a.rating || a.price - b.price);
    if (!matches.length) return [];
    return [{
      ...restaurantView(r, user),
      eta_minutes: Math.min(...matches.map((d) => d.prep_minutes)) + travel,
      matching_dish_count: matches.length,
      dishes: matches.slice(0, 4).map((d) => ({ ...dishView(d), eta_minutes: d.prep_minutes + travel })),
    }];
  });
  results.sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes);
  return results.slice(0, Math.min(f.limit ?? 5, 20));
}

export async function getRestaurant(db: Queryable, id: string): Promise<Restaurant> {
  const [r] = await db.query<Restaurant>("SELECT * FROM restaurants WHERE id=$1", [id]);
  if (!r) throw new AppError("NOT_FOUND", `No restaurant ${id}.`, 404);
  return r;
}

export async function getMenu(
  db: Queryable, user: User, restaurantId: string,
  opts: { include_blocked?: boolean; exclude_allergens?: string[]; diet?: Diet } = {},
) {
  const r = await getRestaurant(db, restaurantId);
  const c = constraintsFor(user, opts);
  const dishes = await db.query<Dish>("SELECT * FROM dishes WHERE restaurant_id=$1 ORDER BY id", [r.id]);
  const items = dishes.map((d) => ({ ...dishView(d), blocked_reasons: violations(d, c) }));
  const allowed = items.filter((d) => !d.blocked_reasons.length);
  return {
    restaurant: restaurantView(r, user),
    travel_minutes: travelMinutes(r, user),
    dishes: opts.include_blocked ? items : allowed,
    hidden_for_diet_or_allergy: opts.include_blocked ? 0 : items.length - allowed.length,
  };
}
