-- ForgeBase migration 017 — RPC authorization (per-function allow-list)
--
-- Audit gap (Fase 1 item 5): RPC calls ran as the caller with no
-- authorization — any anon key that knew a function name could call any
-- function. This table stores the allow-list; the backend enforces it in
-- POST /api/v1/:ref/rpc/:name.
--
-- Semantics (enforced by backend/src/routes/dbExtras.ts):
--   * No rows for (project_ref, function_name) = legacy OPEN default:
--     any role may call. Pre-existing functions keep working.
--   * One or more rows = only the listed roles may call; other roles
--     get 403. The service role (project API key / console JWT) always
--     bypasses the list, like it bypasses row-level policies.
--   * Roles: 'anon' | 'authenticated' | 'service'.
--   * Deleting a function deletes its rows (console route does this;
--     the FK to forge.projects also cascades on project delete).
--   * SECURITY DEFINER itself is a property of the Postgres function
--     (pg_proc.prosecdef), set by the RPC create route — no column here.
--
-- Idempotent: CREATE TABLE / INDEX ... IF NOT EXISTS; safe to re-run
-- (migrate.ts re-runs ALL files on every deploy).

CREATE TABLE IF NOT EXISTS forge.rpc_authorizations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref   text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  function_name text NOT NULL,
  role          text NOT NULL CHECK (role IN ('anon', 'authenticated', 'service')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_ref, function_name, role)
);
CREATE INDEX IF NOT EXISTS idx_rpc_authorizations_lookup
  ON forge.rpc_authorizations(project_ref, function_name);
