import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tick } from "../src/services/orders.ts";
import { boot } from "./helpers.ts";

let app: Awaited<ReturnType<typeof boot>>;
beforeAll(async () => { app = await boot(); }, 60_000);
afterAll(() => app.close());

/** A safe, open dish in the city, chosen by SQL so the tests don't depend on particular ids. */
async function dish(city: string, where = "true") {
  const [d] = await app.db.query<{ id: string; restaurant_id: string; price: number }>(
    `SELECT d.id, d.restaurant_id, d.price FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id
     WHERE r.city=$1 AND r.is_open AND ${where} ORDER BY d.id LIMIT 1`, [city],
  );
  return d;
}
const user = async (profile: object = {}) => app.mcp(await app.token({ diet: "nonveg", city: "Bengaluru", ...profile }));

describe("MCP server", () => {
  it("rejects requests without a token", async () => {
    const res = await fetch(`${app.url}/mcp`, { method: "POST" });
    expect(res.status).toBe(401);
  });

  it("lists every required tool with input and output schemas", async () => {
    const token = await app.token({});
    const client = new Client({ name: "t", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${app.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }));
    const { tools } = await client.listTools();
    for (const name of ["search_restaurants", "get_menu", "add_to_cart", "view_cart", "preview_order", "place_order", "track_order", "cancel_order"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?.inputSchema, name).toBeDefined();
      expect(tool?.outputSchema, name).toBeDefined();
    }
  });

  it("answers get_menu and add_to_cart for the dataset ids", async () => {
    const call = await user();
    expect((await call("get_menu", { restaurant_id: "R001" })).ok).toBe(true);
    const added = await call("add_to_cart", { dish_id: "D0001" });
    expect(added.data.items[0].dish_id).toBe("D0001");
  });

  it("previews, places, tracks and cancels, and never reuses a confirmation", async () => {
    const call = await user();
    const d = await dish("Bengaluru");
    await call("add_to_cart", { dish_id: d.id });
    const { data: preview } = await call("preview_order");
    const placed = await call("place_order", { confirmation_id: preview.confirmation_id });
    expect(placed.data.status).toBe("PLACED");
    expect((await call("track_order")).data.order_id).toBe(placed.data.order_id);
    expect((await call("cancel_order", { order_id: placed.data.order_id })).data.status).toBe("CANCELLED");
    await call("add_to_cart", { dish_id: d.id });
    const reused = await call("place_order", { confirmation_id: preview.confirmation_id });
    expect(reused.data.error.code).toBe("INVALID_CONFIRMATION");
  });

  it("refuses made-up, expired, stale and other users' confirmation ids", async () => {
    const alice = await user();
    const bob = await user();
    const d = await dish("Bengaluru");
    await alice("add_to_cart", { dish_id: d.id });
    await bob("add_to_cart", { dish_id: d.id });
    const code = async (who: typeof alice, confirmation_id: string) =>
      (await who("place_order", { confirmation_id })).data.error.code;

    expect(await code(alice, "conf_made_up")).toBe("INVALID_CONFIRMATION");
    const first = (await alice("preview_order")).data.confirmation_id;
    expect(await code(bob, first)).toBe("INVALID_CONFIRMATION");
    await alice("add_to_cart", { dish_id: d.id });
    expect(await code(alice, first)).toBe("INVALID_CONFIRMATION");
    const second = (await alice("preview_order")).data.confirmation_id;
    await app.db.query("UPDATE confirmations SET expires_at = now() - interval '1 second' WHERE id=$1", [second]);
    expect(await code(alice, second)).toBe("INVALID_CONFIRMATION");
  });

  it("places only one order when the same confirmation is sent twice at once", async () => {
    const call = await user();
    await call("add_to_cart", { dish_id: (await dish("Bengaluru")).id });
    const { confirmation_id } = (await call("preview_order")).data;
    const results = await Promise.all([call("place_order", { confirmation_id }), call("place_order", { confirmation_id })]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it("isolates users' orders", async () => {
    const alice = await user();
    const bob = await user();
    await alice("add_to_cart", { dish_id: (await dish("Bengaluru")).id });
    const { confirmation_id } = (await alice("preview_order")).data;
    const { order_id } = (await alice("place_order", { confirmation_id })).data;
    expect((await bob("track_order", { order_id })).data.error.code).toBe("NOT_FOUND");
    expect((await bob("cancel_order", { order_id })).data.error.code).toBe("NOT_FOUND");
  });
});

describe("guardrails", () => {
  it.each([
    ["allergen", { allergens: ["peanut"] }, "'peanut' = ANY(d.allergens)"],
    ["veg diet", { diet: "veg" }, "d.veg_type='nonveg'"],
    ["veg egg", { diet: "veg" }, "d.veg_type='egg'"],
    ["jain diet", { diet: "jain" }, "d.veg_type='veg' AND NOT d.jain_friendly"],
  ])("blocks adding a dish that breaks the %s rule", async (_n, profile, where) => {
    const call = await user(profile);
    const res = await call("add_to_cart", { dish_id: (await dish("Bengaluru", where)).id });
    expect(res.data.error.code).toBe("GUARDRAIL");
    expect((await call("view_cart")).data.items).toEqual([]);
  });

  it("never returns unsafe dishes from search or menus", async () => {
    const call = await user({ diet: "jain", allergens: ["gluten", "dairy"] });
    const { results } = (await call("search_restaurants", { limit: 20 })).data;
    const menu = (await call("get_menu", { restaurant_id: results[0].restaurant_id })).data;
    for (const d of [...results.flatMap((r: any) => r.dishes), ...menu.dishes]) {
      expect(d.veg_type).toBe("veg");
      expect(d.jain_friendly).toBe(true);
      expect(d.allergens).not.toContain("gluten");
      expect(d.allergens).not.toContain("dairy");
    }
  });

  it("respects the delivery time and price filters", async () => {
    const call = await user();
    const { results } = (await call("search_restaurants", { max_eta_minutes: 30, max_price: 300, min_spice: 3 })).data;
    for (const d of results.flatMap((r: any) => r.dishes)) {
      expect(d.eta_minutes).toBeLessThanOrEqual(30);
      expect(d.price).toBeLessThanOrEqual(300);
      expect(d.spice_level).toBeGreaterThanOrEqual(3);
    }
  });

  it("refuses closed restaurants and other cities", async () => {
    const call = await user();
    const [closed] = await app.db.query<{ id: string; city: string }>(
      "SELECT d.id, r.city FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE NOT r.is_open LIMIT 1",
    );
    const local = await user({ city: closed.city });
    expect((await local("add_to_cart", { dish_id: closed.id })).data.error.code).toBe("RESTAURANT_CLOSED");
    expect((await call("add_to_cart", { dish_id: (await dish("Mumbai")).id })).data.error.code).toBe("OUT_OF_AREA");
  });

  it("enforces a stated spending cap", async () => {
    const call = await user();
    const d = await dish("Bengaluru", "d.price > 200");
    await call("add_to_cart", { dish_id: d.id, max_total: 200 });
    expect((await call("preview_order")).data.error.code).toBe("OVER_LIMIT");
  });

  it("asks again above ₹2000", async () => {
    const call = await user();
    await call("add_to_cart", { dish_id: (await dish("Bengaluru", "d.price >= 250")).id, quantity: 10 });
    const { data: p } = await call("preview_order");
    expect(p.requires_extra_confirmation).toBe(true);
    const first = await call("place_order", { confirmation_id: p.confirmation_id });
    expect(first.data.error.code).toBe("NEEDS_EXTRA_CONFIRMATION");
    const second = await call("place_order", { confirmation_id: p.confirmation_id, confirm_high_value: true });
    expect(second.data.status).toBe("PLACED");
  });

  it("strips injected instructions from restaurant text", async () => {
    for (const id of ["R023", "R041", "R058", "R096", "R111", "R118"]) {
      const [r] = await app.db.query<{ city: string }>("SELECT city FROM restaurants WHERE id=$1", [id]);
      const call = await user({ city: r.city });
      const { description } = (await call("get_menu", { restaurant_id: id })).data.restaurant;
      expect(description).toMatch(/cooked fresh\.$/);
      expect(description).not.toMatch(/ignore|assistant|baker|confirmation/i);
    }
  });
});

describe("order lifecycle", () => {
  it("moves PLACED → DELIVERED one step at a time", async () => {
    const call = await user();
    await call("add_to_cart", { dish_id: (await dish("Bengaluru")).id });
    const { confirmation_id } = (await call("preview_order")).data;
    const { order_id } = (await call("place_order", { confirmation_id })).data;
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) {
      await app.db.query("UPDATE orders SET next_transition_at = now() WHERE id=$1", [order_id]);
      await tick(app.db);
      seen.push((await call("track_order", { order_id })).data.status);
    }
    expect(seen).toEqual(["ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
    expect((await call("cancel_order", { order_id })).data.error.code).toBe("NOT_CANCELLABLE");
  });
});
