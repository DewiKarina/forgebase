/**
 * Run the ForgeBase migrations using the `pg` driver, so deploys do not
 * need a `psql` binary — e.g. Render's Node image.
 * Idempotent: the migrations only use CREATE ... IF NOT EXISTS.
 * Usage:  npm run migrate   (dev, via tsx)
 *         node dist/migrate.js   (production, after `npm run build`)
 */
import * as fs from "fs";
import * as path from "path";
import { loadEnv } from "./env";
import { pool, closeDb } from "./db";

loadEnv();

async function main(): Promise<void> {
  const dir = path.join(__dirname, "..", "migrations");
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const sql = fs.readFileSync(path.join(dir, file), "utf8");
    await pool.query(sql);
    // eslint-disable-next-line no-console
    console.log(`[forgebase] migration ${file} applied`);
  }
  await closeDb();
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error("[forgebase] migration failed:", err);
  process.exit(1);
});
