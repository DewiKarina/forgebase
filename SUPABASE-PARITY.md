# Supabase Parity Checklist — ForgeBase

Source: Supabase official feature list
(https://raw.githubusercontent.com/supabase/supabase/master/apps/docs/content/guides/getting-started/features.mdx,
fetched 2026-12-02) + Supabase docs "The Supabase way to build".
Rule from the user: record EVERYTHING Supabase has, build what is missing,
perfect what exists but is incomplete. No decoration, no mock data, no fake
features. If a feature genuinely cannot exist in a self-hosted single-server
product that is sold as source code, say so honestly in the docs instead of
faking it.

Status key: HAVE / PARTIAL / MISSING / CLOUD-ONLY (honest out of scope).

## 1. Database
| # | Supabase feature | ForgeBase status | Notes |
|---|---|---|---|
| 1.1 | Full Postgres database | HAVE | Postgres 16, per-project schema |
| 1.2 | Vector database (pgvector) | HAVE | `vector` column type with dimensions + similarity search (`<=>`); `postgresql-16-pgvector` 0.6.0 installed. Note: vector is not a trusted extension — enabling it needs a superuser DB connection (or a one-time install by the Postgres superuser). |
| 1.3 | Auto-generated REST API | HAVE | Filter/sort/pagination/type validation. Filters are validated before Postgres sees them (bad UUID / empty / wrong-type values → 400, never 500, E2E step 123); jsonb accepts JSON-encoded strings and arrays via REST (E2E step 122); list pagination works past 1000 rows with limit/offset (E2E step 125). |
| 1.4 | Auto-generated GraphQL API | HAVE | Basic GraphQL per project (query tables, filter args, orderBy/limit/offset); same RLS + column-privilege enforcement as REST; queries only, no mutations. |
| 1.5 | Database webhooks | HAVE | INSERT/UPDATE/DELETE POST with HMAC-SHA256 signature, 3 retries, delivery log; dashboard page with test-send. |
| 1.6 | Vault (secrets + encryption) | HAVE | `vault.encrypt` / `vault.decrypt` (pgcrypto) via SQL; server secrets in `forge.project_secrets` unchanged. |
| 1.7 | Replication / Pipelines | CLOUD-ONLY | Needs a warehouse destination; document as not included |
| 1.8 | Table Editor | HAVE | Spreadsheet-style rows, ALTER, FK |
| 1.9 | SQL Editor | HAVE | Console SQL + saved queries (per console user, optional project scope; sidebar in the editor). |
| 1.10 | Database roles management | HAVE | List/create/drop Postgres roles; roles are database-global, not per-project (documented in SPEC). |
| 1.11 | Extensions management | HAVE | List installed extensions, enable/disable allowlisted ones (pgcrypto, uuid-ossp, pg_trgm, hstore, pg_stat_statements, vector if available). pg_stat_statements needs shared_preload_libraries to collect stats. |
| 1.12 | Database functions (RPC) | HAVE | Create/call/drop Postgres functions via API + dashboard (sql/plpgsql, strict validation). |
| 1.13 | Triggers | HAVE | Create/list/drop triggers per table in the Table Editor; function must be an existing RPC function returning trigger. |
| 1.14 | Indexes | HAVE | Create/drop indexes per table in the Table Editor (btree/hash/gin, unique). |
| 1.15 | Migrations / schema diff | HAVE | Export project schema as real SQL; apply a guarded multi-statement migration (project schema only, registry re-synced). No automatic schema diff. |
| 1.16 | Backups + Point-in-Time Recovery | PARTIAL | Per-project snapshot backup + restore works (pg_dump of the project schema + registry rows + storage tar, dashboard Backups page, E2E step 109); `scripts/backup.sh` is the full-instance disaster-recovery path. No scheduled daily backups and no PITR: real PITR needs WAL archiving, a manual server setup — documented in SPEC.md, not claimed. |
| 1.17 | Column privileges | HAVE | Per-column read/write grants per role; denied read strips the column, denied write is a 400 naming it. |

