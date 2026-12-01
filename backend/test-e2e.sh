#!/usr/bin/env bash
# ForgeBase backend E2E test (run from backend/ with server on :3000)
# Usage: ./test-e2e.sh  (run from backend/ with the server on :3000)
set -u
BASE=http://localhost:3000
LOG=/tmp/forgebase-e2e.log
: > "$LOG"
say() { echo "### $*" | tee -a "$LOG"; }
run() { echo "\$ $*" | tee -a "$LOG"; eval "$*" 2>&1 | tee -a "$LOG"; echo | tee -a "$LOG"; }
jget() { echo "$1" | jq -r "$2"; }

say "0. Health"
run "curl -s $BASE/health"

say "0b. Wait for the auth rate-limit window (step 43 of a previous run burns the 100/min auth budget)"
for ATTEMPT in 1 2 3; do
  PROBE=$(curl -s -X POST $BASE/auth/admin/login -H 'Content-Type: application/json' -d '{"email":"probe@forgebase.local","password":"wrongpass"}')
  if ! echo "$PROBE" | grep -q "rate limit"; then break; fi
  echo "auth window still hot (attempt $ATTEMPT/3), waiting 61s" | tee -a "$LOG"
  sleep 61
done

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
ANONKEY=$(jget "$PROJ" .anonKey)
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
NODE_PATH=$PWD/node_modules FB_APIKEY="$APIKEY" node test-ws.js "$REF" 2>&1 | tee -a "$LOG"

say "31. SQL editor: SELECT via projectRef"
run "curl -s -X POST $BASE/api/v1/sql -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"sql\":\"SELECT title, done FROM todos ORDER BY created_at DESC\",\"projectRef\":\"$REF\"}'"

say "32. SQL editor: write without allowWrite must fail 400"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/sql -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"sql\":\"UPDATE todos SET done=true\",\"projectRef\":\"$REF\"}'"

say "33. SQL editor: write with allowWrite=true updates rows"
run "curl -s -X POST $BASE/api/v1/sql -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"sql\":\"UPDATE todos SET done=true\",\"allowWrite\":true,\"projectRef\":\"$REF\"}'"
run "curl -s \"$BASE/api/v1/$REF/tables/todos?done=eq.true\" -H \"apikey: $APIKEY\" | jq '{count}'"

say "34. SQL editor: multiple statements must fail 400"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/sql -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"sql\":\"SELECT 1; SELECT 2\"}'"

say "35. SQL editor: write to the internal forge schema must fail 400"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/sql -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"sql\":\"DELETE FROM forge.admins\",\"allowWrite\":true}'"

say "36. Google OAuth URL unconfigured must fail 501 (never a fake login)"
run "curl -s -w '\nHTTP %{http_code}\n' $BASE/auth/admin/google/url"

say "37. RLS: deny policy for anon select — anon gets 403, api key and user still work"
run "curl -s -X POST $BASE/api/v1/$REF/tables/todos/policies -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"role\":\"anon\",\"operation\":\"select\",\"allowed\":false}'"
run "curl -s -w '\nHTTP %{http_code}\n' \"$BASE/api/v1/$REF/tables/todos\" -H \"apikey: $ANONKEY\""
run "curl -s \"$BASE/api/v1/$REF/tables/todos?limit=1\" -H \"apikey: $APIKEY\" | jq '{count}'"
run "curl -s \"$BASE/api/v1/$REF/tables/todos?limit=1\" -H \"Authorization: Bearer $USER_TOKEN\" | jq '{count}'"

say "38. RLS: deny policy for authenticated insert — user insert gets 403, then policy removed"
run "curl -s -X POST $BASE/api/v1/$REF/tables/todos/policies -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"role\":\"authenticated\",\"operation\":\"insert\",\"allowed\":false}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables/todos -H \"Authorization: Bearer $USER_TOKEN\" -H 'Content-Type: application/json' -d '{\"title\":\"blocked\",\"done\":false}'"
POLICY_ID=$(curl -s $BASE/api/v1/$REF/tables/todos/policies -H "Authorization: Bearer $ADMIN_TOKEN" | jq -r '.[] | select(.role=="authenticated" and .operation=="insert") | .id')
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/tables/todos/policies/$POLICY_ID -H \"Authorization: Bearer $ADMIN_TOKEN\""
run "curl -s -X POST $BASE/api/v1/$REF/tables/todos -H \"Authorization: Bearer $USER_TOKEN\" -H 'Content-Type: application/json' -d '{\"title\":\"allowed now\",\"done\":false}' | jq '{title}'"

