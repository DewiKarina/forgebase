# Contributing

## Getting started

1. Install Node.js 20+ and PostgreSQL 16.
2. Create the database and apply the schema (see the root `README.md`,
   Quick start).
3. Copy `backend/.env.example` to `backend/.env` and set
   `ADMIN_JWT_SECRET` to a random value.

## Running locally

```bash
cd backend
npm install
npm run build
npm start            # backend on http://localhost:3000

cd ../dashboard
npm install
npm run dev          # dashboard dev server on http://localhost:5173
```

The backend serves the dashboard production build from `dashboard/dist`
when it exists.

## Tests

Run the end-to-end suite with the backend running on port 3000:

```bash
cd backend
./test-e2e.sh
```

See `docs/TESTING.md` for what the suite covers. All 30 checks must
pass before submitting a change.

## Code style

- TypeScript, 2-space indent, LF line endings, UTF-8 (see
  `.editorconfig`).
- Keep API responses in the existing error shape: `{error: "<message>"}`.
- Keep the API contract in `SPEC.md` section 4 up to date with any
  endpoint change, and update `CHANGELOG.md`.
- Do not add paid services, hosted components, or dependencies that
  require a subscription. ForgeBase is built only on free, open-source
  components.
