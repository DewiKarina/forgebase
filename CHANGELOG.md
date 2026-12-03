# Changelog

All notable changes to ForgeBase are documented here. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added
- Portable full-project export / import (Tim ForgeBase Base Server, item 3): `GET /api/v1/:ref/export` returns one JSON document (`forgebase-project-export` v1) with schema (tables + columns + standalone indexes + triggers + RPC functions), ALL rows (id + created_at preserved), row-level policies, column privileges, webhooks, edge functions (+ cron schedules), buckets + storage policies, project settings, secret names only, and the storage manifest + file contents (base64 + sha256, via the active disk/S3 driver). `POST /api/v1/:ref/import` (JSON body or multipart file `backup`) restores it into an EMPTY project — including a different ref, so an export survives deleting the source project (unlike the old server-side backups, whose registry row is cascade-deleted with the project and whose restore only works for the same ref). Import rewrites the schema name, validates stored SQL definitions before executing them, runs the DB restore in one transaction (storage files first, so a failed import can be retried), and reports warnings for what is never restored: secret values, `google_client_secret`, and edge-function `secret_keys` (cleared). CLI: `forgebase backup export|import [--create <name>]`. Docs: `backend/BACKUP.md`. Verified by `backend/test-backup-export.sh` (87 checks: export → delete source → restore to a new project → field-by-field comparison identical, incl. rows, indexes, triggers, RPC, policies, settings, and byte-identical storage file; negative cases 409/400/404; CLI export/import; old pg_dump backup regression) and regressions: `test-p2-rest.sh` 66/66 + realtime WS suite ALL PASS, `test-p2-storage.sh` 57/57, CLI suite ALL PASS.
- Realtime ban-check closed for WebSocket auth (Tim ForgeBase Base Server, item 1): `verifyProjectToken()` in `backend/src/realtime.ts` now rejects banned console accounts (401 "account is disabled", same DB check as `requireConsoleUserLive`, because WS bypasses the Fastify hooks) and banned end-user sessions via `assertSessionLive()` — previously a banned account could keep subscribing/joining with a live JWT (console: 15 min, end-user: 7 days). Both `catch` blocks now re-throw `ApiError` so the 401 message stays correct instead of degrading to "invalid token for this project". Verified by `backend/test-p4-console-ban.sh` (60 checks, incl. new `backend/test-p4-ws-ban.mjs` WS client: banned console/end-user WS subscribe+join rejected 401, control account still works) and `test-p3-realtime.sh` + `test-p2-console.sh` (47/47).
- Rate-limit 60 s window rollover proven end-to-end (Tim ForgeBase Base Server, item 2): new `backend/test-p4-ratelimit-rollover.sh` (21 checks) waits for the window to turn over and proves the Postgres counter resets (5x 200, 6th 429, still 429 just before expiry, 200 with a fresh counter after rollover, then 429 again in window 2). No code change needed.
- Railway auto-deploy investigation + manual deploy procedure (Tim ForgeBase Base Server, item 4): `docs/railway-autodeploy.md` documents that the cause is NOT in the repo and NOT a plan limit — `railway.json` has no auto-deploy field, the repo has no workflows — but in the Railway GitHub-integration layer (most likely the GitHub connection/App access revoked during the 21 Oct 2026 Railway incident; reinstalling the App does not restore a deleted service trigger). Owner-only fix checklist in the doc (~10 min in dashboard + GitHub). `docs/deploy-manual.md` is the shortest manual deploy procedure. No code change.
- Production readiness verified without activating (Tim ForgeBase Base Server, item 5): `docs/production-readiness.md` lists the exact env vars + Zoho SMTP settings (`smtp.zoho.com`, 587 + TLS or 465 + SSL) + a 7-step activation sequence, so activation later is one step. Verified by `backend/test-p3-oauth-smtp.sh` (93/93: production without SMTP -> 503, no token/outbox) and new `backend/test-prodready-smtp.sh` (41 checks: mock SMTP delivers confirm/reset/magic-link end-to-end, SMTP dying mid-flight -> 503 fail-closed, no outbox fallback). `NODE_ENV`/SMTP live untouched, no credentials requested.
- Migration failure now fails fast with a clear log (Tim ForgeBase Base Server, item 6): `scripts/railway-start.sh` no longer swallows a failed migration ("WARNING ... continuing to start" removed — the script exits non-zero so Railway marks the deploy failed and the old deployment stays alive), and `backend/src/migrate.ts` names the failing file + Postgres code + operator action, with a FATAL banner; only transient connection errors are retried (5 attempts, 2 s apart, env-tunable), deterministic SQL errors are never retried. Verified by `backend/test-migration-failure.sh` (26 checks: happy path, broken migration, checksum mismatch, dead DB, fail-fast start script; old code proven via `git stash` to exit 0 and still start the server).
- Per-project rate limit now shared across replicas (Fase 4 item 1, migration `026_project_rate_limits.sql`): the per-project bucket lives in Postgres (`forge.project_rate_limits`, one row per project: `window_start_ms` + `count`) and is incremented with a single atomic `INSERT ... ON CONFLICT DO UPDATE`, so two server processes/replicas sharing the same DB share one counter — no Redis, no new paid service. Limit and window are unchanged (fixed 60 s window starting at the first request; limit from project setting `rate_limit_per_minute` or the instance default). If the DB store fails on a request, the hook falls back to the old in-memory bucket (best effort) and logs the error — the server never dies because of the rate-limit store. Verified by `backend/test-p4-ratelimit.sh` (21 checks: two instances share one counter — 5× 200 on A then 429 on B with `X-RateLimit-Remaining: 0`, fallback to in-memory when the table is dropped, counter rebuilt after restore) and `backend/test-p2-limits.sh` (39/39, no regression).
- Banned console accounts are now rejected immediately on platform routes (Fase 4 item 4): `requireConsoleUserLive()` in `auth.ts` verifies the console JWT and then checks `banned` in `forge.console_users` on every request (401 "account is disabled"), the same check `requireConsoleProject` already did for project routes. All `requireConsoleUser()` call sites in `platformB.ts` (incl. project transfer, organizations, MCP auth) and `platformExtras.ts` (management tokens) now use it, and the `enforceConsoleAccess` preHandler hook rejects banned console JWTs on project-scoped routes too (including data-plane calls with a console JWT). `console.ts` now imports the shared helper instead of its own local copy. Verified by `backend/test-p4-console-ban.sh` (24 checks: same token 200 before the ban, 401 on transfer/organizations/management-tokens/data-plane right after the ban; a non-banned account keeps working) and `backend/test-p2-console.sh` (47/47, no regression).
- Realtime multi-instance (Fase 3 item 17, migration `023_realtime_history.sql`): instances now share broadcast + presence over a Postgres `NOTIFY` bus (`forge_realtime_bus`) instead of per-process memory, so two instances no longer split realtime — no Redis, no new paid service, no new env var. Every change/broadcast is recorded once in `forge.realtime_history` with a global `seq`; the WS protocol gains `{"type":"replay",...,"since":<seq>}` (max 100, ordered, honours the socket's subscribe filter) and the JS SDK tracks `lastSeq` per scope, replays missed messages on reconnect without duplicates (`replay` option, default true). Messages over ~6.5 KiB travel via the history fallback (bus carries only `seq`). Presence rides the bus with a 20 s heartbeat and 60 s expiry for dead instances. Verified by `backend/test-p3-realtime.sh` (91 checks: cross-instance broadcast/change exactly once, kill-one-instance delivery, SDK reconnect replay, presence, raw replay rules) and realtime Fase 2 regression 25/25. Shutdown also fixed: `SIGTERM` now closes open WS connections (`closeAllConnections`) and the bus listener before `app.close()`, so a restart no longer hangs until the platform SIGKILLs it.
- End-user data audit trail + new column types (Fase 3 item 18, migration `024_audit_trail.sql`): every end-user REST write (insert/update/delete, incl. upsert-updates with a true `before`) is recorded in `forge.data_audit_log` with actor (anon/authenticated/service/console + email), project, table, row id and before/after (payloads over 7,000 bytes stored as `{"truncated": true}`); reads are recorded once per request (row count + filter, no row contents). Console owners read it via `GET /api/v1/:ref/data-audit` (filters table/action/actor_type/actor/row_id, pagination, newest first). New column types `numeric` (optional precision/scale), `date` (`YYYY-MM-DD`) and `bigint` (serialised as string, exact above 2^53). Verified by `backend/test-p3-audit-types.sh` (58 checks) and REST Fase 2 regression 48/48. Batch writes and writing RPCs are not audited yet.
- OAuth `state` + PKCE and SMTP required in production (Fase 3 item 19, migration `025_oauth_states.sql`): Google and GitHub OAuth (console and per-project) now use a server-side single-use `state` (SHA-256 hash stored in `forge.oauth_states`, 10 min TTL, bound to one flow) and PKCE S256 (`code_verifier` never leaves the server); fake/expired/reused or cross-flow states are rejected. In production (`NODE_ENV=production`) password reset and magic-link fail with a clear 503 when SMTP is not configured — no token is created and nothing leaks to `forge.outbox`; in dev the old outbox behaviour stays and responses now say `delivery: "smtp" | "outbox-dev"`. Verified by `backend/test-p3-oauth-smtp.sh` (68 checks, mock Google/GitHub/SMTP) and auth regressions 41/41 + 25/25 + 31/31 + `test-google-oauth.sh` ALL PASS.
- Upload overwrite + size limits on every upload path (Fase 2 item 12, migration `018_storage_limits_overwrite.sql`): per-bucket `max_upload_bytes` (`POST`/`PATCH /storage/v1/:ref/buckets/:bucket`, null = inherit, 0 = explicitly unlimited) with effective limit bucket → project setting → 50 MiB default (null no longer means unlimited); enforced with 400 on the single multipart upload (file-stream cap, so chunked requests are covered and no partial file is left behind), at resumable init (`total_size`) + re-checked at completion, and on S3 PutObject (`EntityTooLarge` XML). Resumable init accepts `overwrite` (default true = Fase 1 behaviour, completion replaces the target; `false` stores under a free name `name-2.ext`, like the single upload); S3 PutObject always overwrites (real S3 semantics). The old preHandler Content-Length check was removed — it measured the multipart envelope, not the file, and wrongly rejected small files in small-limit buckets. Verified by `backend/test-p2-storage.sh` (57 checks) and `backend/test-storage-persistence.sh` (14 checks, no regression).
- Google OAuth is now the main console sign-in: `GET /auth/google/url` + `GET /auth/google/callback` verify the Google `id_token` against Google's JWKS (RS256 signature, issuer, audience, expiry) and create-or-link a plain console user by verified email; GitHub OAuth works the same way (`GET /auth/github/url` + `/auth/github/callback`). The login page shows "Continue with Google" above the email/password form. Both return an honest 501 when unconfigured — never a fake login. Verified by `backend/test-google-oauth.sh` (mock Google: valid id_token creates/links a user and returns a working JWT; bad-signature/expired id_token → 401; userinfo fallback works) and E2E step 126 (501s when unconfigured). Setup for a live instance: create a Google OAuth client and set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI=https://forge.sbmedia.my.id/auth/google/callback` in Railway (same for GitHub with `GITHUB_*`).
- Refresh-token rotation is now usable end to end: `POST /auth/refresh` returns `{token, refreshToken}` (it used to discard the new refresh token, so refresh was effectively one-shot). The dashboard stores the rotated token and auto-refreshes on 401, retrying once; the CLI already stored it when present. E2E step 124: fresh login → refresh returns a different refresh token → second refresh works → old token 401 → new access token works.
- List pagination past 1000 rows verified and documented: the REST list endpoint already supports `limit` (≤1000) + `offset`, and the dashboard pages with it. E2E step 125 inserts 1050 rows via batch and reads pages 1000 + 50 + tail 10. (The CMS panel showing 1000 of 1385 comments was the panel fetching one page without paging — not a ForgeBase bug.)

- Public signup + account roles (migration `012_account_roles.sql`): `POST /auth/signup` (password 12+ characters) creates a console user account — anyone can sign up and use the dashboard, like Supabase. Every account is a plain console user (no privileged role — the global owner role was removed in this release, see below). Each user only sees and manages their own projects (plus org projects they belong to). Ownership is enforced server-side on every project route (`requireConsoleProject` in `auth.ts`, plus the `enforceProjectGuards` preHandler hook and `requireProjectAccess`): non-members get 404, org viewers get 403 on writes. The old privileged-signup alias that minted a privileged account for anyone who called it was removed in this release. The SQL editor requires a `projectRef` from regular users and never lets them touch the `forge` schema; the audit log is scoped to the caller's accessible projects. Extensions/roles stay available to any console account (they are instance-level, allowlisted, and cannot expose another account's project data).
  migration `011_studio.sql`, E2E steps 116–120): Table Editor spreadsheet
  view (8.2 — server-side text search `?search=` across all columns (new
  row-list param, ILIKE on the text cast, `%`/`_` escaped), per-column
  filters and header sort via the real row-list endpoint, inline row edit
  via PATCH `?id=eq.<id>` with error display, pagination; dashboard
  `TablesTab.tsx`), API Docs live try-it-out (8.4 — pick an endpoint, fill
  params, send with the real project API key or console JWT, see the real
  HTTP status + body; dashboard `ApiDocsTab.tsx`), Logs viewer (8.5 —
  `GET /api/v1/:ref/logs?type=function|audit` over the real stored
  `forge.function_logs` / `forge.audit_log`, filters by function/level/
  trigger and action/console-user, newest first, paginated; dashboard Logs page),
  per-project settings (8.7 — `GET/PUT /api/v1/:ref/settings` on
  `forge.projects.settings`: `allow_signup` enforced in signup (403 when
  off), `password_min_length` enforced instead of the hardcoded 8,
  `max_upload_bytes` enforced on single-file upload via a preHandler hook
  (400 before any bytes are stored; chunked requests without a
  `Content-Length` header and resumable uploads are not pre-checked),
  `default_bucket_public` applied to buckets created without an explicit
  `public` flag; dashboard Project Settings Auth + Storage sections —
  API settings (keys + rotate, IP allowlist) were already on that page),
  Auth pages (8.9 — verified on disk: Users (list/ban/unban/delete,
  password + metadata management), Policies (per-table RLS in the Table
  Editor), and Email Templates (confirm/reset/magic editor) were all
  already wired to real endpoints; the parity row's "Templates missing"
  note was stale, corrected, nothing rebuilt), and a Python client (7.2
  — `clients/forgebase-py/`, Python 3 stdlib only, no pip dependencies:
  `create_client(url, ref, api_key)` with auth, query builder, storage,
  functions, console client, every method returning `(data, error)`;
  realtime is honestly out of scope — the stdlib has no WebSocket client
  — and is documented as such, not faked; `test-client.py` ALL PASS
  against the live backend).

