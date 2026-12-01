/**
 * Run the ForgeBase migration (001_init.sql) using the `pg` driver, so
 * deploys do not need a `psql` binary — e.g. Render's Node image.
 * Idempotent: the migration only uses CREATE ... IF NOT EXISTS.
 * Usage:  npm run migrate   (dev, via tsx)
 *         node dist/migrate.js   (production, after `npm run build`)
 */
import * as fs from "fs";
import * as path from "path";
import { loadEnv } from "./env";
import { pool, closeDb } from "./db";

loadEnv();

async function main(): Promise<void> {
  const file = path.join(__dirname, "..", "migrations", "001_init.sql");
  const sql = fs.readFileSync(file, "utf8");
  await pool.query(sql);
  // eslint-disable-next-line no-console
  console.log("[forgebase] migration 001_init.sql applied");
  await closeDb();
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error("[forgebase] migration failed:", err);
  process.exit(1);
});
