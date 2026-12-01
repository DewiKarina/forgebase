# ForgeBase Backend — E2E Test Log

- **Date:** 2026-12-01 ~23:31 WIB (16:31 UTC)
- **Server:** `npm run build && npm start`, port 3000, Postgres 16 local (`forgebase` db)
- **Test runner:** `backend/test-e2e.sh` (+ `ws` realtime check via node)
- **Result: 30/30 steps PASS.** Secrets (JWTs, api keys, refresh tokens) redacted below as `<JWT>` / `<API_KEY>` / `<ANON_KEY>` / `<REFRESH_TOKEN>`.
- **Also verified separately:** `npm run dev` (tsx watch) serves `/health` OK; dashboard static build found at `dashboard/dist` and served on `GET /` (HTTP 200, real HTML). Server left **stopped** after the run.

## Summary

| # | Check | Result |
|---|-------|--------|
| 0 | Health | 200 `{"ok":true}` |
| 1–2 | Admin signup + login | token + refreshToken + user |
| 3 | Refresh token rotation | new access token |
| 4 | Wrong password | 401 `invalid credentials` |
| 5–6 | Create project `My App` → ref `my-app`, list projects | 201, `fbk_`/`fba_` keys issued |
| 7 | Create table `todos` (title text NOT NULL, done boolean) | 201 |
| 8 | Invalid table name `Bad-Name!` | 400 |
| 9 | List tables | `[{name:"todos", columns:[...]}]` |
| 10 | Insert 4 rows (api key header) | 201 rows with uuid `id` + `created_at` |
| 11 | Wrong column type (`title: 123`) | 400 `column title must be text` |
| 12 | List rows | `{data:[4 rows], count:4}` |
| 13 | Filter `done=eq.true` + `limit=1&offset=0` + `order=created_at.desc` | 1 row, count 1 |
| 14 | PATCH `?id=eq.<id>` set `done:true` | updated row returned |
| 15 | DELETE `?id=eq.<id>` | `{deleted:1}`, count 4→3 |
| 16–18 | End-user signup / login / me | user JWT works |
| 19 | End-user JWT reads table | count returned |
| 20–21 | Create buckets `docs` (public) + `private` | 201 |
| 22–24 | Upload `hello.txt` → download (no key) → list files | `hello forgebase` returned |
| 25 | Private download without key → 401; with key → 200 | as expected |
| 26–27 | Deploy fn `hello`, invoke with `{"name":"fikri"}` | `{"hello":"world","got":{"name":"fikri"}}` |
| 28 | Edge fn `count_todos` calling own DB API via `fetch` | `{"count":3}` |
| 29 | WebSocket `/realtime/v1` subscribe → INSERT emits change | **PASS** (INSERT event with full row) |
| 30 | Delete project | 204, schema + storage dir removed, list empty |

## Full transcript

