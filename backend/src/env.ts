import * as fs from "fs";
import * as path from "path";

/** Minimal .env loader (no dotenv dependency). Reads backend/.env if present. */
export function loadEnv(): void {
  const candidates = [
    path.join(__dirname, "..", ".env"),
    path.join(process.cwd(), ".env"),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      const key = m[1];
      let val = m[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = val;
    }
    break;
  }
}

export const config = {
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || "0.0.0.0",
  databaseUrl:
    process.env.DATABASE_URL ||
    "postgres://forgebase:forgebase123@localhost:5432/forgebase",
  adminJwtSecret:
    process.env.ADMIN_JWT_SECRET || "change-me-to-a-long-random-secret",
  storageDir: path.resolve(
    __dirname,
    "..",
    process.env.STORAGE_DIR || "../data/storage",
  ),
};
