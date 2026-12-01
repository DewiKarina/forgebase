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
| Edge Functions | Deploy JavaScript function bodies per project and invoke them over HTTP. Sandboxed in Node `vm` (5 s timeout), with `fetch` access to the project's own database API. |
| Dashboard | Admin console: login, projects, tables and rows, auth test harness, storage, edge functions, and API docs with copyable curl examples. |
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
3000):

```bash
cd backend && ./test-e2e.sh   # 30 checks: auth, projects, tables, CRUD,
                               # storage, functions, realtime — see docs/TESTING.md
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

## API overview

Base URL `http://localhost:3000`. The full contract is in `SPEC.md`
section 4; the API reference is in `backend/README.md`.

- Admin: `POST /auth/admin/signup|login`, `POST /auth/refresh`,
  `POST /projects`, `GET /projects`, `DELETE /projects/:ref`
- Tables: `POST /api/v1/:ref/tables`, `GET /api/v1/:ref/tables`,
  auto REST `GET/POST/PATCH/DELETE /api/v1/:ref/tables/:table`
- End-user auth: `POST /auth/:ref/signup|login`, `GET /auth/:ref/me`
- Storage: `POST /storage/v1/:ref/buckets`, upload, download, list,
  delete
- Edge functions: `POST /functions/v1/:ref`, `POST
  /functions/v1/:ref/:slug`
- Realtime: `WS /realtime/v1`

Errors are always JSON `{error: "<message>"}`.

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
      functions.ts
      projectAuth.ts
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
runs 30 checks against a running backend and prints `E2E DONE` when
all of them pass. The negative checks (wrong password, invalid table
name, wrong row type, unauthenticated private download) are expected to
return `400`/`401` — those responses are the correct behaviour.

## Security

Change `ADMIN_JWT_SECRET`, the PostgreSQL password, and the first admin
password before any production use. No credentials are shipped in this
repository. See `SECURITY.md` for the full policy, including how to
report a vulnerability.

## Known limits

- Google OAuth is not wired up; auth is email/password only.
- Project API keys are returned only once, at project creation — save
  them then. There is no endpoint to retrieve or rotate a key.
- There is no admin endpoint to list a project's end users or list
  deployed functions.
- Edge functions are deployed as a function body (`input` and `ctx` in
  scope, `return` JSON), not as ES modules.
- Free-tier hosting limits apply on Railway and Render (see Deploy
  above); for permanent file storage, point storage at persistent disk
  or external storage.

## Licence and transfer

Licence: see `LICENSE`. Ownership transfer, including the two domain
options for the live website, is covered in `TRANSFER.md`. Version
history is in `CHANGELOG.md`.
