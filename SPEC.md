# ForgeBase — SPEC (v0.1 + parity work)

**What it is:** A self-hosted Backend-as-a-Service, a from-scratch Supabase alternative built to be **sold as a whole product** (buyer becomes full owner). Not a SaaS, not a template, not operated by the seller after sale.
**Target buyer:** Global developers / small companies who want their own BaaS. Judged on function, priced in USD.
**Live domain:** `forge.sbmedia.my.id` (subdomain of `sbmedia.my.id`, owned by seller). On sale, buyer chooses: (1) take the subdomain/domain with it, or (2) bring their own domain — see `TRANSFER.md`.

## 1. Scope MVP (what must work end-to-end)

| Feature | MVP behaviour |
|---|---|
| Admin / account | Signup + login (email/password, bcrypt, JWT access 15 min + refresh 7 d). One admin account seeds the system. |
| Projects | Create/list/delete project. Each project = one Postgres schema `p_<slug>` + one API key (`fbk_<random>`) + one anon key. |
| Auth (end-user) | Per project: signup/login end users, bcrypt, JWT signed per-project secret, `GET /auth/me`. Admin can list end users (paginated, no password hashes) and delete them. Google OAuth optional, stubbed via generic OAuth env vars, must not break if unset. |
| Database engine | Per project: create table via API/dashboard (name, columns `{name,type,nullable,primary?}`), list tables, insert/select/update/delete rows. Types: `text, integer, real, boolean, timestamp, jsonb, uuid`. Auto REST: `GET/POST/PATCH/DELETE /api/v1/<project_ref>/tables/<table>` with `?select=`, `?filter col=eq.val`, `?order=col.asc/desc`, `?limit=&offset=`. Validate types server-side. Reject bad identifiers (only `[a-z0-9_]`). Columns can declare `references: {table, column, onDelete}` for a foreign key inside the project (cross-project FKs not supported). Add/drop columns on existing tables via `POST/DELETE .../columns/:column`; metadata stays in sync in the same transaction. Dropping a table also deletes its RLS policies and table-scoped secrets. |
| SQL Editor | Admin-only `POST /api/v1/sql {sql, allowWrite?, projectRef?}`. Read-only `SELECT`/`WITH` by default; writes/DDL only with `{allowWrite: true}`. One statement only; blocked statement types rejected; the internal `forge` schema is read-only; 5 s statement timeout; at most 1000 rows returned as `{columns, rows, rowCount}`. Dashboard SQL Editor page with textarea, Run, results table, error display, and run history. |
| Row Level Security | Per-table policies in `forge.table_policies`: `{role: anon|authenticated, operation: select|insert|update|delete, allowed: boolean, filter_column?, filter_value?}`. Admin CRUD endpoints; dashboard UI in the Table Editor page. Enforced in auto REST and batch: anon key = role `anon`, end-user JWT = `authenticated`, admin JWT / project API key bypass. No policies = open access (documented default). |
| API keys | `GET /projects/:ref/keys` (admin) returns the current apiKey + anonKey. `POST /projects/:ref/keys/rotate` (admin) regenerates both keys and the per-project JWT secret; old keys and old end-user JWTs stop working immediately. Dashboard API Docs page and Project Overview show keys from this endpoint and have a Rotate button with confirm. |
| Batch transactions | `POST /api/v1/:ref/batch {operations: [{method: insert|update|delete, table, row?, data?, filter?}]}` — up to 50 operations in one Postgres transaction (all or nothing). RLS policies are enforced per operation. |
| Server secrets | Per-project secrets in `forge.project_secrets` (`project_ref, key, value, table_name?, created_at`). Admin-only set/get/delete; list calls return key names + `has_value` only — values are never returned over HTTP. Edge functions receive them as `ctx.secrets`. Keys may be upper-case (`SITE_X_URL`) to match CMS conventions. |
| Audit log | Every admin write (table create/drop, column add/drop, policy set/delete, key rotation, secret set/delete, user delete, SQL write) is recorded in `forge.audit_log` (`admin_email, action, project_ref, details jsonb, created_at`). `GET /api/v1/audit` (admin, paginated, optional `?project_ref=`). End-user reads are never audited. |
| Rate limiting | `@fastify/rate-limit`: 100 req/min per IP on `/auth/*`, 300 req/min elsewhere, configurable via `RATE_LIMIT_AUTH` / `RATE_LIMIT_GLOBAL` (0 = off). 429 returns `{error}`. |
| Google OAuth | Admin Google sign-in: `GET /auth/admin/google/url` and `GET /auth/admin/google/callback` using `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_REDIRECT_URI`. The callback verifies the Google ID token and matches/creates an admin by email. If the env vars are unset, both endpoints return 501 "Google OAuth not configured" and the dashboard button is disabled — never a fake login. |
| Long values / many columns | `text` columns are unlimited in Postgres and there is no column-count limit. Project slugs are truncated to 80 chars by `slugify()` (effective project-ref cap is 61 chars: Postgres identifiers cap at 63 and the schema name is `p_<ref>`). The JSON body limit is 10 MiB (multipart stays 50 MiB). Dashboard: function code editor is 24 rows, SQL editor 12 rows (both resizable), the table-create form has no column cap, and text/jsonb row values use a resizable textarea. |
| Storage | Buckets per project (public/private). Upload (multipart) to local filesystem `~/workspace/forgebase/data/storage/<project>/<bucket>/`, metadata in Postgres. Download via `/storage/v1/<project>/<bucket>/<file>` (public = open, private = requires project API key or user JWT). List/delete files. |
| Realtime (minimal) | WebSocket `/realtime/v1` — client subscribes `table:<project>:<table>`; server emits `INSERT/UPDATE/DELETE` events. Implementation: Postgres trigger + `pg_notify` on channel `forge_changes` + a single `LISTEN` connection in the backend. If LISTEN is unavailable, fallback: emit from the write path (same process) — event must still arrive. `pg_notify` payloads cap at 8000 bytes: rows that would exceed it are sent as a compact event with only the row id plus `"truncated": true`. |
| Edge Functions (minimal) | Per project: deploy JS function via API (`{slug, code}`), stored in Postgres, run in Node `vm` with 5 s timeout, no `require`/network except `fetch` to the project's own DB API. Invoke via `POST /functions/v1/<project>/<slug>`. |
| Dashboard | React + Vite + Tailwind, hash-routed multi-page admin console with a sidebar: global Home (live stats), Projects, Audit Logs, Settings; per project — Overview, Table Editor (rows, ALTER TABLE, foreign keys, RLS policies), SQL Editor with run history, Authentication, Storage, Edge Functions, Secrets, live Realtime feed, API Docs, Project Settings. Every page calls the real backend — no mock data. All in English. |

