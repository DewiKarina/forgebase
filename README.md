# ForgeBase — Self-Hosted Backend-as-a-Service

ForgeBase is a complete Backend-as-a-Service you run on your own server:
PostgreSQL database with an automatic REST API, email/password auth,
file storage, realtime updates over WebSocket, and edge functions — with
a web dashboard to manage it all.

The buyer becomes the full owner: source code, database, and
documentation, with no seller cloud, no subscription, and no vendor
lock-in. See `TRANSFER.md` for the ownership transfer terms.

**Who it is for:** developers and small teams who want their own BaaS
instead of renting one — run it for your own apps, or offer it to your
own customers.

**Stack:** Node.js 20+ + TypeScript + Fastify, PostgreSQL 16, React 19 +
Vite + Tailwind CSS. Everything is free and open source; no hosted
service is used or required. See `docs/ARCHITECTURE.md` for how it fits
together.

## Features

| Feature | What you get |
|---------|--------------|
| Public landing page | Visitors see a public page at `/` with the real feature list and a live status line from `GET /health`. The console login lives at `#/login`; the console stays behind login. No fake testimonials, counts or prices anywhere. |
| Projects | Create, list, and delete projects. Each project is a PostgreSQL schema (`p_<slug>`) with its own API key (`fbk_…`), anon key, and JWT secret. |
| Database | Create tables via API or dashboard; automatic REST CRUD with filtering (`col=eq.val`, `ne`/`gt`/`gte`/`lt`/`lte`/`like`), server-side substring search (`?search=` across all columns), sorting, column selection, and pagination. Server-side type validation. Types include `vector` (with dimensions) when the `vector` extension is enabled. The Table Editor is a spreadsheet view: filter/sort server-side, click a cell to edit it in place. |
| Database webhooks | On INSERT/UPDATE/DELETE, POST `{event, project, table, record, old_record}` to a configured URL with an HMAC-SHA256 signature header, 3 retries, and a delivery log — never failing the original write. |
| Database functions | Create/call Postgres functions (SQL or PL/pgSQL) via API and dashboard; trigger functions attach to table triggers. |
| Triggers & indexes | Create/list/drop triggers and indexes per table from the API and the Table Editor. |
| GraphQL | Basic GraphQL endpoint per project (`POST /graphql/v1/:ref`): one type per table, filter args, `orderBy`/`limit`/`offset`, same policy/privilege enforcement as the REST API. |
| Vector search | `vector` column type (pgvector) + similarity search ordered by cosine distance (`POST .../tables/:table/similarity`). |
| Vault | SQL-side `vault.encrypt` / `vault.decrypt` (pgcrypto) for encrypted values, usable from the SQL editor and RPC functions. |
| Schema export & migrations | Export a project's schema as real SQL; apply a guarded multi-statement migration in one transaction (project schema only). |
| Column privileges | Per-column read/write grants per role (`anon`/`authenticated`): denied reads strip the column from results, denied writes are a 400 naming the column. |
| Extensions & roles | Enable/disable an allowlisted set of Postgres extensions; list/create/drop database roles (database-global, never superuser). |
| Saved SQL queries | Save named SQL snippets per console user (optionally per project) and load/run/delete them from the SQL Editor. |
| Auth | Public signup (`POST /auth/signup`, password 12+ chars) — anyone can create an account and use the dashboard, like Supabase. Every account is a plain console user: each user only sees and manages their own projects (plus org projects they belong to). Ownership is enforced server-side on every project route (non-members get 404, org viewers get 403 on writes). Console JWT access 15 min + rotating refresh 7 days. Per-project end-user signup/login with project-scoped JWTs. Password recovery (single-use emailed token, 1 h), magic links, MFA TOTP for end users, ban/unban + password/metadata management, session list + revoke, editable email templates, auth hooks that call edge functions, optional Turnstile/hCaptcha on signup/login. Mail via SMTP (nodemailer) or queued in the outbox when SMTP is unset. |
| GitHub sign-in | Optional console sign-in with GitHub (`GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` / `GITHUB_REDIRECT_URI`); returns 501 when unconfigured, never a fake login. |
| Storage | Buckets (public/private), multipart upload to local disk, metadata in PostgreSQL, key-gated private downloads, file listing and deletion. Signed URLs (time-limited HMAC download links for private buckets), per-bucket storage policies by role (anon/authenticated, enforced on download/list/upload/delete), on-the-fly image resize/format via `sharp` (`?width=&height=&format=`), resumable chunked uploads with resume (dashboard uses them for files over 1 MB), a minimal S3-compatible endpoint (`/s3/v1/:ref/`, real SigV4 auth), and file metadata search (`?search=&mime=&min_size=&max_size=`). CDN is not included (needs an edge network; put any CDN in front). |
| Realtime | WebSocket subscriptions with `INSERT`/`UPDATE`/`DELETE` change events (via PostgreSQL `LISTEN`/`NOTIFY` with a write-path broadcast fallback), plus Broadcast rooms, Presence tracking, `private:*` channel authorization, RLS enforcement on table subscriptions, and DB changes rebroadcast on `db:<table>`. |
| Edge Functions | Deploy JavaScript function bodies per project and invoke them over HTTP. Sandboxed in Node `vm` (30 s timeout, `EDGE_FUNCTION_TIMEOUT_MS`), with `fetch` to the project's own database API (api key injected) AND to any public http(s) URL — payment gateway, Google, WhatsApp API, any public API — with SSRF protection (private/loopback/link-local targets and redirects to them are blocked, HTTP 400). Secrets from `ctx.secrets` can be sent as `Authorization` headers. `require()` works only for the allowlisted packages `uuid` and `dayjs` (see "NPM compatibility" below); every other module — including Node internals (`fs`, `child_process`, `http`, `net`, `path`) — is rejected with a clear error. Every invocation stores its console output in `forge.function_logs` (log/error/warn/info/debug, newest first, secret values scrubbed to `[redacted]` before storage) and a run record in `forge.function_runs`; the dashboard Functions page has a real log viewer. Cron schedules (`forge.function_schedules`, standard 5-field cron in UTC) are evaluated by a server-side ticker every 10 s that invokes due functions with `ctx.trigger === 'cron'`; each cron run writes a log row and a run record, and the schedule shows last run / next run / last status. Every deploy appends a version row in `forge.function_versions`; rollback deploys the old code as a new version — history is never mutated. |
| SQL Editor | Console-user-only SQL endpoint and dashboard editor: read-only `SELECT`/`WITH` by default, writes only with `{allowWrite: true}`; single statements only, 5 s timeout, 1000-row cap, internal `forge` schema is read-only. Saved queries: named snippets per console user, loadable from the editor. |
| Row Level Security | Per-table policies (role `anon` / `authenticated`, operation, allow/deny, optional `column=value` filter). Console JWT and project API key bypass; no policies means open access. Per-column read/write privileges on top: denied reads strip the column from results, denied writes are a 400 naming the column. |
| API keys | Retrieve keys with `GET /projects/:ref/keys` and rotate both keys plus the project JWT secret with `POST /projects/:ref/keys/rotate`. |
| End users | Console-user-only paginated user list (`GET /auth/:ref/users`, with `banned`, `metadata`, `last_sign_in_at`) and user delete, ban/unban, password change and metadata edit (`PATCH /auth/:ref/users/:id`). |
| Sessions | Every login/signup creates a session (`forge.user_sessions`, 7 d); the JWT carries the session id (`sid` claim) and a revoked session invalidates its JWT. List at `GET /auth/:ref/sessions`, revoke at `DELETE /auth/:ref/sessions/:id`. |
| Email templates | Per-project templates for confirm/reset/magic-link emails (`forge.email_templates`, `{{link}}`/`{{email}}` placeholders) with console-user CRUD at `/api/v1/:ref/email-templates`; built-in defaults when no custom template exists. |
| Batch transactions | `POST /api/v1/:ref/batch` runs many inserts/updates/deletes in one Postgres transaction (all or nothing). |
| Server secrets | Per-project secrets (`forge.project_secrets`) for per-site credentials. Values are never returned over HTTP; edge functions read them as `ctx.secrets` and can send them to external APIs as `Authorization` headers. |
| Audit log | Every console-user write (table, policy, key, secret, user, SQL write) is recorded in `forge.audit_log`, readable at `GET /api/v1/audit`. |
| Usage / metrics | Real counts per project at `GET /api/v1/:ref/usage`: table row counts (real `SELECT count(*)`), storage files and bytes on disk, function invocations, end-user counts, audit writes, and daily request counts per route group (`forge.usage_daily`). Dashboard Usage page + Overview summary. |
| Advisors | Live security/performance checks at `GET /api/v1/:ref/advisors`: tables with no RLS policies, tables with no index besides the primary key, public buckets holding files, API keys not rotated in over 90 days. Dashboard Advisors page. |
| Log drains | Per-project HTTP endpoints receive audit-log entries as JSON batches (fire-and-forget, delivery log, optional secret header never returned). Dashboard Project Settings page with test-send. |
| Management API | Personal access tokens (`fbm_…`, hashed, shown once, revocable) authenticate `GET/POST/DELETE /api/v1/management/projects` and key listing — programmatic console access without a session JWT. Dashboard Settings page to create/revoke tokens. |
| Backups + restore | Per-project snapshot backup (`pg_dump` of the project schema + registry rows + storage tar under `backups/<ref>/<id>/`) with list/download/restore/delete, at `POST/GET /api/v1/:ref/backups` and `POST .../:id/restore`. Dashboard Backups page. No scheduled daily backups and no point-in-time recovery (real PITR needs WAL archiving — see SPEC.md). |
| Organizations & teams | Organizations group projects (`forge.organizations` + `forge.org_members`); projects move in/out with `POST /api/v1/projects/:ref/transfer` (project owner only). Member roles: `owner` (everything incl. member management), `admin` (full project access), `viewer` (read-only — any write is 403); non-members get 404. Members must be existing console users (no invites to nonexistent users). Dashboard Organizations page with member list, role selector, transfer, and delete. |
| IP allowlist | Per-project list of allowed client IPs/CIDRs (`forge.project_ip_allowlist`, `GET/POST/DELETE /api/v1/:ref/ip-allowlist`); empty list means no restriction. Enforced on the project API routes and dashboard API routes — an unlisted IP gets 403. Dashboard Project Settings section. |
| Custom domains | The instance's domain, not per-project: set `DOMAIN=forge.example.com` in `backend/.env`; the backend reports it in `GET /health` and `GET /api/v1/instance` and uses it for public URLs. Point DNS at the server; `deploy/Caddyfile` (automatic HTTPS) and `deploy/nginx.conf` are wired for it — see `deploy/README.md`. |
| SSL enforcement | `FORCE_HTTPS=true` in `backend/.env`: plain HTTP redirects 301 to HTTPS and every response carries `Strict-Transport-Security`; `X-Forwarded-Proto` is honoured behind a TLS-terminating proxy. Default off. Matching Caddy/nginx config in `deploy/`. |
| MCP server | `POST /mcp` — ForgeBase as an MCP server for AI tools over Streamable HTTP (JSON-RPC 2.0, protocol 2024-11-05): `initialize`, `tools/list`, `tools/call`, `ping`. Tools run the real operations: `list_projects`, `create_project`, `list_tables`, `run_sql`, `invoke_function`, `list_users`. Auth: console JWT or Management API token. No SSE streaming notifications. Dashboard Settings page documents the endpoint and client config. |
| Schema changes | Add/drop columns on existing tables (`ALTER TABLE`), and foreign keys with `ON DELETE CASCADE` / `SET NULL` / `RESTRICT`. Dropping a table also removes its policies and table-scoped secrets. |
| Rate limiting | 100 req/min on auth routes, 300 req/min elsewhere, configurable via `RATE_LIMIT_AUTH` / `RATE_LIMIT_GLOBAL`; 429 with `{error}`. |
| Google sign-in | Optional console sign-in with Google (`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_REDIRECT_URI`); returns 501 when unconfigured, never a fake login. |
| Dashboard | Multi-page console with sidebar navigation (hash-routed, so every page has its own URL): Home overview with live stats, Projects, Organizations, Audit Logs, Settings (incl. Management API tokens, MCP server, instance domain / force-HTTPS status), and per project — Overview (incl. usage summary), Usage, Advisors, Backups, Table Editor (rows, ALTER TABLE add/drop column, foreign keys, RLS policies, indexes, triggers, column privileges), SQL Editor with run history and saved queries, Database Functions, GraphQL, Schema export & migrations, Webhooks, Extensions, Roles, Authentication, Storage, Edge Functions, Secrets, live Realtime feed, API Docs, Project Settings (incl. log drains, IP allowlist). Every page calls the real backend — no mock data. |
| JavaScript client | `forgebase-js` (`clients/forgebase-js/`, dependency-free, Node 20+ and browsers): auth (signup/login/MFA/recovery/magic link), query builder, storage, functions, realtime, console client (projects/SQL/users/audit). Every method returns `{data, error}`. Tested by `clients/forgebase-js/test-client.mjs` against a live backend. |
| Python client | `forgebase-py` (`clients/forgebase-py/`, Python 3 stdlib only — no pip dependencies): `create_client(url, ref, api_key)` — auth, query builder (`from_`), storage, functions, console client. Every method returns `(data, error)`. Realtime is not included (the stdlib has no WebSocket client). Tested by `clients/forgebase-py/test-client.py` against a live backend. |
| Logs viewer | One Logs page per project over the real stored logs: edge-function console output (`forge.function_logs`, filter by function/level/trigger) and the audit log (`forge.audit_log`, filter by action/admin), newest first, paginated — `GET /api/v1/:ref/logs?type=function|audit`. |
| Per-project settings | Enforced settings at `GET/PUT /api/v1/:ref/settings` (dashboard Project Settings page): `allow_signup` (off → signup 403), `password_min_length` (default 8), `max_upload_bytes` (oversized upload → 413 on every upload path; null = 50 MiB default, 0 = explicitly unlimited; per-bucket override via `POST/PATCH /storage/v1/:ref/buckets/:bucket`), `default_bucket_public` (applied when a bucket is created without an explicit `public` flag). API settings (keys + rotate, IP allowlist) live on the same page. |
| API Docs try-it-out | The API Docs page has a live try-it-out: pick an endpoint, fill table/slug/body params, send with the real project API key (or console JWT) and see the real HTTP status + response body. |
| CLI | `forgebase` (`cli/`, dependency-free Node): login (auto token refresh), projects, SQL, tables, functions, users. Session in `~/.forgebaserc` (0600). Tested by `cli/test-cli.sh` against a live backend. |
| Deployment | Railway (`railway.json`), Render Blueprint (`render.yaml`), and VPS files (`deploy/` — Caddy, Nginx, systemd). Backup script included (`scripts/backup.sh`). |

