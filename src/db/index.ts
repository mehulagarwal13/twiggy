import { readFileSync } from "node:fs";
import pg from "pg";
import { PGlite } from "@electric-sql/pglite";

export type Row = Record<string, any>;
export interface Queryable {
  query<T = Row>(sql: string, params?: unknown[]): Promise<T[]>;
}
export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

function postgres(url: string): Db {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  const wrap = (c: pg.Pool | pg.PoolClient): Queryable => ({
    query: async <T>(sql: string, params?: unknown[]) => (await c.query(sql, params)).rows as T[],
  });
  return {
    ...wrap(pool),
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const out = await fn(wrap(client));
        await client.query("COMMIT");
        return out;
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      } finally {
        client.release();
      }
    },
    exec: async (sql) => void (await pool.query(sql)),
    close: () => pool.end(),
  };
}

/** Embedded Postgres, so the project runs with no database server. */
async function embedded(dataDir: string): Promise<Db> {
  const lite = await PGlite.create(dataDir === "memory" ? undefined : dataDir);
  return {
    query: async <T>(sql: string, params?: unknown[]) => (await lite.query(sql, params)).rows as T[],
    tx: (fn) =>
      lite.transaction((t) =>
        fn({ query: async <T>(s: string, p?: unknown[]) => (await t.query(s, p)).rows as T[] }),
      ) as Promise<any>,
    exec: async (sql) => void (await lite.exec(sql)),
    close: () => lite.close(),
  };
}

export async function openDb(url: string, dataDir: string): Promise<Db> {
  const db = url ? postgres(url) : await embedded(dataDir);
  await db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
  return db;
}
