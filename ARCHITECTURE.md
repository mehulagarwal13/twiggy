# Architecture

```
 Browser ── SSE ──► /api/chat ── Genie agent ── LLM (OpenAI-compatible)
                                     │ MCP client, user's token
 Claude / Cursor / Inspector ──────► /mcp ── MCP server ─┐
 Browser cart panel, tests ────────► /api/* REST ────────┤
                                                         ▼
                            services: catalog · cart · orders · auth
                                       + domain/guardrails
                                                         ▼
                                Postgres (Neon/Supabase, or embedded)
                                                         ▲
                                              order simulator (1 s tick)
```

One process, three faces. MCP and REST are thin adapters over the same services, so a rule written once applies everywhere. Genie reaches the catalogue only through `/mcp`, the same way an outside assistant does.

## Why the confirmation id lives in code

A prompt saying "ask before ordering" is a request a model can skip, or be talked out of by injected text. The server instead makes ordering impossible without a row it issued itself:

- `preview_order` stores `(id, user, hash of restaurant + items + prices + address, total, expiry)`.
- `place_order` runs in one transaction: lock the user's cart, check the row is theirs, unused, unexpired and matches the current hash, re-run every guardrail, mark it used, create the order. `orders.confirmation_id` is also `UNIQUE`.

So a guessed, replayed, stale or borrowed id fails, and two simultaneous calls make one order.

The id proves a preview happened, not that a person agreed. Genie closes that gap itself: `place_order` is removed from the model's tool list, and only `genie/agent.ts` calls it, when the user's next message is a plain yes. Any other message voids the pending preview. Above ₹2,000 it takes two.

## How Genie decides to ask or act

The system prompt states the rule: act when there is a dish, cuisine, meal or constraint to go on, choosing defaults and saying so; ask one question when there is nothing ("something nice") or a reference has no referent ("make it two" with an empty cart). This is the one judgement left to the model. Everything with a safety consequence is not.

## Guardrail layers

1. **Profile** (`domain/guardrails.ts`): one `violations()` function used by search, menus, cart, preview and order.
2. **Stated limits** (`genie/constraints.ts`): "no peanuts", "under ₹300" are parsed by code, forced into every tool call, and stored on the cart, where they can only tighten.
3. **Injection**: the structure matters most (no address parameter anywhere, no `place_order` for the model, confirmation checks in SQL). `domain/sanitize.ts` also drops instruction-like sentences before text reaches any model.

## Data model

`users`, `tokens` (SHA-256 only), `restaurants`, `dishes`, `carts` + `cart_items` (one cart per user, one restaurant per cart), `confirmations`, `orders` (items copied at order time), `chats` (conversation state per user). Every user-owned query filters by `user_id`. Passwords use scrypt. Schema: `src/db/schema.sql`.

## ETA

`prep_minutes` + haversine distance from restaurant to user at 25 km/h. A cart uses its slowest dish. A user without coordinates is placed at the centre of their city's restaurants.

## Order lifecycle

`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, one step every `SIM_STEP_SECONDS`. The update is conditional on the previous status. Cancellation is allowed in `PLACED` and `ACCEPTED`. Each change is pushed to the user's browser over SSE.
