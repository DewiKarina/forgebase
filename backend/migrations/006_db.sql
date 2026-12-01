-- ForgeBase migration 006 — Database completeness (Supabase parity priority 3)
-- Run:  npm run migrate   (or: psql "$DATABASE_URL" -f migrations/006_db.sql)
-- Idempotent: only CREATE ... IF NOT EXISTS / CREATE EXTENSION IF NOT EXISTS.

-- 1.5 Database webhooks: POST a JSON payload to a configured URL on
-- INSERT/UPDATE/DELETE, with an HMAC-SHA256 signature and a delivery log.
CREATE TABLE IF NOT EXISTS forge.webhooks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  table_name  text NOT NULL,
  events      text[] NOT NULL DEFAULT ARRAY['insert', 'update', 'delete'],
  url         text NOT NULL,
  secret      text NOT NULL,
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (events <@ ARRAY['insert', 'update', 'delete'])
);
CREATE INDEX IF NOT EXISTS idx_webhooks_project
  ON forge.webhooks(project_ref, table_name, active);

CREATE TABLE IF NOT EXISTS forge.webhook_deliveries (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  webhook_id  uuid NOT NULL REFERENCES forge.webhooks(id) ON DELETE CASCADE,
  event       text NOT NULL,
  http_status integer,
  attempts    integer NOT NULL DEFAULT 1,
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_webhook
  ON forge.webhook_deliveries(webhook_id, created_at DESC);

-- 1.9 Saved SQL queries (per console user, optionally scoped to a project).
CREATE TABLE IF NOT EXISTS forge.saved_queries (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES forge.console_users(id) ON DELETE CASCADE,
  project_ref    text REFERENCES forge.projects(ref) ON DELETE CASCADE,
  name           text NOT NULL,
  sql            text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
-- (index idx_saved_queries_console_user is created by migration 013,
-- after the console-user rename, so upgrades do not fail on the
-- not-yet-renamed column)

-- 1.17 Column privileges: per-column read/write grants per role.
-- No row = full access (the open default). A row with can_read=false
-- strips the column from SELECT results for that role; can_write=false
-- rejects inserts/updates that include the column (400 naming it).
CREATE TABLE IF NOT EXISTS forge.column_privileges (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  table_name  text NOT NULL,
  column_name text NOT NULL,
  role        text NOT NULL CHECK (role IN ('anon', 'authenticated')),
  can_read    boolean NOT NULL DEFAULT true,
  can_write   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_ref, table_name, column_name, role)
);
CREATE INDEX IF NOT EXISTS idx_column_privileges_lookup
  ON forge.column_privileges(project_ref, table_name, role);

-- 1.6 Vault (SQL-side): encrypted values via pgcrypto. Server secrets
-- in forge.project_secrets are unchanged — this is the SQL-side Vault:
-- vault.encrypt(text, key) / vault.decrypt(bytea, key) usable from the
-- SQL editor and from RPC functions. pgcrypto is a trusted extension in
-- Postgres 16, so CREATE EXTENSION works as the database owner.
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE SCHEMA IF NOT EXISTS vault;
CREATE OR REPLACE FUNCTION vault.encrypt(plaintext text, key text)
RETURNS bytea LANGUAGE sql IMMUTABLE AS $$
  SELECT pgp_sym_encrypt(plaintext, key);
$$;
CREATE OR REPLACE FUNCTION vault.decrypt(ciphertext bytea, key text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT pgp_sym_decrypt(ciphertext, key);
$$;
COMMENT ON FUNCTION vault.encrypt(text, text) IS
  'Encrypt a value with a passphrase (pgp_sym_encrypt). Returns bytea; decrypt with vault.decrypt.';
COMMENT ON FUNCTION vault.decrypt(bytea, text) IS
  'Decrypt a value produced by vault.encrypt with the same passphrase.';
