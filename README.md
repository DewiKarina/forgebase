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
| Projects | Create, list, and delete projects. Each project is a PostgreSQL schema (`p_<slug>`) with its own API key (`fbk_…`), anon key, and JWT secret. |
| Database | Create tables via API or dashboard; automatic REST CRUD with filtering (`col=eq.val`, `ne`/`gt`/`gte`/`lt`/`lte`/`like`), sorting, column selection, and pagination. Server-side type validation. |
| Auth | Admin signup/login (bcrypt, JWT access 15 min + rotating refresh 7 days). Per-project end-user signup/login with project-scoped JWTs. |
| Storage | Buckets (public/private), multipart upload to local disk, metadata in PostgreSQL, key-gated private downloads, file listing and deletion. |
| Realtime | WebSocket subscriptions with `INSERT`/`UPDATE`/`DELETE` change events, via PostgreSQL `LISTEN`/`NOTIFY` with a write-path broadcast fallback. |
| Edge Functions | Deploy JavaScript function bodies per project and invoke them over HTTP. Sandboxed in Node `vm` (5 s timeout), with `fetch` access to the project's own database API and `ctx.secrets` for the project's server secrets. |
| SQL Editor | Admin-only SQL endpoint and dashboard editor: read-only `SELECT`/`WITH` by default, writes only with `{allowWrite: true}`; single statements only, 5 s timeout, 1000-row cap, internal `forge` schema is read-only. |
| Row Level Security | Per-table policies (role `anon` / `authenticated`, operation, allow/deny, optional `column=value` filter). Admin JWT and project API key bypass; no policies means open access. |
| API keys | Retrieve keys with `GET /projects/:ref/keys` and rotate both keys plus the project JWT secret with `POST /projects/:ref/keys/rotate`. |
| End users | Admin-only paginated user list (`GET /auth/:ref/users`) and user delete. |
| Batch transactions | `POST /api/v1/:ref/batch` runs many inserts/updates/deletes in one Postgres transaction (all or nothing). |
| Server secrets | Per-project secrets (`forge.project_secrets`) for per-site credentials. Values are never returned over HTTP; edge functions read them as `ctx.secrets`. |
| Audit log | Every admin write (table, policy, key, secret, user, SQL write) is recorded in `forge.audit_log`, readable at `GET /api/v1/audit`. |
| Schema changes | Add/drop columns on existing tables (`ALTER TABLE`), and foreign keys with `ON DELETE CASCADE` / `SET NULL` / `RESTRICT`. Dropping a table also removes its policies and table-scoped secrets. |
| Rate limiting | 100 req/min on auth routes, 300 req/min elsewhere, configurable via `RATE_LIMIT_AUTH` / `RATE_LIMIT_GLOBAL`; 429 with `{error}`. |
| Google sign-in | Optional admin sign-in with Google (`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_REDIRECT_URI`); returns 501 when unconfigured, never a fake login. |
| Dashboard | Multi-page admin console with sidebar navigation (hash-routed, so every page has its own URL): Home overview with live stats, Projects, Audit Logs, Settings, and per project — Overview, Table Editor (rows, ALTER TABLE add/drop column, foreign keys, RLS policies), SQL Editor with run history, Authentication, Storage, Edge Functions, Secrets, live Realtime feed, API Docs, Project Settings. Every page calls the real backend — no mock data. |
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
cp .env.example .env   # edit DATABASE_URL and ADMIN_JWT_SECRET
npm install
npm run build
npm start              # http://localhost:3000 (or: npm run dev)