## Quick start

Prerequisites: Node.js 20+, PostgreSQL 16, npm. No Docker and no paid
service is required.

```bash
# 1. Database
sudo apt-get install -y postgresql postgresql-contrib
sudo -u postgres psql -c "CREATE USER forgebase WITH PASSWORD 'forgebase123';"
sudo -u postgres psql -c "CREATE DATABASE forgebase OWNER forgebase;"
psql "postgresql://forgebase:forgebase123@localhost:5432/forgebase" \
  -f backend/migrations/001_init.sql

# 2. Backend
cd backend
cp .env.example .env   # edit DATABASE_URL and FORGE_JWT_SECRET
npm install
npm run build
npm start              # http://localhost:3000 (or: npm run dev)

# 3. First account
Start the backend and dashboard, open http://localhost:3000, and click
**Create an account** (or **Continue with Google**) — the first account
is a plain console user, like every other account. There is no
privileged account and no seeding step.

# 4. Dashboard
cd ../dashboard
npm install
npm run build          # output to dist/, served automatically by the backend at /
npm run dev            # or dev server on http://localhost:5173
```

Environment templates: `backend/.env.example` and
`dashboard/.env.example` (the only env templates in the repo). Never
commit a real `.env` — it is git-ignored.

Verify the install with the included suite (backend running on port
3000). The suite needs a raised global rate limit because it makes
~200 requests in under a minute — run the backend with
`RATE_LIMIT_GLOBAL=10000` for the test run; the auth limit stays at
its default 100 and is itself verified by step 43:

