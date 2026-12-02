import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { pool } from "../db";
import { requireConsoleUser, requireConsoleProject } from "../auth";
import { badRequest, ApiError } from "../util";
import { logAudit } from "./audit";

/**
 * 8.7 Per-project settings — real, enforced settings, not dashboard
 * decoration. Stored as JSON on the project row (`forge.projects.settings`,
 * migration 011), so a project delete drops them with the project.
 *
 *   allow_signup (bool, default true)
 *     Enforced in POST /auth/:ref/signup (projectAuth.ts): disabled
 *     answers 403 "signups are disabled for this project".
 *   password_min_length (int, default 8, range 8-128)
 *     Enforced in the same signup handler instead of the hardcoded 8.
 *   max_upload_bytes (int|null, default null = inherit)
 *     The project's upload size limit. null = fall through to the
 *     50 MiB default (DEFAULT_MAX_UPLOAD_BYTES in storage.ts); 0 =
 *     explicitly unlimited; N > 0 = at most N bytes. A per-bucket
 *     max_upload_bytes (migration 018) overrides this setting for
 *     that bucket. Enforced on EVERY upload path — the preHandler
 *     hook below rejects an oversized Content-Length on the
 *     single-file upload before any bytes are stored, and the
 *     routes themselves enforce it again (stream cap on the
 *     single upload, total_size at resumable init + re-check at
 *     completion, body size on S3 PutObject), so chunked requests
 *     without a Content-Length header can no longer slip past it.
 *     NOTE: the single-upload route is multipart, so its
 *     Content-Length is the whole multipart envelope (headers +
 *     boundaries), NOT the file size — a Content-Length pre-check
 *     would wrongly reject small files in small-limit buckets.
 *     Size is therefore enforced on the file stream itself
 *     (cappedStream in storage.ts), never on the request header.
 *   default_bucket_public (bool, default false)
 *     Applied by the same hook to bucket creation when the request
 *     body has no explicit `public` flag.
 *   google_oauth_enabled (bool, default false)
 *     End-user Google sign-in for this project (GET /auth/:ref/google/url
 *     and /auth/:ref/google/callback in googleAuth.ts). Off by default;
 *     the routes answer 501 until it is on AND a client ID + secret are
 *     set. The client secret is stored here but NEVER returned by the
 *     GET settings endpoint (see the masking in the GET handler).
 *   google_client_id (string|null, default null)
 *     This project's own Google OAuth client ID (from Google Cloud
 *     Console). The Google `sub` claim is pairwise per client ID, so a
 *     per-project client also keeps end-user identities separate.
 *   google_client_secret (string|null, default null)
 *     This project's Google OAuth client secret. Write-only via PUT:
 *     omit the field to keep the stored value, send "" to clear it.
 *   google_redirect_uri (string|null, default null)
 *     Override for the OAuth callback URL. Null = the default
 *     `<public base URL>/auth/:ref/google/callback` — register exactly
 *     that URI in Google Cloud Console. Only set this when the project
 *     is reached through a different public URL than the instance's.
 *
 * Fase 2 item 11 — CORS allowlist + per-project rate limit:
 *   allowed_origins (string[], default [])
 *     Origins (scheme + host + optional port, e.g.
 *     "https://app.example.com") allowed to call this project's
 *     browser-facing API via CORS, in ADDITION to the console's own
 *     origins (PUBLIC_URL / FRONTEND_URL / DOMAIN and same-origin /
 *     localhost, which are never blocked). Default [] = no extra
 *     origin is allowed: a browser page on any other origin gets no
 *     Access-Control-Allow-Origin header. "*" is rejected — use
 *     explicit origins. Enforced by the dynamic CORS origin function
 *     in index.ts (see src/rateLimit.ts).
 *   rate_limit_per_minute (int|null, default null)
 *     Max data-plane requests per minute for this project (all keys /
 *     callers of the project share one bucket, so one greedy project
 *     cannot starve another). Null = the instance default
 *     RATE_LIMIT_PROJECT_PER_MINUTE (300). Enforced by the preHandler
 *     hook in src/rateLimit.ts; the global @fastify/rate-limit bucket
 *     remains only as an emergency ceiling.
 */

