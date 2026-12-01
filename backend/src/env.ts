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

// Load .env on import, before `config` is evaluated below. Importers
// (index.ts, seed.ts, migrate.ts) call loadEnv() themselves, but module
// evaluation order means config would otherwise be built before that
// call — which is exactly how a placeholder secret used to slip through.
loadEnv();

export const config = {
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || "0.0.0.0",
  databaseUrl:
    process.env.DATABASE_URL ||
    "postgres://forgebase:forgebase123@localhost:5432/forgebase",
  adminJwtSecret: requireAdminJwtSecret(),
  storageDir: path.resolve(
    __dirname,
    "..",
    process.env.STORAGE_DIR || "../data/storage",
  ),
  // Google OAuth for admin sign-in (optional). When any of these is
  // unset, the Google endpoints answer 501 "Google OAuth not configured"
  // instead of crashing or faking a login.
  googleClientId: process.env.GOOGLE_CLIENT_ID || "",
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
  googleRedirectUri: process.env.GOOGLE_REDIRECT_URI || "",
  // URL the Google callback redirects to with the admin tokens in the
  // URL fragment (the dashboard Login page reads them). Defaults to "/".
  frontendUrl: process.env.FRONTEND_URL || "",
  // Rate limits (requests per minute per IP). 0 disables that bucket.
  rateLimitAuth: Number(process.env.RATE_LIMIT_AUTH || 100),
  rateLimitGlobal: Number(process.env.RATE_LIMIT_GLOBAL || 300),
};

export const googleOAuthConfigured: boolean = Boolean(
  config.googleClientId && config.googleClientSecret && config.googleRedirectUri,
);

/**
 * Live-site guard: the admin JWT secret must be a real, private secret.
 * The shipped placeholder ("change-me-...") is public knowledge — anyone
 * who knows it can forge an admin token. Refuse to start with a missing,
 * placeholder, or short secret unless local development explicitly opts
 * in with ALLOW_INSECURE_DEFAULTS=true. Hosted deploys (Railway/Render)
 * must set ADMIN_JWT_SECRET to a long random value.
 */
function requireAdminJwtSecret(): string {
  const secret = process.env.ADMIN_JWT_SECRET || "";
  const isPlaceholder =
    !secret ||
    secret.length < 32 ||
    secret.startsWith("change-") ||
    secret.startsWith("<") ||
    secret === "change-me-to-a-long-random-secret";
  if (!isPlaceholder) return secret;
  if (process.env.ALLOW_INSECURE_DEFAULTS === "true") {
    // eslint-disable-next-line no-console
    console.warn(
      "[forgebase] WARNING: running with an insecure default ADMIN_JWT_SECRET. Local development only — never use this on a live site.",
    );
    return "change-me-to-a-long-random-secret";
  }
  throw new Error(
    "ADMIN_JWT_SECRET is missing, a placeholder, or shorter than 32 characters. " +
      "Set it to a long random value (e.g. `openssl rand -hex 32`) before starting ForgeBase. " +
      "For local development only, set ALLOW_INSECURE_DEFAULTS=true.",
  );
}