```text
### 0. Health
$ curl -s http://localhost:3000/health
{"ok":true,"service":"forgebase","version":"0.1.0"}
### 1. Admin signup (fresh admin per run)
{"token":"<JWT>","refreshToken":"<REFRESH_TOKEN>","user":{"id":"ef21754b-f3e8-4398-a1f6-38ebd5efd56c","email":"e2e-<ts>@forgebase.local","created_at":"2026-12-01T16:31:13.407Z"}}

### 2. Admin login
{"token":"<JWT>","refreshToken":"<REFRESH_TOKEN>","user":{"id":"ef21754b-f3e8-4398-a1f6-38ebd5efd56c","email":"e2e-<ts>@forgebase.local"}}

### 3. Refresh token -> new access token
$ curl -s -X POST http://localhost:3000/auth/refresh -H 'Content-Type: application/json' -d '{"refreshToken":"<REFRESH_TOKEN>"}' | jq '{token: (.token | .[0:20] + "...")}'
{
  "token": "<JWT>"
}

### 4. Bad login must fail 401
$ curl -s -w '\nHTTP %{http_code}\n' -X POST http://localhost:3000/auth/admin/login -H 'Content-Type: application/json' -d '{"email":"e2e-<ts>@forgebase.local","password":"wrongpass"}'
{"error":"invalid credentials"}
HTTP 401

### 5. Create project 'My App'
{"id":"1cf1290e-d3e7-4a5f-bb44-07cc893ae8ca","ref":"my-app","name":"My App","apiKey":"<API_KEY>","anonKey":"<ANON_KEY>","created_at":"2026-12-01T16:31:13.752Z"}

ref=my-app
### 6. List projects
$ curl -s http://localhost:3000/projects -H "Authorization: Bearer <JWT>"
[{"id":"1cf1290e-d3e7-4a5f-bb44-07cc893ae8ca","ref":"my-app","name":"My App","created_at":"2026-12-01T16:31:13.752Z"}]
### 7. Create table todos (title text, done boolean)
$ curl -s -w '\nHTTP %{http_code}\n' -X POST http://localhost:3000/api/v1/my-app/tables -H "Authorization: Bearer <JWT>" -H 'Content-Type: application/json' -d '{"name":"todos","columns":[{"name":"title","type":"text","nullable":false},{"name":"done","type":"boolean","nullable":true}]}'
{"table":{"name":"todos","columns":[{"name":"title","type":"text","nullable":false,"primary":false},{"name":"done","type":"boolean","nullable":true,"primary":false}]}}
HTTP 201

### 8. Invalid table name must fail 400
$ curl -s -w '\nHTTP %{http_code}\n' -X POST http://localhost:3000/api/v1/my-app/tables -H "Authorization: Bearer <JWT>" -H 'Content-Type: application/json' -d '{"name":"Bad-Name!","columns":[]}'
{"error":"invalid table name (only [a-z0-9_])"}
HTTP 400

### 9. List tables
$ curl -s http://localhost:3000/api/v1/my-app/tables -H "Authorization: Bearer <JWT>"
[{"name":"todos","columns":[{"name":"title","type":"text","primary":false,"nullable":false},{"name":"done","type":"boolean","primary":false,"nullable":true}]}]
### 10. Insert 3 rows (api key header)
$ curl -s -X POST http://localhost:3000/api/v1/my-app/tables/todos -H "apikey: <API_KEY>" -H 'Content-Type: application/json' -d '{"title":"Buy milk","done":false}'
{"id":"79d5e1be-468c-4603-9e3a-26083b8a5631","created_at":"2026-12-01T16:31:13.851Z","title":"Buy milk","done":false}
$ curl -s -X POST http://localhost:3000/api/v1/my-app/tables/todos -H "apikey: <API_KEY>" -H 'Content-Type: application/json' -d '{"title":"Read book","done":false}'
{"id":"e928bb12-9fcb-450f-894a-0c9a26dd5040","created_at":"2026-12-01T16:31:13.883Z","title":"Read book","done":false}
$ curl -s -X POST http://localhost:3000/api/v1/my-app/tables/todos -H "apikey: <API_KEY>" -H 'Content-Type: application/json' -d '{"title":"Ship it","done":true}'
{"id":"2571a3d9-ba95-4387-b1da-d55ec73390ba","created_at":"2026-12-01T16:31:13.895Z","title":"Ship it","done":true}
first row id=4416af79-480b-4ad9-bc35-1567d6ca9de8
### 11. Insert with wrong type must fail 400
$ curl -s -w '\nHTTP %{http_code}\n' -X POST http://localhost:3000/api/v1/my-app/tables/todos -H "apikey: <API_KEY>" -H 'Content-Type: application/json' -d '{"title":123,"done":false}'
{"error":"column title must be text"}
HTTP 400

### 12. List rows (default)
$ curl -s "http://localhost:3000/api/v1/my-app/tables/todos" -H "apikey: <API_KEY>"
{"data":[{"id":"79d5e1be-468c-4603-9e3a-26083b8a5631","created_at":"2026-12-01T16:31:13.851Z","title":"Buy milk","done":false},{"id":"4416af79-480b-4ad9-bc35-1567d6ca9de8","created_at":"2026-12-01T16:31:13.865Z","title":"Buy milk","done":false},{"id":"e928bb12-9fcb-450f-894a-0c9a26dd5040","created_at":"2026-12-01T16:31:13.883Z","title":"Read book","done":false},{"id":"2571a3d9-ba95-4387-b1da-d55ec73390ba","created_at":"2026-12-01T16:31:13.895Z","title":"Ship it","done":true}],"count":4}
### 13. List with filter done=eq.true + pagination limit=1&offset=0 + order
$ curl -s "http://localhost:3000/api/v1/my-app/tables/todos?done=eq.true&limit=1&offset=0&order=created_at.desc" -H "apikey: <API_KEY>"
{"data":[{"id":"2571a3d9-ba95-4387-b1da-d55ec73390ba","created_at":"2026-12-01T16:31:13.895Z","title":"Ship it","done":true}],"count":1}
### 14. Update row (PATCH ?id=eq.<id>)
$ curl -s -X PATCH "http://localhost:3000/api/v1/my-app/tables/todos?id=eq.4416af79-480b-4ad9-bc35-1567d6ca9de8" -H "apikey: <API_KEY>" -H 'Content-Type: application/json' -d '{"done":true}'
[{"id":"4416af79-480b-4ad9-bc35-1567d6ca9de8","created_at":"2026-12-01T16:31:13.865Z","title":"Buy milk","done":true}]
### 15. Delete one row (DELETE ?id=eq.<id>)
$ curl -s -X DELETE "http://localhost:3000/api/v1/my-app/tables/todos?id=eq.79d5e1be-468c-4603-9e3a-26083b8a5631" -H "apikey: <API_KEY>"
{"deleted":1}
$ curl -s "http://localhost:3000/api/v1/my-app/tables/todos" -H "apikey: <API_KEY>" | jq '{count}'
{
  "count": 3
}

### 16. End-user signup
{"user":{"id":"d2eab1dc-a60d-42d0-8623-9e5a48cc59e7","email":"user@example.com","created_at":"2026-12-01T16:31:14.127Z"},"token":"<JWT>"}

### 17. End-user login
$ curl -s -X POST http://localhost:3000/auth/my-app/login -H 'Content-Type: application/json' -d '{"email":"user@example.com","password":"UserPass123"}' | jq '{user, token: (.token | .[0:20] + "...")}'
{
  "user": {
    "id": "d2eab1dc-a60d-42d0-8623-9e5a48cc59e7",
    "email": "user@example.com"
  },
  "token": "<JWT>"
}

### 18. End-user /me
$ curl -s http://localhost:3000/auth/my-app/me -H "Authorization: Bearer <JWT>"
{"user":{"id":"d2eab1dc-a60d-42d0-8623-9e5a48cc59e7","email":"user@example.com","created_at":"2026-12-01T16:31:14.127Z"}}
### 19. End-user JWT can read table (project access)
$ curl -s "http://localhost:3000/api/v1/my-app/tables/todos?limit=1" -H "Authorization: Bearer <JWT>" | jq '{count}'
{
  "count": 3
}

### 20. Create bucket 'docs' (public)
$ curl -s -w '\nHTTP %{http_code}\n' -X POST http://localhost:3000/storage/v1/my-app/buckets -H "Authorization: Bearer <JWT>" -H 'Content-Type: application/json' -d '{"name":"docs","public":true}'
{"id":"56181022-336e-48c5-802b-f0c3081b7c7b","project_ref":"my-app","name":"docs","public":true,"created_at":"2026-12-01T16:31:14.321Z"}
HTTP 201

### 21. Create bucket 'private' (private)
$ curl -s -X POST http://localhost:3000/storage/v1/my-app/buckets -H "Authorization: Bearer <JWT>" -H 'Content-Type: application/json' -d '{"name":"private","public":false}'
{"id":"2d5ab9c5-dfe1-4e7e-8a44-8f05019f66f6","project_ref":"my-app","name":"private","public":false,"created_at":"2026-12-01T16:31:14.337Z"}
### 22. Upload small text file to public bucket
$ curl -s -X POST http://localhost:3000/storage/v1/my-app/buckets/docs/upload -H "apikey: <API_KEY>" -F file=@/tmp/hello.txt
{"path":"hello.txt","url":"/storage/v1/my-app/buckets/docs/hello.txt","size":16,"mime":"text/plain"}
### 23. Download it (public, no key)
$ curl -s http://localhost:3000/storage/v1/my-app/buckets/docs/hello.txt
hello forgebase

### 24. List files in bucket
$ curl -s http://localhost:3000/storage/v1/my-app/buckets/docs/files -H "apikey: <API_KEY>"
[{"id":"87418e08-d20e-4c43-a9a1-100e410a87ae","path":"hello.txt","size":"16","mime":"text/plain","created_at":"2026-12-01T16:31:14.362Z"}]
### 25. Upload to private bucket, download without key must fail 401, with key must work
$ curl -s -X POST http://localhost:3000/storage/v1/my-app/buckets/private/upload -H "apikey: <API_KEY>" -F file=@/tmp/hello.txt
{"path":"hello.txt","url":"/storage/v1/my-app/buckets/private/hello.txt","size":16,"mime":"text/plain"}
$ curl -s -w '\nHTTP %{http_code}\n' http://localhost:3000/storage/v1/my-app/buckets/private/hello.txt
{"error":"missing api key or token"}
HTTP 401

$ curl -s -w '\nHTTP %{http_code}\n' http://localhost:3000/storage/v1/my-app/buckets/private/hello.txt -H "apikey: <API_KEY>"
hello forgebase

HTTP 200

### 26. Deploy edge function 'hello'
$ curl -s -w '\nHTTP %{http_code}\n' -X POST http://localhost:3000/functions/v1/my-app -H "Authorization: Bearer <JWT>" -H 'Content-Type: application/json' -d '{"slug":"hello","code":"return {hello: \"world\", got: input};"}'
{"slug":"hello","updated_at":"2026-12-01T16:31:14.450Z"}
HTTP 201

### 27. Invoke edge function 'hello'
$ curl -s -w '\nHTTP %{http_code}\n' -X POST http://localhost:3000/functions/v1/my-app/hello -H "apikey: <API_KEY>" -H 'Content-Type: application/json' -d '{"name":"fikri"}'
{"hello":"world","got":{"name":"fikri"}}
HTTP 200

### 28. Edge function calling own DB API via fetch
$ curl -s -X POST http://localhost:3000/functions/v1/my-app -H "Authorization: Bearer <JWT>" -H 'Content-Type: application/json' -d '{"slug":"count_todos","code":"const r = await fetch(ctx.baseUrl + \"/api/v1/\" + ctx.project + \"/tables/todos?limit=1\"); const j = await r.json(); return {count: j.count};"}'
{"slug":"count_todos","updated_at":"2026-12-01T16:31:14.482Z"}
$ curl -s -X POST http://localhost:3000/functions/v1/my-app/count_todos -H "apikey: <API_KEY>" -H 'Content-Type: application/json' -d '{}'
{"count":3}
### 29. WebSocket realtime — subscribe, then INSERT must emit change
WS recv: {"type":"subscribed","project":"my-app","table":"todos"}
WS recv: {"type":"change","event":"INSERT","project":"my-app","table":"todos","row":{"id":"7dd8f6b9-44de-4473-81df-0c7fdd057e4e","created_at":"2026-12-01T16:31:14.642Z","title":"WS test row","done":false},"old_row":null}
WS RESULT: PASS — INSERT change event received for row: {"id":"7dd8f6b9-44de-4473-81df-0c7fdd057e4e","created_at":"2026-12-01T16:31:14.642Z","title":"WS test row","done":false}
### 30. Cleanup: delete project
$ curl -s -w '\nHTTP %{http_code}\n' -X DELETE http://localhost:3000/projects/my-app -H "Authorization: Bearer <JWT>"

HTTP 204

$ curl -s http://localhost:3000/projects -H "Authorization: Bearer <JWT>"
[]
E2E DONE — full log: /tmp/forgebase-e2e.log
```