- Platform access + orgs (Supabase parity priority 7 part B,
  migration `010_platform_b.sql`, E2E steps 110–115): organizations
  (6.12 — `forge.organizations` + `forge.org_members`, projects link
  via `forge.projects.org_id`; create/list/get/delete orgs, transfer a
  project in/out — project owner only, moving in requires an owner or admin member
  of the target org; dashboard Organizations page),
  team management (6.11 — roles owner/admin/viewer on org membership;
  viewer is read-only, any write is 403; non-members get 404;
  enforced in `auth.ts` (`getConsoleProjectAccess` +
  `requireProjectAccess`) and by a Fastify `preHandler` hook for the
  console routes that only call the synchronous `requireConsoleUser()` —
  members must be existing console users, looked up by email, no invites to
  nonexistent users; dashboard member list with role selector),
  network restrictions (6.3 — per-project IP/CIDR allowlist in
  `forge.project_ip_allowlist`, empty = no restriction, enforced by
  the hook on project API + dashboard API routes with a clear 403;
  the allowlist endpoints themselves are exempt so a bad entry can
  always be removed; `req.ip` with `trustProxy: true`, documented
  incl. `X-Forwarded-For` handling; dashboard Project Settings
  section), custom domains (6.2 — `DOMAIN` env reported by
  `GET /health` and `GET /api/v1/instance` and used for public URLs;
  Caddyfile reads the same variable with automatic HTTPS, nginx.conf
  has the matching TLS + redirect config, step-by-step docs in
  `deploy/README.md`; real DNS/TLS is the buyer's live-server step
  and is not claimed as proven), SSL enforcement (6.4 —
  `FORCE_HTTPS=true` redirects plain HTTP to HTTPS with
  `X-Forwarded-Proto` respected and sends HSTS; default off),
  and an MCP server (6.9 — `POST /mcp`, hand-rolled JSON-RPC 2.0 over
  Streamable HTTP, protocol 2024-11-05: `initialize`, `tools/list`,
  `tools/call`, `ping`; tools `list_projects`, `create_project`,
  `list_tables`, `run_sql`, `invoke_function`, `list_users` each run
  the real backend operation; auth by console JWT or Management API
  token; per-project IP allowlists enforced; no SSE streaming
  notifications — documented, `GET /mcp` is 405; dashboard Settings
  page documents the endpoint + client config). Honest limits:
  `GET /projects/:ref` still requires ownership — org members use
  `GET /api/v1/org-projects/:ref` (the dashboard falls back to it);
  6.5 branching, 6.6 Terraform and 6.7 read replicas stay CLOUD-ONLY
  (see SPEC.md "Not included").

