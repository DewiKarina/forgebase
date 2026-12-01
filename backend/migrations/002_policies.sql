-- ForgeBase migration 002 — row-level security policies (basic)
-- Run after 001_init.sql. Idempotent: CREATE ... IF NOT EXISTS.
-- A policy controls one (project, table, role, operation):
--   role: 'anon' (anon key) or 'authenticated' (end-user JWT)
--   operation: select | insert | update | delete
--   allowed: false = deny, true = allow (optionally only rows whose
--   filter_column equals filter_value)
-- No policies for a (table, role, operation) = open (the v0.1 behaviour).
-- Console JWT and the project API key always bypass policies.

CREATE TABLE IF NOT EXISTS forge.table_policies (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref   text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  table_name    text NOT NULL,
  role          text NOT NULL CHECK (role IN ('anon', 'authenticated')),
  operation     text NOT NULL CHECK (operation IN ('select', 'insert', 'update', 'delete')),
  allowed       boolean NOT NULL DEFAULT true,
  filter_column text,
  filter_value  text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_ref, table_name, role, operation)
);
CREATE INDEX IF NOT EXISTS idx_table_policies_lookup
  ON forge.table_policies (project_ref, table_name, role, operation);
