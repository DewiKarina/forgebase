# Changelog

All notable changes to ForgeBase are documented here. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- SQL Editor: admin-only `POST /api/v1/sql` (read-only `SELECT`/`WITH`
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
- E2E suite grew from 30 to 53 checks (steps 31–53 cover the above,
  plus a 25-column table, a 100,000-char text value, and a ~50 KB edge
  function code round-trip).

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