say "39. API keys: GET keys, rotate, old key 401, new key works"
run "curl -s $BASE/projects/$REF/keys -H \"Authorization: Bearer $ADMIN_TOKEN\" | jq '{apiKey: (.apiKey | .[0:8] + \"...\"), anonKey: (.anonKey | .[0:8] + \"...\")}'"
OLD_APIKEY="$APIKEY"
ROTATED=$(curl -s -X POST $BASE/projects/$REF/keys/rotate -H "Authorization: Bearer $ADMIN_TOKEN")
echo "$ROTATED" | tee -a "$LOG"; echo | tee -a "$LOG"
APIKEY=$(jget "$ROTATED" .apiKey)
ANONKEY=$(jget "$ROTATED" .anonKey)
run "curl -s -w '\nHTTP %{http_code}\n' \"$BASE/api/v1/$REF/tables/todos?limit=1\" -H \"apikey: $OLD_APIKEY\""
run "curl -s \"$BASE/api/v1/$REF/tables/todos?limit=1\" -H \"apikey: $APIKEY\" | jq '{count}'"

say "40. End-user list (paginated) + delete user"
run "curl -s \"$BASE/auth/$REF/users?limit=10&offset=0\" -H \"Authorization: Bearer $ADMIN_TOKEN\""
DEL_USER_ID=$(curl -s "$BASE/auth/$REF/users" -H "Authorization: Bearer $ADMIN_TOKEN" | jq -r '.data[0].id')
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/auth/$REF/users/$DEL_USER_ID -H \"Authorization: Bearer $ADMIN_TOKEN\""
run "curl -s \"$BASE/auth/$REF/users\" -H \"Authorization: Bearer $ADMIN_TOKEN\" | jq '{count}'"

say "41. Functions list shows deployed functions"
run "curl -s $BASE/functions/v1/$REF -H \"Authorization: Bearer $ADMIN_TOKEN\""

say "42. Storage: delete uploaded file, then file list is empty"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/storage/v1/$REF/buckets/docs/hello.txt -H \"apikey: $APIKEY\""
run "curl -s $BASE/storage/v1/$REF/buckets/docs/files -H \"apikey: $APIKEY\""

say "43. Rate limit: 105 rapid bad logins must produce at least one 429"
HITS429=0
for _ in $(seq 1 105); do
  CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST $BASE/auth/admin/login -H 'Content-Type: application/json' -d "{\"email\":\"$E2E_EMAIL\",\"password\":\"wrongpass\"}")
  if [ "$CODE" = "429" ]; then HITS429=$((HITS429 + 1)); fi
done
echo "429 responses: $HITS429 / 105" | tee -a "$LOG"
if [ "$HITS429" -lt 1 ]; then echo "RATE LIMIT CHECK FAILED" | tee -a "$LOG"; exit 1; fi

say "45. ALTER TABLE: add a column, verify metadata, drop it again"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables/todos/columns -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"priority\",\"type\":\"integer\"}'"
run "curl -s $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $ADMIN_TOKEN\" | jq '.[] | select(.name==\"todos\") | .columns | map(.name)'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables/todos/columns -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"priority\",\"type\":\"integer\"}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/tables/todos/columns/priority -H \"Authorization: Bearer $ADMIN_TOKEN\""
run "curl -s $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $ADMIN_TOKEN\" | jq '.[] | select(.name==\"todos\") | .columns | map(.name)'"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/tables/todos/columns/id -H \"Authorization: Bearer $ADMIN_TOKEN\""

say "46. jsonb: plain string must fail 400 (not 500); JSON-encoded string and object work"
run "curl -s -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"kv\",\"columns\":[{\"name\":\"value\",\"type\":\"jsonb\"}]}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST \"$BASE/api/v1/$REF/tables/kv\" -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"value\":\"plain string\"}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST \"$BASE/api/v1/$REF/tables/kv\" -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"value\":\"\\\"json string\\\"\"}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST \"$BASE/api/v1/$REF/tables/kv\" -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"value\":{\"a\":1}}'"
run "curl -s \"$BASE/api/v1/$REF/tables/kv?limit=10\" -H \"apikey: $APIKEY\" | jq '{count, values: [.data[].value]}'"

