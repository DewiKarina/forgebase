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
 *   max_upload_bytes (int|null, default null = no limit)
 *     Enforced by the preHandler hook below on the single-file upload
 *     route: an oversized Content-Length is rejected 400 before any
 *     bytes are stored. Chunked requests without a Content-Length
 *     header cannot be pre-checked this way (documented in SPEC.md);
 *     resumable uploads (storageExtras) are not covered.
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
};

/** Read a project's settings, merged over the defaults. Never throws for a missing row/column. */
export async function getProjectSettings(ref: string): Promise<ProjectSettings> {
  try {
    const { rows } = await pool.query(
      "SELECT settings FROM forge.projects WHERE ref = $1",
      [ref],
    );
    const raw = (rows[0]?.settings ?? {}) as Record<string, unknown>;
    return { ...DEFAULT_SETTINGS, ...raw };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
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
    if (n !== null && (!Number.isInteger(n) || (n as number) < 1 || (n as number) > 10 * 1024 * 1024 * 1024))
      throw badRequest("max_upload_bytes must be null or an integer between 1 and 10737418240");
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
  return out;
}

/**
 * Storage-settings enforcement hook. Registered in index.ts BEFORE the
 * routes (same pattern as enforceProjectGuards), so it applies to every
 * route. It only acts on the two storage routes below and is a no-op
 * everywhere else; a missing settings column or an unknown project
 * leaves the request alone for the route handler to answer.
 */
export async function enforceStorageSettings(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const url = req.url.split("?")[0];
  const uploadMatch = url.match(/^\/storage\/v1\/([^/]+)\/buckets\/([^/]+)\/upload$/);
  const bucketMatch = url.match(/^\/storage\/v1\/([^/]+)\/buckets$/);
  if (req.method === "POST" && uploadMatch) {
    const ref = uploadMatch[1];
    const settings = await getProjectSettings(ref);
    if (settings.max_upload_bytes !== null) {
      const len = Number(req.headers["content-length"]);
      if (Number.isFinite(len) && len > settings.max_upload_bytes) {
        return reply.code(400).send({
          error: `upload exceeds this project's max upload size of ${settings.max_upload_bytes} bytes`,
        });
      }
    }
    return;
  }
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
  //   google_client_id?, google_client_secret?, google_redirect_uri?} —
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
