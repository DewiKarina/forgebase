# ForgeBase — SPEC (MVP v0.1)

**What it is:** A self-hosted Backend-as-a-Service, a from-scratch Supabase alternative built to be **sold as a whole product** (buyer becomes full owner). Not a SaaS, not a template, not operated by the seller after sale.
**Target buyer:** Global developers / small companies who want their own BaaS. Judged on function, priced in USD.
**Live domain:** `forge.sbmedia.my.id` (subdomain of `sbmedia.my.id`, owned by seller). On sale, buyer chooses: (1) take the subdomain/domain with it, or (2) bring their own domain — see `TRANSFER.md`.

## 1. Scope MVP (what must work end-to-end)

| Feature | MVP behaviour |
|---|---|
| Admin / account | Signup + login (email/password, bcrypt, JWT access 15 min + refresh 7 d). One admin account seeds the system. |
| Projects | Create/list/delete project. Each project = one Postgres schema `p_<slug>` + one API key (`fbk_<random>`) + one anon key. |
| Auth (end-user) | Per project: signup/login end users, bcrypt, JWT signed per-project secret, `GET /auth/me`. Google OAuth optional, stubbed via generic OAuth env vars, must not break if unset. |
| Database engine | Per project: create table via API/dashboard (name, columns `{name,type,nullable,primary?}`), list tables, insert/select/update/delete rows. Types: `text, integer, real, boolean, timestamp, jsonb, uuid`. Auto REST: `GET/POST/PATCH/DELETE /api/v1/<project_ref>/tables/<table>` with `?select=`, `?filter col=eq.val`, `?order=col.asc/desc`, `?limit=&offset=`. Validate types server-side. Reject bad identifiers (only `[a-z0-9_]`). |
| Storage | Buckets per project (public/private). Upload (multipart) to local filesystem `~/workspace/forgebase/data/storage/<project>/<bucket>/`, metadata in Postgres. Download via `/storage/v1/<project>/<bucket>/<file>` (public = open, private = requires project API key or user JWT). List/delete files. |
| Realtime (minimal) | WebSocket `/realtime/v1` — client subscribes `table:<project>:<table>`; server emits `INSERT/UPDATE/DELETE` events. Implementation: Postgres trigger + `pg_notify` on channel `forge_changes` + a single `LISTEN` connection in the backend. If LISTEN is unavailable, fallback: emit from the write path (same process) — event must still arrive. |
| Edge Functions (minimal) | Per project: deploy JS function via API (`{slug, code}`), stored in Postgres, run in Node `vm` with 5 s timeout, no `require`/network except `fetch` to the project's own DB API. Invoke via `POST /functions/v1/<project>/<slug>`. |
| Dashboard | React + Vite + Tailwind: login, project list, table manager (create table, view/insert rows), Auth users list, Storage buckets/files, API keys + curl examples, Edge Function editor/deploy. All in English. |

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
  |-- schema `forge` : meta tables (admins, projects, project_tables, users, buckets, files, functions)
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
- `POST /api/v1/:ref/tables` (admin, body `{name, columns:[{name,type,nullable}]}`) → `{table}`
- `GET /api/v1/:ref/tables` (admin or api key) → `[{name, columns}]`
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

Errors: always JSON `{error: "<message>"}` with proper HTTP status (400 validation, 401 auth, 404 not found, 500 server).

## 5. File layout

```
~/workspace/forgebase/
  SPEC.md  README.md  TRANSFER.md  LICENSE  .env.example
  backend/  (package.json, tsconfig, src/{index.ts, db.ts, auth.ts, projects.ts, tables.ts, storage.ts, realtime.ts, functions.ts}, migrations/001_init.sql, data/ not in git)
  dashboard/ (Vite React app, src/ pages: Login, Projects, Tables, Auth, Storage, Functions, ApiDocs)
  docs/  (E2E test log)
```

## 6. Sale package

Buyer receives: full source, `README.md` (1-command install: install Postgres, `npm install`, `psql < migrations`, `npm run start`), `.env.example`, `migrations/001_init.sql`, `TRANSFER.md` (domain options), `LICENSE` (full ownership transfer, MIT-style for the buyer). No seller account, no seller cloud, no subscription is part of the product.
