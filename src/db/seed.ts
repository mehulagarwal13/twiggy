import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { config } from "../config.ts";
import { openDb, type Db } from "./index.ts";

const load = (f: string) => JSON.parse(readFileSync(new URL(`../../data/${f}`, import.meta.url), "utf8"));

/** Idempotent: does nothing if the catalogue is already loaded. */
export async function seed(db: Db): Promise<void> {
  const [{ n }] = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM dishes");
  if (n > 0) return;
  await db.tx(async (q) => {
    await q.query(
      `INSERT INTO restaurants SELECT * FROM jsonb_populate_recordset(NULL::restaurants, $1::jsonb)`,
      [JSON.stringify(load("restaurants.json"))],
    );
    // jsonb arrays do not map onto text[] through populate_recordset in every driver, so spell it out.
    await q.query(
      `INSERT INTO dishes
       SELECT d->>'id', d->>'restaurant_id', d->>'name', d->>'veg_type', (d->>'jain_friendly')::boolean,
              (d->>'spice_level')::int, ARRAY(SELECT jsonb_array_elements_text(d->'allergens')),
              (d->>'price')::int, (d->>'prep_minutes')::int, (d->>'rating')::real
       FROM jsonb_array_elements($1::jsonb) AS d`,
      [JSON.stringify(load("dishes.json"))],
    );
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const db = await openDb(config.databaseUrl, config.pgDataDir);
  await seed(db);
  console.log("Seeded.");
  await db.close();
}
