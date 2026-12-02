import * as crypto from "crypto";
import { pool } from "./db";
import { badRequest, ApiError } from "./util";

/**
 * OAuth `state` + PKCE, server-side and single-use (Fase 3 item 19).
 *
 * Why a table instead of the signed-JWT state the per-project flow
 * used before: a JWT is replayable for its whole TTL — nothing stops
 * an attacker from reusing a captured `state` (and the PKCE verifier
 * has nowhere safe to live: it must stay server-side, it can never be
 * inside the state value that travels through the browser). So each
 * authorization request creates one row in forge.oauth_states
 * (migration 025): only the SHA-256 hash of the state is stored, the
 * verifier never leaves the server except in the token exchange, and
 * the callback consumes the row atomically (`used_at IS NULL`), so a
 * state is valid exactly once, for exactly one flow, for 10 minutes.
 *
 * `scope` ties a state to one flow: "console" for the console
 * Google/GitHub sign-in, "project:<ref>" for a project's own end-user
 * Google sign-in. A state issued for one flow is rejected at any
 * other flow's callback.
 */

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export type OAuthProvider = "google" | "github";

function hashState(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

function base64url(buf: Buffer): string {
  return buf.toString("base64url");
}

/** PKCE code challenge (S256) for a verifier, per RFC 7636. */
export function pkceChallenge(verifier: string): string {
  return base64url(crypto.createHash("sha256").update(verifier, "ascii").digest());
}

/**
 * Create a state + PKCE pair for one authorization request. Returns
 * the raw `state` (goes in the authorize URL) and the `code_challenge`
 * (goes in the authorize URL next to code_challenge_method=S256).
 * The verifier is stored with the row and only revealed by
 * consumeOAuthState, at the callback, for the token exchange.
 */
export async function createOAuthState(
  provider: OAuthProvider,
  scope: string,
): Promise<{ state: string; codeChallenge: string }> {
  const state = base64url(crypto.randomBytes(32));
  const verifier = base64url(crypto.randomBytes(64));
  const challenge = pkceChallenge(verifier);
  // Best-effort prune of expired rows so the table does not grow
  // forever; a failure here must not fail the login itself.
  await pool
    .query("DELETE FROM forge.oauth_states WHERE expires_at < now()")
    .catch(() => undefined);
  await pool.query(
    `INSERT INTO forge.oauth_states
       (state_hash, provider, scope, code_verifier, code_challenge, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [
      hashState(state),
      provider,
      scope,
      verifier,
      challenge,
      new Date(Date.now() + OAUTH_STATE_TTL_MS),
    ],
  );
  return { state, codeChallenge: challenge };
}

/**
 * Consume a state at the callback: rejects a missing, unknown,
 * expired, already-used, or wrong-flow state, and returns the stored
 * PKCE verifier for the token exchange. Single-use is enforced by
 * the UPDATE ... WHERE used_at IS NULL — two concurrent callbacks
 * with the same state let exactly one through.
 */
export async function consumeOAuthState(
  state: unknown,
  provider: OAuthProvider,
  scope: string,
): Promise<{ codeVerifier: string }> {
  if (typeof state !== "string" || !state) throw badRequest("missing state parameter");
  const { rows } = await pool.query(
    `SELECT id, code_verifier, expires_at, used_at FROM forge.oauth_states
      WHERE state_hash = $1 AND provider = $2 AND scope = $3`,
    [hashState(state), provider, scope],
  );
  if (rows.length === 0) throw new ApiError(401, "invalid state parameter");
  const row = rows[0];
  if (row.used_at) throw new ApiError(401, "invalid state parameter (already used)");
  if (new Date(row.expires_at).getTime() < Date.now())
    throw new ApiError(401, "invalid state parameter (expired)");
  const { rowCount } = await pool.query(
    "UPDATE forge.oauth_states SET used_at = now() WHERE id = $1 AND used_at IS NULL",
    [row.id],
  );
  if (rowCount !== 1) throw new ApiError(401, "invalid state parameter (already used)");
  return { codeVerifier: row.code_verifier as string };
}