```bash
cd backend && RATE_LIMIT_GLOBAL=10000 npm start   # in one terminal
./test-e2e.sh                                      # in another terminal
# 53 checks: auth, projects, tables, CRUD, storage, functions,
# realtime, SQL editor, RLS, key rotation, users, secrets, batch,
# audit log, foreign keys, rate limiting, long values, password
# recovery, magic links, email templates, MFA, auth hooks, user
# management, sessions, GitHub OAuth 501, optional CAPTCHA, outbox
# — see docs/TESTING.md
```

## Deploy

- **Railway** — connect this repo; `railway.json` sets the build and
  start commands and the `/health` health check. Add a PostgreSQL
  service and set `DATABASE_URL` and `FORGE_JWT_SECRET`.
- **Render** — in the Render dashboard, New → Blueprint → pick this
  repo. `render.yaml` creates one free Node web service and one free
  PostgreSQL database; `FORGE_JWT_SECRET` is generated and
  `DATABASE_URL` is injected automatically. The first console user
  signs up in the dashboard (or via Google sign-in).
  Free-plan limits: the web service sleeps after inactivity (the first
  load is slow), files live on ephemeral disk (use it for trying it
  out, not as permanent file storage), and the free PostgreSQL expires
  90 days after creation.
- **VPS** — see `deploy/README.md` for a full install with Caddy
  (automatic HTTPS) or Nginx, plus a systemd service.

