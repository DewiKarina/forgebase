/**
 * Seed the first admin account.
 * Usage:  ADMIN_EMAIL=admin@example.com ADMIN_PASSWORD=<strong-password> npm run seed
 * Both variables are required — there is no default admin account, so a
 * live site never ships with a publicly known login.
 */
import { loadEnv } from "./env";
import { pool, closeDb } from "./db";
import { hashPassword } from "./auth";

loadEnv();

async function main(): Promise<void> {
  const email = process.env.ADMIN_EMAIL;
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password) {
    // eslint-disable-next-line no-console
    console.error("ADMIN_EMAIL and ADMIN_PASSWORD are both required to seed an admin account.");
    process.exit(1);
  }
  if (password.length < 12) {
    // eslint-disable-next-line no-console
    console.error("ADMIN_PASSWORD must be at least 12 characters");
    process.exit(1);
  }
  const existing = await pool.query("SELECT id FROM forge.admins WHERE email = $1", [email]);
  if (existing.rows.length > 0) {
    // eslint-disable-next-line no-console
    console.log(`admin already exists: ${email}`);
    await closeDb();
    return;
  }
  const hash = await hashPassword(password);
  const { rows } = await pool.query(
    "INSERT INTO forge.admins (email, password_hash, role) VALUES ($1,$2,'owner') RETURNING id, email, created_at",
    [email, hash],
  );
  // eslint-disable-next-line no-console
  console.log(`admin created: ${rows[0].email} (id ${rows[0].id})`);
  await closeDb();
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
