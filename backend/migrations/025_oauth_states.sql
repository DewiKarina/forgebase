-- ForgeBase migration 025 — Fase 3 item 19 (OAuth state/PKCE)
-- Run:  npm run migrate   (or: psql "$DATABASE_URL" -f migrations/025_oauth_states.sql)
-- Idempotent: only CREATE ... IF NOT EXISTS.
--
-- OAuth `state` + PKCE, server-side and single-use:
--  * forge.oauth_states — one row per authorization request, created
--    by GET /auth/google/url, /auth/github/url and
--    /auth/:ref/google/url. Only the SHA-256 hash of the `state` value
--    is stored (the raw state is only ever in the authorize URL and
--    the callback query, like auth_tokens in 005); the PKCE
--    code_verifier stays server-side and is only sent to the provider
--    in the token exchange — it never leaves the server in a URL.
--  * `scope` ties a state to exactly one flow: "console" for the
--    console Google/GitHub sign-in, "project:<ref>" for a project's
--    own end-user Google sign-in. A state issued for one flow cannot
--    be replayed at another flow's callback.
--  * 10-minute TTL (same as the old signed-JWT state it replaces);
--    expired rows are pruned opportunistically when a new state is
--    created, and the callback rejects expired / already-used states.
--    The old per-project JWT state was replayable inside its TTL —
--    this table makes every state single-use (consume = set used_at,
--    guarded by `used_at IS NULL`).
CREATE TABLE IF NOT EXISTS forge.oauth_states (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  state_hash     text NOT NULL UNIQUE,
  provider       text NOT NULL,
  scope          text NOT NULL,
  code_verifier  text NOT NULL,
  code_challenge text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  used_at        timestamptz
);
CREATE INDEX IF NOT EXISTS idx_oauth_states_hash
  ON forge.oauth_states(state_hash);
CREATE INDEX IF NOT EXISTS idx_oauth_states_expires
  ON forge.oauth_states(expires_at);

COMMENT ON TABLE forge.oauth_states IS
  'OAuth state + PKCE (Fase 3 item 19). One single-use row per authorization request: state_hash (SHA-256 of the state value), PKCE code_verifier/code_challenge (S256), scope (console or project:<ref>), 10-minute TTL. The callback consumes the row (used_at) and sends the stored verifier in the code exchange.';
