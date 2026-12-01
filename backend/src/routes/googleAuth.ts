import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as crypto from "crypto";
import * as jwt from "jsonwebtoken";
import { pool } from "../db";
import {
  hashPassword,
  signConsoleToken,
  createRefreshToken,
} from "../auth";
import { config, googleOAuthConfigured } from "../env";
import { badRequest, ApiError } from "../util";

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
 * issuer, audience (= our client ID) and expiry. This is the check
 * Google's own libraries perform; the userinfo endpoint below is only
 * the fallback for token responses without an id_token.
 */
async function verifyIdToken(idToken: string): Promise<{ email: string; emailVerified: boolean }> {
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
      audience: config.googleClientId,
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
  return { email: (payload.email as string).toLowerCase(), emailVerified: true };
}

async function fetchUserinfo(accessToken: string): Promise<{ email: string }> {
  const userRes = await fetch(GOOGLE_USERINFO_URL, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!userRes.ok) throw new ApiError(401, "Google userinfo lookup failed");
  const userinfo = (await userRes.json()) as {
    email?: string;
    email_verified?: boolean;
    name?: string;
  };
  if (!userinfo.email || userinfo.email_verified === false) {
    throw new ApiError(401, "Google account has no verified email");
  }
  return { email: userinfo.email.toLowerCase() };
}

export function registerGoogleAuthRoutes(app: FastifyInstance): void {
  const urlHandler = async () => {
    if (!googleOAuthConfigured) throw notConfigured();
    const params = new URLSearchParams({
      client_id: config.googleClientId,
      redirect_uri: config.googleRedirectUri,
      response_type: "code",
      scope: "openid email profile",
      access_type: "online",
      prompt: "select_account",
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
      ? await verifyIdToken(tokenJson.id_token)
      : tokenJson.access_token
        ? await fetchUserinfo(tokenJson.access_token)
        : (() => {
            throw new ApiError(401, "Google returned no id_token or access token");
          })();

    // Console sign-in, like Supabase: Google users are plain console
    // users — there is no privileged role. A new account is created
    // with a random unusable password; Google is its only way in.
    let found = await pool.query(
      "SELECT id, email FROM forge.console_users WHERE email = $1",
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
}