- Platform observability + management (Supabase parity priority 7 part A,
  migration `009_platform.sql`): usage / metrics dashboard (6.10 —
  `GET /api/v1/:ref/usage` with real counts: per-table row counts from
  `SELECT count(*)`, storage files + bytes on disk, function invocations
  from `forge.function_runs`, end-user counts, audit writes, plus a daily
  request counter in `forge.usage_daily` — one row per project per day
  per route group, incremented by a Fastify `onResponse` hook; dashboard
  Usage page + Overview summary card), advisors (6.15 —
  `GET /api/v1/:ref/advisors`, checks computed live: table with zero RLS
  policies → warning naming the table, table with no index besides the
  primary key → info, public bucket containing files → warning, API key
  not rotated in over 90 days → info; dashboard Advisors page), log
  drains (6.8 — per-project HTTP endpoints receive audit-log entries as
  JSON batches, fire-and-forget with a delivery log, optional secret
  header stored server-side and never returned; drain URLs are
  console-user-configured and may point at a private target by design, same
  policy as webhooks; dashboard Project Settings page with test-send),
  Management API (6.13 — personal access tokens `fbm_…` for console users in
  `forge.management_tokens`, only the SHA-256 hash stored, shown once at
  creation, revocable; the token alone authenticates
  `/api/v1/management/projects` list/create/delete + project keys — no
  session JWT is accepted there; dashboard Settings page to
  create/revoke tokens), and per-project backup + restore (6.1 / 1.16 —
  `POST /api/v1/:ref/backups` dumps only that project's schema
  (`pg_dump -n p_<ref>`) plus a generated `registry.sql` with the
  project's forge rows plus a tar of its storage files, under
  `backups/<ref>/<id>/`; list/download/restore/delete endpoints and a
  dashboard Backups page; `scripts/backup.sh` stays the full-instance
  disaster-recovery path). Honest cuts: no scheduled daily backups and
  no point-in-time recovery (real PITR needs WAL archiving, a manual
  server setup — documented in SPEC.md, not claimed); 6.2 custom
  domains, 6.3 IP allowlist, 6.4 SSL enforcement, 6.9 MCP server, 6.11
  teams and 6.12 orgs were part B and are built in the entry above;
  6.5 branching,
  6.6 Terraform and 6.7 read replicas are CLOUD-ONLY and are now
  documented as such in SPEC.md "Not included". E2E steps 105–109 cover
  the above (usage counts move after real actions; advisor flags a
  policy-less table and clears after a policy is added; drain receiver
  gets a real audit payload; management token creates/lists/deletes a
  project and a revoked token gets 401; backup → delete → restore
  round-trip restores the row, table and file).

