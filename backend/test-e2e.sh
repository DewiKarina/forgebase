#!/usr/bin/env bash
# ForgeBase backend E2E test (run from backend/ with server on :3000)
# Usage: ./test-e2e.sh 2>&1 | tee ../docs/backend-e2e.md  (or run directly)
set -u
BASE=http://localhost:3000
LOG=/tmp/forgebase-e2e.log
: > "$LOG"
say() { echo "### $*" | tee -a "$LOG"; }
run() { echo "\$ $*" | tee -a "$LOG"; eval "$*" 2>&1 | tee -a "$LOG"; echo | tee -a "$LOG"; }
jget() { echo "$1" | jq -r "$2"; }

say "0. Health"
run "curl -s $BASE/health"

say "1. Admin signup (fresh admin per run)"
E2E_EMAIL="e2e-$(date +%s)@forgebase.local"
SIGNUP=$(curl -s -X POST $BASE/auth/admin/signup -H 'Content-Type: application/json' -d "{\"email\":\"$E2E_EMAIL\",\"password\":\"E2ePass123\"}")
echo "$SIGNUP" | tee -a "$LOG"; echo | tee -a "$LOG"
ADMIN_TOKEN=$(jget "$SIGNUP" .token)
ADMIN_REFRESH=$(jget "$SIGNUP" .refreshToken)

say "2. Admin login"
LOGIN=$(curl -s -X POST $BASE/auth/admin/login -H 'Content-Type: application/json' -d "{\"email\":\"$E2E_EMAIL\",\"password\":\"E2ePass123\"}")
echo "$LOGIN" | tee -a "$LOG"; echo | tee -a "$LOG"
ADMIN_TOKEN=$(jget "$LOGIN" .token)
ADMIN_REFRESH=$(jget "$LOGIN" .refreshToken)

say "3. Refresh token -> new access token"
run "curl -s -X POST $BASE/auth/refresh -H 'Content-Type: application/json' -d '{\"refreshToken\":\"$ADMIN_REFRESH\"}' | jq '{token: (.token | .[0:20] + \"...\")}'"

say "4. Bad login must fail 401"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/auth/admin/login -H 'Content-Type: application/json' -d '{\"email\":\"$E2E_EMAIL\",\"password\":\"wrongpass\"}'"