## 2. Auth
| # | Supabase feature | ForgeBase status | Notes |
|---|---|---|---|
| 2.1 | Email + password sign-in | HAVE | Per-project end-user auth |
| 2.2 | Email confirmation + password recovery | PARTIAL | Password recovery done: single-use hashed token (1 h), always-200 recover, reset revokes all sessions, mail via SMTP or outbox. Email confirmation on signup is NOT built (signup is immediate); the `confirm` template kind exists but no confirm flow. |
| 2.3 | Magic links (passwordless) | HAVE | Single-use token (1 h) emailed, verify returns a user JWT + session; MFA still required when enabled. Mail via SMTP or outbox. |
| 2.4 | Phone sign-in (SMS) | MISSING | Cut: needs a paid SMS provider account; no free testable path. See SPEC.md "Not included". |
| 2.5 | Social sign-in (Google, GitHub, Apple, Slack…) | PARTIAL | Console Google + GitHub OAuth done and presented as the main sign-in (Google `id_token` verified against Google's JWKS — RS256, issuer, audience, expiry; 501 when unconfigured, verified email match/create; mock-Google test `backend/test-google-oauth.sh` ALL PASS, E2E step 126). Refresh-token rotation returns the new refresh token and the dashboard auto-refreshes on 401 (E2E step 124). End-user per-project social sign-in cut: needs per-project OAuth app config. Apple/Slack not built. |
| 2.6 | SSO with SAML | MISSING | Cut: enterprise IdP integration; no testable IdP in this environment. |
| 2.7 | MFA (TOTP) | PARTIAL | End-user TOTP done (hand-implemented, enroll/verify/challenge, ±1 step). Console-user MFA not built. |
| 2.8 | CAPTCHA protection | HAVE | Optional Turnstile/hCaptcha on signup/login, verified server-side; no captcha required when unconfigured. |
| 2.9 | Auth hooks | HAVE | signup/login/password_reset hooks call a project edge function over local HTTP with `{event, user, project}`; delivery log with status + HTTP status. |
| 2.10 | Third-party auth (external JWT) | MISSING | Cut: needs an external issuer (JWKS) to test against; none available here. |
| 2.11 | User management | HAVE | List + delete + ban/unban + console-user password change + metadata merge + last-sign-in display; banned users get 401 on login. |
| 2.12 | Sessions management | HAVE | Sessions table (7 d), JWT `sid` claim, revoked/expired/missing session → 401; list + revoke endpoints. |
| 2.13 | Email templates | HAVE | Per-project confirm/reset/magic templates with {{link}} / {{email}}, console-user CRUD, built-in defaults; dashboard editor. |
| 2.14 | Server-side auth helpers | HAVE | `forgebase-js` auth client (see 7.1): signUp/signIn/MFA/recovery/magic link/getUser/signOut + onAuthStateChange. |

## 3. Storage
| # | Supabase feature | ForgeBase status | Notes |
|---|---|---|---|
| 3.1 | File storage (buckets) | HAVE | Public/private buckets, upload/download/list/delete |
| 3.2 | Storage policies (RLS on files) | HAVE | Per-bucket policies by role (anon/authenticated) in `forge.storage_policies`; console-user CRUD + dashboard Storage page; enforced on download/list/upload/delete; deny-anon-read = 403, allow-anon-read opens a private bucket; service role bypasses. E2E step 96. |
| 3.3 | Image transformations | HAVE | `?width=&height=&format=webp|jpeg|png` on download, via `sharp` 0.35.6 (installed and verified); aspect kept when one dimension given; output cached on disk keyed by content hash + params; non-image = 400, invalid params = 400. E2E step 97 asserts real dimensions via `file`. |
| 3.4 | Resumable uploads | HAVE | Manual chunks: init → chunk upload (raw bytes) → status (received/missing chunks) → complete assembles in order and verifies total size (`forge.resumable_uploads` + `forge.resumable_chunks`, chunks on disk under `.uploads/`). Dashboard uses the chunked path for files over 1 MB with real per-chunk progress. E2E step 98 proves interrupt → resume → byte-identical file (SHA-256). |
| 3.5 | S3 compatibility | HAVE | Minimal S3 endpoint under `/s3/v1/:ref/`: ListBuckets, ListObjectsV2, PutObject, GetObject, HeadObject, DeleteObject with S3-style XML. Auth is real AWS SigV4 verified with Node crypto (AccessKeyId = project ref, SecretAccessKey = project API key); `apikey` header also accepted as a documented ForgeBase extension. E2E step 99 proves a hand-computed SigV4 round-trip and that a bad signature is rejected 401. |
| 3.6 | CDN / Smart CDN | CLOUD-ONLY | Needs an edge network; document: buyer can put any CDN in front |
| 3.7 | Signed URLs | HAVE | `POST .../buckets/:bucket/signed-url` (API key or admin) returns a stateless HMAC-SHA256 URL (`?token=&expires=`); downloads a private file with no auth until expiry, then 403. Key = per-project JWT secret (never returned). E2E step 95 (2 s expiry, plus a key-leak check). |
| 3.8 | File metadata search | HAVE | List-files filters `?search=` (substring on path), `?mime=`, `?min_size=`, `?max_size=`; dashboard Storage page has a working search + filter box using that endpoint. E2E step 100. |

## 4. Realtime
| # | Supabase feature | ForgeBase status | Notes |
|---|---|---|---|
| 4.1 | Postgres Changes | HAVE | INSERT/UPDATE/DELETE over WebSocket |
| 4.2 | Broadcast | HAVE | Rooms/channels: join/broadcast/leave, relay to all other members (never echoed to sender), 1 MiB max message, 60 broadcasts/min/socket. E2E step 91. |
| 4.3 | Presence | HAVE | track + sync/join/leave events, full presence state per channel; user removed on socket close. E2E step 92. |
| 4.4 | Broadcast/Presence authorization | HAVE | `private:*` channels require a non-anon token (end-user JWT, project API key, or console JWT); table subscriptions resolve the token to a role and enforce RLS policies (deny-anon blocks the WS subscription with 403). E2E step 93. |
| 4.5 | Broadcast from database | HAVE | Every table change is also delivered as a broadcast to channel `db:<table>` with {table, row, old_row}. E2E step 94. |

## 5. Edge Functions
| # | Supabase feature | ForgeBase status | Notes |
|---|---|---|---|
| 5.1 | Edge Functions (deploy/invoke) | HAVE | Deploy/invoke + external fetch to any public http(s) URL with SSRF guard (private/loopback/metadata blocked, redirects re-checked), ctx.secrets usable as Authorization headers, 30 s timeout (EDGE_FUNCTION_TIMEOUT_MS). Verified live in E2E steps 54–58 against https://httpbin.org + https://postman-echo.com |
| 5.2 | NPM compatibility | HAVE | `require()` in the `vm` sandbox resolves only the allowlisted `uuid` and `dayjs` (real backend dependencies); anything else — especially Node internals `fs`, `child_process`, `http`, `net`, `path` — throws a clear error. Add a package with `npm install` + one allowlist line (`ALLOWED_REQUIRE_MODULES` in `functions.ts`); small pure-JS packages only. E2E step 104. |
| 5.3 | Scheduled functions (cron) | HAVE | Per-function 5-field cron (UTC) in `forge.function_schedules`; server-side ticker every 10 s invokes due functions with `ctx.trigger === 'cron'`; every run writes a log row + a run record in `forge.function_runs`; endpoints to set/clear/list schedules with last run / next run / last status; dashboard schedule form. E2E step 102 proves a real `* * * * *` run within 75 s. |
| 5.4 | Function logs | HAVE | Every invocation (manual, cron, hook) stores console output in `forge.function_logs` (level, message, invocation id, trigger; newest first, paginated) + a run record in `forge.function_runs`; secret values scrubbed to `[redacted]` before storage; dashboard log viewer. E2E step 101. |
| 5.5 | Function secrets | HAVE | ctx.secrets |
| 5.6 | Regional invocation | CLOUD-ONLY | Single-server product runs in one region; document honestly |
| 5.7 | Function versioning | HAVE | Every deploy appends a row to `forge.function_versions`; list/get-one-version endpoints; rollback deploys the old code as a NEW version, history never mutated; dashboard version history + rollback button. E2E step 103. |

## 6. Platform / Project management
| # | Supabase feature | ForgeBase status | Notes |
|---|---|---|---|
| 6.1 | Daily backups | PARTIAL | See 1.16: on-demand per-project backup + restore works (E2E step 109); no automatic daily schedule, no PITR. |
| 6.2 | Custom domains | HAVE | `DOMAIN` env (no scheme): reported by `GET /health` (`domain` field) and `GET /api/v1/instance`, used to build public URLs (auth email links) when `PUBLIC_URL`/`FRONTEND_URL` are unset. Deploy: point DNS A/AAAA at the server; `deploy/Caddyfile` reads the same `DOMAIN` variable (automatic HTTPS via Let's Encrypt), `deploy/nginx.conf` has the matching TLS + 80→443 config; step-by-step in `deploy/README.md`. Honest scope: real DNS propagation and a real public certificate can only be verified on a live server — E2E step 113 proves locally that a `DOMAIN`-configured instance answers on that host and reflects the domain in `/health`. |
| 6.3 | Network restrictions (IP allowlist) | HAVE | Per-project allowlist in `forge.project_ip_allowlist` (single IP or CIDR, IPv4/IPv6), console-user CRUD at `GET/POST/DELETE /api/v1/:ref/ip-allowlist`, dashboard Project Settings section. Enforced by a Fastify `preHandler` hook on project API + dashboard API routes: unlisted IP → 403 naming the client IP. Empty list = no restriction. The allowlist endpoints themselves are exempt (a bad entry can always be removed); OPTIONS preflight is exempt. Client IP is `req.ip` with `trustProxy: true` — leftmost `X-Forwarded-For` behind a proxy, socket address otherwise (documented in SPEC.md). E2E step 112: 127.0.0.1 passes, 203.0.113.0/24 blocks local requests, clearing restores access. |
| 6.4 | SSL enforcement | HAVE | `FORCE_HTTPS=true`: backend redirects plain HTTP to HTTPS (301, same host/path, `X-Forwarded-Proto` honoured so a TLS-terminating proxy never double-redirects) and sends `Strict-Transport-Security: max-age=31536000; includeSubDomains` on every response. Default off. Matching Caddy (HSTS) + nginx (80→443 + HSTS) config in `deploy/`, documented in `deploy/README.md`. E2E step 114: second instance with `FORCE_HTTPS=true` returns 301 + HSTS, proxied-https request is not redirected, default instance does not redirect. |
| 6.5 | Branching | CLOUD-ONLY | Needs cloud control plane; document as not included |
| 6.6 | Terraform provider | CLOUD-ONLY | Cloud control plane; document as not included |
| 6.7 | Read replicas | CLOUD-ONLY | Multi-region cloud; document as not included |
| 6.8 | Log drains | HAVE | Per-project HTTP endpoints receive audit-log entries as JSON batches (fire-and-forget, delivery log, optional secret header never returned); dashboard Project Settings page with test-send. E2E step 107. Drain URLs are console-user-configured and may point at a private target by design, same policy as webhooks. |
| 6.9 | MCP server | HAVE | `POST /mcp` — ForgeBase as an MCP server over Streamable HTTP (JSON-RPC 2.0, protocol 2024-11-05, hand-rolled, no extra dependency): `initialize`, `tools/list`, `tools/call`, `ping`. Tools run the real backend operation: `list_projects`, `create_project`, `list_tables`, `run_sql` (same guards as the SQL editor), `invoke_function`, `list_users`. Auth: console JWT or Management API token (`fbm_…`). Per-project IP allowlists enforced for tools with a `projectRef`. Honest scope: core JSON-RPC over HTTP only, no SSE streaming notifications (`GET /mcp` is 405). Dashboard Settings page documents the endpoint + client config. E2E step 115. |
| 6.10 | Usage / metrics dashboard | HAVE | Real counts per project: table row counts (real `SELECT count(*)`), storage bytes on disk + file counts, function invocations from `forge.function_runs`, end-user counts, audit writes, plus a daily request counter (`forge.usage_daily`, one row per project per day per route group, incremented by an `onResponse` hook). Endpoint `GET /api/v1/:ref/usage`, dashboard Usage page + Overview summary. E2E step 105. |
| 6.11 | Team management | HAVE | Roles on org membership: `owner` (everything incl. member management), `admin` (full project access, no member management), `viewer` (read-only: GETs allowed, any write → 403). Enforced in `auth.ts` (`getConsoleProjectAccess` + `requireProjectAccess`) and by a `preHandler` hook for the console user routes that only call the synchronous `requireConsoleUser()`, including the body-scoped routes (`POST /api/v1/sql`, `POST /api/v1/saved-queries`) — a viewer may only run read-only SQL through the SQL editor. Non-members get 404. Dashboard Organizations page has the member list with a role selector (owner can change roles / remove members). Known limit: `GET /projects/:ref` still requires ownership — org members use `GET /api/v1/org-projects/:ref` (the dashboard falls back to it). E2E step 111: viewer read OK / write 403, role change works, owner can delete, non-member 404. |
| 6.12 | Organizations | HAVE | `forge.organizations` (name, slug, owner_id) + `forge.org_members` (console_user_id, org, role); projects link via `forge.projects.org_id` (nullable). Endpoints: create/list/get/delete orgs, add/remove members (existing console users only, by email — no invites to nonexistent users), list org projects, transfer a project in/out (project owner only; moving in requires owner/admin membership of the target org). Dashboard Organizations page. E2E step 110: create org, add a second console user as member (org role `admin`), transfer a project into the org, member can see it. |
| 6.13 | Management API | HAVE | Personal access tokens for console users (`forge.management_tokens`, hashed, shown once at creation, revocable) authenticate a management namespace (`/api/v1/management/projects`: list/create/delete projects, get project, list keys) — no session JWT needed. Dashboard Settings page to create/revoke tokens. E2E step 108. |
| 6.14 | CLI | HAVE | `forgebase` CLI (cli/, dependency-free Node): login (auto token refresh), projects list/create/delete/keys, SQL, tables list/rows, functions deploy/list/invoke, users list. Verified by cli/test-cli.sh: ALL PASS against the live backend. Backup is not a CLI command yet (see 1.16). |
| 6.15 | Advisors (security/performance) | HAVE | Checks computed live from real data on demand (`GET /api/v1/:ref/advisors`): table with zero RLS policies (warning naming the table), table with no index besides the primary key (info), public bucket containing files (warning), project API key not rotated in over 90 days (info). Dashboard Advisors page. E2E step 106. |

## 7. Client libraries
| # | Supabase feature | ForgeBase status | Notes |
|---|---|---|---|
| 7.1 | JavaScript client library | HAVE | `forgebase-js` (clients/forgebase-js/, dependency-free, Node 20+ and browsers): auth (signup/login/MFA/recovery/magic link), query builder (select/insert/update/delete + filters), storage, functions, realtime, console client (projects/SQL/users/audit). Verified by clients/forgebase-js/test-client.mjs: ALL PASS against the live backend. |
| 7.2 | Flutter / Swift / Python clients | HAVE | Python client done: `clients/forgebase-py/` (Python 3 stdlib only, no pip dependencies): `create_client(url, ref, api_key)` with auth (signup/login/get_user/sign_out + recovery/magic link), query builder (select/insert/update/delete + eq/neq/gt/gte/lt/lte/like/order/limit/offset), storage (upload/download/list/remove), functions invoke, console client (projects/SQL/users/audit); every method returns `(data, error)` mirroring the JS client. Realtime is honestly OUT of scope for the Python client (stdlib has no WebSocket client) — documented in its README, not faked. Verified by `clients/forgebase-py/test-client.py`: ALL PASS against the live backend (E2E step 120). Flutter / Swift clients are not built — no request for them; the REST API is documented directly. |

## 8. Studio (dashboard) — already covered by v0.3, perfect what is weak
| # | Supabase feature | ForgeBase status | Notes |
|---|---|---|---|
| 8.1 | Multi-page console | HAVE | v0.3 |
| 8.2 | Table Editor spreadsheet view | HAVE | Spreadsheet view in the Table Editor: server-side text search (`?search=` across all columns — new row-list param, ILIKE on the text cast) + per-column `eq`/`neq`/`gt`/`gte`/`lt`/`lte`/`like` filters + click-a-header sort (`?order=col.asc|desc`), all sent to the real row-list endpoint (the UI never filters a fetched page client-side); inline row edit (click a cell → edit → save via PATCH `?id=eq.<id>`, errors shown); pagination. E2E step 116. |
| 8.3 | SQL Editor with saved queries | HAVE | Saved queries per console user (optional project scope), sidebar in the SQL Editor: load/run/delete (see 1.9). |
| 8.4 | API Docs with live try-it | HAVE | Try-it-out in the API Docs page: pick an endpoint (list tables/rows, insert row, signup, list users, invoke function, list buckets), fill table/slug/body params, send with the real project API key (or console JWT where the endpoint needs it), see the real HTTP status + response body. E2E step 117 asserts the exact requests the UI sends. |
| 8.5 | Logs viewer | HAVE | Logs page per project over the real stored logs: `GET /api/v1/:ref/logs?type=function|audit` — function logs (`forge.function_logs`, filters by function/level/trigger) and audit log (`forge.audit_log`, filters by action/admin), newest first, paginated, admin only. E2E step 118. |
| 8.6 | Reports / usage | HAVE | Usage page per project (real counts: rows, storage bytes, function invocations, requests by group/day) + Overview summary (see 6.10). |
| 8.7 | Settings per project | HAVE | Per-project settings, all enforced server-side (migration 011, `forge.projects.settings`): API settings — keys list + rotate + IP allowlist (already on the Project Settings page); Auth settings — `allow_signup` toggle enforced in signup (off → 403) + `password_min_length` (8–128, default 8); Storage settings — `max_upload_bytes` enforced on single-file upload (400 before any bytes are stored; chunked requests without a Content-Length header and resumable uploads are not pre-checked — documented in SPEC.md) + `default_bucket_public` for new buckets. Real `GET/PUT /api/v1/:ref/settings` endpoints, audited. E2E step 119. |
| 8.8 | Database → Roles/Extensions/Replication pages | PARTIAL | Roles + Extensions pages exist (see 1.10, 1.11). Replication is not included (see 1.7, CLOUD-ONLY). |
| 8.9 | Auth → Users/Policies/Templates pages | HAVE | Verified on disk 2026-12-02: all three already exist and are wired to real endpoints — Users (list, ban/unban, delete, password change, metadata merge in `AuthTab.tsx`), Policies (per-table RLS policies in the Table Editor), Templates (confirm/reset/magic editor in `AuthTab.tsx`, endpoints in `authExtras.ts`). The old "Templates missing (2.13)" note was stale (2.13 is HAVE with a dashboard editor); nothing was rebuilt. |
| 8.10 | Storage → Policies page | HAVE | Policies section in the Storage page: per-bucket allow/deny per role, enforced on download/list/upload/delete (see 3.2). |

## Priority order for the team
1. Finish edge-function internet access + secrets (in progress) — the brain.
2. Auth completeness: password recovery, magic links, MFA, user ban/sessions, email templates. — DONE (2026-12-02, E2E steps 60–69; cut honestly: phone/SMS, SAML, third-party JWT, per-project end-user social sign-in, console-user MFA — see SPEC.md "Not included").
3. Database completeness: webhooks, RPC functions, triggers, indexes, extensions, roles, saved SQL, GraphQL basic, vector. — DONE (2026-12-02, E2E steps 70–81; Vault + schema export/apply + column privileges included).
4. Realtime: Broadcast + Presence. — DONE (2026-12-02, E2E steps 90–94; 15 checks in backend/test-realtime.js).
5. Storage: signed URLs, policies, image transforms, resumable uploads, S3 compat.
6. Edge Functions: cron, logs, versioning, npm allowlist.
7. Platform: backups/restore UI, usage metrics, advisors, Management API, log drains — DONE 2026-12-02 (part A, E2E steps 105–109; no scheduled daily backups, no PITR). Platform access + orgs — DONE 2026-12-02 (part B, E2E steps 110–115: organizations, team roles, IP allowlist, custom domains, SSL enforcement, MCP server). Studio polish + Python client — DONE 2026-12-02 (priority 8, E2E steps 116–120: Table Editor spreadsheet view, API Docs try-it-out, Logs viewer, per-project settings, Python client; Auth Users/Policies/Templates verified already present). CLI, JS client and Python client libraries already HAVE.
8. Docs + SPEC + CHANGELOG updated for every item; E2E step for every new endpoint; no mock data anywhere; cut and list anything that cannot be built instead of faking it.
