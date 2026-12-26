import { fileURLToPath } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import { ZodError } from "zod";
import { apiRouter, requireUser, type Authed } from "./api/routes.ts";
import type { Db } from "./db/index.ts";
import { AppError } from "./domain/errors.ts";
import { openAiCompatible, type Llm } from "./genie/llm.ts";
import { handleMcp } from "./mcp/server.ts";

export function createApp(db: Db, llm: Llm = openAiCompatible) {
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "64kb" }));

  app.get("/health", (_req, res) => void res.json({ ok: true }));
  app.post("/mcp", requireUser(db), (req, res) => handleMcp(db, (req as Authed).user, req, res));
  // Stateless server: no standalone SSE stream and no session to delete.
  app.all("/mcp", (_req, res) => void res.status(405).set("Allow", "POST").end());

  // Genie calls back into this same process over real MCP.
  app.use("/api", apiRouter(db, llm, () => process.env.MCP_URL || `http://127.0.0.1:${(app.locals.port as number)}/mcp`));
  app.use(express.static(fileURLToPath(new URL("../web", import.meta.url))));

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) {
      res.status(400).json({ error: { code: "BAD_REQUEST", message: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") } });
    } else if (err instanceof AppError) {
      res.status(err.status).json({ error: { code: err.code, message: err.message } });
    } else if (err?.type === "entity.parse.failed") {
      res.status(400).json({ error: { code: "BAD_REQUEST", message: "Invalid JSON." } });
    } else {
      console.error(err);
      res.status(500).json({ error: { code: "INTERNAL", message: "Something went wrong." } });
    }
  });

  return {
    app,
    listen: (port: number) =>
      new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
        const server = app.listen(port, () => {
          app.locals.port = (server.address() as { port: number }).port;
          resolve({
            url: `http://127.0.0.1:${app.locals.port}`,
            close: () => new Promise((done) => { server.closeAllConnections(); server.close(() => done()); }),
          });
        });
      }),
  };
}
