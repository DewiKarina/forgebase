import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as crypto from "crypto";
import * as jwt from "jsonwebtoken";
import { pool } from "../db";
import {
  hashPassword,
  signConsoleToken,
  createRefreshToken,
  getProjectByRef,
  issueUserSession,
  issueUserRefreshToken,
  type ProjectIdentity,
} from "../auth";
import { config, googleOAuthConfigured, publicBaseUrl } from "../env";
import { badRequest, ApiError } from "../util";
import { getProjectSettings, assertSignupAllowed, type ProjectSettings } from "./projectSettings";
import { triggerAuthHooks } from "./authExtras";
import { createOAuthState, consumeOAuthState } from "../oauthState";

const AUTH_LIMIT = config.rateLimitAuth > 0 ? config.rateLimitAuth : 1000000;

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
// Token / userinfo / JWKS endpoints are env-overridable test hooks
// (see env.ts) — they default to Google's real endpoints.
const GOOGLE_TOKEN_URL = config.googleTokenUrl;
const GOOGLE_USERINFO_URL = config.googleUserinfoUrl;
const GOOGLE_JWKS_URL = config.googleJwksUrl;

const GOOGLE_ISSUERS: [string, ...string[]] = ["https://accounts.google.com", "accounts.google.com"];

function notConfigured(): ApiError {
  return new ApiError(
    501,
    "Google OAuth not configured — set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET on the server (GOOGLE_REDIRECT_URI defaults to this instance's /auth/google/callback URL)",
  );
}

/**
 * Verify a Google id_token against Google's JWKS: RS256 signature,
 * issuer, audience (= the OAuth client ID it was issued for) and expiry.
 * This is the check Google's own libraries perform; the userinfo endpoint
 * below is only the fallback for token responses without an id_token.
 * The `sub` claim is returned alongside the email: it is Google's stable
 * per-client user id, used to link the Google account to a forge.users
 * row (see the per-project callback).
 */
async function verifyIdToken(
  idToken: string,
  audience: string,
): Promise<{ email: string; sub: string }> {
  const decoded = jwt.decode(idToken, { complete: true }) as {
    header?: { kid?: string; alg?: string };
    payload?: Record<string, unknown>;
  } | null;
  if (!decoded || !decoded.header || decoded.header.alg !== "RS256" || !decoded.header.kid) {
    throw new ApiError(401, "Google id_token is not a valid RS256 token");
  }
  const jwksRes = await fetch(GOOGLE_JWKS_URL);
  if (!jwksRes.ok) throw new ApiError(401, "Google JWKS lookup failed");
  const jwks = (await jwksRes.json()) as { keys?: Array<Record<string, unknown>> };
  const jwk = (jwks.keys || []).find((k) => k.kid === decoded.header!.kid);
  if (!jwk) throw new ApiError(401, "Google id_token key not found in JWKS");
  let publicKey: crypto.KeyObject;
  try {
    publicKey = crypto.createPublicKey({ key: jwk as crypto.JsonWebKey, format: "jwk" });
  } catch {
    throw new ApiError(401, "Google id_token key is unusable");
  }
  let payload: Record<string, unknown>;
  try {
    payload = jwt.verify(idToken, publicKey, {
      algorithms: ["RS256"],
      issuer: GOOGLE_ISSUERS,
      audience,
    }) as Record<string, unknown>;
  } catch (err) {
    throw new ApiError(401, `Google id_token verification failed: ${(err as Error).message}`);
  }
  if (typeof payload.email !== "string" || !payload.email) {
    throw new ApiError(401, "Google id_token has no email");
  }
  if (payload.email_verified !== true) {
    throw new ApiError(401, "Google account has no verified email");
  }
  if (typeof payload.sub !== "string" || !payload.sub) {
    throw new ApiError(401, "Google id_token has no sub claim");
  }
  return { email: (payload.email as string).toLowerCase(), sub: payload.sub };
}

async function fetchUserinfo(accessToken: string): Promise<{ email: string; sub: string }> {
  const userRes = await fetch(GOOGLE_USERINFO_URL, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!userRes.ok) throw new ApiError(401, "Google userinfo lookup failed");
  const userinfo = (await userRes.json()) as {
    sub?: string;
    email?: string;
    email_verified?: boolean;
    name?: string;
  };
  if (!userinfo.email || userinfo.email_verified === false) {
    throw new ApiError(401, "Google account has no verified email");
  }
  if (!userinfo.sub) throw new ApiError(401, "Google userinfo has no sub claim");
  return { email: userinfo.email.toLowerCase(), sub: userinfo.sub };
}

// ---------------------------------------------------------------------------
// Per-project Google sign-in for end users (Fase 1 item 3).
// Unlike the console flow above (one server-wide Google client), each
// project brings its own Google OAuth client, stored in its project
// settings (projectSettings.ts). The callback finds-or-creates a
// forge.users row by email, links the Google `sub` in its metadata, and
// issues a normal end-user JWT via issueUserSession — the same session
// (forge.user_sessions + `sid` claim) as password login, so revocation
// works the same way.
// ---------------------------------------------------------------------------

