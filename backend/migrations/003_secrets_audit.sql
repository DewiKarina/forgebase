-- ForgeBase migration 003 — server secrets + audit log
-- Run after 002_policies.sql. Idempotent: CREATE ... IF NOT EXISTS.
--
-- forge.project_secrets holds per-project server secrets (e.g. per-site
-- credentials for a CMS). Values are NEVER returned over HTTP — only key
-- names are listed; the backend and edge functions read values server-side.
-- table_name is optional: a secret scoped to one table is removed when
-- that table is dropped.
-- forge.audit_log records console writes (table/policy/key/secret/user/SQL
-- actions). End-user reads are never audited.

CREATE TABLE IF NOT EXISTS forge.project_secrets (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  key         text NOT NULL,
  value       text NOT NULL,
  table_name  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_ref, key)
);
CREATE INDEX IF NOT EXISTS idx_project_secrets_lookup
  ON forge.project_secrets (project_ref, table_name);

CREATE TABLE IF NOT EXISTS forge.audit_log (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  console_email text NOT NULL,
  action      text NOT NULL,
  project_ref text,
  details     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_audit_log_created
  ON forge.audit_log (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_log_project
  ON forge.audit_log (project_ref, created_at DESC);
