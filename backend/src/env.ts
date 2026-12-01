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
  forgeJwtSecret: requireForgeJwtSecret(),
  storageDir: path.resolve(
    __dirname,
    "..",
    process.env.STORAGE_DIR || "../data/storage",
  ),
  // Google OAuth for console sign-in (optional). When the client ID or
  // secret is unset, the Google endpoints answer 501 "Google OAuth not
  // configured" instead of crashing or faking a login. GOOGLE_REDIRECT_URI
  // defaults to the console callback URL on this instance's public URL
  // (publicBaseUrl() + /auth/google/callback) — register exactly that
  // URI in Google Cloud Console. GOOGLE_TOKEN_URL / GOOGLE_USERINFO_URL /
  // GOOGLE_JWKS_URL are test hooks: they default to Google's real
  // endpoints and are only overridden in tests to point at a mock.
  googleClientId: process.env.GOOGLE_CLIENT_ID || "",
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
  googleRedirectUri: process.env.GOOGLE_REDIRECT_URI || "",
  googleTokenUrl: process.env.GOOGLE_TOKEN_URL || "https://oauth2.googleapis.com/token",
  googleUserinfoUrl:
    process.env.GOOGLE_USERINFO_URL || "https://openidconnect.googleapis.com/v1/userinfo",
  googleJwksUrl:
    process.env.GOOGLE_JWKS_URL || "https://www.googleapis.com/oauth2/v3/certs",
  // GitHub OAuth for console sign-in (optional). Same 501-when-unset
  // behaviour as Google (see githubAuth.ts). GITHUB_TOKEN_URL /
  // GITHUB_EMAILS_URL are test hooks like the Google ones above.
  githubClientId: process.env.GITHUB_CLIENT_ID || "",
  githubClientSecret: process.env.GITHUB_CLIENT_SECRET || "",
  githubRedirectUri: process.env.GITHUB_REDIRECT_URI || "",
  githubTokenUrl:
    process.env.GITHUB_TOKEN_URL || "https://github.com/login/oauth/access_token",
  githubEmailsUrl: process.env.GITHUB_EMAILS_URL || "https://api.github.com/user/emails",
  // Outgoing mail (optional). When SMTP_HOST is unset, auth emails are
  // queued in forge.outbox instead of sent (dev mode, see mailer in
  // routes/authExtras.ts). SMTP_FROM is the From: header when sending.
  smtpHost: process.env.SMTP_HOST || "",
  smtpPort: Number(process.env.SMTP_PORT || 587),
  smtpUser: process.env.SMTP_USER || "",
  smtpPass: process.env.SMTP_PASS || "",
  smtpFrom: process.env.SMTP_FROM || "",
  smtpSecure: process.env.SMTP_SECURE === "true",
  // CAPTCHA on end-user signup/login (optional). When neither secret is
  // set, no captcha is required. When one is set, signup/login require
  // a `captcha_token` verified server-side against that provider.
  turnstileSecretKey: process.env.TURNSTILE_SECRET_KEY || "",
  hcaptchaSecretKey: process.env.HCAPTCHA_SECRET_KEY || "",
  // Public base URL used to build the links inside auth emails
  // (password reset / magic link). Defaults to the backend itself.
  publicUrl: process.env.PUBLIC_URL || "",
  // URL the Google callback redirects to with the console tokens in the
  // URL fragment (the dashboard Login page reads them). Defaults to "/".
  frontendUrl: process.env.FRONTEND_URL || "",
  // 6.2 Custom domain: the public domain of this ForgeBase instance
  // (e.g. forge.example.com, no scheme). Reported by GET /health and
  // GET /api/v1/instance, and used to build public URLs (auth email
  // links) when PUBLIC_URL / FRONTEND_URL are unset. The buyer points
  // the domain's DNS at the server; Caddy terminates TLS for it
  // (see deploy/Caddyfile and deploy/README.md).
  domain: (process.env.DOMAIN || "").trim().toLowerCase(),
  // 6.4 SSL enforcement: when "true", plain-HTTP requests are
  // redirected to HTTPS (respecting X-Forwarded-Proto behind a proxy)
  // and every response carries a Strict-Transport-Security header.
  // Default off: a bare backend on localhost must not redirect.
  forceHttps: process.env.FORCE_HTTPS === "true",
  // Rate limits (requests per minute per IP). 0 disables that bucket.
  rateLimitAuth: Number(process.env.RATE_LIMIT_AUTH || 100),
  rateLimitGlobal: Number(process.env.RATE_LIMIT_GLOBAL || 300),
  // Edge function execution timeout (ms). External APIs are slower than
  // the own DB API, so the default is 30 s. A hung function is aborted
  // when the timeout fires — it can never run forever.
  edgeFunctionTimeoutMs: (() => {
    const n = Number(process.env.EDGE_FUNCTION_TIMEOUT_MS || 30000);
    return Number.isFinite(n) && n > 0 ? n : 30000;
  })(),
};

// Default OAuth redirect URIs: when the buyer sets only the client ID
// and secret, the callback defaults to this instance's public console
// callback URL. (Computed here, after `config` exists, because
// publicBaseUrl() reads `config` — and before the `*Configured` checks
// below, which depend on the redirect URI being set.)
if (!config.googleRedirectUri) {
  config.googleRedirectUri = `${publicBaseUrl()}/auth/google/callback`;
}
if (!config.githubRedirectUri) {
  config.githubRedirectUri = `${publicBaseUrl()}/auth/github/callback`;
}

export const googleOAuthConfigured: boolean = Boolean(
  config.googleClientId && config.googleClientSecret && config.googleRedirectUri,
);

export const githubOAuthConfigured: boolean = Boolean(
  config.githubClientId && config.githubClientSecret && config.githubRedirectUri,
);

/** True when an SMTP server is configured for outgoing auth mail. */
export const smtpConfigured: boolean = Boolean(config.smtpHost);

/** Base URL used to build links inside auth emails. */
export function publicBaseUrl(): string {
  if (config.publicUrl) return config.publicUrl.replace(/\/$/, "");
  if (config.frontendUrl) return config.frontendUrl.replace(/\/$/, "");
  // 6.2: when a custom domain is configured, public links use it
  // (https — the domain is served behind Caddy/nginx TLS termination).
  if (config.domain) return `https://${config.domain}`;
  return `http://127.0.0.1:${config.port}`;
}

/**
 * Live-site guard: the console JWT secret must be a real, private secret.
 * The shipped placeholder ("change-me-...") is public knowledge — anyone
 * who knows it can forge an console token. Refuse to start with a missing,
 * placeholder, or short secret unless local development explicitly opts
 * in with ALLOW_INSECURE_DEFAULTS=true. Hosted deploys (Railway/Render)
 * must set FORGE_JWT_SECRET to a long random value.
 */
function requireForgeJwtSecret(): string {
  const secret = process.env.FORGE_JWT_SECRET || "";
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
      "[forgebase] WARNING: running with an insecure default FORGE_JWT_SECRET. Local development only — never use this on a live site.",
    );
    return "change-me-to-a-long-random-secret";
  }
  throw new Error(
    "FORGE_JWT_SECRET is missing, a placeholder, or shorter than 32 characters. " +
      "Set it to a long random value (e.g. `openssl rand -hex 32`) before starting ForgeBase. " +
      "For local development only, set ALLOW_INSECURE_DEFAULTS=true.",
  );
}
