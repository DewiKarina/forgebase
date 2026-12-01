# Architecture

ForgeBase is a self-hosted Backend-as-a-Service: one Node.js backend, one
PostgreSQL database, and a static React dashboard served by the backend.
There is no external cloud service involved in running it.

```
Dashboard (React + Vite, static build served by the backend at /)
        |
Backend (Node.js + TypeScript + Fastify, port 3000, single process)
  |-- /auth/*         admin + per-project end-user auth
  |-- /api/v1/*       project + table management + auto REST CRUD
  |-- /storage/v1/*   buckets + files (local disk)
  |-- /functions/v1/* edge function deploy/invoke
  |-- /realtime/v1    WebSocket
        |
PostgreSQL
  |-- schema `forge` : metadata (admins, projects, tables, users,
  |                       buckets, files, functions)
  |-- schema `p_<slug>` per project: that project's user tables
```

## Backend

`backend/src/` is plain TypeScript on Fastify with the `pg` driver and
hand-written SQL. There is no ORM and no generated API layer.

- `index.ts` — bootstrap, error shape (`{error}`), static serving of the
  dashboard build.
- `env.ts` — environment configuration.
- `db.ts` — PostgreSQL connection pool and the `LISTEN` client used by
  Realtime.
- `auth.ts` — admin JWT and refresh tokens, project API keys, per-project
  end-user JWTs.
- `realtime.ts` — WebSocket server for `/realtime/v1` and change
  broadcasting.
- `util.ts` — identifier validation, column types, API errors.
- `seed.ts` — creates the first admin account (`npm run seed`).
- `migrate.ts` — applies the schema migration (`npm run migrate`).
- `routes/` — one module per API area: `admin.ts`, `tables.ts`,
  `projectAuth.ts`, `storage.ts`, `functions.ts`.

The schema is defined in `backend/migrations/001_init.sql` and applied
with `psql` or with `npm run migrate`. Migrations are idempotent, so
applying them again is safe.

## Projects and isolation

Each project is a PostgreSQL schema named `p_<slug>` with its own API
key (`fbk_…`), anon key (`fba_…`), and JWT secret. Project tables are
created inside that schema, so projects never share tables. A project
key (or an end-user JWT for that project) is required to read or write
its data.

## Database engine

Tables are created through the API or the dashboard. Every table gets
an `id` (UUID primary key) and a `created_at` column automatically.
Column types are `text`, `integer`, `real`, `boolean`, `timestamp`,
`jsonb`, and `uuid`; values are validated server-side and identifiers
must match `[a-z0-9_]`. The auto REST API supports filtering
(`col=eq.val`, plus `ne`, `gt`, `gte`, `lt`, `lte`, `like`), sorting,
column selection, and `limit`/`offset` pagination.

## Auth

Admin accounts use email/password with bcrypt hashing. Admin access
tokens are JWTs valid for 15 minutes, refreshed with rotating refresh
tokens valid for 7 days. End users are per project: they sign up and
log in against a project, and their JWTs are signed with that project's
own secret. Google OAuth is not wired up; the backend accepts optional
OAuth environment variables but works without them.

## Storage

Buckets are per project and marked public or private. Files are stored
on the local filesystem under `data/storage/<project>/<bucket>/`, with
metadata in PostgreSQL. Public files download without credentials;
private files require a project API key or an end-user JWT.

## Realtime

Clients connect to `WS /realtime/v1` and subscribe to a table. Change
events (`INSERT`, `UPDATE`, `DELETE`) are produced by a PostgreSQL
trigger that calls `pg_notify` on the `forge_changes` channel, which the
backend listens to with a single `LISTEN` connection. If `LISTEN` is
unavailable, the backend also broadcasts from the write path, so events
still arrive.

## Edge Functions

Functions are deployed per project as a JavaScript function body stored
in PostgreSQL and invoked over HTTP. They run in a Node `vm` sandbox
with a 30-second timeout (`EDGE_FUNCTION_TIMEOUT_MS`) and no `require`.
`fetch` can call the project's own database API, with the API key
injected, and any public http(s) URL. External targets are SSRF-checked
first (see `backend/src/ssrf.ts`): the hostname must resolve to public
IPs only, and every redirect hop is re-checked. The function body
receives `input` (the request JSON body) and `ctx`
(`ctx.project`, `ctx.baseUrl`, `ctx.secrets`) and returns JSON.

## Dashboard

`dashboard/` is a React 19 + Vite + Tailwind CSS app. It is a static
build (`npm run build` produces `dist/`), which the backend serves at
`/`. It provides admin login, project management, table and row
management, an end-user auth test harness, storage buckets and files,
edge function deploy/invoke, and API documentation with copyable curl
examples. See `dashboard/README.md`.