### Persistent storage

Storage files live on local disk (`STORAGE_DIR`, default
`data/storage`). On free tiers that disk is **ephemeral**: Railway
redeploys and Render free web services wipe it, so uploaded files are
lost on redeploy. For permanent file storage, mount persistent disk:

- **Railway** — add a Volume to the service and mount it at the
  storage path, then set `STORAGE_DIR` to that mount (see
  `deploy/README.md`, "Persistent storage"). Volumes are a paid
  feature on some plans; check the current Railway pricing before
  promising persistence.
- **Render** — attach a persistent disk to the web service and mount it
  at the storage path (see the comment in `render.yaml`); free
  services cannot attach disks.
- **VPS** — the disk is yours; `STORAGE_DIR` persists across restarts
  and is included in `scripts/backup.sh`.

This is not verified on a live Railway/Render volume by the project —
the note above describes the platform feature, not a tested setup.

## API overview

Base URL `http://localhost:3000`. The full contract is in `SPEC.md`
section 4; the API reference is in `backend/README.md`.

- Console: `POST /auth/signup` (public signup), `POST /auth/login` (shared login), `POST /auth/refresh`,
  `POST /projects`, `GET /projects`, `DELETE /projects/:ref`,
  `GET /projects/:ref/keys`, `POST /projects/:ref/keys/rotate`,
  `GET /api/v1/audit`
