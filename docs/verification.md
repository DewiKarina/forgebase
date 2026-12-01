# Coordinator verification (independent re-test, 2026-12-01 ~23:32 WIB)

Done by the coordinator after both teams finished — not just trusting their logs.

## What I ran myself
- `cd backend && npm run build` — PASS (tsc clean).
- Started backend (`npm start`, port 3000) — `GET /health` → `{"ok":true,"service":"forgebase","version":"0.1.0"}`.
- `GET /` → HTTP 200, real dashboard HTML (`ForgeBase — Admin Console`).
- Re-ran `backend/test-e2e.sh` in full — all 30 steps returned their expected
  codes (health, admin signup/login/refresh, bad-password 401, project
  create, table create + bad-name 400 + wrong-type 400, 4 inserts, filter +
  pagination + order, PATCH, DELETE, end-user signup/login/me, public/private
  buckets, upload/download/list, private download 401 without key / 200 with
  key, edge fn `hello` → `{"hello":"world","got":{"name":"fikri"}}`,
  edge fn `count_todos` via fetch → `{"count":3}`, WebSocket INSERT change
  event received, project delete 204 + empty project list). Full raw log:
  `/tmp/forgebase-e2e.log`. (The 4 "fail" matches in a grep are the expected
  negative tests: 400/401.)
- `cd dashboard && npm run build` — PASS (Vite, 264 KB JS / 20 KB CSS).
- Ban check: `grep -ri supabase|gotrue|postgrest|firebase|auth0` over
  `backend/src`, `backend/package.json`, `dashboard/src`,
  `dashboard/package.json` — no banned component in code (only the words
  "Supabase alternative" in descriptions/README). Deps: fastify, pg,
  bcryptjs, jsonwebtoken, ws, @fastify/multipart, @fastify/cors + React/Vite/
  Tailwind. No Docker, no paid service.

## Live state at handover
- Postgres 16 cluster `16/main` ONLINE on localhost:5432, db `forgebase`.
- Backend RUNNING (node dist/index.js, port 3000, log /tmp/forgebase-server.log,
  pid file /tmp/forgebase-server.pid). Seeded demo admin
  `admin@forgebase.local` / `ForgeAdmin123` — change before any real use;
  `ADMIN_JWT_SECRET` in backend/.env is still the placeholder — change it.
- Test data: E2E left a few throwaway admin accounts; 0 projects remain
  (test project `my-app` deleted by the script).

## DNS check for the demo subdomain (NOT deployed)
- `dig forge.sbmedia.my.id` returns `198.18.97.44` and `sbmedia.my.id`
  returns `198.18.97.42` — a record for the subdomain appears to exist, but
  I did NOT verify it in the murah.co.id panel and did NOT deploy anything
  to it (no browser access in this subagent). Deploy guide: point
  `forge.sbmedia.my.id` at the demo server, run the backend with the
  dashboard build, terminate HTTPS at a reverse proxy (Caddy/Nginx) — none
  of that is set up yet.

## Known gaps (do not hide from the buyer)
1. Google OAuth is a stub only.
2. No key retrieval/rotation; no end-user list; no file-delete; no
   list-functions endpoint (dashboard team documented all four).
3. Edge-function code is a function body (`return {...}`, `input`/`ctx`),
   not an ES module.
4. Dashboard was NOT verified by a live-browser click-through (build +
   HTTP 200 + API-equivalent curl only). A browser pass is still needed.
5. No Docker image, no HTTPS/reverse-proxy config, no backup script.
6. Project refs allow hyphens (`my-app`); SPEC's `^[a-z0-9_]+$` rule was
   corrected by the backend team because the SPEC's own example used one.

## Re-check 2026-12-01 ~23:35 WIB (parent)
- Re-ran backend/test-e2e.sh: EXIT 0, 30 steps incl. realtime WS + edge functions.
- Dashboard dist serves real HTML at GET / (ForgeBase — Admin Console).
- Deploy pack added: deploy/README.md, deploy/Caddyfile, deploy/nginx.conf,
  deploy/forgebase.service, scripts/backup.sh.
- BLOCKED: demo deploy to forge.sbmedia.my.id. dig returns 198.18.97.44
  (proxy, curl returns "200 Connection Established"), VM has no public IPv4.
  Needs a public demo server IP + DNS A record change in murah.co.id panel.