## 2. Architecture

```
Dashboard (React/Vite, port 5173 dev / static build)
        |
Backend (Node.js 24 + TypeScript + Fastify, port 3000, single process)
  |-- /auth/*        admin + per-project end-user auth
  |-- /api/v1/*      project + table management + auto REST CRUD
  |-- /storage/v1/*  buckets + files (local disk)
  |-- /functions/v1/* edge function deploy/invoke
  |-- /realtime/v1   WebSocket (ws)
        |
Postgres (local, apt-installed, db `forgebase`)
  |-- schema `forge` : meta tables (admins, projects, project_tables, users, buckets, files, functions, table_policies, project_secrets, audit_log)
  |-- schema `p_<slug>` per project: user tables
Data dir: ~/workspace/forgebase/data/storage  (NOT in git)
```

## 3. Stack — why each choice (all free / open-source, no subscription, no Supabase components)

| Choice | Why | Banned alternative it replaces |
|---|---|---|
| Node.js 24 + TypeScript + Fastify | Already on VM, fast, stable, typed. No new runtime to install. | Go (not installed), Supabase Cloud |
| Postgres (apt, local) | The neutral DB itself — not a Supabase product. Per-project schemas give isolation without extra servers. | Managed DB (paid), Firebase |
| bcryptjs + jsonwebtoken (npm) | Standard free libs, auth built by us, not a hosted auth service. | Auth0, Firebase Auth, GoTrue |
| Hand-written SQL + `pg` driver | Our own DB engine: dynamic table creation, validation, REST mapping. No PostgREST. | PostgREST (Supabase component) |
| Local filesystem + MinIO-style layout (dirs only) | Files on disk, metadata in Postgres. No S3 bill, no vendor. | AWS S3, Supabase Storage API |
| `ws` + Postgres LISTEN/NOTIFY | Minimal realtime, built by us. | Supabase Realtime |
| Node `vm` sandbox | Edge functions without a separate runner. | Deno Deploy / Supabase Edge |
| React + Vite + Tailwind | Free, standard, builds to static files served by the backend in prod. | Vercel Pro |
| No Docker | Docker is not installed on the VM; buyer can add it later. Install = `npm install` + SQL migration + `npm run start`. | — |

**Hard bans (user rule):** GoTrue, PostgREST, Supabase Storage API, Supabase Realtime, Supabase Cloud, Auth0, Firebase, Vercel Pro, AWS S3 paid, any managed DB. No component may phone home to a paid service.

## 4. API contract (dashboard + backend teams MUST follow this exactly)

Base: `http://localhost:3000`. Admin auth: `Authorization: Bearer <admin JWT>`. Project API: `apikey: <project api key>` header OR `Authorization: Bearer <project api key>`; end-user JWT also accepted where noted.