function projectNotConfigured(): ApiError {
  return new ApiError(
    501,
    "Google sign-in is not configured for this project — enable it in the project settings and set a Google OAuth client ID and secret",
  );
}

interface ProjectGoogleConfig {
  project: ProjectIdentity;
  settings: ProjectSettings;
  redirectUri: string;
}

/** Load the project + its Google OAuth config, or throw 404 / 501. */
async function getProjectGoogleConfig(ref: string): Promise<ProjectGoogleConfig> {
  const project = await getProjectByRef(ref);
  const settings = await getProjectSettings(ref);
  if (
    !settings.google_oauth_enabled ||
    !settings.google_client_id ||
    !settings.google_client_secret
  ) {
    throw projectNotConfigured();
  }
  const redirectUri =
    settings.google_redirect_uri || `${publicBaseUrl()}/auth/${ref}/google/callback`;
  return { project, settings, redirectUri };
}

/**
 * OAuth `state` + PKCE (Fase 3 item 19) — shared by the console flow
 * below and the per-project flow: a single-use server-side row
 * (forge.oauth_states, see oauthState.ts) bound to one flow, with the
 * PKCE verifier stored with it. The old per-project signed-JWT state
 * was replayable inside its TTL, so it is no longer used; the console
 * flow previously had no state at all.
 */
