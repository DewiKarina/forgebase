-- ForgeBase migration 014 — Edge Functions: per-function auth + methods
-- Run:  npm run migrate   (or: psql "$DATABASE_URL" -f migrations/014_functions_auth.sql)
-- Idempotent: only ADD COLUMN IF NOT EXISTS / guarded DO blocks.
--
-- Fase 1 item 1 (no admin in scope — the console has no privileged role):
--  * auth_role — which caller role may invoke this function, enforced in
--    the invoke route BEFORE the vm runs (see routes/functions.ts):
--      'anon'          — any caller with the anon key, an end-user JWT,
--                        or the service key (default; previous behaviour)
--      'authenticated' — a signed-in end user (JWT) or the service key;
--                        the anon key is rejected with 403
--      'service'       — only the project service key (or a console JWT
--                        of a project member); anon key and end-user JWT
--                        are rejected with 403
--    Server-side callers (cron ticker, auth hooks, MCP invoke) always
--    use the service key, so they are unaffected by this setting.
--  * methods — which HTTP methods the function answers on its invoke
--    route (default ['POST']; previous behaviour). Any other method
--    gets 405 with an Allow header. The invoked code sees the method
--    in ctx.method (and the query string in ctx.query).
--  * A function may return a response envelope
--      { status?: number, headers?: Record<string,string>, body?: unknown }
--    to control the HTTP status / headers of the invoke response
--    (default 200, no extra headers). A plain return value is sent
--    as before. See normalizeFunctionResult in routes/functions.ts.

ALTER TABLE forge.functions
  ADD COLUMN IF NOT EXISTS auth_role text NOT NULL DEFAULT 'anon'
    CHECK (auth_role IN ('anon', 'authenticated', 'service'));

ALTER TABLE forge.functions
  ADD COLUMN IF NOT EXISTS methods text[] NOT NULL DEFAULT ARRAY['POST']::text[]
    CHECK (
      cardinality(methods) > 0
      AND methods <@ ARRAY['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS']::text[]
    );

COMMENT ON COLUMN forge.functions.auth_role IS
  'Minimum caller role allowed to invoke this function (anon < authenticated < service). Enforced in the invoke route before execution.';
COMMENT ON COLUMN forge.functions.methods IS
  'HTTP methods this function answers on its invoke route. Other methods get 405.';