export interface ProjectSettings {
  allow_signup: boolean;
  password_min_length: number;
  max_upload_bytes: number | null;
  default_bucket_public: boolean;
  google_oauth_enabled: boolean;
  google_client_id: string | null;
  google_client_secret: string | null;
  google_redirect_uri: string | null;
  // Fase 2 item 11: CORS allowlist + per-project rate limit (see header).
  allowed_origins: string[];
  rate_limit_per_minute: number | null;
}

export const DEFAULT_SETTINGS: ProjectSettings = {
  allow_signup: true,
  password_min_length: 8,
  max_upload_bytes: null,
  default_bucket_public: false,
  google_oauth_enabled: false,
  google_client_id: null,
  google_client_secret: null,
  google_redirect_uri: null,
  allowed_origins: [],
  rate_limit_per_minute: null,
};

/** Read a project's settings, merged over the defaults. Never throws for a missing row/column. */
export async function getProjectSettings(ref: string): Promise<ProjectSettings> {
  try {
    const { rows } = await pool.query(
      "SELECT settings FROM forge.projects WHERE ref = $1",
      [ref],
    );
    const raw = (rows[0]?.settings ?? {}) as Record<string, unknown>;
    const merged: ProjectSettings = { ...DEFAULT_SETTINGS, ...raw };
    // Sanitize the Fase 2 fields: a hand-edited settings JSONB must not
    // crash the CORS / rate-limit code paths (or silently open CORS).
    if (!Array.isArray(merged.allowed_origins)) merged.allowed_origins = [];
    else
      merged.allowed_origins = merged.allowed_origins.filter(
        (o): o is string => typeof o === "string",
      );
    if (
      merged.rate_limit_per_minute !== null &&
      (!Number.isInteger(merged.rate_limit_per_minute) ||
        (merged.rate_limit_per_minute as number) < 1)
    )
      merged.rate_limit_per_minute = null;
    return merged;
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/**
 * Short-lived settings cache for the hot paths (CORS origin check +
 * per-project rate limit run on every data-plane request). TTL 10 s:
 * a settings change is visible within seconds, and the PUT handler
 * below invalidates immediately so tests / console edits apply at
 * once. A stale entry can only ever keep the PREVIOUS allowlist/limit
 * for a few seconds — it can never invent an origin.
 */
const settingsCache = new Map<string, { settings: ProjectSettings; at: number }>();
const SETTINGS_CACHE_TTL_MS = 10_000;

export async function getCachedProjectSettings(ref: string): Promise<ProjectSettings> {
  const hit = settingsCache.get(ref);
  if (hit && Date.now() - hit.at < SETTINGS_CACHE_TTL_MS) return hit.settings;
  const settings = await getProjectSettings(ref);
  settingsCache.set(ref, { settings, at: Date.now() });
  return settings;
}

/** Drop one project's cached settings (called after a PUT) or all of them. */
export function invalidateProjectSettingsCache(ref?: string): void {
  if (ref) settingsCache.delete(ref);
  else settingsCache.clear();
}

/** Normalize one CORS origin: "https://app.example.com/" -> "https://app.example.com". */
export function normalizeOrigin(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

/** Validate one CORS origin: http(s) scheme + host, no path/query/fragment, no "*". */
export function validateAllowedOrigin(value: unknown): string {
  if (typeof value !== "string") throw badRequest("allowed_origins must be an array of origin strings");
  const origin = normalizeOrigin(value);
  if (!origin || origin === "*")
    throw badRequest('allowed_origins must be explicit origins (e.g. "https://app.example.com"); "*" is not allowed');
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    throw badRequest(`allowed_origins entry is not a valid origin: ${value}`);
  }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.pathname !== "/" || u.search || u.hash)
    throw badRequest(`allowed_origins entry must be an origin (scheme + host + optional port), no path: ${value}`);
  return u.origin;
}

function validateSettingsPatch(
  body: Record<string, unknown>,
): Partial<ProjectSettings> {
  const out: Partial<ProjectSettings> = {};
  if (body.allow_signup !== undefined) {
    if (typeof body.allow_signup !== "boolean")
      throw badRequest("allow_signup must be a boolean");
    out.allow_signup = body.allow_signup;
  }
  if (body.password_min_length !== undefined) {
    const n = body.password_min_length;
    if (!Number.isInteger(n) || (n as number) < 8 || (n as number) > 128)
      throw badRequest("password_min_length must be an integer between 8 and 128");
    out.password_min_length = n as number;
  }
  if (body.max_upload_bytes !== undefined) {
    const n = body.max_upload_bytes;
    // null = inherit (50 MiB default), 0 = explicitly unlimited.
    if (n !== null && (!Number.isInteger(n) || (n as number) < 0 || (n as number) > 10 * 1024 * 1024 * 1024))
      throw badRequest("max_upload_bytes must be null, 0 (unlimited) or an integer between 1 and 10737418240");
    out.max_upload_bytes = n as number | null;
  }
  if (body.default_bucket_public !== undefined) {
    if (typeof body.default_bucket_public !== "boolean")
      throw badRequest("default_bucket_public must be a boolean");
    out.default_bucket_public = body.default_bucket_public;
  }
  if (body.google_oauth_enabled !== undefined) {
    if (typeof body.google_oauth_enabled !== "boolean")
      throw badRequest("google_oauth_enabled must be a boolean");
    out.google_oauth_enabled = body.google_oauth_enabled;
  }
  if (body.google_client_id !== undefined) {
    const v = body.google_client_id;
    if (v !== null && (typeof v !== "string" || v.length === 0 || v.length > 512))
      throw badRequest("google_client_id must be null or a non-empty string (max 512 chars)");
    out.google_client_id = v as string | null;
  }
  if (body.google_client_secret !== undefined) {
    const v = body.google_client_secret;
    // null = "no change" (a client echoing the GET response, which masks
    // the secret as null, must not wipe it); "" clears the stored secret.
    if (v === null) {
      // no change — leave out of the patch
    } else if (typeof v !== "string" || v.length > 1024) {
      throw badRequest("google_client_secret must be a string (max 1024 chars); empty string clears it");
    } else {
      out.google_client_secret = v === "" ? null : (v as string);
    }
  }
  if (body.google_redirect_uri !== undefined) {
    const v = body.google_redirect_uri;
    if (v !== null) {
      if (typeof v !== "string" || v.length === 0 || v.length > 1024)
        throw badRequest("google_redirect_uri must be null or a non-empty string (max 1024 chars)");
      try {
        const u = new URL(v);
        if (u.protocol !== "https:" && u.protocol !== "http:")
          throw new Error("not http(s)");
      } catch {
        throw badRequest("google_redirect_uri must be a valid http(s) URL");
      }
    }
    out.google_redirect_uri = v as string | null;
  }
  // Fase 2 item 11: CORS allowlist + per-project rate limit.
  if (body.allowed_origins !== undefined) {
    const v = body.allowed_origins;
    if (!Array.isArray(v) || v.length > 50)
      throw badRequest("allowed_origins must be an array of at most 50 origins");
    out.allowed_origins = v.map((o) => validateAllowedOrigin(o));
  }
  if (body.rate_limit_per_minute !== undefined) {
    const n = body.rate_limit_per_minute;
    if (n !== null && (!Number.isInteger(n) || (n as number) < 1 || (n as number) > 100000))
      throw badRequest("rate_limit_per_minute must be null or an integer between 1 and 100000");
    out.rate_limit_per_minute = n as number | null;
  }
  return out;
}

/**
 * Storage-settings enforcement hook. Registered in index.ts BEFORE the
 * routes (same pattern as enforceProjectGuards), so it applies to every
 * route. It only acts on the bucket-create route below and is a no-op
 * everywhere else; a missing settings column or an unknown project
 * leaves the request alone for the route handler to answer.
 * NOTE (Fase 2 item 12): this hook used to reject an oversized
 * Content-Length on the single-file upload route, but that check was
 * WRONG for multipart uploads — the header measures the whole
 * multipart envelope (headers + boundaries), not the file, so a
 * 10-byte file in a 100-byte-limit bucket was rejected as "205
 * bytes". Upload size is now enforced inside the routes themselves
 * (stream cap on the single upload, total_size at resumable init +
 * re-check at completion, body size on S3 PutObject), where the real
 * file size is known.
 */
export async function enforceStorageSettings(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const url = req.url.split("?")[0];
  const bucketMatch = url.match(/^\/storage\/v1\/([^/]+)\/buckets$/);
  if (req.method === "POST" && bucketMatch) {
    const ref = bucketMatch[1];
    const body = (req.body || {}) as Record<string, unknown>;
    if (body.public === undefined) {
      const settings = await getProjectSettings(ref);
      body.public = settings.default_bucket_public;
    }
    return;
  }
}

/** The settings as returned by the API: the Google client secret is
 * write-only and never leaves the server; a stored secret is reported
 * only as google_client_secret_set: true. */
function maskSettings(settings: ProjectSettings): ProjectSettings & { google_client_secret_set: boolean } {
  return {
    ...settings,
    google_client_secret: null,
    google_client_secret_set: Boolean(settings.google_client_secret),
  };
}

export function registerProjectSettingsRoutes(app: FastifyInstance): void {
  // GET /api/v1/:ref/settings (console) — merged settings incl. defaults.
  // The Google client secret is write-only: it is never returned (a
  // stored secret is reported only as google_client_secret_set: true),
  // so a console user with project access cannot read it back.
  app.get("/api/v1/:ref/settings", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    return maskSettings(await getProjectSettings(ref));
  });

  // PUT /api/v1/:ref/settings (console) {allow_signup?, password_min_length?,
  //   max_upload_bytes?, default_bucket_public?, google_oauth_enabled?,
  //   google_client_id?, google_client_secret?, google_redirect_uri?,
  //   allowed_origins?, rate_limit_per_minute?} —
  //   partial update, returns the merged settings (with the Google client
  //   secret masked — see the GET handler). Omit google_client_secret to
  //   keep the stored value; send "" to clear it.
  app.put("/api/v1/:ref/settings", async (req) => {
    const { ref } = req.params as { ref: string };
    const { user } = await requireConsoleProject(req, ref);
    const body = (req.body || {}) as Record<string, unknown>;
    const patch = validateSettingsPatch(body);
    if (Object.keys(patch).length === 0)
      throw badRequest("no known settings in request body");
    const current = await getProjectSettings(ref);
    const merged: ProjectSettings = { ...current, ...patch };
    await pool.query("UPDATE forge.projects SET settings = $1 WHERE ref = $2", [
      JSON.stringify(merged),
      ref,
    ]);
    // The CORS / rate-limit hot paths cache settings — drop the entry so
    // the new allowlist / limit applies immediately, not after the TTL.
    invalidateProjectSettingsCache(ref);
    await logAudit(user.email, "project.settings_update", ref, {
      // Never log the Google client secret itself — only whether it was set/cleared.
      settings: {
        ...patch,
        google_client_secret:
          patch.google_client_secret === undefined
            ? undefined
            : patch.google_client_secret === null
              ? "cleared"
              : "set",
      },
    });
    return maskSettings(merged);
  });
}

export function assertSignupAllowed(settings: ProjectSettings): void {
  if (!settings.allow_signup)
    throw new ApiError(403, "signups are disabled for this project");
}
