# ForgeBase Dashboard

Admin console for ForgeBase — a self-hosted Backend-as-a-Service (from-scratch
Supabase alternative). React + Vite + TypeScript + Tailwind CSS. All free /
open-source, no Supabase components, no paid services, no Vercel.

Implements the API contract in `../SPEC.md` section 4 exactly.

## Run

```bash
npm install
npm run dev      # dev server on http://localhost:5173
npm run build    # production build -> dist/
npm run preview  # serve the production build locally
```

## Configuration

Copy `.env.example` to `.env` and adjust if the backend is not on localhost:

```bash
cp .env.example .env
# VITE_API_URL=http://localhost:3000
```

The backend is expected at `VITE_API_URL` (default `http://localhost:3000`).
The dashboard is a static build; in production the backend serves `dist/`.

## Pages

- **Login** — admin signup (`POST /auth/admin/signup`) and login
  (`POST /auth/admin/login`). The JWT is stored in localStorage.
- **Projects** — list (`GET /projects`), create (`POST /projects`, the returned
  `apiKey`/`anonKey` are shown once and saved in the browser), delete.
- **Project detail tabs**
  - **Tables** — list tables, create a table (dynamic columns: name + type
    `text|integer|real|boolean|timestamp|jsonb|uuid` + nullable), view rows
    (first 20), insert a row, delete a row (`?id=eq.<id>`).
  - **Auth** — end-user signup / login / `GET /auth/:ref/me` test harness.
    SPEC v0.1 has no admin endpoint to list end-users, so no user list is shown.
  - **Storage** — create buckets (public/private), upload files (multipart,
    field `file`), list files, download links. SPEC v0.1 has no delete-file
    endpoint, so no delete button is offered.
  - **Edge Functions** — deploy (`POST /functions/v1/:ref` with `{slug, code}`,
    hello-world example included) and invoke (`POST /functions/v1/:ref/:slug`)
    with JSON input and result display. SPEC v0.1 has no list-functions
    endpoint, so only functions deployed in the current session are listed.
  - **API Docs** — project keys (with a paste-keys form, since the API returns
    them only once at creation) and copyable curl examples for table CRUD,
    end-user auth and Realtime.

## Notes / contract gaps found (verified live against the backend 2026-12-01)

1. `GET /projects` returns no `apiKey`/`anonKey` — keys exist only in the
   create response. The dashboard saves them in localStorage at creation and
   offers a paste-keys form in API Docs for projects created elsewhere.
   Key rotation / re-issue is not in the SPEC.
2. No admin endpoint lists end-users (`GET /auth/:ref/users` does not exist).
3. No delete-file endpoint in the Storage contract (section 1 says "list/delete
   files", section 4 only defines list + download).
4. No list-functions endpoint in the Functions contract.
5. `PATCH`/`DELETE` rows use `?id=eq.<id>`, which assumes the primary key
   column is named `id` (true in practice: the backend auto-adds it).
6. **Table creation rejects a column named `id`** (`400 "column name reserved:
   id"`). The backend auto-adds `id` (uuid) and `created_at` to every table.
   The dashboard's create-table form no longer offers an `id` column.
7. **Function slugs allow only `[a-z0-9_]`** — `hello-world` is rejected with
   400. The dashboard defaults to `hello_world`.
8. **Edge-function code is a function body, not a module**: the deployed code
   runs with `input` (request JSON body) and `ctx` (`ctx.project`,
   `ctx.baseUrl`) in scope and must `return` JSON. An `export default
   function handler(...)` module does not match this. The dashboard's
   hello-world example uses the body style.
9. **File listing requires the project API key** — an admin JWT is rejected
   with 401 `invalid api key or token`. The dashboard lists files with the
   API key. File objects are `{id, path, size, mime, created_at}`
   (`size` is a string; the field is `path`, not `name`).
10. One transient anomaly: a `POST /projects {"name":"dashboard-test"}`
    returned 400 `name must produce a valid slug` once, then the identical
    request succeeded minutes later (backend was likely mid-restart at the
    time). Not reproduced since.