say "5. Create project 'My App'"
PROJ=$(curl -s -X POST $BASE/projects -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' -d '{"name":"My App"}')
echo "$PROJ" | tee -a "$LOG"; echo | tee -a "$LOG"
REF=$(jget "$PROJ" .ref)
APIKEY=$(jget "$PROJ" .apiKey)
echo "ref=$REF" | tee -a "$LOG"

say "6. List projects"
run "curl -s $BASE/projects -H \"Authorization: Bearer $ADMIN_TOKEN\""

say "7. Create table todos (title text, done boolean)"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"todos\",\"columns\":[{\"name\":\"title\",\"type\":\"text\",\"nullable\":false},{\"name\":\"done\",\"type\":\"boolean\",\"nullable\":true}]}'"

say "8. Invalid table name must fail 400"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"Bad-Name!\",\"columns\":[]}'"

say "9. List tables"
run "curl -s $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $ADMIN_TOKEN\""

say "10. Insert 3 rows (api key header)"
run "curl -s -X POST $BASE/api/v1/$REF/tables/todos -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"title\":\"Buy milk\",\"done\":false}'"
TODO1=$(curl -s -X POST $BASE/api/v1/$REF/tables/todos -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"title":"Buy milk","done":false}')
TODO1_ID=$(jget "$TODO1" .id)
run "curl -s -X POST $BASE/api/v1/$REF/tables/todos -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"title\":\"Read book\",\"done\":false}'"
run "curl -s -X POST $BASE/api/v1/$REF/tables/todos -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"title\":\"Ship it\",\"done\":true}'"
echo "first row id=$TODO1_ID" | tee -a "$LOG"

say "11. Insert with wrong type must fail 400"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables/todos -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"title\":123,\"done\":false}'"

say "12. List rows (default)"
run "curl -s \"$BASE/api/v1/$REF/tables/todos\" -H \"apikey: $APIKEY\""

say "13. List with filter done=eq.true + pagination limit=1&offset=0 + order"
run "curl -s \"$BASE/api/v1/$REF/tables/todos?done=eq.true&limit=1&offset=0&order=created_at.desc\" -H \"apikey: $APIKEY\""

say "14. Update row (PATCH ?id=eq.<id>)"
run "curl -s -X PATCH \"$BASE/api/v1/$REF/tables/todos?id=eq.$TODO1_ID\" -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"done\":true}'"

say "15. Delete one row (DELETE ?id=eq.<id>)"
DEL_ID=$(curl -s "$BASE/api/v1/$REF/tables/todos?limit=1" -H "apikey: $APIKEY" | jq -r '.data[0].id')
run "curl -s -X DELETE \"$BASE/api/v1/$REF/tables/todos?id=eq.$DEL_ID\" -H \"apikey: $APIKEY\""
run "curl -s \"$BASE/api/v1/$REF/tables/todos\" -H \"apikey: $APIKEY\" | jq '{count}'"

say "16. End-user signup"
USIGN=$(curl -s -X POST $BASE/auth/$REF/signup -H 'Content-Type: application/json' -d '{"email":"user@example.com","password":"UserPass123"}')
echo "$USIGN" | tee -a "$LOG"; echo | tee -a "$LOG"
USER_TOKEN=$(jget "$USIGN" .token)

say "17. End-user login"
run "curl -s -X POST $BASE/auth/$REF/login -H 'Content-Type: application/json' -d '{\"email\":\"user@example.com\",\"password\":\"UserPass123\"}' | jq '{user, token: (.token | .[0:20] + \"...\")}'"

say "18. End-user /me"
run "curl -s $BASE/auth/$REF/me -H \"Authorization: Bearer $USER_TOKEN\""

say "19. End-user JWT can read table (project access)"
run "curl -s \"$BASE/api/v1/$REF/tables/todos?limit=1\" -H \"Authorization: Bearer $USER_TOKEN\" | jq '{count}'"

say "20. Create bucket 'docs' (public)"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/storage/v1/$REF/buckets -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"docs\",\"public\":true}'"

say "21. Create bucket 'private' (private)"
run "curl -s -X POST $BASE/storage/v1/$REF/buckets -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"private\",\"public\":false}'"

say "22. Upload small text file to public bucket"
echo "hello forgebase" > /tmp/hello.txt
run "curl -s -X POST $BASE/storage/v1/$REF/buckets/docs/upload -H \"apikey: $APIKEY\" -F file=@/tmp/hello.txt"

say "23. Download it (public, no key)"
run "curl -s $BASE/storage/v1/$REF/buckets/docs/hello.txt"

say "24. List files in bucket"
run "curl -s $BASE/storage/v1/$REF/buckets/docs/files -H \"apikey: $APIKEY\""

say "25. Upload to private bucket, download without key must fail 401, with key must work"
run "curl -s -X POST $BASE/storage/v1/$REF/buckets/private/upload -H \"apikey: $APIKEY\" -F file=@/tmp/hello.txt"
run "curl -s -w '\nHTTP %{http_code}\n' $BASE/storage/v1/$REF/buckets/private/hello.txt"
run "curl -s -w '\nHTTP %{http_code}\n' $BASE/storage/v1/$REF/buckets/private/hello.txt -H \"apikey: $APIKEY\""

say "26. Deploy edge function 'hello'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"hello\",\"code\":\"return {hello: \\\"world\\\", got: input};\"}'"

say "27. Invoke edge function 'hello'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/functions/v1/$REF/hello -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"name\":\"fikri\"}'"

say "28. Edge function calling own DB API via fetch"
run "curl -s -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"count_todos\",\"code\":\"const r = await fetch(ctx.baseUrl + \\\"/api/v1/\\\" + ctx.project + \\\"/tables/todos?limit=1\\\"); const j = await r.json(); return {count: j.count};\"}'"
run "curl -s -X POST $BASE/functions/v1/$REF/count_todos -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{}'"

say "29. WebSocket realtime — subscribe, then INSERT must emit change"
NODE_PATH=$PWD/node_modules FB_APIKEY="$APIKEY" node /tmp/forgebase-ws-test.js "$REF" 2>&1 | tee -a "$LOG"

say "30. Cleanup: delete project"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/projects/$REF -H \"Authorization: Bearer $ADMIN_TOKEN\""
run "curl -s $BASE/projects -H \"Authorization: Bearer $ADMIN_TOKEN\""

echo "E2E DONE — full log: $LOG" | tee -a "$LOG"