- `POST /auth/admin/signup {email,password}` → `{token, refreshToken, user}`
- `POST /auth/admin/login {email,password}` → same
- `POST /auth/refresh {refreshToken}` → `{token}`
- `POST /projects` (admin) `{name}` → `{id, ref, name, apiKey, anonKey}` ; `ref` = slug, e.g. `my-app`
- `GET /projects` (admin) → `[{id,ref,name,created_at}]`
- `DELETE /projects/:ref` (admin)
- `POST /api/v1/:ref/tables` (admin, body `{name, columns:[{name,type,nullable}]}`) → `{table}` (a column may declare `references: {table, column, onDelete: "cascade"|"set null"|"restrict"}`)
- `GET /api/v1/:ref/tables` (admin or api key) → `[{name, columns}]`
- `POST /api/v1/:ref/tables/:table/columns` (admin) `{name, type, nullable?, references?}` → `{column}`; `DELETE /api/v1/:ref/tables/:table/columns/:column` (admin)
- `POST /api/v1/:ref/batch` (api key) `{operations: [...]}` → `{results}` (one Postgres transaction)
- `POST /api/v1/sql` (admin) `{sql, allowWrite?, projectRef?}` → `{columns, rows, rowCount}`
- `GET /api/v1/:ref/tables/:table/policies` (admin) → policies; `POST .../policies` (admin) `{role, operation, allowed, filter_column?, filter_value?}`; `DELETE .../policies/:id` (admin)
- `GET /api/v1/:ref/secrets` (admin) → `[{key, table_name, created_at, has_value}]` (never values); `POST .../secrets` (admin) `{key, value, table_name?}`; `DELETE .../secrets/:key` (admin)
- `GET /api/v1/audit?limit=&offset=&project_ref=` (admin) → `{data, count, limit, offset}`
- `GET /projects/:ref/keys` (admin) → `{apiKey, anonKey}`; `POST /projects/:ref/keys/rotate` (admin) → `{apiKey, anonKey}`
- `GET /auth/:ref/users?limit=&offset=` (admin) → `{data, count, limit, offset}` (no password hashes); `DELETE /auth/:ref/users/:id` (admin)
- `GET /functions/v1/:ref` (admin) → `[{slug, updated_at}]`
- `GET /auth/admin/google/url` → `{url}` or 501; `GET /auth/admin/google/callback?code=&state=` → redirects to the dashboard with `#admin_token=...`
- `GET /api/v1/:ref/tables/:table?limit=20&offset=0&order=created_at.desc&<col>=eq.<val>` (api key) → `{data:[...], count}`
- `POST /api/v1/:ref/tables/:table` (api key) `{...row}` → row
- `PATCH /api/v1/:ref/tables/:table?id=eq.<id>` (api key) → updated rows
- `DELETE /api/v1/:ref/tables/:table?id=eq.<id>` (api key)
- `POST /auth/:ref/signup {email,password}` → `{user, token}` (end-user JWT)
- `POST /auth/:ref/login {email,password}` → same
- `GET /auth/:ref/me` (end-user JWT) → `{user}`
- `POST /storage/v1/:ref/buckets` (admin) `{name, public:boolean}` ; `GET` list
- `POST /storage/v1/:ref/buckets/:bucket/upload` (api key, multipart field `file`) → `{path, url}`
- `GET /storage/v1/:ref/buckets/:bucket/:file...` download; `GET /storage/v1/:ref/buckets/:bucket/files` list
- `POST /functions/v1/:ref` (admin) `{slug, code}` ; `POST /functions/v1/:ref/:slug` (api key) `{...input}` → function result
- `WS /realtime/v1` — connect, send `{"type":"subscribe","project":"<ref>","table":"<table>"}`, receive `{"type":"change","event":"INSERT","table":"...","row":{...}}`

Errors: always JSON `{error: "<message>"}` with proper HTTP status (400 validation, 401 auth, 403 forbidden by policy, 404 not found, 429 rate limit, 500 server). Client mistakes (bad input, empty JSON body sent with a JSON content type, unknown column, plain string into a `jsonb` column, foreign-key violation) return `400` with a clear message, never `500`.

## 5. File layout

```
~/workspace/forgebase/
  SPEC.md  README.md  TRANSFER.md  LICENSE  .env.example
  backend/  (package.json, tsconfig, src/{index.ts, db.ts, auth.ts, env.ts, migrate.ts, realtime.ts, seed.ts, util.ts, routes/{admin.ts, audit.ts, batch.ts, functions.ts, googleAuth.ts, policies.ts, projectAuth.ts, secrets.ts, sql.ts, storage.ts, tables.ts}}, migrations/001_init.sql … 004_realtime_cap.sql, data/ not in git)
  dashboard/ (Vite React app, src/ pages: Login, Projects, Tables, Auth, Storage, Functions, ApiDocs, SQL Editor)
  docs/  (ARCHITECTURE.md, TESTING.md)
```

## 6. Sale package

Buyer receives: full source, `README.md` (1-command install: install Postgres, `npm install`, `psql < migrations`, `npm run start`), `.env.example`, `migrations/001_init.sql`, `TRANSFER.md` (domain options), `LICENSE` (full ownership transfer, MIT-style for the buyer). No seller account, no seller cloud, no subscription is part of the product.