- Platform: `GET /api/v1/:ref/usage`, `GET /api/v1/:ref/advisors`,
  `GET/POST/DELETE /api/v1/:ref/log-drains` (+ `POST .../:id/test`,
  `GET .../:id/deliveries`), `POST/GET/DELETE /api/v1/management-tokens`,
  Management API (Bearer `fbm_…`): `GET/POST /api/v1/management/projects`,
  `GET /api/v1/management/projects/:ref/keys`,
  `DELETE /api/v1/management/projects/:ref`,
  `POST/GET /api/v1/:ref/backups`, `POST /api/v1/:ref/backups/:id/restore`,
  `GET /api/v1/:ref/backups/:id/download`, `DELETE /api/v1/:ref/backups/:id`
- Tables: `POST /api/v1/:ref/tables`, `GET /api/v1/:ref/tables`,
  auto REST `GET/POST/PATCH/DELETE /api/v1/:ref/tables/:table`,
  `POST/DELETE /api/v1/:ref/tables/:table/columns` (add/drop column),
  `POST /api/v1/:ref/batch` (multi-operation transaction)
- SQL editor: `POST /api/v1/sql` (console-user only)
- Row Level Security: `GET/POST /api/v1/:ref/tables/:table/policies`,
  `DELETE /api/v1/:ref/tables/:table/policies/:id`
