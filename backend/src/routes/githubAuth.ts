import type { FastifyInstance } from "fastify";
import * as crypto from "crypto";
import { pool } from "../db";
import { hashPassword, signAdminToken, createRefreshToken } from "../auth";
import { config, githubOAuthConfigured } from "../env";
import { badRequest, ApiError } from "../util";

const AUTH_LIMIT = config.rateLimitAuth > 0 ? config.rateLimitAuth : 1000000;

const GITHUB_AUTH_URL = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_EMAILS_URL = "https://api.github.com/user/emails";

function notConfigured(): ApiError {
  return new ApiError(
    501,
    "GitHub OAuth not configured — set GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET and GITHUB_REDIRECT_URI on the server",
  );
}

export function registerGithubAuthRoutes(app: FastifyInstance): void {
  // GET /auth/admin/github/url — the GitHub authorization URL to redirect to.
  // 501 when GitHub OAuth is not configured (never a fake login).
  app.get(
    "/auth/admin/github/url",
    { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } },
    async () => {
      if (!githubOAuthConfigured) throw notConfigured();
      const params = new URLSearchParams({
        client_id: config.githubClientId,
        redirect_uri: config.githubRedirectUri,
        scope: "user:email",
      });
      return { url: `${GITHUB_AUTH_URL}?${params.toString()}` };
    },
  );

  // GET /auth/admin/github/callback?code=... — exchange the code, fetch
  // the verified GitHub email, then find-or-create the admin by email
  // and issue ForgeBase admin tokens (returned in the URL fragment,
  // same as the Google callback). Created admins get a random unusable
  // password — GitHub is their only way in.
  app.get(
    "/auth/admin/github/callback",
    { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } },
    async (req, reply) => {
      if (!githubOAuthConfigured) throw notConfigured();
      const q = req.query as Record<string, string | undefined>;
      if (typeof q.error === "string") throw badRequest(`GitHub sign-in failed: ${q.error}`);
      if (!q.code) throw badRequest("missing code from GitHub");

      const tokenRes = await fetch(GITHUB_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          client_id: config.githubClientId,
          client_secret: config.githubClientSecret,
          code: q.code,
          redirect_uri: config.githubRedirectUri,
        }),
      });
      if (!tokenRes.ok) throw new ApiError(401, "GitHub code exchange failed");
      const tokenJson = (await tokenRes.json()) as { access_token?: string; error?: string };
      if (!tokenJson.access_token)
        throw new ApiError(401, `GitHub returned no access token${tokenJson.error ? `: ${tokenJson.error}` : ""}`);

      const emailsRes = await fetch(GITHUB_EMAILS_URL, {
        headers: {
          Authorization: `Bearer ${tokenJson.access_token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "ForgeBase",
        },
      });
      if (!emailsRes.ok) throw new ApiError(401, "GitHub email lookup failed");
      const emails = (await emailsRes.json()) as Array<{
        email?: string;
        primary?: boolean;
        verified?: boolean;
      }>;
      const verified = emails.filter((e) => e.verified && e.email);
      const chosen = verified.find((e) => e.primary) || verified[0];
      if (!chosen?.email) throw new ApiError(401, "GitHub account has no verified email");
      const email = chosen.email.toLowerCase();

      let admin = await pool.query("SELECT id, email, role FROM forge.admins WHERE email = $1", [email]);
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
    },
  );
}