- Edge Functions completeness (Supabase parity priority 6, migration
  `008_functions.sql`, `uuid` + `dayjs` added as real backend
  dependencies): function logs (5.4 — every invocation stores its
  console output in `forge.function_logs` — log/error/warn/info/debug,
  per invocation id and trigger, newest first, capped at 200 lines /
  4000 chars per line — plus a run record in `forge.function_runs`;
  secret values are scrubbed to `[redacted]` before storage; dashboard
  Functions page has a real log viewer), scheduled functions (5.3 —
  per-function 5-field cron in UTC in `forge.function_schedules`,
  evaluated by a server-side ticker every 10 s that invokes due
  functions with `ctx.trigger === 'cron'`; every cron run writes a log
  row and a run record; console-user endpoints to set/clear/list schedules
  with last run / next run / last status; dashboard schedule form),
  function versioning (5.7 — every deploy appends a row to
  `forge.function_versions`; list/get-one-version endpoints and a
  rollback that deploys the old code as a NEW version, history never
  mutated; dashboard version history with a working rollback button),
  and NPM compatibility (5.2 — `require()` inside the `vm` sandbox
  resolves only the allowlisted `uuid` and `dayjs`; anything else —
  especially Node internals `fs`, `child_process`, `http`, `net`,
  `path` — is rejected with a clear error; adding a package is
  `npm install` + one allowlist line, documented in SPEC.md).
  Regional invocation (5.6) is NOT built: it needs an edge network a
  single-server product cannot provide — documented in SPEC.md "Not
  included". E2E steps 101–104 cover the above (console lines stored
  and newest-first, lines before a throw kept, a `* * * * *` schedule
  really firing via the ticker within 75 s, deploy v1/v2/rollback
  round-trip with real invoke outputs, `dayjs` formatting + `uuid` v4
  format, `require('fs')` / `require('child_process')` rejected).