- Server secrets: `GET/POST /api/v1/:ref/secrets`,
  `DELETE /api/v1/:ref/secrets/:key` (values are never returned)
- End-user auth: `POST /auth/:ref/signup|login`, `GET /auth/:ref/me`,
  `GET /auth/:ref/users`, `DELETE /auth/:ref/users/:id`,
  `PATCH /auth/:ref/users/:id` (console-user only), `POST /auth/:ref/recover`,
  `POST /auth/:ref/reset-password`, `POST /auth/:ref/magic-link`,
  `POST /auth/:ref/magic-link/verify`, `POST /auth/:ref/mfa/enroll|verify|challenge`,
  `GET /auth/:ref/sessions`, `DELETE /auth/:ref/sessions/:id`
- Email templates / outbox / auth hooks: `GET/POST/DELETE /api/v1/:ref/email-templates`,
  `GET /api/v1/:ref/outbox`, `GET/POST/DELETE /api/v1/:ref/auth-hooks`,
  `GET /api/v1/:ref/auth-hook-deliveries`
- Storage: `POST /storage/v1/:ref/buckets`, upload, download, list,
  delete; signed URLs (`POST .../buckets/:bucket/signed-url`), storage
  policies (`GET/POST/DELETE .../buckets/:bucket/policies`), image
  transforms (`?width=&height=&format=`), resumable uploads
  (`.../resumable/init|chunk|complete`), S3 endpoint (`/s3/v1/:ref/`,
  SigV4), file search filters (`?search=&mime=&min_size=&max_size=`)
- Edge functions: `POST /functions/v1/:ref`, `GET /functions/v1/:ref`,
  `POST /functions/v1/:ref/:slug` (invoke; `ctx.secrets` holds the
  project's server secrets; `fetch` reaches any public http(s) URL,
  SSRF-protected, 30 s timeout via `EDGE_FUNCTION_TIMEOUT_MS`),
  logs (`GET .../:slug/logs`, `GET .../:slug/runs`), versions
  (`GET .../:slug/versions`, `GET .../:slug/versions/:version`,
  `POST .../:slug/versions/:version/rollback`), cron schedules
  (`GET/POST/DELETE .../:slug/schedule`, `GET /functions/v1/:ref/schedules`).
  `require()` inside a function works only for the allowlisted `uuid`
  and `dayjs` packages; anything else is rejected with a clear error.
- Google sign-in (console-user): `GET /auth/google/url`,
  `GET /auth/google/callback`
- GitHub sign-in (console-user): `GET /auth/github/url`,
  `GET /auth/github/callback`
- Realtime: `WS /realtime/v1`

Errors are always JSON `{error: "<message>"}`. Client mistakes (bad
input, empty JSON body, unknown column) return `400`, never `500`.

## Google sign-in (optional)

Console sign-in with Google is implemented but unconfigured by default.
To enable it:

