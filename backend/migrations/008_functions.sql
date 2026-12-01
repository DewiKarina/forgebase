-- ForgeBase migration 008 — Edge Functions completeness (Supabase parity priority 6)
-- Run:  npm run migrate   (or: psql "$DATABASE_URL" -f migrations/008_functions.sql)
-- Idempotent: only CREATE ... IF NOT EXISTS / DO blocks guarded by to_regclass.
--
-- 5.4 Function logs: one row per console line (log/error/warn/info/debug)
--     plus one error row when an invocation throws. Written for manual,
--     cron and hook-triggered invocations alike. Log lines are scrubbed
--     of project secret values before storage (see functions.ts).
-- 5.3 Scheduled functions (cron): one schedule row per function
--     (project_ref, slug), evaluated by a server-side ticker every 30 s.
--     Every cron run also writes a row in forge.function_runs so the
--     dashboard can show real last-run status.
-- 5.7 Function versioning: every deploy appends a row; rollback deploys
--     the old code as a NEW version — history is never mutated.

-- 5.4 Function logs
CREATE TABLE IF NOT EXISTS forge.function_logs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref   text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  slug          text NOT NULL,
  invocation_id uuid NOT NULL,
  trigger       text NOT NULL DEFAULT 'manual' CHECK (trigger IN ('manual', 'cron', 'hook')),
  level         text NOT NULL CHECK (level IN ('log', 'error', 'warn', 'info', 'debug')),
  message       text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_function_logs_lookup
  ON forge.function_logs(project_ref, slug, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_function_logs_invocation
  ON forge.function_logs(invocation_id);
-- Monotonic per-row sequence so lines written in the same millisecond
-- still come back in the order they were logged (newest first).
ALTER TABLE forge.function_logs ADD COLUMN IF NOT EXISTS seq bigserial;
CREATE INDEX IF NOT EXISTS idx_function_logs_seq
  ON forge.function_logs(project_ref, slug, seq DESC);

-- 5.3 Cron run records (one row per cron invocation)
CREATE TABLE IF NOT EXISTS forge.function_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref   text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  slug          text NOT NULL,
  invocation_id uuid NOT NULL,
  trigger       text NOT NULL DEFAULT 'cron' CHECK (trigger IN ('manual', 'cron', 'hook')),
  status        text NOT NULL CHECK (status IN ('success', 'error')),
  error         text,
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_function_runs_lookup
  ON forge.function_runs(project_ref, slug, started_at DESC);

-- 5.3 Cron schedules (one per function; survives server restart)
CREATE TABLE IF NOT EXISTS forge.function_schedules (
  project_ref  text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  slug         text NOT NULL,
  cron         text NOT NULL,
  active       boolean NOT NULL DEFAULT true,
  last_run_at  timestamptz,
  last_status  text CHECK (last_status IN ('success', 'error')),
  last_error   text,
  next_run_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_ref, slug)
);

-- 5.7 Function versions (append-only; rollback inserts a new version)
CREATE TABLE IF NOT EXISTS forge.function_versions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  slug        text NOT NULL,
  version     integer NOT NULL CHECK (version >= 1),
  code        text NOT NULL,
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_ref, slug, version)
);
CREATE INDEX IF NOT EXISTS idx_function_versions_lookup
  ON forge.function_versions(project_ref, slug, version DESC);