# 3. First admin
ADMIN_EMAIL=admin@example.com ADMIN_PASSWORD='a-strong-password' npm run seed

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
# audit log, foreign keys, rate limiting, long values — see docs/TESTING.md
```

## Deploy

- **Railway** — connect this repo; `railway.json` sets the build and
  start commands and the `/health` health check. Add a PostgreSQL
  service and set `DATABASE_URL`, `ADMIN_JWT_SECRET`, `ADMIN_EMAIL`,
  and `ADMIN_PASSWORD`.
- **Render** — in the Render dashboard, New → Blueprint → pick this
  repo. `render.yaml` creates one free Node web service and one free
  PostgreSQL database; `ADMIN_JWT_SECRET` is generated and
  `DATABASE_URL` is injected automatically. Set `ADMIN_EMAIL` and
  `ADMIN_PASSWORD` on the web service to create the first admin.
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

- Admin: `POST /auth/admin/signup|login`, `POST /auth/refresh`,
  `POST /projects`, `GET /projects`, `DELETE /projects/:ref`,
  `GET /projects/:ref/keys`, `POST /projects/:ref/keys/rotate`,
  `GET /api/v1/audit`
- Tables: `POST /api/v1/:ref/tables`, `GET /api/v1/:ref/tables`,
  auto REST `GET/POST/PATCH/DELETE /api/v1/:ref/tables/:table`,
  `POST/DELETE /api/v1/:ref/tables/:table/columns` (add/drop column),
  `POST /api/v1/:ref/batch` (multi-operation transaction)
- SQL editor: `POST /api/v1/sql` (admin only)
- Row Level Security: `GET/POST /api/v1/:ref/tables/:table/policies`,
  `DELETE /api/v1/:ref/tables/:table/policies/:id`
- Server secrets: `GET/POST /api/v1/:ref/secrets`,
  `DELETE /api/v1/:ref/secrets/:key` (values are never returned)
- End-user auth: `POST /auth/:ref/signup|login`, `GET /auth/:ref/me`,
  `GET /auth/:ref/users`, `DELETE /auth/:ref/users/:id` (admin only)
- Storage: `POST /storage/v1/:ref/buckets`, upload, download, list,
  delete
- Edge functions: `POST /functions/v1/:ref`, `GET /functions/v1/:ref`,
  `POST /functions/v1/:ref/:slug` (invoke; `ctx.secrets` holds the
  project's server secrets)
- Google sign-in (admin): `GET /auth/admin/google/url`,
  `GET /auth/admin/google/callback`
- Realtime: `WS /realtime/v1`

Errors are always JSON `{error: "<message>"}`. Client mistakes (bad
input, empty JSON body, unknown column) return `400`, never `500`.

## Google sign-in (optional)

Admin sign-in with Google is implemented but unconfigured by default.
To enable it:

1. In [Google Cloud Console](https://console.cloud.google.com/),
   create a project, enable the Google Identity API, and create an
   OAuth 2.0 Client ID (type: Web application).
2. Add the authorized redirect URI
   `https://your-domain/auth/admin/google/callback`.
3. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and
   `GOOGLE_REDIRECT_URI` in the backend environment and restart.
4. The dashboard login page then shows an enabled "Sign in with
   Google" button. Signing in matches or creates an admin account by
   email.

Without those variables the OAuth endpoints return `501 "Google OAuth
not configured"` and the button is disabled with that explanation — a
login is never faked.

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
      admin.ts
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
runs 53 checks against a running backend and prints `E2E DONE` when
all of them pass. The negative checks (wrong password, invalid table
name, wrong row type, unauthenticated private download, denied RLS
policy, failed batch rollback) are expected to return
`400`/`401`/`403` — those responses are the correct behaviour.

## Security

Change `ADMIN_JWT_SECRET`, the PostgreSQL password, and the first admin
password before any production use. No credentials are shipped in this
repository. See `SECURITY.md` for the full policy, including how to
report a vulnerability.

## Known limits

- Google OAuth is implemented but unconfigured by default; until
  `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_REDIRECT_URI`
  are set, auth is email/password only (see "Google sign-in" above).
- Row Level Security is basic: per-table allow/deny per role with an
  optional single `column=value` filter. There is no row-ownership
  expression language and no per-row policy on the dashboard beyond
  that filter.
- Foreign keys work only inside one project (cross-project references
  are not supported), and there is no migration UI beyond add/drop
  column.
- Edge functions are deployed as a function body (`input` and `ctx` in
  scope, `return` JSON), not as ES modules.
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
