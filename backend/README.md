# ForgeBase Backend

Self-hosted Backend-as-a-Service. Node.js 20+ + TypeScript + Fastify +
PostgreSQL. No hosted auth, database, storage, or realtime service is
used or required.

## Install

```bash
# 1. PostgreSQL (Ubuntu)
sudo apt-get install -y postgresql postgresql-contrib
sudo pg_ctlcluster 16 main start          # if the cluster is down
sudo -u postgres psql -c "CREATE ROLE forgebase LOGIN PASSWORD 'forgebase123';"
sudo -u postgres psql -c "CREATE DATABASE forgebase OWNER forgebase;"

# 2. Schema
psql "postgresql://forgebase:forgebase123@localhost:5432/forgebase" \
  -f migrations/001_init.sql

# 3. Backend
cp .env.example .env        # adjust secrets
npm install
npm run build
npm start                   # port 3000 (or: npm run dev for tsx watch)

# 4. First account
# Sign up in the dashboard (or Continue with Google) — there is no
# privileged account and no seeding step.
```

PostgreSQL listens on **localhost only** by default in the Ubuntu
package (`listen_addresses = localhost`), with `scram-sha-256` TCP auth
for `127.0.0.1/32` and `::1/128`.

## Layout

```
src/
  index.ts        bootstrap, error shape {error}, dashboard static serving
  env.ts          .env loader + config
  db.ts           pg pool + LISTEN client for realtime
  auth.ts         console JWT / refresh tokens / project api keys / user JWT
  realtime.ts     WebSocket /realtime/v1 + broadcast (LISTEN + write-path fallback)
  util.ts         identifier validation, column types, ApiError
  migrate.ts      apply the schema migration (npm run migrate)
  routes/
    console.ts    /auth/*, /projects
    tables.ts     table management + auto REST CRUD
    projectAuth.ts /auth/:ref/signup|login|me
    storage.ts    buckets + upload/download/list/delete
    functions.ts  edge function deploy/invoke (Node vm, 30 s timeout,
                  external fetch with SSRF protection)
    ssrf.ts       SSRF guard for external fetch (DNS resolution +
                  private/reserved IP blocklist)
migrations/001_init.sql   schema `forge` + helpers + notify trigger fn
test-e2e.sh       end-to-end test suite (see ../docs/TESTING.md)
test-ws.js        WebSocket helper used by test-e2e.sh
```

## API

Base `http://localhost:3000`. Full contract: `../SPEC.md` section 4.
Errors are always JSON `{error: "<message>"}` (400 validation, 401 auth,
404 not found, 500 server).

- Console: `POST /auth/signup|login {email,password}` →
  `{token, refreshToken, user}`; `POST /auth/refresh {refreshToken}` →
  `{token}`. Console JWT: 15 min, refresh token: 7 days (rotated, hashed
  in DB).
- Projects: `POST /projects` (console-user, `{name}`) →
  `{id, ref, name, apiKey, anonKey}`; `GET /projects`; `DELETE
  /projects/:ref`. Each project gets Postgres schema `p_<ref>`, api key
  `fbk_…`, anon key `fba_…`, and a per-project JWT secret. Project keys
  are returned only in the create response — save them at creation.
- Tables: `POST /api/v1/:ref/tables` (console-user, `{name, columns:[{name,
  type, nullable}]}`), types `text, integer, real, boolean, timestamp,
  jsonb, uuid`. Every table gets `id uuid PK default gen_random_uuid()`
  + `created_at`; `id` is reserved and cannot be declared as a column.
  Identifiers must match `^[a-z0-9_]+$`. `GET /api/v1/:ref/tables`
  lists them. Drop a whole table: `DELETE
  /api/v1/:ref/tables/:table/schema` (console-user).
- Auto REST (project api key via the `apikey:` header or `Bearer`, an
  end-user JWT is also accepted): `GET
  /api/v1/:ref/tables/:table?limit=20&offset=0&order=created_at.desc&<col>=eq.<val>`
  → `{data, count}`; `POST` insert → row (201); `PATCH ?id=eq.<id>` →
  updated rows; `DELETE ?id=eq.<id>` → `{deleted: n}`. Filters also
  support `ne/gt/gte/lt/lte/like`. `?select=col1,col2` limits columns.
- End-user auth: `POST /auth/:ref/signup|login {email,password}` →
  `{user, token}`; `GET /auth/:ref/me` (user JWT) → `{user}`. JWTs are
  signed with the project's own secret.
- Storage: `POST /storage/v1/:ref/buckets` (console-user, `{name, public}`);
  `GET` lists buckets. `POST
  /storage/v1/:ref/buckets/:bucket/upload` (api key, multipart field
  `file`) → `{path, url}`; files land on disk at
  `data/storage/<project>/<bucket>/<file>`, with metadata in Postgres.
  `GET /storage/v1/:ref/buckets/:bucket/<file>` downloads (public =
  open, private = api key or user JWT); `GET .../files` lists;
  `DELETE .../<file>` deletes. File listing requires the project API
  key.
- Edge functions: `POST /functions/v1/:ref` (console-user, `{slug, code}`)
  deploys (upsert). `POST /functions/v1/:ref/:slug` (api key,
  `{…input}`) runs the code as the body of `async (input, ctx) => { … }`
  in a Node `vm` with a 30 s timeout (`EDGE_FUNCTION_TIMEOUT_MS`,
  default 30000); the `return` value is the response.
  No `require`; `fetch` reaches the project's own database API
  (`/api/v1/<ref>/…`, api key injected) AND any public http(s) URL,
  with the caller's headers passed through unchanged — so a secret from
  `ctx.secrets` can be sent as an `Authorization` header to a payment
  gateway, Google, WhatsApp API, or any public API. SSRF protection
  (`src/ssrf.ts`) resolves the hostname before fetching and blocks
  private/loopback/link-local/reserved targets, re-checks every
  redirect hop (max 5), and rejects non-http(s) schemes; a blocked
  fetch answers HTTP 400 with the reason named. Slugs must match
  `[a-z0-9_]`.
- Realtime: `WS /realtime/v1` — send `{"type":"subscribe","project":
  "<ref>","table":"<table>"}`; receive `{"type":"change","event":
  "INSERT|UPDATE|DELETE","table":"…","row":{…}}`. Implemented with a
  Postgres trigger + `pg_notify` on channel `forge_changes`, plus a
  write-path broadcast fallback, so events arrive even if LISTEN fails.

## Dashboard

If `../dashboard/dist` exists (Vite build), the backend serves it
statically on `/` (API routes still take precedence). Without a build
it runs API-only.

## Testing

See `../docs/TESTING.md`. Run `./test-e2e.sh` from this directory with
the server on port 3000.