say "47. Empty body with Content-Type: application/json must not 500 (GET and DELETE)"
run "curl -s -w '\nHTTP %{http_code}\n' \"$BASE/api/v1/$REF/tables/kv?limit=1\" -H \"apikey: $APIKEY\" -H 'Content-Type: application/json'"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE \"$BASE/api/v1/$REF/tables/kv?id=eq.00000000-0000-0000-0000-000000000000\" -H \"apikey: $APIKEY\" -H 'Content-Type: application/json'"

say "48. Server secrets: set (CMS-style key), list never leaks the value, edge fn reads it via ctx.secrets"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/secrets -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"key\":\"SITE_TEST_URL\",\"value\":\"https://secret.example.local\"}'"
SECRET_LIST=$(curl -s $BASE/api/v1/$REF/secrets -H "Authorization: Bearer $ADMIN_TOKEN")
echo "$SECRET_LIST" | tee -a "$LOG"
if echo "$SECRET_LIST" | grep -q "secret.example"; then echo "SECRET LEAKED IN LIST — FAIL" | tee -a "$LOG"; exit 1; fi
run "curl -s -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"read_secret\",\"code\":\"return { site_url: ctx.secrets.SITE_TEST_URL || null };\"}'"
run "curl -s -X POST $BASE/functions/v1/$REF/read_secret -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/secrets/SITE_TEST_URL -H \"Authorization: Bearer $ADMIN_TOKEN\""

say "49. Foreign keys: bad FK insert 400, cascade delete works, table drop cleans policies + table secrets"
run "curl -s -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"parents\",\"columns\":[{\"name\":\"name\",\"type\":\"text\"}]}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"children\",\"columns\":[{\"name\":\"parent_id\",\"type\":\"uuid\",\"references\":{\"table\":\"parents\",\"column\":\"id\",\"onDelete\":\"cascade\"}}]}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"orphans\",\"columns\":[{\"name\":\"parent_id\",\"type\":\"uuid\",\"references\":{\"table\":\"no_such_table\",\"column\":\"id\",\"onDelete\":\"cascade\"}}]}'"
PARENT_ID=$(curl -s -X POST "$BASE/api/v1/$REF/tables/parents" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"name":"p1"}' | jq -r '.id')
run "curl -s -w '\nHTTP %{http_code}\n' -X POST \"$BASE/api/v1/$REF/tables/children\" -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d \"{\\\"parent_id\\\":\\\"$PARENT_ID\\\"}\""
run "curl -s -w '\nHTTP %{http_code}\n' -X POST \"$BASE/api/v1/$REF/tables/children\" -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"parent_id\":\"00000000-0000-0000-0000-000000000000\"}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE \"$BASE/api/v1/$REF/tables/parents?id=eq.$PARENT_ID\" -H \"apikey: $APIKEY\""
run "curl -s \"$BASE/api/v1/$REF/tables/children?limit=1\" -H \"apikey: $APIKEY\" | jq '{count}'"
run "curl -s -X POST $BASE/api/v1/$REF/tables/parents/policies -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"role\":\"anon\",\"operation\":\"select\",\"allowed\":false}'"
run "curl -s -X POST $BASE/api/v1/$REF/secrets -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"key\":\"PARENTS_KEY\",\"value\":\"x\",\"table_name\":\"parents\"}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/tables/children/schema -H \"Authorization: Bearer $ADMIN_TOKEN\""
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/tables/parents/schema -H \"Authorization: Bearer $ADMIN_TOKEN\""
run "curl -s $BASE/api/v1/$REF/tables/parents/policies -H \"Authorization: Bearer $ADMIN_TOKEN\""
run "curl -s $BASE/api/v1/$REF/secrets -H \"Authorization: Bearer $ADMIN_TOKEN\""

say "50. Batch: two inserts in one transaction, then a failing batch rolls back"
run "curl -s -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"wallets\",\"columns\":[{\"name\":\"balance\",\"type\":\"integer\"}]}'"
run "curl -s -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $ADMIN_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"txs\",\"columns\":[{\"name\":\"amount\",\"type\":\"integer\"}]}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/batch -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"operations\":[{\"method\":\"insert\",\"table\":\"wallets\",\"row\":{\"balance\":100}},{\"method\":\"insert\",\"table\":\"txs\",\"row\":{\"amount\":100}}]}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/batch -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"operations\":[{\"method\":\"insert\",\"table\":\"wallets\",\"row\":{\"balance\":5}},{\"method\":\"insert\",\"table\":\"txs\",\"row\":{\"amount\":\"not-an-int\"}}]}'"
run "curl -s \"$BASE/api/v1/$REF/tables/wallets?limit=100\" -H \"apikey: $APIKEY\" | jq '{count}'"
run "curl -s \"$BASE/api/v1/$REF/tables/txs?limit=100\" -H \"apikey: $APIKEY\" | jq '{count}'"

