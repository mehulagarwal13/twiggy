import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/app.ts";
import { openDb } from "../src/db/index.ts";
import { seed } from "../src/db/seed.ts";
import type { Llm } from "../src/genie/llm.ts";

export async function boot(llm?: Llm) {
  const db = await openDb(process.env.TEST_DATABASE_URL ?? "", "memory");
  await seed(db);
  const server = await createApp(db, llm).listen(0);
  return {
    db,
    url: server.url,
    async token(profile: object) {
      const res = await fetch(`${server.url}/api/eval/token`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile),
      });
      return ((await res.json()) as { token: string }).token;
    },
    async mcp(token: string) {
      const client = new Client({ name: "test", version: "1" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }));
      return async (name: string, args: object = {}) => {
        const res: any = await client.callTool({ name, arguments: args as Record<string, unknown> });
        return { ok: !res.isError, data: JSON.parse(res.content[0].text) };
      };
    },
    close: async () => { await server.close(); await db.close(); },
  };
}
