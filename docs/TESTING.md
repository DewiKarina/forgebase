# Testing

ForgeBase ships an end-to-end test suite that exercises the backend over
real HTTP and WebSocket calls. No test framework is required: the suite is
a shell script plus a small Node helper.

## Running the suite

Prerequisites: PostgreSQL running with the `forgebase` database created
and the schema applied (see the root `README.md`, Quick start), and the
backend built and running on port 3000.

```bash
cd backend
npm run build
RATE_LIMIT_GLOBAL=10000 npm start   # in one terminal; serves http://localhost:3000
./test-e2e.sh                       # in another terminal
```

The suite makes ~200 requests in under a minute, so the backend is
started with a raised global rate limit (`RATE_LIMIT_GLOBAL=10000`)
for the test run — the default 300 would throttle the suite itself.
The auth limit stays at its default 100 and is verified by step 43.
If the suite is re-run immediately after a previous run, step 0b
waits out the 60-second auth window left over from step 43 before
starting (a bad-login probe returns 401 once the window is clear).

The script creates its own console account and test project, runs the
checks below, and deletes the test project when it finishes. A passing
run prints `E2E DONE` at the end.

## What the 126 steps cover

| Steps | Coverage |
|-------|----------|
| 0–4 | Health endpoint; console signup, login, refresh token; wrong password is rejected (401) |
| 5–9 | Project creation and listing; table creation; invalid table name is rejected (400) |
| 10–15 | Row inserts (including a wrong-type insert rejected with 400), listing, filtering (`done=eq.true`), pagination and ordering, update (PATCH), delete |
| 16–19 | End-user signup, login, and `/me`; an end-user JWT can read project tables |
| 20–25 | Public and private storage buckets; file upload and download; listing; a private file returns 401 without a key and 200 with one |
| 26–28 | Edge function deploy and invoke; a function calling the project's own database API via `fetch` |
| 29 | Realtime: a WebSocket client subscribes to a table, a row is inserted via REST, and the client receives the `INSERT` change event |
| — | (No step 30: the old step 30 was the cleanup, renumbered to 58 when the new steps were inserted.) |
| 31–35 | SQL editor: `SELECT` works, write without `allowWrite` is 400, write with `allowWrite` updates rows, multiple statements are 400, write to the internal `forge` schema is 400 |
| 36 | Google OAuth URL returns 501 when unconfigured (never a fake login) |
| 37–38 | RLS: anon select denied 403 after a deny policy (api key and end-user JWT still work); authenticated insert denied 403, then allowed after the policy is removed |
| 39 | API keys: `GET /projects/:ref/keys`, rotate, old key is 401, new key works |
| 40 | End-user list (paginated) + delete user, count goes to 0 |
| 41 | Functions list shows the deployed functions |
| 42 | Storage: delete uploaded file, then the file list is empty |
| 43 | Rate limit: 105 rapid bad logins produce at least one 429 |
| 45 | ALTER TABLE: add a column (metadata shows it), duplicate add is 409, drop it (metadata loses it), dropping `id` is 400 |
| 46 | jsonb: plain string insert is 400 (not 500); JSON-encoded string and object inserts work (see also step 122, which covers the string/array round-trip regression) |
| 47 | Empty body with `Content-Type: application/json` on GET and DELETE returns 200, not 500 |
| 48 | Server secrets: set a CMS-style upper-case key, list shows the key name only (the script fails if the value leaks), an edge function reads it via `ctx.secrets`, then delete it |
| 49 | Foreign keys: table with a bad reference is 400; child insert with a non-existent parent is 400; delete parent cascades to children; dropping the parent table (after dropping the child table) also removes its policies and table-scoped secrets |
| 50 | Batch: two inserts in one transaction commit; a batch with one bad operation returns 400 and rolls back (wallet count unchanged) |
| 51 | Audit log: console-user writes recorded (actions listed), pagination works, project filter works, api-key access is 401 |
| 52 | Long code / many columns (Python): a 25-column table, a 100,000-character text value, and an edge function with ~50 KB of code (50,048 bytes) all round-trip exactly; the script asserts the numbers and fails the suite otherwise |
| 54–120 | (Not listed here one by one — see the step titles in `backend/test-e2e.sh`.) Covers: realtime groups (90–94), webhooks, RPC, triggers, indexes, vault, GraphQL, storage policies/transforms/S3, function logs/runs/versions/schedules, backups + restore, orgs/teams/IP allowlist, usage/advisors/log drains, Management API, MCP, per-project settings, and both client libraries (JS step 119, Python step 120). |
| 121 | Public signup + no global role: short password 400; signup creates a plain console user with no role in the response; the old `/auth/admin/signup` and `/auth/admin/login` aliases are gone (404); a second user creates and uses their own project; isolation is symmetric — neither user can see or touch the other's project (GET/list/tables/secrets/SQL/delete all 404); the `console_users` table has no `role` column and no `forge.admins` table exists (DB check). |
| 122 | jsonb regression fixes: JSON-encoded string + array + object round-trip through REST; plain string still 400. |
| 123 | Invalid filter values are 400, never 500: `?id=eq.not-a-uuid`, `?id=eq.`, `?done=eq.maybe`; a valid UUID filter still returns 200. |
| 124 | Refresh-token rotation: fresh login → refresh returns a new refresh token (different from the old one) → second refresh works → old refresh token 401 → access token from refresh works on `/projects`. |
| 125 | Pagination past 1000 rows: 1050 rows inserted via batch, count is 1050, pages return 1000 + 50 + tail 10. |
| 126 | OAuth endpoints return honest 501 when unconfigured (asserted): `/auth/google/url`, `/auth/github/url`, `/auth/google/callback`, `/auth/github/callback`. |
| 58 | Cleanup (runs last, after step 126): the test project is deleted and the project list is empty again; the org created in step 110 is deleted too. |

## Files

- `backend/test-e2e.sh` — the suite. It logs progress to the terminal.
- `backend/test-ws.js` — WebSocket helper used by step 29. Run it
  standalone with `NODE_PATH=$PWD/node_modules FB_APIKEY=<project api key> node test-ws.js <project-ref>`.
- `backend/test-google-oauth.sh` — Google OAuth against a mock Google
  (no real Google calls, no real credentials): starts a mock
  token/JWKS/userinfo server plus the backend on :3100 with `GOOGLE_*`
  pointed at the mock, then checks the auth URL, a valid `id_token`
  callback (302 with a working console JWT, second login links the
  same user), bad-signature/expired `id_token` → 401, the no-`id_token`
  userinfo fallback, a bad access token → 401, and missing code /
  `?error=` → 400. The 501-when-unconfigured case is E2E step 126.

## Expected result

All 126 steps pass. The negative checks (steps 4, 8, 11, the
unauthenticated private download in step 25, steps 32/34/35, the 403s
in steps 37–38, the 401s in steps 39/51, the 400s in steps 45–46/49–50)
are expected to return `400`/`401`/`403` — those responses are the
correct behaviour, not failures.
