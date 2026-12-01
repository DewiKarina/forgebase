-- ForgeBase migration 009 — Platform observability + management
-- (Supabase parity priority 7, part A: 6.10 usage, 6.15 advisors,
-- 6.8 log drains, 6.13 Management API, 6.1/1.16 backups + restore)
-- Run:  npm run migrate   (or: psql "$DATABASE_URL" -f migrations/009_platform.sql)
-- Idempotent: only CREATE ... IF NOT EXISTS / DO blocks guarded by to_regclass.
--
-- 6.10 forge.usage_daily: one row per project per day per route group.
--     Incremented by a Fastify onResponse hook (see platformExtras.ts);
--     no per-request row, no unbounded growth (one row per group per day).
-- 6.13 forge.management_tokens: personal access tokens for console users, for
--     the Management API. Only the SHA-256 hash is stored; the token
--     itself is shown once at creation and never again. Revocation sets
--     revoked_at (the row is kept for audit).
-- 6.8 forge.log_drains: per-project HTTP endpoints that receive audit
--     log entries as JSON batches. The optional secret header value is
--     stored server-side and never returned by any API (same policy as
--     webhook secrets). forge.log_drain_deliveries records each attempt.
-- 6.1 forge.backups: registry for per-project backups stored under
--     backups/<ref>/<id>/ (pg_dump of the project schema + registry SQL
--     + storage tar). The files live on disk; this table is the index.

-- 6.10 Daily request counters
CREATE TABLE IF NOT EXISTS forge.usage_daily (
  project_ref text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  day         date NOT NULL,
  route_group text NOT NULL,
  requests    bigint NOT NULL DEFAULT 0 CHECK (requests >= 0),
  PRIMARY KEY (project_ref, day, route_group)
);
CREATE INDEX IF NOT EXISTS idx_usage_daily_day
  ON forge.usage_daily(day DESC);

-- 6.13 Management API personal access tokens
CREATE TABLE IF NOT EXISTS forge.management_tokens (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  console_user_id uuid NOT NULL REFERENCES forge.console_users(id) ON DELETE CASCADE,
  name         text NOT NULL,
  token_hash   text NOT NULL UNIQUE,
  token_prefix text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
-- (index idx_management_tokens_console_user is created by migration 013,
-- after the console-user rename, so upgrades do not fail on the
-- not-yet-renamed column)

-- 6.8 Log drains
CREATE TABLE IF NOT EXISTS forge.log_drains (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref        text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  url                text NOT NULL,
  secret_header_name text,
  secret_header_value text,
  active             boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_log_drains_project
  ON forge.log_drains(project_ref, created_at DESC);

CREATE TABLE IF NOT EXISTS forge.log_drain_deliveries (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  drain_id    uuid NOT NULL REFERENCES forge.log_drains(id) ON DELETE CASCADE,
  audit_log_id uuid REFERENCES forge.audit_log(id) ON DELETE SET NULL,
  event       text NOT NULL DEFAULT 'audit',
  http_status integer,
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_log_drain_deliveries_drain
  ON forge.log_drain_deliveries(drain_id, created_at DESC);

-- 6.1 Per-project backup registry
CREATE TABLE IF NOT EXISTS forge.backups (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref  text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  size_bytes   bigint NOT NULL DEFAULT 0,
  db_bytes     bigint NOT NULL DEFAULT 0,
  storage_bytes bigint NOT NULL DEFAULT 0,
  file_count   integer NOT NULL DEFAULT 0,
  table_count  integer NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_backups_project
  ON forge.backups(project_ref, created_at DESC);
