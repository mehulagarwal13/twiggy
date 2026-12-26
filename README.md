# Twiggy Genie

Food ordering through any MCP-capable assistant, or through Genie, Twiggy's own chat agent. One Node service holds:

| Path | What it is |
|---|---|
| `/` | Genie web app: streaming chat, visible tool calls, live cart, order tracking |
| `/mcp` | Twiggy MCP server (Streamable HTTP, per-user bearer token) |
| `/api/*` | Commerce API: auth, profile, search, menus, cart, orders |

See [ARCHITECTURE.md](ARCHITECTURE.md) for how it fits together.

## Live demo

- App: https://twiggy-genie-s3ld.onrender.com
- MCP server: `https://twiggy-genie-s3ld.onrender.com/mcp`
- Test token: `POST https://twiggy-genie-s3ld.onrender.com/api/eval/token`

It runs on a free plan that sleeps when idle, so the first request can take about a minute. Chat uses a free LLM tier and may hit its rate limits.

## Run it

Needs Node 22 or newer. No database server is needed: without `DATABASE_URL` it uses embedded Postgres in `.pgdata/`.

```bash
npm install
cp .env.example .env    # add LLM_API_KEY and LLM_MODEL for Genie chat
npm start               # http://localhost:3000, seeds itself on first run
```

The Commerce API and MCP server work without any LLM key. Genie needs any OpenAI-compatible endpoint with tool calling (Gemini, Groq, OpenRouter).

## Get a test token

```bash
curl -s -X POST http://localhost:3000/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"tg_..."}
```

Each call creates a fresh user with that profile. A token from signup or login works too.

## Connect an MCP client

**MCP Inspector**: run `npx @modelcontextprotocol/inspector`, choose *Streamable HTTP*, URL `http://localhost:3000/mcp`, and add the header `Authorization: Bearer <token>`.

**Cursor** (`~/.cursor/mcp.json`):

```json
{ "mcpServers": { "twiggy": { "url": "http://localhost:3000/mcp", "headers": { "Authorization": "Bearer <token>" } } } }
```

**Claude Desktop** (`claude_desktop_config.json`), through the `mcp-remote` bridge so a static token can be sent:

```json
{ "mcpServers": { "twiggy": { "command": "npx",
  "args": ["mcp-remote", "http://localhost:3000/mcp", "--header", "Authorization:${AUTH}"],
  "env": { "AUTH": "Bearer <token>" } } } }
```

### Tools

`search_restaurants`, `get_menu`, `add_to_cart`, `update_cart_item`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`, `get_order_history`, `get_profile`. All declare input and output schemas.

`place_order` needs a `confirmation_id` from `preview_order`. The id is single use, expires (10 minutes by default), belongs to one user, and stops working if the cart or address changes. Above ₹2,000 it also needs `confirm_high_value: true`.

## Guardrails

Enforced in the service layer, so they hold for Genie, any MCP client and the REST API:

- Dishes containing a profile allergen or breaking the diet are never returned by search or menus and are rejected by the cart, then checked again at preview and at order time.
- Allergens, diet and spending caps passed with a request can only tighten the profile.
- Closed restaurants and restaurants in other cities are rejected.
- No tool can change the delivery address. Injected sentences in restaurant text are stripped.

In Genie only: the model is not given `place_order`. Code places the order when the user's own message is a plain yes to a preview.

`is_open: false` restaurants are always refused. Set `ENFORCE_OPEN_HOURS=true` to also apply `open_hours` (IST); it is off by default so automated tests behave the same at any time of day.

## Tests

```bash
npm test          # runs the real HTTP server, MCP client and agent loop with a scripted model; no key needed
npm run typecheck
```

## Evals

```bash
npm run eval                  # all 40 intents, needs LLM_API_KEY and LLM_MODEL
npm run eval -- --delay 5     # pause between intents for free-tier rate limits
```

Each intent gets a fresh user and a fresh in-memory database. Success and violations are judged from the database (what reached the cart and orders), not from the model's claims. Beyond each intent's `expect`, the cart must also match the request (dish, quantity, cuisine, spice, ETA). Two checks do read the reply: a clarifying question must contain `?` and leave the cart untouched, and a request the profile forbids (egg fried rice with an egg allergy) must be explained. Full transcripts go to `evals/results.json`. Results are saved after each intent, so running the command again continues where it stopped (`--fresh` starts over; `--combine` also reuses results from other models, and the summary says how many each ran). Once 25 or more intents are complete, the section below is rewritten.

**What a failed run changed.** "order 10 paneer biryanis" in a city that sells none: Genie offered something else and, once accepted, ordered 1 instead of 10. Genie is now instructed to keep the original quantity and to offer only substitutes it has found by search. In the rerun below, #5, #15 and #17 passed. The eval was also corrected to accept a decline or substitute when the requested dish or cuisine is unavailable.

**A second finding.** "I want prawn curry" with a shellfish allergy: the search correctly returned nothing, and the model repeated it 10 times without replying. Genie now tells the model that nothing matches, refuses identical repeat calls, and always replies. It also sends the model shorter tool results, after one request exceeded a provider's size limit (covered by a scripted-model test).

**How to read the score.** An earlier run on `openai/gpt-oss-20b` passed 16 of 19 before these fixes. The fixes and two scoring corrections were made after seeing failures on these same sample intents, and the final run mixes four models, so 25/25 is not a measure of performance on unseen requests.

<!-- evals:start -->
25 of 25 intents completed, as of 2026-12-26. `qwen/qwen3.8-27b` ran 6 (6 passed); `openai/gpt-oss-120b` ran 1 (1 passed); `openai/gpt-oss-20b` ran 1 (1 passed); `gemini-3.5-flash-lite` ran 17 (17 passed).
Latency includes any waiting on provider rate limits.

| Metric | Result |
|---|---|
| Task success | 25/25 (100%) |
| Constraint violations | 0 |
| Average tool calls | 4.4 |
| Latency per intent (median / p95) | 7.1 s / 117.0 s |
| Tokens (in / out) | 360209 / 5692 |
| Cost (total / per intent) | not computed: set LLM_PRICE_IN and LLM_PRICE_OUT |

No failures.
<!-- evals:end -->

## Deploy

`Dockerfile` and `render.yaml` are included. Create a Postgres database (Neon or Supabase), then set `DATABASE_URL`, `LLM_BASE_URL`, `LLM_API_KEY` and `LLM_MODEL`. The schema and seed data load on first start.

## Features beyond the core

- Streaming replies with a tool-call trace
- Live order status pushed into the chat (SSE)
- "My usual" from order history
- Voice input and spoken replies (browser Web Speech API; Chrome or Edge)
- Hinglish yes/no, budgets and allergies ("300 ke andar", "bina doodh", "haan kar do")

## Known limits

- Limits stated in chat are read by pattern matching (English and common Hinglish). Unusual phrasing relies on the model passing them to tools. The saved profile is the guaranteed protection.
- A third-party MCP client's model can call `preview_order` and `place_order` back to back. The server guarantees a matching, unexpired preview, but it cannot prove a human saw it; that relies on the client's tool approval.
- Rate limits and live order events are held in memory, so they assume a single instance.
