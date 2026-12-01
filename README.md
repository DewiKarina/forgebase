# ForgeBase — Self-Hosted Backend-as-a-Service (v0.1 MVP)

A from-scratch Supabase alternative, built to be **sold as a whole product**.
The buyer becomes the full owner: source code, database, domain choice — no
seller cloud, no subscription, no vendor lock-in.

**What it does:** Postgres database + auto REST API, Auth (email/password,
JWT), file Storage, Realtime (WebSocket), and Edge Functions — all in one
self-hosted package with a web dashboard.

**Target buyer:** global developers / small companies who want their own BaaS.
All UI and docs are in English.

## Quick start (buyer install, 1 command chain)

Prerequisites (all free): Node.js 20+, PostgreSQL 16, npm. No Docker, no
paid service, no Supabase component anywhere in the code.

```bash
# 1. Database
sudo apt-get install -y postgresql postgresql-contrib
sudo -u postgres psql -c "CREATE USER forgebase WITH PASSWORD 'forgebase123';"
sudo -u postgres psql -c "CREATE DATABASE forgebase OWNER forgebase;"
psql "postgresql://forgebase:forgebase123@localhost:5432/forgebase" \
  -f backend/migrations/001_init.sql

# 2. Backend
cd backend
cp .env.example .env   # edit DATABASE_URL + ADMIN_JWT_SECRET
npm install
npm run build
npm start              # http://localhost:3000  (or: npm run dev)

# 3. First admin (optional)
ADMIN_EMAIL=admin@example.com ADMIN_PASSWORD='a-strong-password' npm run seed

# 4. Dashboard
cd ../dashboard
npm install
npm run build          # output to dist/, served automatically by the backend at /
npm run dev            # or dev server on http://localhost:5173
```

Verify with the included suite (needs the backend running):

```bash
cd backend && ./test-e2e.sh   # 30 checks: auth, projects, tables, CRUD, storage, functions, realtime
```

## Deploy on Render (free demo)

The repo ships a Render Blueprint (`render.yaml`): one free Node web
service + one free Postgres database. No paid service is involved.

```bash
# In the Render dashboard: New → Blueprint → pick this repo.
# Render creates the web service + database from render.yaml.
# Then set these env vars on the web service (Environment tab):
#   ADMIN_EMAIL     — e.g. admin@example.com  (optional: auto-creates admin)
#   ADMIN_PASSWORD  — a strong password (min 8 chars, same condition)
# DATABASE_URL is injected automatically; ADMIN_JWT_SECRET is generated.
# Deploy, then open https://<your-service>.onrender.com — the dashboard
# is served by the backend at /.
```

Free-plan limits to know: the web service sleeps after inactivity
(first load is slow), storage files live on ephemeral disk (lost on
redeploy — use it for demo, not as permanent file storage), and the
free Postgres expires 90 days after creation. `scripts/render-build.sh`
and `scripts/render-start.sh` run the migration and (optionally) seed
the admin; `scripts/backup.sh` dumps the database + storage locally.

## Layout

```
SPEC.md            product spec + API contract
README.md          this file
TRANSFER.md        ownership transfer + the 2 domain options
LICENSE            buyer ownership licence
.env.example       root env template
render.yaml        Render Blueprint (free web service + free Postgres)
scripts/           render-build.sh, render-start.sh, backup.sh
deploy/            Caddy / Nginx / systemd configs for a VPS deploy
backend/           Node.js + TypeScript + Fastify API (src/, migrations/001_init.sql)
dashboard/         React + Vite + Tailwind admin console
docs/              backend-e2e.md (team test log), verification.md (coordinator re-test)
data/              local storage files (created at runtime, not shipped)
```

## Features (MVP)

- **Projects** — each project is a Postgres schema `p_<slug>` with its own
  API key (`fbk_…`), anon key (`fba_…`) and JWT secret.
- **Database engine** — create tables via API/dashboard, auto REST CRUD
  (`GET/POST/PATCH/DELETE`) with filter (`col=eq.val`, `ne/gt/gte/lt/lte/like`),
  sort, pagination, type validation.
- **Auth** — admin signup/login (bcrypt, JWT 15 min + rotating refresh 7 d),
  per-project end-user signup/login/me.
- **Storage** — buckets (public/private), multipart upload to local disk,
  metadata in Postgres, key/JWT-gated private download.
- **Realtime** — WebSocket subscribe to a table; INSERT/UPDATE/DELETE events
  via Postgres trigger + `LISTEN/NOTIFY`, with write-path broadcast fallback.
- **Edge Functions** — deploy JS (function body, `input` + `ctx` in scope),
  run in a Node `vm` sandbox (5 s timeout), invoke over HTTP.

## What is NOT included (known gaps, see docs/verification.md)

- Google OAuth is a stub only (does not break when unset; not wired up).
- No API-key retrieval/rotation endpoint — keys are shown once at project
  creation; save them. No end-user list endpoint, no file-delete endpoint,
  no list-functions endpoint. Edge-function code is a function body, not an
  ES module (`return {...}`, `input`/`ctx` in scope).
- No Docker image, no HTTPS/reverse-proxy config — the buyer adds those
  for production (or asks for them as paid follow-up work). See
  `deploy/` for Caddy/Nginx/systemd examples and `render.yaml` for a
  free Render demo deploy. A local backup script is included
  (`scripts/backup.sh`).
- The dashboard UI was verified via build + HTTP 200 + API-equivalent curl
  calls, but **not** via a live-browser click-through. Do a browser pass
  before showing it to a buyer.