say "51. Audit log: admin writes recorded, paginated, filterable by project"
run "curl -s \"$BASE/api/v1/audit?project_ref=$REF&limit=100\" -H \"Authorization: Bearer $ADMIN_TOKEN\" | jq '{count, actions: [.data[].action] | unique}'"
run "curl -s \"$BASE/api/v1/audit?limit=2&offset=0\" -H \"Authorization: Bearer $ADMIN_TOKEN\" | jq '{count, limit, offset, rows: (.data | length)}'"
run "curl -s -w '\nHTTP %{http_code}\n' \"$BASE/api/v1/audit\" -H \"apikey: $APIKEY\""

say "52. Long code / many columns: 25-column table, 100 KB text value, ~50 KB edge function code"
python3 - "$BASE" "$ADMIN_TOKEN" "$APIKEY" "$REF" <<'PY' > /tmp/e2e-step52.log 2>&1
import json, re, subprocess, sys
base, admin, key, ref = sys.argv[1:5]
def curl(method, url, headers, data=None):
    cmd = ["curl", "-s", "-w", "\nHTTP %{http_code}", "-X", method, url]
    for k, v in headers.items():
        cmd += ["-H", f"{k}: {v}"]
    if data is not None:
        cmd += ["--data-binary", "@-"]
    p = subprocess.run(cmd, input=json.dumps(data).encode() if data is not None else None,
                       capture_output=True)
    return p.stdout.decode()
H_ADMIN = {"Authorization": f"Bearer {admin}", "Content-Type": "application/json"}
H_KEY = {"apikey": key, "Content-Type": "application/json"}
# 25 columns, all text
cols = [{"name": f"c{i:02d}", "type": "text"} for i in range(1, 26)]
out = curl("POST", f"{base}/api/v1/{ref}/tables", H_ADMIN,
           {"name": "wide", "columns": cols})
print("create 25-col table:", out[-60:])
big = "x" * 100_000
row = {f"c{i:02d}": f"v{i}" for i in range(1, 26)}
row["c01"] = big
out = curl("POST", f"{base}/api/v1/{ref}/tables/wide", H_KEY, row)
print("insert 100KB row:", out[-80:])
out = curl("GET", f"{base}/api/v1/{ref}/tables/wide?limit=1", {"apikey": key})
doc = json.loads(out.rsplit("\nHTTP", 1)[0])
r = doc["data"][0]
ncols = len([k for k in r if re.fullmatch(r"c\d\d", k)])
print("round-trip: data columns in row =", ncols,
      "| c01 length =", len(r["c01"]), "| count =", doc["count"])
assert len(r["c01"]) == 100_000, "100KB text did not round-trip"
assert ncols == 25, "25 columns did not round-trip"
# ~50 KB edge function code
pad = "y" * 50_000
code = f'const pad = "{pad}"; return {{ code_len: pad.length }};'
print("function code bytes =", len(code.encode()))
out = curl("POST", f"{base}/functions/v1/{ref}", H_ADMIN, {"slug": "big_fn", "code": code})
print("deploy 50KB function:", out[-60:])
out = curl("POST", f"{base}/functions/v1/{ref}/big_fn", H_KEY, {})
print("invoke 50KB function:", out)
doc = json.loads(out.rsplit("\nHTTP", 1)[0])
assert doc.get("code_len") == 50_000, "50KB function did not round-trip"
print("STEP 52 OK: 25 columns, 100000-char text, 50000-char function code all round-tripped")
PY
STEP52=$?
cat /tmp/e2e-step52.log | tee -a "$LOG"
if [ "$STEP52" -ne 0 ]; then echo "STEP 52 FAILED" | tee -a "$LOG"; exit 1; fi

say "53. Cleanup: delete project"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/projects/$REF -H \"Authorization: Bearer $ADMIN_TOKEN\""
run "curl -s $BASE/projects -H \"Authorization: Bearer $ADMIN_TOKEN\""

echo "E2E DONE — full log: $LOG" | tee -a "$LOG"
