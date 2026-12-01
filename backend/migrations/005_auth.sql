-- ForgeBase migration 005 — Auth completeness (Supabase parity priority 2)
-- Run:  npm run migrate   (or: psql "$DATABASE_URL" -f migrations/005_auth.sql)
-- Idempotent: only CREATE ... IF NOT EXISTS / ADD COLUMN IF NOT EXISTS.

-- 2.11 User management: ban flag, free-form metadata, last sign-in.
ALTER TABLE forge.users ADD COLUMN IF NOT EXISTS banned boolean NOT NULL DEFAULT false;
ALTER TABLE forge.users ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE forge.users ADD COLUMN IF NOT EXISTS last_sign_in_at timestamptz;
-- 2.7 MFA TOTP (end-users): base32 secret + enabled flag.
ALTER TABLE forge.users ADD COLUMN IF NOT EXISTS mfa_secret text;
ALTER TABLE forge.users ADD COLUMN IF NOT EXISTS mfa_enabled boolean NOT NULL DEFAULT false;

-- 2.2 / 2.3 Single-use auth tokens (password reset + magic link).
-- Only the SHA-256 hash is stored; the raw token is emailed once and
-- never logged or returned by the API.
CREATE TABLE IF NOT EXISTS forge.auth_tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES forge.users(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('reset', 'magic')),
  token_hash  text NOT NULL,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_hash ON forge.auth_tokens(token_hash);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_user ON forge.auth_tokens(user_id);

-- 2.2 / 2.3 / 2.13 Email outbox (dev mode): when no SMTP server is
-- configured, outgoing mail is queued here instead of failing, so
-- password recovery and magic links still work in development. The
-- a console user can list it via GET /api/v1/:ref/outbox.
CREATE TABLE IF NOT EXISTS forge.outbox (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  to_email    text NOT NULL,
  subject     text NOT NULL,
  body        text NOT NULL,
  kind        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_outbox_project ON forge.outbox(project_ref, created_at DESC);

-- 2.13 Email templates (per project, per kind). {{link}} and {{email}}
-- placeholders are substituted when the mail is sent. No row = built-in
-- default template.
CREATE TABLE IF NOT EXISTS forge.email_templates (
  project_ref text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('confirm', 'reset', 'magic')),
  subject     text NOT NULL,
  body        text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_ref, kind)
);

-- 2.9 Auth hooks: call a project edge function on an auth event.
CREATE TABLE IF NOT EXISTS forge.auth_hooks (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref   text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  event         text NOT NULL CHECK (event IN ('signup', 'login', 'password_reset')),
  function_slug text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_ref, event, function_slug)
);

-- 2.9 Delivery log for auth hooks.
CREATE TABLE IF NOT EXISTS forge.auth_hook_deliveries (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref   text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  event         text NOT NULL,
  function_slug text NOT NULL,
  status        text NOT NULL CHECK (status IN ('ok', 'error')),
  http_status   integer,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_hook_deliveries_project
  ON forge.auth_hook_deliveries(project_ref, created_at DESC);

-- 2.12 User sessions: one row per issued end-user JWT (7 day expiry).
-- The JWT carries the session id as the `sid` claim; a revoked or
-- missing session makes the token invalid.
CREATE TABLE IF NOT EXISTS forge.user_sessions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES forge.users(id) ON DELETE CASCADE,
  token_hash  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,
  user_agent  text,
  ip          text
);
CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON forge.user_sessions(user_id, created_at DESC);