- Database completeness (Supabase parity priority 3, migration
  `006_db.sql`): database webhooks (`forge.webhooks` + delivery log —
  HMAC-SHA256-signed POST on INSERT/UPDATE/DELETE, 3 retries, never fails
  the write; dashboard Webhooks page with test-send and delivery log),
  database functions / RPC (`POST /api/v1/:ref/rpc` create/call/list/drop
  for SQL and PL/pgSQL, strict validation, `trigger` functions callable
  only via triggers; dashboard Database Functions page), triggers and
  indexes per table (API + Table Editor sections), extensions management
  (allowlisted `pgcrypto, uuid-ossp, pg_trgm, hstore,
  pg_stat_statements, vector`; dashboard Extensions page), database roles
  (list/create/drop Postgres roles, database-global, never superuser;
  dashboard Roles page), saved SQL queries (per console user, optional project
  scope; SQL Editor sidebar), basic GraphQL (`POST /graphql/v1/:ref`,
  `graphql` npm package, schema built from project tables, filter args +
  `orderBy`/`limit`/`offset`, same RLS/column-privilege enforcement as
  the REST API; dashboard GraphQL page), vector columns (`vector` type
  with dimensions + `POST .../tables/:table/similarity` ordered by cosine
  distance; `postgresql-16-pgvector` 0.6.0 installed and the extension
  created in the database — note it is not a trusted extension, so
  enabling it needs a superuser database connection), SQL-side Vault
  (`vault.encrypt` / `vault.decrypt` via pgcrypto), schema export
  (real SQL generated from `pg_catalog`) and guarded multi-statement
  migration apply (project schema only; registry re-synced afterwards;
  dashboard Schema page), and column privileges (per-column read/write
  grants per role — denied reads strip the column, denied writes are a
  400 naming it; Table Editor toggles). E2E suite grew from 68 to 80
  steps (steps 70–81 cover the above: webhook payload + HMAC verified
  against a local receiver, RPC `add(2,3) = 5`, trigger writing a log
  row, index create/drop, extension enable/disable, role create/drop,
  saved query run, GraphQL filter + unknown-field error, similarity
  ordering, Vault round-trip, schema export + apply, column-privilege
  deny/restore).
- `vector` is an allowed column type everywhere a column can be created
  (REST + dashboard, offered in the UI only when the extension is
  enabled); undefined-type errors (e.g. a `vector` column before the
  extension is enabled) now return 400 instead of 500.

- Storage completeness (Supabase parity priority 5, migration
  `007_storage.sql`, `sharp` 0.35.6 added): signed URLs (3.7 —
  `POST /storage/v1/:ref/buckets/:bucket/signed-url`, stateless
  HMAC-SHA256 over ref/bucket/path/expires keyed with the project's
  per-project JWT secret, which is never returned; downloads a private
  file with no auth until expiry, then 403), storage policies (3.2 —
  per-bucket read/write grants per role `anon`/`authenticated` in
  `forge.storage_policies`, console-user CRUD + dashboard Storage page,
  enforced on download/list/upload/delete; deny-anon-read is a 403,
  allow-anon-read opens a private bucket, service role bypasses),
  image transformations (3.3 — `?width=&height=&format=webp|jpeg|png`
  on download via `sharp`, aspect kept when one dimension is given,
  output cached on disk keyed by content hash + params; non-image is
  a 400, invalid params are a 400), resumable uploads (3.4 — init /
  raw-byte chunk upload / status with received+missing chunks /
  complete that assembles in order and verifies total size, in
  `forge.resumable_uploads` + `forge.resumable_chunks`; dashboard
  uploads files over 1 MB through the chunked path with real per-chunk
  progress), S3 compatibility (3.5 — minimal endpoint under
  `/s3/v1/:ref/`: ListBuckets, ListObjectsV2, PutObject, GetObject,
  HeadObject, DeleteObject with S3-style XML; real AWS SigV4 verified
  with Node `crypto`, AccessKeyId = project ref, SecretAccessKey =
  project API key, plus a documented `apikey`-header extension), and
  file metadata search (3.8 — list-files filters `?search=`, `?mime=`,
  `?min_size=`, `?max_size=`; dashboard Storage page has a working
  search + filter box). CDN / Smart CDN (3.6) is NOT built: it needs an
  edge network a single-server product cannot provide — documented in
  SPEC.md "Not included" (buyer can put any CDN in front). E2E steps
  95–100 cover the above (signed URL 200 then 403 after a 2 s expiry,
  policy deny 403 / allow 200 / delete restores 401, resize asserted at
  20×12 via `file` plus WebP format + 400s, interrupt → resume →
  byte-identical SHA-256, hand-computed SigV4 round-trip with bad
  signature rejected 401, search/mime/size filters).

