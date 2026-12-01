-- ForgeBase MVP migration 001 — meta schema + helpers
-- Run:  psql "$DATABASE_URL" -f migrations/001_init.sql
-- (or: psql -U forgebase -d forgebase -f migrations/001_init.sql)

CREATE SCHEMA IF NOT EXISTS forge;

-- Console accounts (console users — there is no privileged role)
CREATE TABLE IF NOT EXISTS forge.console_users (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email        text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Console refresh tokens (stored hashed, 7 day lifetime)
CREATE TABLE IF NOT EXISTS forge.refresh_tokens (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  console_user_id uuid NOT NULL REFERENCES forge.console_users(id) ON DELETE CASCADE,
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- (index idx_refresh_tokens_console_user is created by migration 013,
-- after the console-user rename, so upgrades do not fail on the
-- not-yet-renamed column)

-- Projects. Each project owns one Postgres schema p_<ref>.
CREATE TABLE IF NOT EXISTS forge.projects (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref            text NOT NULL UNIQUE,
  name           text NOT NULL,
  api_key        text NOT NULL UNIQUE,
  anon_key       text NOT NULL UNIQUE,
  jwt_secret     text NOT NULL,
  owner_id uuid NOT NULL REFERENCES forge.console_users(id) ON DELETE CASCADE,
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- Registry of per-project tables (source of truth for the table manager)
CREATE TABLE IF NOT EXISTS forge.project_tables (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  table_name  text NOT NULL,
  columns     jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_ref, table_name)
);

-- Per-project end users (auth)
CREATE TABLE IF NOT EXISTS forge.users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref   text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  email         text NOT NULL,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_ref, email)
);

-- Storage buckets
CREATE TABLE IF NOT EXISTS forge.buckets (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  name        text NOT NULL,
  public      boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_ref, name)
);

-- Storage file metadata (bytes live on disk under data/storage/<project>/<bucket>/)
CREATE TABLE IF NOT EXISTS forge.files (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  bucket      text NOT NULL,
  path        text NOT NULL,
  size        bigint NOT NULL DEFAULT 0,
  mime        text NOT NULL DEFAULT 'application/octet-stream',
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_ref, bucket, path)
);

-- Edge functions (JS source stored in Postgres, run in Node vm)
CREATE TABLE IF NOT EXISTS forge.functions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  slug        text NOT NULL,
  code        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_ref, slug)
);

-- Helper: create the per-project schema p_<ref>.
-- `ref` must already be validated by the app (^[a-z0-9_]+$); %I quoting
-- makes this safe even so.
CREATE OR REPLACE FUNCTION forge.create_project_schema(p_ref text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('CREATE SCHEMA IF NOT EXISTS %I', 'p_' || p_ref);
END;
$$;

-- Helper: drop a per-project schema (used by project delete).
CREATE OR REPLACE FUNCTION forge.drop_project_schema(p_ref text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('DROP SCHEMA IF EXISTS %I CASCADE', 'p_' || p_ref);
END;
$$;

-- Realtime: trigger function fired on INSERT/UPDATE/DELETE of any
-- per-project table. Payload goes to channel `forge_changes` as JSON:
-- {project, table, event, row, old_row}
CREATE OR REPLACE FUNCTION forge.notify_change()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  payload jsonb;
  payload_text text;
BEGIN
  payload := jsonb_build_object(
    'project', TG_TABLE_SCHEMA,   -- schema name is p_<ref>; app strips the p_ prefix
    'table',   TG_TABLE_NAME,
    'event',   TG_OP,
    'row',     CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END,
    'old_row', CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END
  );
  payload_text := payload::text;
  -- pg_notify payloads are capped at 8000 bytes. A row with a long text /
  -- jsonb value would otherwise make every write fail with a 500. Send a
  -- compact event (row id only) instead — subscribers still learn that a
  -- change happened and can fetch the row themselves.
  IF octet_length(payload_text) > 7000 THEN
    payload_text := jsonb_build_object(
      'project', TG_TABLE_SCHEMA,
      'table',   TG_TABLE_NAME,
      'event',   TG_OP,
      'row',     CASE WHEN TG_OP = 'DELETE' THEN NULL
                      ELSE jsonb_build_object('id', to_jsonb(NEW) ->> 'id') END,
      'old_row', CASE WHEN TG_OP = 'INSERT' THEN NULL
                      ELSE jsonb_build_object('id', to_jsonb(OLD) ->> 'id') END,
      'truncated', true
    )::text;
  END IF;
  PERFORM pg_notify('forge_changes', payload_text);
  RETURN COALESCE(NEW, OLD);
END;
$$;
