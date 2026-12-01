# Changelog

All notable changes to ForgeBase are documented here. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- Public signup + account roles (migration `012_account_roles.sql`): `POST /auth/signup` (password 12+ characters) creates a regular user account — anyone can sign up and use the dashboard, like Supabase. `forge.admins.role` is `owner` (the seeded admin, or the earliest account on existing installs, or the first signup when no owner exists) or `user`. The owner sees and manages every project; regular users only see and manage their own projects (plus org projects they belong to). Ownership is enforced server-side on every project route (`requireConsoleProject` in `auth.ts`, plus the `enforceProjectGuards` preHandler hook and `requireProjectAccess`): non-members get 404, org viewers get 403 on writes. `POST /auth/admin/signup` is kept as a legacy alias and now also creates a regular user (it used to mint a full admin for anyone who called it). The SQL editor requires a `projectRef` from regular users and never lets them touch the `forge` schema; the audit log is scoped to the caller's accessible projects. Extensions/roles stay available to any console account (they are instance-level, allowlisted, and cannot expose another account's project data).
  migration `011_studio.sql`, E2E steps 116–120): Table Editor spreadsheet
  view (8.2 — server-side text search `?search=` across all columns (new
  row-list param, ILIKE on the text cast, `%`/`_` escaped), per-column
  filters and header sort via the real row-list endpoint, inline row edit
  via PATCH `?id=eq.<id>` with error display, pagination; dashboard
  `TablesTab.tsx`), API Docs live try-it-out (8.4 — pick an endpoint, fill
  params, send with the real project API key or admin JWT, see the real
  HTTP status + body; dashboard `ApiDocsTab.tsx`), Logs viewer (8.5 —
  `GET /api/v1/:ref/logs?type=function|audit` over the real stored
  `forge.function_logs` / `forge.audit_log`, filters by function/level/
  trigger and action/admin, newest first, paginated; dashboard Logs page),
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
  functions, admin client, every method returning `(data, error)`;
  realtime is honestly out of scope — the stdlib has no WebSocket client
  — and is documented as such, not faked; `test-client.py` ALL PASS
  against the live backend).

- Platform access + orgs (Supabase parity priority 7 part B,
  migration `010_platform_b.sql`, E2E steps 110–115): organizations
  (6.12 — `forge.organizations` + `forge.org_members`, projects link
  via `forge.projects.org_id`; create/list/get/delete orgs, transfer a
  project in/out — project owner only, moving in requires owner/admin
  membership of the target org; dashboard Organizations page),
  team management (6.11 — roles owner/admin/viewer on org membership;
  viewer is read-only, any write is 403; non-members get 404;
  enforced in `auth.ts` (`getAdminProjectAccess` +
  `requireProjectAccess`) and by a Fastify `preHandler` hook for the
  admin routes that only call the synchronous `requireAdmin()` —
  members must be existing admins, looked up by email, no invites to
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
  the real backend operation; auth by admin JWT or Management API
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
  admin-configured and may point at a private target by design, same
  policy as webhooks; dashboard Project Settings page with test-send),
  Management API (6.13 — personal access tokens `fbm_…` for admins in
  `forge.admin_api_tokens`, only the SHA-256 hash stored, shown once at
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
  row and a run record; admin endpoints to set/clear/list schedules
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
  dashboard Roles page), saved SQL queries (per admin, optional project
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
  `forge.storage_policies`, admin CRUD + dashboard Storage page,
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
  realtime channels (INSERT/UPDATE/DELETE over WebSocket), and an
  admin client (projects, SQL, users, audit log). Every method returns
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
  `reset` / `magic` with `{{link}}` / `{{email}}` placeholders, admin
  CRUD, built-in defaults), auth hooks (per-project `signup` / `login`
  / `password_reset` → edge function, delivery log), user management
  (ban/unban, admin password change, metadata merge, `last_sign_in_at`
  on every login), and sessions (`forge.user_sessions`, 7 d expiry,
  JWT `sid` claim; revoked sessions invalidate their JWT; list +
  revoke endpoints). Email is sent with nodemailer when `SMTP_HOST`
  is set, otherwise queued in `forge.outbox` (admin-only list).
  Optional Turnstile/hCaptcha on end-user signup/login
  (`TURNSTILE_SECRET_KEY` / `HCAPTCHA_SECRET_KEY`; no captcha required
  when unset). GitHub OAuth for admin sign-in (same 501-when-unconfigured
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
  admin-only access).

### Fixed

- End-user JWTs are now bound to a `forge.user_sessions` row: deleting
  a user (or revoking a session) invalidates their tokens immediately
  instead of only on key rotation.
  by default, writes only with `{allowWrite: true}`; single statements
  only, 5 s timeout, 1000-row cap, internal `forge` schema read-only)
  plus a dashboard SQL Editor tab.
- Row Level Security: per-table policies (`forge.table_policies`)
  for roles `anon` / `authenticated`, enforced in auto REST and batch;
  admin JWT and project API key bypass; dashboard UI in the Tables tab.
- API key management: `GET /projects/:ref/keys` and
  `POST /projects/:ref/keys/rotate` (regenerates both keys and the
  project JWT secret); dashboard API Docs tab shows keys and a Rotate
  button.
- End-user list: admin-only paginated `GET /auth/:ref/users` (no
  password hashes) and `DELETE /auth/:ref/users/:id`; dashboard Auth
  tab shows the list.
- Batch transactions: `POST /api/v1/:ref/batch` runs up to 50
  inserts/updates/deletes in one Postgres transaction (all or
  nothing), with RLS enforced per operation.
- Server secrets: `forge.project_secrets` with admin-only set/list/
  delete endpoints; values are never returned over HTTP, and edge
  functions read them as `ctx.secrets`.
- Audit log: `forge.audit_log` records every admin write (table,
  policy, key, secret, user, SQL write); `GET /api/v1/audit` (admin,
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
  pagination), Settings page (admin email, live `/health`, Google OAuth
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
- Google OAuth: admin sign-in flow (`/auth/admin/google/url`,
  `/auth/admin/google/callback`) verifying the Google ID token; 501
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
  short `ADMIN_JWT_SECRET` (use `openssl rand -hex 32`); local
  development may opt in with `ALLOW_INSECURE_DEFAULTS=true`.
- Seeding an admin account now requires both `ADMIN_EMAIL` and
  `ADMIN_PASSWORD` (minimum 12 characters). There is no default admin
  account, so a live site never ships with a publicly known login.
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
- Auth: admin signup/login with bcrypt and JWT access + rotating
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
- Dashboard: React + Vite + Tailwind admin console — login, projects,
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
