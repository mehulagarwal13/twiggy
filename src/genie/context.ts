import type { Message } from "./llm.ts";

// Free LLM tiers cap the size of a single request, so the model gets a short form of each tool
// result. The UI and the MCP server still see the full thing.

const NOTHING_FOUND =
  "Nothing matches within this user's diet, allergies and city. Do not repeat this search. " +
  "Tell the user why, or search once for a different dish.";

const shortDish = (d: any) => ({
  dish_id: d.dish_id, name: d.name, price: d.price, spice: d.spice_level, eta: d.eta_minutes ?? d.prep_minutes,
});

export function forModel(tool: string, result: any): string {
  if (tool === "search_restaurants" && result.results) {
    if (!result.results.length) return JSON.stringify({ results: [], note: NOTHING_FOUND });
    return JSON.stringify({
      results: result.results.slice(0, 5).map((r: any) => ({
        restaurant_id: r.restaurant_id, name: r.name, cuisine: r.cuisine, rating: r.rating,
        dishes: r.dishes.slice(0, 3).map(shortDish),
      })),
    });
  }
  if (tool === "get_menu" && result.dishes) {
    return JSON.stringify({ restaurant: result.restaurant.name, dishes: result.dishes.map(shortDish) });
  }
  return JSON.stringify(result);
}

/** Once the history is too long, blank the oldest tool results. The newest one is always kept. */
export function fit(messages: Message[], maxChars = 7000): Message[] {
  let size = JSON.stringify(messages).length;
  const toolIndexes = messages.flatMap((m, i) => (m.role === "tool" ? [i] : []));
  const out = [...messages];
  for (const i of toolIndexes.slice(0, -1)) {
    if (size <= maxChars) break;
    const before = String(out[i].content);
    const stub = '{"note":"older result removed; search again if needed"}';
    if (before.length <= stub.length) continue;
    out[i] = { ...out[i], content: stub } as Message;
    size -= before.length - stub.length;
  }
  return out;
}
