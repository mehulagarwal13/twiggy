import { createApp } from "./app.ts";
import { config } from "./config.ts";
import { openDb } from "./db/index.ts";
import { seed } from "./db/seed.ts";
import { startSimulator } from "./services/orders.ts";

const db = await openDb(config.databaseUrl, config.pgDataDir);
await seed(db);
startSimulator(db);
const { url } = await createApp(db).listen(config.port);
console.log(`Twiggy on ${url}  (MCP at ${url}/mcp)`);
if (!config.llm.apiKey || !config.llm.model) console.warn("LLM_API_KEY / LLM_MODEL not set: Genie chat is disabled.");
