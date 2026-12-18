import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import { migrate as migratePg } from "drizzle-orm/node-postgres/migrator";
import { drizzle as drizzleLite } from "drizzle-orm/pglite";
import { migrate as migrateLite } from "drizzle-orm/pglite/migrator";
import pg from "pg";
import * as schema from "./schema.js";

const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));

/** Real Postgres when there is a URL, otherwise a small built-in Postgres kept in `dataDir`. */
export async function openDb(url: string, dataDir: string) {
  if (url) {
    const pool = new pg.Pool({ connectionString: url, max: 10 });
    // Neon and others close idle connections when they go to sleep. The pool opens a new
    // one by itself, but without this listener Node would treat that as a crash.
    pool.on("error", (e) => console.warn("Database connection closed:", e.message));
    const db = drizzlePg(pool, { schema });
    await migratePg(db, { migrationsFolder });
    return { db, close: () => pool.end() };
  }
  if (dataDir !== "memory://") mkdirSync(dataDir, { recursive: true });
  const lite = new PGlite(dataDir === "memory://" ? dataDir : `${dataDir}/postgres`);
  const db = drizzleLite(lite, { schema });
  await migrateLite(db, { migrationsFolder });
  // Both drivers offer the same query API; the rest of the code only needs to know one of them.
  return { db: db as unknown as ReturnType<typeof drizzlePg<typeof schema>>, close: () => lite.close() };
}

export type Db = Awaited<ReturnType<typeof openDb>>["db"];