- Realtime Broadcast + Presence (Supabase parity priority 4):
  Broadcast rooms over `/realtime/v1` (`join`/`broadcast`/`leave`,
  relay to all other members, never echoed to the sender, 1 MiB max
  message, 60 broadcasts/min/socket, `ping`/`pong` keepalive), Presence
  (`track` + `sync`/`join`/`leave` events with full presence state,
  removed on socket close), real authorization (`private:*` channels
  require a non-anon token; table subscriptions enforce RLS policies —
  a deny-anon policy blocks the subscription with 403), and broadcast
  from database (every table change also delivered to channel
  `db:<table>`). Dashboard Realtime page extended with a Broadcast &
  Presence card (join/leave, send broadcast, track presence, live
  presence list, broadcast log). Verified by
  `backend/test-realtime.js` (15 checks, merged into E2E steps 90–94).

- JavaScript client library `forgebase-js` (`clients/forgebase-js/`,
  dependency-free, Node 20+ and browsers): auth (signup/login/MFA/
  recovery/magic link/getUser/signOut + `onAuthStateChange`), query
  builder (`from(table).select/insert/update/delete` with `eq`/`neq`/
  `gt`/`gte`/`lt`/`lte`/`like`/`order`/`limit`/`offset`/`single`),
  storage (buckets, upload/download/list/remove), functions invoke,
  realtime channels (INSERT/UPDATE/DELETE over WebSocket), and a
  console client (projects, SQL, users, audit log). Every method returns
  `{data, error}`. Verified by `test-client.mjs` (ALL PASS against a
  live backend).
- `forgebase` CLI (`cli/`, dependency-free Node 20+): login (session in
  `~/.forgebaserc`, mode 0600; access token auto-refreshed from the
  stored refresh token), projects list/create/delete/keys, SQL, tables
  list/rows, functions deploy/list/invoke, users list. Verified by
  `cli/test-cli.sh` (ALL PASS against a live backend).
