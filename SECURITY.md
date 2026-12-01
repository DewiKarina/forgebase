# Security Policy

## Reporting a vulnerability

If you find a security issue in ForgeBase, please report it privately
to the seller or maintainer instead of opening a public issue. Include
a description of the issue, the affected version, and steps to
reproduce it if possible. You will receive a response confirming
receipt, and a fix will be released once the issue is verified.

## Before production use

Change these before exposing a ForgeBase install to the internet:

- `ADMIN_JWT_SECRET` in `backend/.env` — use a long, random value.
  The example value in `backend/.env.example` is a placeholder and
  must not be used in production.
- The PostgreSQL password in `DATABASE_URL`.
- The first admin password, created with `npm run seed` or through the
  dashboard signup. Never ship a default admin account.

## Notes

- No credentials, API keys, or secrets are shipped in this repository.
  `backend/.env` is git-ignored; only `backend/.env.example` and
  `dashboard/.env.example` are included, and they contain placeholders.
- Admin access tokens expire after 15 minutes; refresh tokens rotate
  and are stored hashed in the database.
- Project API keys are shown only once, at project creation. Store
  them securely; there is no endpoint to retrieve a lost key.
- Edge functions run in a Node `vm` sandbox with a 30-second timeout
  and no `require`. Their `fetch` can reach any public http(s) URL, but
  SSRF protection blocks private/loopback/link-local targets and
  redirects to them. Treat deployed function code as trusted input:
  only admins can deploy functions.
