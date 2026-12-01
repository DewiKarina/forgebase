# ForgeBase Dashboard

Admin console for ForgeBase, a self-hosted Backend-as-a-Service. React
19 + Vite + TypeScript + Tailwind CSS. It implements the API contract in
`../SPEC.md` section 4.

## Run

```bash
npm install
npm run dev      # dev server on http://localhost:5173
npm run build    # production build -> dist/
npm run preview  # serve the production build locally
```

## Configuration

Copy `.env.example` to `.env` and adjust if the backend is not on
localhost:

```bash
cp .env.example .env
# VITE_API_URL=http://localhost:3000
```

The backend is expected at `VITE_API_URL` (default
`http://localhost:3000`). The dashboard is a static build; in
production the backend serves `dist/`.

## Pages

- **Login** — admin signup (`POST /auth/admin/signup`) and login
  (`POST /auth/admin/login`). The JWT is stored in localStorage.
- **Projects** — list (`GET /projects`), create (`POST /projects`; the
  returned `apiKey`/`anonKey` are shown once and saved in the browser),
  delete.
- **Project detail tabs**
  - **Tables** — list tables, create a table (dynamic columns: name +
    type `text|integer|real|boolean|timestamp|jsonb|uuid` + nullable),
    view rows (first 20), insert a row, delete a row (`?id=eq.<id>`).
    The backend adds `id` and `created_at` to every table, so `id`
    cannot be declared as a column.
  - **Auth** — end-user signup / login / `GET /auth/:ref/me` test
    harness.
  - **Storage** — create buckets (public/private), upload files
    (multipart, field `file`), list files, download links.
  - **Edge Functions** — deploy (`POST /functions/v1/:ref` with
    `{slug, code}`; the hello-world example is included) and invoke
    (`POST /functions/v1/:ref/:slug`) with JSON input and result
    display. Function code is a function body: it runs with `input`
    (the request JSON body) and `ctx` (`ctx.project`, `ctx.baseUrl`)
    in scope and must `return` JSON. Slugs must match `[a-z0-9_]`.
  - **API Docs** — project keys (with a paste-keys form, since the API
    returns them only once at creation) and copyable curl examples for
    table CRUD, end-user auth, and Realtime.

## Notes

- Project keys are returned only in the create response. The dashboard
  saves them in localStorage at creation and offers a paste-keys form
  in API Docs for projects created elsewhere.
- There is no admin endpoint to list a project's end users, list
  deployed functions, or delete a storage file from the dashboard; the
  corresponding API operations are likewise not part of this release.
  Storage file deletion is available through the backend API
  (`DELETE /storage/v1/:ref/buckets/:bucket/<file>`).
- Row updates and deletes address rows by `?id=eq.<id>`; every table
  has an auto-generated `id` primary key.
- File listing uses the project API key, and file objects expose
  `path`, `size`, `mime`, and `created_at`.