1. In [Google Cloud Console](https://console.cloud.google.com/),
   create a project, enable the Google Identity API, and create an
   OAuth 2.0 Client ID (type: Web application).
2. Add the authorized redirect URI
   `https://your-domain/auth/google/callback`.
3. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and
   `GOOGLE_REDIRECT_URI` in the backend environment and restart.
4. The dashboard login page then shows an enabled "Sign in with
   Google" button. Signing in matches or creates a console user account by
   email.

Without those variables the OAuth endpoints return `501 "Google OAuth
not configured"` and the button is disabled with that explanation — a
login is never faked.

## GitHub sign-in (optional)

Console sign-in with GitHub works the same way:

1. In GitHub → Settings → Developer settings → OAuth Apps, create an
   OAuth App with the Authorization callback URL
   `https://your-domain/auth/github/callback`.
2. Set `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, and
   `GITHUB_REDIRECT_URI` in the backend environment and restart.
3. The dashboard login page then shows an enabled "Sign in with
   GitHub" button. Signing in exchanges the code at
   `github.com/login/oauth/access_token`, fetches the verified email
   from `api.github.com/user/emails`, and matches or creates a console user
   account by email.

Without those variables the endpoints return `501 "GitHub OAuth not
configured"` and the button is disabled — a login is never faked.

## Auth email (password recovery, magic links)

Auth emails (password reset, magic link) are sent with nodemailer when
an SMTP server is configured:

```env
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USER=you@example.com
SMTP_PASS=your-smtp-password
SMTP_FROM=ForgeBase <noreply@example.com>
SMTP_SECURE=false
```

Without `SMTP_HOST`, mail is queued in the `forge.outbox` table
instead of sent (development mode) and the console user can read it at
`GET /api/v1/:ref/outbox` — the Auth page of the dashboard shows the
queue. The reset/magic-link URLs inside the emails are built from
`PUBLIC_URL` (or `FRONTEND_URL`, or the backend's own address).

Email templates are editable per project (kinds `confirm`, `reset`,
`magic`) at `GET/POST/DELETE /api/v1/:ref/email-templates`, with
`{{link}}` and `{{email}}` placeholders; without a custom template the
built-in default is used.

MFA (TOTP) for end users: `POST /auth/:ref/mfa/enroll` returns the
base32 secret and an `otpauth://` URL — no QR image is generated, so
the user types the secret into their authenticator app.
`POST /auth/:ref/mfa/verify {code}` enables MFA; a login with MFA
enabled answers `{mfa_required: true, mfa_token}` and the code is
exchanged at `POST /auth/:ref/mfa/challenge`.

Auth hooks: register an edge function for the `signup`, `login` or
`password_reset` event at `POST /api/v1/:ref/auth-hooks`; the function
is called with `{event, user: {id, email}, project}` and every delivery
is logged at `GET /api/v1/:ref/auth-hook-deliveries`.

Optional CAPTCHA on end-user signup/login: set `TURNSTILE_SECRET_KEY`
(or `HCAPTCHA_SECRET_KEY`) and clients must send a `captcha_token`
verified server-side; with neither set, no captcha is required.

### Console login from a project frontend (`EXTRA_CONSOLE_ORIGINS`)

Project frontends (e.g. a CMS panel on another domain) log in with a
console account through the global routes `/auth/login` and
`/auth/refresh`. Those routes carry no project ref in the URL, so a
project's `allowed_origins` cannot apply to them. To allow a frontend
on another origin to call them, list its origins (comma-separated) in
`EXTRA_CONSOLE_ORIGINS`:

```env
EXTRA_CONSOLE_ORIGINS=https://panel.example.com,https://app.example.com
```

Only the origins listed here — plus `PUBLIC_URL` / `FRONTEND_URL` /
`DOMAIN` — may call the console auth routes from a browser; values
that are not valid URLs are ignored. Without this, a panel on another
origin gets a failed CORS preflight on `/auth/login` and cannot log in.

## Project structure

```
.editorconfig
.gitignore
CHANGELOG.md
CONTRIBUTING.md
LICENSE
README.md
SECURITY.md
SPEC.md
TRANSFER.md
railway.json
render.yaml
backend/
  .env.example
  README.md
  migrations/
    001_init.sql
    002_policies.sql
    003_secrets_audit.sql
    004_realtime_cap.sql
  package-lock.json
  package.json
  src/
    auth.ts
    db.ts
    env.ts
    index.ts
    migrate.ts
    realtime.ts
    routes/
      console.ts
      audit.ts
      batch.ts
      functions.ts
      googleAuth.ts
      policies.ts
      projectAuth.ts
      secrets.ts
      sql.ts
      storage.ts
      tables.ts
    seed.ts
    util.ts
  test-e2e.sh
  test-ws.js
  tsconfig.json
dashboard/
  .env.example
  .oxlintrc.json
  README.md
  index.html
  package-lock.json
  package.json
  public/
    favicon.svg
    icons.svg
  src/
    App.tsx
    components/
      ui.tsx
    index.css
    lib/
      api.ts
    main.tsx
    pages/
      Login.tsx
      Projects.tsx
      project/
        ApiDocsTab.tsx
        AuthTab.tsx
        FunctionsTab.tsx
        ProjectDetail.tsx
        SqlTab.tsx
        StorageTab.tsx
        TablesTab.tsx
  tsconfig.app.json
  tsconfig.json
  tsconfig.node.json
  vite.config.ts
deploy/
  Caddyfile
  README.md
  forgebase.service
  nginx.conf
docs/
  ARCHITECTURE.md
  TESTING.md
scripts/
  backup.sh
  railway-build.sh
  railway-start.sh
  render-build.sh
  render-start.sh
```

## Testing

See `docs/TESTING.md`. The end-to-end suite (`backend/test-e2e.sh`)
runs 100+ numbered steps against a running backend and prints `E2E DONE` when
all of them pass. The negative checks (wrong password, invalid table
name, wrong row type, unauthenticated private download, denied RLS
policy, failed batch rollback) are expected to return
`400`/`401`/`403` — those responses are the correct behaviour.

## Security

Change `FORGE_JWT_SECRET`, the PostgreSQL password, and the first console user
password before any production use. No credentials are shipped in this
repository. See `SECURITY.md` for the full policy, including how to
report a vulnerability.

## Known limits

- Google OAuth is implemented but unconfigured by default; until
  `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_REDIRECT_URI`
  are set, auth is email/password only (see "Google sign-in" above).
  The same applies to GitHub OAuth (`GITHUB_*`).
- Without an SMTP server configured, auth emails (password reset,
  magic link) are queued in the `forge.outbox` table instead of sent;
  set `SMTP_HOST` and friends to send real mail.
- Phone/SMS sign-in, SAML SSO, third-party JWT (JWKS), per-project
  end-user social sign-in and console-user MFA are not included — see
  SPEC.md, "Not included".
- Row Level Security is basic: per-table allow/deny per role with an
  optional single `column=value` filter. There is no row-ownership
  expression language and no per-row policy on the dashboard beyond
  that filter.
- Foreign keys work only inside one project (cross-project references
  are not supported), and there is no migration UI beyond add/drop
  column.
- Edge functions are deployed as a function body (`input` and `ctx` in
  scope, `return` JSON), not as ES modules. Their `fetch` can call any
  public http(s) URL, but SSRF protection resolves the hostname first
  and blocks private/loopback/link-local targets and redirects to them;
  a hostile DNS record that flips between public and private (DNS
  rebinding) is not fully ruled out, because DNS is resolved once per
  redirect hop. `require()` inside a function is limited to the
  allowlisted packages `uuid` and `dayjs` (both installed as real
  backend dependencies). To allow another package: `npm install <name>`
  in `backend/`, then add one line to `ALLOWED_REQUIRE_MODULES` in
  `backend/src/routes/functions.ts`. Only small pure-JS packages belong
  on the allowlist — never Node internals (`fs`, `child_process`,
  `http`, `net`, `path`) and never packages that open sockets or spawn
  processes. Function logs are capped at 200 lines / 4000 characters
  per line per invocation, and secret values are scrubbed to
  `[redacted]` before storage — but a function that returns a secret
  in its own result still sends it to the caller, so never return
  `ctx.secrets` from a function.
- Realtime change events over `LISTEN`/`NOTIFY` are capped at 8000
  bytes: for very large rows the event carries only the row id plus
  `"truncated": true` — subscribers fetch the row themselves.
- Free-tier hosting limits apply on Railway and Render (see Deploy
  above); for permanent file storage, point storage at persistent disk
  or external storage.

## Licence and transfer

Licence: see `LICENSE`. Ownership transfer, including the two domain
options for the live website, is covered in `TRANSFER.md`. Version
history is in `CHANGELOG.md`.