export function registerGoogleAuthRoutes(app: FastifyInstance): void {
  const urlHandler = async () => {
    if (!googleOAuthConfigured) throw notConfigured();
    // Fase 3 item 19: single-use `state` + PKCE (S256). The state is
    // consumed at the callback; the verifier never leaves the server
    // except in the token exchange.
    const { state, codeChallenge } = await createOAuthState("google", "console");
    const params = new URLSearchParams({
      client_id: config.googleClientId,
      redirect_uri: config.googleRedirectUri,
      response_type: "code",
      scope: "openid email profile",
      access_type: "online",
      prompt: "select_account",
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });
    return { url: `${GOOGLE_AUTH_URL}?${params.toString()}` };
  };

  // GET /auth/google/url — the Google authorization URL to redirect to.
  // 501 when Google OAuth is not configured (never a fake login).
  const urlOpts = { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } };
  app.get("/auth/google/url", urlOpts, urlHandler);

  const callbackHandler = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!googleOAuthConfigured) throw notConfigured();
    const q = req.query as Record<string, string | undefined>;
    if (typeof q.error === "string") throw badRequest(`Google sign-in failed: ${q.error}`);
    // Fase 3 item 19: the callback must present the single-use state
    // issued by /auth/google/url, or it is rejected before any code
    // exchange. The stored PKCE verifier is sent with the exchange.
    const { codeVerifier } = await consumeOAuthState(q.state, "google", "console");
    if (!q.code) throw badRequest("missing code from Google");

    const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: q.code,
        client_id: config.googleClientId,
        client_secret: config.googleClientSecret,
        redirect_uri: config.googleRedirectUri,
        grant_type: "authorization_code",
        code_verifier: codeVerifier,
      }),
    });
    if (!tokenRes.ok) {
      throw new ApiError(401, "Google code exchange failed");
    }
    const tokenJson = (await tokenRes.json()) as {
      access_token?: string;
      id_token?: string;
    };
    // Verify the identity against Google: the id_token (signature +
    // issuer + audience + expiry via JWKS) when present, otherwise the
    // userinfo endpoint with the Google-issued access token.
    const { email } = tokenJson.id_token
      ? await verifyIdToken(tokenJson.id_token, config.googleClientId)
      : tokenJson.access_token
        ? await fetchUserinfo(tokenJson.access_token)
        : (() => {
            throw new ApiError(401, "Google returned no id_token or access token");
          })();

    // Console sign-in, like Supabase: Google users are plain console
    // users — there is no privileged role. A new account is created
    // with a random unusable password; Google is its only way in.
    let found = await pool.query(
      "SELECT id, email, banned FROM forge.console_users WHERE email = $1",
      [email],
    );
    if (found.rows.length === 0) {
      const unusable = await hashPassword(crypto.randomBytes(32).toString("hex"));
      found = await pool.query(
        "INSERT INTO forge.console_users (email, password_hash) VALUES ($1,$2) RETURNING id, email",
        [email, unusable],
      );
    }
    const row = found.rows[0];
    // Fase 2 item 14: a banned/disabled console account cannot sign in
    // again via OAuth (its refresh tokens are already revoked).
    if (row.banned) throw new ApiError(401, "account is disabled");
    const token = signConsoleToken({
      id: row.id,
      email: row.email,
    });
    const refreshToken = await createRefreshToken(row.id);

    // Tokens are returned via a redirect to the dashboard with the
    // tokens in the URL fragment (never in a query string, so they do
    // not land in server logs).
    const frontend = config.frontendUrl || "/";
    const frag = new URLSearchParams({
      console_token: token,
      console_refresh: refreshToken,
      console_email: row.email,
    }).toString();
    return reply.redirect(`${frontend}#${frag}`);
  };

  // GET /auth/google/callback?code=... — exchange the code, verify the
  // Google identity, then find-or-create the console user by email and
  // issue ForgeBase tokens.
  const cbOpts = { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } };
  app.get("/auth/google/callback", cbOpts, callbackHandler);

  // -- Per-project end-user Google sign-in ---------------------------------
  const projectUrlOpts = { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } };
  // GET /auth/:ref/google/url — the Google authorization URL for this
  // project's own OAuth client, with a single-use `state` + PKCE
  // (Fase 3 item 19, shared with the console flow). 404 for an unknown
  // project, 501 when Google sign-in is not configured for it.
  // `redirect_uri` is the exact callback URI to register in Google
  // Cloud Console.
  app.get("/auth/:ref/google/url", projectUrlOpts, async (req) => {
    const { ref } = req.params as { ref: string };
    const { project, settings, redirectUri } = await getProjectGoogleConfig(ref);
    const { state, codeChallenge } = await createOAuthState("google", `project:${ref}`);
    const params = new URLSearchParams({
      client_id: settings.google_client_id as string,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid email profile",
      access_type: "online",
      prompt: "select_account",
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });
    return { url: `${GOOGLE_AUTH_URL}?${params.toString()}`, redirect_uri: redirectUri };
  });

  // GET /auth/:ref/google/callback?code=...&state=... — exchange the code
  // with the project's own client, verify the Google identity (id_token
  // RS256 via JWKS, audience = the project's client ID; userinfo as the
  // fallback), then find-or-create the end user by email and issue a
  // normal end-user JWT ({user, token}, same shape as POST /auth/:ref/login).
  // A first-time Google user is created with a random unusable password
  // and the Google `sub` linked in metadata; a returning user is linked
  // on first login and rejected if the email is already linked to a
  // different Google account. New users still honour allow_signup.
  const projectCbOpts = { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } };
  app.get("/auth/:ref/google/callback", projectCbOpts, async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const { project, settings, redirectUri } = await getProjectGoogleConfig(ref);
    const q = req.query as Record<string, string | undefined>;
    if (typeof q.error === "string") throw badRequest(`Google sign-in failed: ${q.error}`);
    // Fase 3 item 19: single-use state + PKCE, same as the console flow.
    const { codeVerifier } = await consumeOAuthState(q.state, "google", `project:${ref}`);
    if (!q.code) throw badRequest("missing code from Google");

    const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: q.code,
        client_id: settings.google_client_id as string,
        client_secret: settings.google_client_secret as string,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
        code_verifier: codeVerifier,
      }),
    });
    if (!tokenRes.ok) throw new ApiError(401, "Google code exchange failed");
    const tokenJson = (await tokenRes.json()) as {
      access_token?: string;
      id_token?: string;
    };
    const { email, sub } = tokenJson.id_token
      ? await verifyIdToken(tokenJson.id_token, settings.google_client_id as string)
      : tokenJson.access_token
        ? await fetchUserinfo(tokenJson.access_token)
        : (() => {
            throw new ApiError(401, "Google returned no id_token or access token");
          })();

    const existing = await pool.query(
      "SELECT id, email, banned, metadata, created_at FROM forge.users WHERE project_ref = $1 AND email = $2",
      [ref, email],
    );
    let user: { id: string; email: string; created_at: string };
    let isNew = false;
    if (existing.rows.length > 0) {
      const row = existing.rows[0];
      if (row.banned) throw new ApiError(401, "user is banned");
      const linkedSub = (row.metadata as Record<string, unknown> | null)?.google_sub;
      if (typeof linkedSub === "string" && linkedSub !== sub) {
        throw new ApiError(
          409,
          "this email is already linked to a different Google account",
        );
      }
      // Fase 2 item 8: Google already verified this inbox (see
      // verifyIdToken/fetchUserinfo above), so the user is verified.
      await pool.query(
        "UPDATE forge.users SET metadata = metadata || $1::jsonb, last_sign_in_at = now(), email_verified = true, email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $2",
        [JSON.stringify({ google_sub: sub }), row.id],
      );
      user = { id: row.id, email: row.email, created_at: row.created_at };
    } else {
      assertSignupAllowed(settings);
      const unusable = await hashPassword(crypto.randomBytes(32).toString("hex"));
      const { rows } = await pool.query(
        `INSERT INTO forge.users (project_ref, email, password_hash, metadata, email_verified, email_verified_at)
         VALUES ($1,$2,$3,$4::jsonb, true, now()) RETURNING id, email, created_at`,
        [ref, email, unusable, JSON.stringify({ google_sub: sub })],
      );
      user = rows[0];
      isNew = true;
    }
    const { token, sessionId } = await issueUserSession(project, user.id, user.email, req);
    const refreshToken = await issueUserRefreshToken(project, user.id, sessionId, req);
    await pool.query("UPDATE forge.users SET last_sign_in_at = now() WHERE id = $1", [user.id]);
    await triggerAuthHooks(project, isNew ? "signup" : "login", { id: user.id, email: user.email });
    return reply.send({ user: { id: user.id, email: user.email, created_at: user.created_at }, token, refresh_token: refreshToken });
  });
}
