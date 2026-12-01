import type { FastifyInstance } from "fastify";
import * as crypto from "crypto";
import { pool } from "../db";
import {
  hashPassword,
  signAdminToken,
  createRefreshToken,
} from "../auth";
import { config, googleOAuthConfigured } from "../env";
import { badRequest, ApiError } from "../util";

const AUTH_LIMIT = config.rateLimitAuth > 0 ? config.rateLimitAuth : 1000000;

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";

function notConfigured(): ApiError {
  return new ApiError(
    501,
    "Google OAuth not configured — set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REDIRECT_URI on the server",
  );
}

export function registerGoogleAuthRoutes(app: FastifyInstance): void {
  // GET /auth/admin/google/url — the Google authorization URL to redirect to.
  // 501 when Google OAuth is not configured (never a fake login).
  app.get("/auth/admin/google/url", { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } }, async () => {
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
  });

  // GET /auth/admin/google/callback?code=... — exchange the code, verify
  // the Google identity, then find-or-create the admin by email and issue
  // ForgeBase admin tokens. The tokens are returned via a redirect to the
  // dashboard with the tokens in the URL fragment (never in a query string,
  // so they do not land in server logs). Created admins get a random
  // unusable password — Google is their only way in.
  app.get("/auth/admin/google/callback", { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } }, async (req, reply) => {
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
    const tokenJson = (await tokenRes.json()) as { access_token?: string };
    if (!tokenJson.access_token) throw new ApiError(401, "Google returned no access token");

    const userRes = await fetch(GOOGLE_USERINFO_URL, {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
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
    const email = userinfo.email.toLowerCase();

    let admin = await pool.query(
      "SELECT id, email, role FROM forge.admins WHERE email = $1",
      [email],
    );
    if (admin.rows.length === 0) {
      const unusable = await hashPassword(crypto.randomBytes(32).toString("hex"));
      // First account on an owner-less instance becomes the owner;
      // everyone after that is a regular user.
      const ownerRes = await pool.query(
        "SELECT 1 FROM forge.admins WHERE role = 'owner' LIMIT 1",
      );
      const role = ownerRes.rows.length === 0 ? "owner" : "user";
      admin = await pool.query(
        "INSERT INTO forge.admins (email, password_hash, role) VALUES ($1,$2,$3) RETURNING id, email, role",
        [email, unusable, role],
      );
    }
    const row = admin.rows[0];
    const token = signAdminToken({
      id: row.id,
      email: row.email,
      role: row.role === "owner" ? "owner" : "user",
    });
    const refreshToken = await createRefreshToken(row.id);

    const frontend = config.frontendUrl || "/";
    const frag = new URLSearchParams({
      admin_token: token,
      admin_refresh: refreshToken,
      admin_email: row.email,
    }).toString();
    return reply.redirect(`${frontend}#${frag}`);
  });
}