- Auth completeness (Supabase parity priority 2, migration
  `005_auth.sql`): password recovery (`POST /auth/:ref/recover` —
  always 200, no user enumeration — single-use hashed token, 1 h
  expiry; `POST /auth/:ref/reset-password` sets the new password and
  revokes all of the user's sessions), magic links
  (`POST /auth/:ref/magic-link` + `/magic-link/verify` returning a user
  JWT), MFA TOTP for end users (hand-implemented RFC 6238: base32
  secret, `otpauth://` URL, 30 s window, ±1 step tolerance; enroll /
  verify / challenge; login answers `{mfa_required: true, mfa_token}`
  when MFA is enabled), email templates (per-project `confirm` /
  `reset` / `magic` with `{{link}}` / `{{email}}` placeholders, console-user
  CRUD, built-in defaults), auth hooks (per-project `signup` / `login`
  / `password_reset` → edge function, delivery log), user management
  (ban/unban, console-user password change, metadata merge, `last_sign_in_at`
  on every login), and sessions (`forge.user_sessions`, 7 d expiry,
  JWT `sid` claim; revoked sessions invalidate their JWT; list +
  revoke endpoints). Email is sent with nodemailer when `SMTP_HOST`
  is set, otherwise queued in `forge.outbox` (console-user-only list).
  Optional Turnstile/hCaptcha on end-user signup/login
  (`TURNSTILE_SECRET_KEY` / `HCAPTCHA_SECRET_KEY`; no captcha required
  when unset). GitHub OAuth for console sign-in (same 501-when-unconfigured
  behaviour as Google). Dashboard: Auth page now has ban/unban,
  change-password + metadata management, last-sign-in column, email
  template editor, auth-hook management with delivery log, and the
  outbox viewer; Login page has a GitHub button (disabled with an
  explanation when unconfigured).
- E2E suite grew from 58 to 68 steps (steps 60–69 cover the above:
  recovery + token reuse rejection, magic link + reuse rejection,
  custom template actually used by the mailer, full MFA flow with a
  TOTP code computed in the test, signup hook recording a row,
  ban/unban + password/metadata change, session revoke killing the
  JWT, GitHub 501, captcha-free signup with no keys set, outbox
  console-user-only access).

### Removed

- The global admin/owner role is gone entirely (migration `013_remove_admin.sql`): no seeded admin account, no `ADMIN_EMAIL` / `ADMIN_PASSWORD` env vars, no `seed.ts`, no `POST /auth/admin/login` and no `/auth/admin/signup` alias — both now 404. One shared console login for everyone: `POST /auth/login` (email+password) + Google/GitHub OAuth. Every console account is a plain user in `forge.console_users` (renamed from `forge.admins`); project ownership stays per-project via `forge.projects.owner_id` (creator = owner of that project only). Org-level roles (`owner`/`admin`/`viewer` per org) are unchanged. `ADMIN_JWT_SECRET` is renamed to `FORGE_JWT_SECRET` with no fallback — the backend refuses to start without it, so set `FORGE_JWT_SECRET` in Railway before redeploying (same value keeps existing sessions valid). The old TEST project `cms-sbmedia` (owned by the deleted admin account) becomes ownerless/invisible after this change — test data only, left as is. `grep -ri admin` across backend, dashboard, docs, scripts and clients is clean except the per-org `admin` role, the `013_remove_admin.sql` migration filename, and the E2E alias-404 probes that deliberately call the deleted paths.
- `createAdminClient` / `create_admin_client` are renamed to `createConsoleClient` / `create_console_client` in both clients (`forgebase-js`, `forgebase-py`); the `client.admin.*` namespace is now `client.console.*`.

### Fixed

- Refresh tokens are now truly single-use under concurrency (Tim Backend Bugs, 2026-12-04): `rotateRefreshToken()` (console) and `rotateUserRefreshToken()` (end-user) in `backend/src/auth.ts` claimed the old token with SELECT-then-DELETE, so two parallel refreshes with the same token BOTH succeeded (verified live: 200 + 200) and minted two valid sessions. Both now claim with one atomic `DELETE ... RETURNING` statement — exactly one caller redeems a token, the loser gets 401. Sequential refresh still works (verified 3x console + 5x end-user rounds).
- Realtime history no longer fails on big rows (Tim Backend Bugs, 2026-12-04; migration `028_realtime_history_dedup_hash.sql`): `dedup_key` used to be the full canonical row JSON, so any change whose row was ~4-8 KB of varied content (e.g. a chapter with real text) failed with `index row size N exceeds btree version 4 maximum 2704 for index "realtime_history_dedup_key_uidx"` — 13.375 occurrences in `app.log`. Delivery stayed live (change sent without `seq`) but reconnect replay lost those messages. `dedupKey()` in `backend/src/realtime.ts` now returns the SHA-256 hex (64 chars) of the canonical JSON, `recordChangeHistory()` in `backend/src/realtimeBus.ts` hashes any key longer than 64 chars as defence in depth, and migration 028 rewrites the old oversized keys in place (max length was 8.153 chars, now 64). Dedup semantics are unchanged. Verified live: varied-content rows of ~4.500 and ~6.000 chars now record history with a 64-char key and zero new log errors.
- jsonb string scalars via REST no longer fail 400 (regression from v1's 201): `validateValue` now always serialises jsonb to JSON text, so JSON-encoded strings round-trip and JS arrays are stored as JSON instead of being serialised as Postgres array literals by node-postgres. Plain (non-JSON) strings still fail 400. E2E step 122.
- Invalid/empty UUID filters no longer return 500: `GET ?id=eq.not-a-uuid` and `?id=eq.` now return 400 (uuid/integer/real/boolean/timestamp/jsonb filter values are validated before the query reaches Postgres). E2E step 123.
- `POST /auth/refresh` returns the rotated refresh token (see Added above). E2E step 124.

### Fixed

- End-user JWTs are now bound to a `forge.user_sessions` row: deleting
  a user (or revoking a session) invalidates their tokens immediately
  instead of only on key rotation.
  by default, writes only with `{allowWrite: true}`; single statements
  only, 5 s timeout, 1000-row cap, internal `forge` schema read-only)
  plus a dashboard SQL Editor tab.
- Row Level Security: per-table policies (`forge.table_policies`)
  for roles `anon` / `authenticated`, enforced in auto REST and batch;
  console JWT and project API key bypass; dashboard UI in the Tables tab.
- API key management: `GET /projects/:ref/keys` and
  `POST /projects/:ref/keys/rotate` (regenerates both keys and the
  project JWT secret); dashboard API Docs tab shows keys and a Rotate
  button.
- End-user list: console-user-only paginated `GET /auth/:ref/users` (no
  password hashes) and `DELETE /auth/:ref/users/:id`; dashboard Auth
  tab shows the list.
- Batch transactions: `POST /api/v1/:ref/batch` runs up to 50
  inserts/updates/deletes in one Postgres transaction (all or
  nothing), with RLS enforced per operation.
- Server secrets: `forge.project_secrets` with console-user-only set/list/
  delete endpoints; values are never returned over HTTP, and edge
  functions read them as `ctx.secrets`.
- Audit log: `forge.audit_log` records every console-user write (table,
  policy, key, secret, user, SQL write); `GET /api/v1/audit` (console-user,
  paginated, filterable by project).
- Schema changes: add/drop columns on existing tables; foreign keys
  via `references: {table, column, onDelete}` in column definitions
  (`cascade` / `set null` / `restrict`, same project only). Dropping a
  table also removes its policies and table-scoped secrets.
- Rate limiting: `@fastify/rate-limit`, 100 req/min on `/auth/*`,
  300 req/min elsewhere, via `RATE_LIMIT_AUTH` / `RATE_LIMIT_GLOBAL`.
- Multi-page dashboard rebuild: sidebar navigation with hash routing
  (every page has its own URL — `#/`, `#/projects`, `#/audit`,
  `#/settings`, `#/project/:ref/:page`). New pages: Home overview with
  live stats from the real endpoints (projects, tables, users, buckets,
  functions, audit), global Audit Logs page (project filter,
  pagination), Settings page (console email, live `/health`, Google OAuth
  configured-or-not read from the real endpoint, rate-limit defaults,
  docs links), per-project Overview (keys with copy + rotate, per-table
  row counts), Secrets page (names only, set/delete via the real
  endpoints), live Realtime page (real WebSocket to `/realtime/v1`,
  change-event feed), Project Settings (key management, delete project
  danger zone). Table Editor now has ALTER TABLE add/drop column UI and
  foreign-key fields on column creation; SQL Editor keeps a run history.
  Every number, button and form calls the real backend — no mock data.
  Verified live against the local backend (project/table/SQL/user/file/
  function/secret/policy/key-rotation/audit/WebSocket all exercised,
  including a deny-anon policy actually blocking an anon read with 403).
- Google OAuth: console sign-in flow (`/auth/google/url`,
  `/auth/google/callback`) verifying the Google ID token; 501
  "Google OAuth not configured" when the env vars are unset.
- Long values: JSON body limit raised from 1 MiB to 10 MiB; project
  slugs up to 80 chars (`slugify()`); dashboard function editor 24
  rows, SQL editor 12 rows, no column cap on table creation, text/jsonb
  row values use a resizable textarea.
- External fetch for edge functions: `fetch` inside a function can now
  call ANY public http(s) URL — a payment gateway, Google, WhatsApp API,
  any public API — not just the own DB API. The caller's headers pass
  through unchanged, so a secret from `ctx.secrets` can be sent as an
  `Authorization` header (the dashboard Functions page has a working
  "Load external-API example" for this). Own-DB-API calls still get the
  project api key injected automatically.
- SSRF protection (`backend/src/ssrf.ts`): before any external fetch,
  and before following each redirect hop (max 5, followed manually),
  the hostname is resolved and ALL resolved addresses must be public
  IPs. Blocked: `127/8`, `10/8`, `172.16/12`, `192.168/16`,
  `169.254/16` (incl. cloud metadata `169.254.169.254`), `0.0.0.0/8`,
  `100.64/10`, `::1`, `::`, `fe80::/10`, `fc00::/7`, and IPv4-mapped
  IPv6 of any of those; non-http(s) schemes are rejected. A blocked
  fetch answers HTTP 400 naming the reason, never a bare 500. Known
  limit (documented in SPEC.md): DNS is resolved once per hop, so a
  record that flips between public and private (DNS rebinding) is not
  fully ruled out.
- Edge function timeout raised from 5 s to 30 s (configurable via
  `EDGE_FUNCTION_TIMEOUT_MS`, default 30000); a hung function is
  aborted, including any in-flight fetch, so it can never run forever.
- E2E suite grew from 30 to 58 steps (steps 54–58 cover the above:
  real fetch to `https://httpbin.org/get`, secret sent as an
  `Authorization` header and proven received by
  `https://httpbin.org/headers`, a public redirect followed, and SSRF
  blocks for the metadata IP, localhost, a non-http scheme, and a
  redirect to a private IP).

### Fixed

- Inserting a plain string into a `jsonb` column returned 500; it now
  returns 400 with a clear message (a string that itself parses as
  JSON is still accepted and stored as that JSON value).
- `GET`/`DELETE` requests carrying `Content-Type: application/json`
  with no body returned 500; an empty JSON body is now treated as
  `{}` and the request runs normally.
- `pg_notify` payloads over 8000 bytes made any large-row write fail
  with a 500; the realtime trigger now sends a compact event (row id
  + `"truncated": true`) for oversized rows.
- Database errors that are really client mistakes (foreign-key
  violation, duplicate value, missing required value, dependent
  tables on drop) now return 400 with the database message instead
  of 500.

### Security

- The backend now refuses to start with a missing, placeholder, or
  short `FORGE_JWT_SECRET` (use `openssl rand -hex 32`); local
  development may opt in with `ALLOW_INSECURE_DEFAULTS=true`.
- Seeding the first console account used to require a seed email and
  password (minimum 12 characters). Superseded in this release: seeding was
  removed entirely — the first account now signs up in the console, and
  there is no privileged account at all.
- Fixed a config-ordering issue: `.env` is now loaded before the
  backend config is evaluated, so the secret check above actually
  sees the values from `.env`.

## [0.1.0] — Initial release

First public release of ForgeBase as a complete, self-hosted
Backend-as-a-Service.

### Added

- Projects: create, list, and delete projects. Each project is a
  PostgreSQL schema with its own API key, anon key, and JWT secret.
- Database engine: create tables through the API or dashboard, with
  automatic REST CRUD (filter, sort, pagination, column selection)
  and server-side type validation.
- Auth: console signup/login with bcrypt and JWT access + rotating
  refresh tokens; per-project end-user signup/login with project-scoped
  JWTs.
- Storage: public and private buckets, multipart upload to local disk,
  metadata in PostgreSQL, key-gated private downloads, file listing
  and deletion.
- Realtime: WebSocket subscriptions with `INSERT`/`UPDATE`/`DELETE`
  change events, delivered via PostgreSQL `LISTEN`/`NOTIFY` with a
  write-path broadcast fallback.
- Edge Functions: deploy and invoke JavaScript function bodies in a
  Node `vm` sandbox (5-second timeout), with `fetch` access to the
  project's own database API.
- Dashboard: React + Vite + Tailwind console — login, projects,
  tables and rows, auth test harness, storage, edge functions, and API
  documentation with curl examples.
- Deployment: Railway configuration (`railway.json`), Render Blueprint
  (`render.yaml`), VPS deployment files (`deploy/` — Caddy, Nginx,
  systemd), and a backup script (`scripts/backup.sh`).
- Documentation: product specification (`SPEC.md`), architecture and
  testing guides (`docs/`), and ownership transfer terms
  (`TRANSFER.md`).
- End-to-end test suite: `backend/test-e2e.sh` (53 checks covering
  auth, projects, tables, CRUD, storage, functions, realtime, SQL
  editor, RLS, key rotation, users, secrets, batch, audit log,
  foreign keys, rate limiting, and long values).
