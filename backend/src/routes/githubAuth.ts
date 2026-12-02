import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as crypto from "crypto";
import { pool } from "../db";
import { hashPassword, signConsoleToken, createRefreshToken } from "../auth";
import { config, githubOAuthConfigured } from "../env";
import { badRequest, ApiError } from "../util";
import { createOAuthState, consumeOAuthState } from "../oauthState";

const AUTH_LIMIT = config.rateLimitAuth > 0 ? config.rateLimitAuth : 1000000;

const GITHUB_AUTH_URL = "https://github.com/login/oauth/authorize";
// Token / emails endpoints are env-overridable test hooks (see env.ts)
// — they default to GitHub's real endpoints.
const GITHUB_TOKEN_URL = config.githubTokenUrl;
const GITHUB_EMAILS_URL = config.githubEmailsUrl;

function notConfigured(): ApiError {
  return new ApiError(
    501,
    "GitHub OAuth not configured — set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET on the server (GITHUB_REDIRECT_URI defaults to this instance's /auth/github/callback URL)",
  );
}

export function registerGithubAuthRoutes(app: FastifyInstance): void {
  const urlOpts = { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } };
  // GET /auth/github/url — the GitHub authorization URL to redirect to.
  // 501 when GitHub OAuth is not configured (never a fake login).
  // Fase 3 item 19: single-use `state` + PKCE (S256), same shared flow
  // as Google — the state is consumed at the callback, the verifier
  // only leaves the server in the token exchange.
  const urlHandler = async () => {
    if (!githubOAuthConfigured) throw notConfigured();
    const { state, codeChallenge } = await createOAuthState("github", "console");
    const params = new URLSearchParams({
      client_id: config.githubClientId,
      redirect_uri: config.githubRedirectUri,
      scope: "user:email",
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });
    return { url: `${GITHUB_AUTH_URL}?${params.toString()}` };
  };
  app.get("/auth/github/url", urlOpts, urlHandler);

  // GET /auth/github/callback?code=... — exchange the code, fetch
  // the verified GitHub email, then find-or-create the console user by
  // email and issue ForgeBase tokens (returned in the URL fragment,
  // same as the Google callback). Created users get a random unusable
  // password — GitHub is their only way in. There is no privileged
  // role: every GitHub user is a plain console user.
  const cbOpts = { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } };
  const callbackHandler = async (req: FastifyRequest, reply: FastifyReply) => {
      if (!githubOAuthConfigured) throw notConfigured();
      const q = req.query as Record<string, string | undefined>;
      if (typeof q.error === "string") throw badRequest(`GitHub sign-in failed: ${q.error}`);
      // Fase 3 item 19: reject callbacks without the single-use state
      // issued by /auth/github/url, before any code exchange.
      const { codeVerifier } = await consumeOAuthState(q.state, "github", "console");
      if (!q.code) throw badRequest("missing code from GitHub");

      const tokenRes = await fetch(GITHUB_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          client_id: config.githubClientId,
          client_secret: config.githubClientSecret,
          code: q.code,
          redirect_uri: config.githubRedirectUri,
          code_verifier: codeVerifier,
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

      let found = await pool.query("SELECT id, email, banned FROM forge.console_users WHERE email = $1", [email]);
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

      const frontend = config.frontendUrl || "/";
      const frag = new URLSearchParams({
        console_token: token,
        console_refresh: refreshToken,
        console_email: row.email,
      }).toString();
      return reply.redirect(`${frontend}#${frag}`);
  };
  app.get("/auth/github/callback", cbOpts, callbackHandler);
}
