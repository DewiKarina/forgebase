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
  PROBE=$(curl -s -X POST $BASE/auth/login -H 'Content-Type: application/json' -d '{"email":"probe@forgebase.local","password":"wrongpass"}')
  if ! echo "$PROBE" | grep -q "rate limit"; then break; fi
  echo "auth window still hot (attempt $ATTEMPT/3), waiting 61s" | tee -a "$LOG"
  sleep 61
done

say "1. Console signup (fresh console user per run)"
E2E_EMAIL="e2e-$(date +%s)@forgebase.local"
SIGNUP=$(curl -s -X POST $BASE/auth/signup -H 'Content-Type: application/json' -d "{\"email\":\"$E2E_EMAIL\",\"password\":\"E2ePass12345\"}")
echo "$SIGNUP" | tee -a "$LOG"; echo | tee -a "$LOG"
CONSOLE_TOKEN=$(jget "$SIGNUP" .token)
CONSOLE_REFRESH=$(jget "$SIGNUP" .refreshToken)

say "2. Console login"
LOGIN=$(curl -s -X POST $BASE/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"$E2E_EMAIL\",\"password\":\"E2ePass12345\"}")
echo "$LOGIN" | tee -a "$LOG"; echo | tee -a "$LOG"
CONSOLE_TOKEN=$(jget "$LOGIN" .token)
CONSOLE_REFRESH=$(jget "$LOGIN" .refreshToken)

say "3. Refresh token -> new access token"
run "curl -s -X POST $BASE/auth/refresh -H 'Content-Type: application/json' -d '{\"refreshToken\":\"$CONSOLE_REFRESH\"}' | jq '{token: (.token | .[0:20] + \"...\")}'"

say "4. Bad login must fail 401"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/auth/login -H 'Content-Type: application/json' -d '{\"email\":\"$E2E_EMAIL\",\"password\":\"wrongpass\"}'"

say "5. Create project 'My App'"
PROJ=$(curl -s -X POST $BASE/projects -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d '{"name":"My App"}')
echo "$PROJ" | tee -a "$LOG"; echo | tee -a "$LOG"
REF=$(jget "$PROJ" .ref)
APIKEY=$(jget "$PROJ" .apiKey)
ANONKEY=$(jget "$PROJ" .anonKey)
echo "ref=$REF" | tee -a "$LOG"

say "6. List projects"
run "curl -s $BASE/projects -H \"Authorization: Bearer $CONSOLE_TOKEN\""

say "7. Create table todos (title text, done boolean)"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"todos\",\"columns\":[{\"name\":\"title\",\"type\":\"text\",\"nullable\":false},{\"name\":\"done\",\"type\":\"boolean\",\"nullable\":true}]}'"

say "8. Invalid table name must fail 400"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"Bad-Name!\",\"columns\":[]}'"

say "9. List tables"
run "curl -s $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $CONSOLE_TOKEN\""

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
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/storage/v1/$REF/buckets -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"docs\",\"public\":true}'"

say "21. Create bucket 'private' (private)"
run "curl -s -X POST $BASE/storage/v1/$REF/buckets -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"private\",\"public\":false}'"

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
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"hello\",\"code\":\"return {hello: \\\"world\\\", got: input};\"}'"

say "27. Invoke edge function 'hello'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/functions/v1/$REF/hello -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"name\":\"fikri\"}'"

say "28. Edge function calling own DB API via fetch"
run "curl -s -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"count_todos\",\"code\":\"const r = await fetch(ctx.baseUrl + \\\"/api/v1/\\\" + ctx.project + \\\"/tables/todos?limit=1\\\"); const j = await r.json(); return {count: j.count};\"}'"
run "curl -s -X POST $BASE/functions/v1/$REF/count_todos -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{}'"

say "29. WebSocket realtime — subscribe, then INSERT must emit change"
NODE_PATH=$PWD/node_modules FB_APIKEY="$APIKEY" node test-ws.js "$REF" 2>&1 | tee -a "$LOG"

say "31. SQL editor: SELECT via projectRef"
run "curl -s -X POST $BASE/api/v1/sql -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"sql\":\"SELECT title, done FROM todos ORDER BY created_at DESC\",\"projectRef\":\"$REF\"}'"

say "32. SQL editor: write without allowWrite must fail 400"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/sql -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"sql\":\"UPDATE todos SET done=true\",\"projectRef\":\"$REF\"}'"

say "33. SQL editor: write with allowWrite=true updates rows"
run "curl -s -X POST $BASE/api/v1/sql -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"sql\":\"UPDATE todos SET done=true\",\"allowWrite\":true,\"projectRef\":\"$REF\"}'"
run "curl -s \"$BASE/api/v1/$REF/tables/todos?done=eq.true\" -H \"apikey: $APIKEY\" | jq '{count}'"

say "34. SQL editor: multiple statements must fail 400"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/sql -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"sql\":\"SELECT 1; SELECT 2\"}'"

say "35. SQL editor: write to the internal forge schema must fail 400"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/sql -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"sql\":\"DELETE FROM forge.console_users\",\"allowWrite\":true}'"

say "36. Google OAuth URL unconfigured must fail 501 (never a fake login)"
run "curl -s -w '\nHTTP %{http_code}\n' $BASE/auth/google/url"

say "37. RLS: deny policy for anon select — anon gets 403, api key and user still work"
run "curl -s -X POST $BASE/api/v1/$REF/tables/todos/policies -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"role\":\"anon\",\"operation\":\"select\",\"allowed\":false}'"
run "curl -s -w '\nHTTP %{http_code}\n' \"$BASE/api/v1/$REF/tables/todos\" -H \"apikey: $ANONKEY\""
run "curl -s \"$BASE/api/v1/$REF/tables/todos?limit=1\" -H \"apikey: $APIKEY\" | jq '{count}'"
run "curl -s \"$BASE/api/v1/$REF/tables/todos?limit=1\" -H \"Authorization: Bearer $USER_TOKEN\" | jq '{count}'"

say "38. RLS: deny policy for authenticated insert — user insert gets 403, then policy removed"
run "curl -s -X POST $BASE/api/v1/$REF/tables/todos/policies -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"role\":\"authenticated\",\"operation\":\"insert\",\"allowed\":false}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables/todos -H \"Authorization: Bearer $USER_TOKEN\" -H 'Content-Type: application/json' -d '{\"title\":\"blocked\",\"done\":false}'"
POLICY_ID=$(curl -s $BASE/api/v1/$REF/tables/todos/policies -H "Authorization: Bearer $CONSOLE_TOKEN" | jq -r '.[] | select(.role=="authenticated" and .operation=="insert") | .id')
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/tables/todos/policies/$POLICY_ID -H \"Authorization: Bearer $CONSOLE_TOKEN\""
run "curl -s -X POST $BASE/api/v1/$REF/tables/todos -H \"Authorization: Bearer $USER_TOKEN\" -H 'Content-Type: application/json' -d '{\"title\":\"allowed now\",\"done\":false}' | jq '{title}'"

say "39. API keys: GET keys, rotate, old key 401, new key works"
run "curl -s $BASE/projects/$REF/keys -H \"Authorization: Bearer $CONSOLE_TOKEN\" | jq '{apiKey: (.apiKey | .[0:8] + \"...\"), anonKey: (.anonKey | .[0:8] + \"...\")}'"
OLD_APIKEY="$APIKEY"
ROTATED=$(curl -s -X POST $BASE/projects/$REF/keys/rotate -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$ROTATED" | tee -a "$LOG"; echo | tee -a "$LOG"
APIKEY=$(jget "$ROTATED" .apiKey)
ANONKEY=$(jget "$ROTATED" .anonKey)
run "curl -s -w '\nHTTP %{http_code}\n' \"$BASE/api/v1/$REF/tables/todos?limit=1\" -H \"apikey: $OLD_APIKEY\""
run "curl -s \"$BASE/api/v1/$REF/tables/todos?limit=1\" -H \"apikey: $APIKEY\" | jq '{count}'"

say "40. End-user list (paginated) + delete user"
run "curl -s \"$BASE/auth/$REF/users?limit=10&offset=0\" -H \"Authorization: Bearer $CONSOLE_TOKEN\""
DEL_USER_ID=$(curl -s "$BASE/auth/$REF/users" -H "Authorization: Bearer $CONSOLE_TOKEN" | jq -r '.data[0].id')
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/auth/$REF/users/$DEL_USER_ID -H \"Authorization: Bearer $CONSOLE_TOKEN\""
run "curl -s \"$BASE/auth/$REF/users\" -H \"Authorization: Bearer $CONSOLE_TOKEN\" | jq '{count}'"

say "41. Functions list shows deployed functions"
run "curl -s $BASE/functions/v1/$REF -H \"Authorization: Bearer $CONSOLE_TOKEN\""

say "42. Storage: delete uploaded file, then file list is empty"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/storage/v1/$REF/buckets/docs/hello.txt -H \"apikey: $APIKEY\""
run "curl -s $BASE/storage/v1/$REF/buckets/docs/files -H \"apikey: $APIKEY\""

say "43. Rate limit: 105 rapid bad logins must produce at least one 429"
HITS429=0
for _ in $(seq 1 105); do
  CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST $BASE/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"$E2E_EMAIL\",\"password\":\"wrongpass\"}")
  if [ "$CODE" = "429" ]; then HITS429=$((HITS429 + 1)); fi
done
echo "429 responses: $HITS429 / 105" | tee -a "$LOG"
if [ "$HITS429" -lt 1 ]; then echo "RATE LIMIT CHECK FAILED" | tee -a "$LOG"; exit 1; fi

say "45. ALTER TABLE: add a column, verify metadata, drop it again"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables/todos/columns -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"priority\",\"type\":\"integer\"}'"
run "curl -s $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $CONSOLE_TOKEN\" | jq '.[] | select(.name==\"todos\") | .columns | map(.name)'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables/todos/columns -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"priority\",\"type\":\"integer\"}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/tables/todos/columns/priority -H \"Authorization: Bearer $CONSOLE_TOKEN\""
run "curl -s $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $CONSOLE_TOKEN\" | jq '.[] | select(.name==\"todos\") | .columns | map(.name)'"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/tables/todos/columns/id -H \"Authorization: Bearer $CONSOLE_TOKEN\""

say "46. jsonb: plain string must fail 400 (not 500); JSON-encoded string and object work"
run "curl -s -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"kv\",\"columns\":[{\"name\":\"value\",\"type\":\"jsonb\"}]}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST \"$BASE/api/v1/$REF/tables/kv\" -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"value\":\"plain string\"}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST \"$BASE/api/v1/$REF/tables/kv\" -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"value\":\"\\\"json string\\\"\"}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST \"$BASE/api/v1/$REF/tables/kv\" -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"value\":{\"a\":1}}'"
run "curl -s \"$BASE/api/v1/$REF/tables/kv?limit=10\" -H \"apikey: $APIKEY\" | jq '{count, values: [.data[].value]}'"

say "47. Empty body with Content-Type: application/json must not 500 (GET and DELETE)"
run "curl -s -w '\nHTTP %{http_code}\n' \"$BASE/api/v1/$REF/tables/kv?limit=1\" -H \"apikey: $APIKEY\" -H 'Content-Type: application/json'"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE \"$BASE/api/v1/$REF/tables/kv?id=eq.00000000-0000-0000-0000-000000000000\" -H \"apikey: $APIKEY\" -H 'Content-Type: application/json'"

say "48. Server secrets: set (CMS-style key), list never leaks the value, edge fn reads it via ctx.secrets"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/secrets -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"key\":\"SITE_TEST_URL\",\"value\":\"https://secret.example.local\"}'"
SECRET_LIST=$(curl -s $BASE/api/v1/$REF/secrets -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$SECRET_LIST" | tee -a "$LOG"
if echo "$SECRET_LIST" | grep -q "secret.example"; then echo "SECRET LEAKED IN LIST — FAIL" | tee -a "$LOG"; exit 1; fi
run "curl -s -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"read_secret\",\"code\":\"return { site_url: ctx.secrets.SITE_TEST_URL || null };\"}'"
run "curl -s -X POST $BASE/functions/v1/$REF/read_secret -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/secrets/SITE_TEST_URL -H \"Authorization: Bearer $CONSOLE_TOKEN\""

say "49. Foreign keys: bad FK insert 400, cascade delete works, table drop cleans policies + table secrets"
run "curl -s -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"parents\",\"columns\":[{\"name\":\"name\",\"type\":\"text\"}]}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"children\",\"columns\":[{\"name\":\"parent_id\",\"type\":\"uuid\",\"references\":{\"table\":\"parents\",\"column\":\"id\",\"onDelete\":\"cascade\"}}]}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"orphans\",\"columns\":[{\"name\":\"parent_id\",\"type\":\"uuid\",\"references\":{\"table\":\"no_such_table\",\"column\":\"id\",\"onDelete\":\"cascade\"}}]}'"
PARENT_ID=$(curl -s -X POST "$BASE/api/v1/$REF/tables/parents" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"name":"p1"}' | jq -r '.id')
run "curl -s -w '\nHTTP %{http_code}\n' -X POST \"$BASE/api/v1/$REF/tables/children\" -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d \"{\\\"parent_id\\\":\\\"$PARENT_ID\\\"}\""
run "curl -s -w '\nHTTP %{http_code}\n' -X POST \"$BASE/api/v1/$REF/tables/children\" -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"parent_id\":\"00000000-0000-0000-0000-000000000000\"}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE \"$BASE/api/v1/$REF/tables/parents?id=eq.$PARENT_ID\" -H \"apikey: $APIKEY\""
run "curl -s \"$BASE/api/v1/$REF/tables/children?limit=1\" -H \"apikey: $APIKEY\" | jq '{count}'"
run "curl -s -X POST $BASE/api/v1/$REF/tables/parents/policies -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"role\":\"anon\",\"operation\":\"select\",\"allowed\":false}'"
run "curl -s -X POST $BASE/api/v1/$REF/secrets -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"key\":\"PARENTS_KEY\",\"value\":\"x\",\"table_name\":\"parents\"}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/tables/children/schema -H \"Authorization: Bearer $CONSOLE_TOKEN\""
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/tables/parents/schema -H \"Authorization: Bearer $CONSOLE_TOKEN\""
run "curl -s $BASE/api/v1/$REF/tables/parents/policies -H \"Authorization: Bearer $CONSOLE_TOKEN\""
run "curl -s $BASE/api/v1/$REF/secrets -H \"Authorization: Bearer $CONSOLE_TOKEN\""

say "50. Batch: two inserts in one transaction, then a failing batch rolls back"
run "curl -s -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"wallets\",\"columns\":[{\"name\":\"balance\",\"type\":\"integer\"}]}'"
run "curl -s -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"txs\",\"columns\":[{\"name\":\"amount\",\"type\":\"integer\"}]}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/batch -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"operations\":[{\"method\":\"insert\",\"table\":\"wallets\",\"row\":{\"balance\":100}},{\"method\":\"insert\",\"table\":\"txs\",\"row\":{\"amount\":100}}]}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/batch -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"operations\":[{\"method\":\"insert\",\"table\":\"wallets\",\"row\":{\"balance\":5}},{\"method\":\"insert\",\"table\":\"txs\",\"row\":{\"amount\":\"not-an-int\"}}]}'"
run "curl -s \"$BASE/api/v1/$REF/tables/wallets?limit=100\" -H \"apikey: $APIKEY\" | jq '{count}'"
run "curl -s \"$BASE/api/v1/$REF/tables/txs?limit=100\" -H \"apikey: $APIKEY\" | jq '{count}'"

say "51. Audit log: console-user writes recorded, paginated, filterable by project"
run "curl -s \"$BASE/api/v1/audit?project_ref=$REF&limit=100\" -H \"Authorization: Bearer $CONSOLE_TOKEN\" | jq '{count, actions: [.data[].action] | unique}'"
run "curl -s \"$BASE/api/v1/audit?limit=2&offset=0\" -H \"Authorization: Bearer $CONSOLE_TOKEN\" | jq '{count, limit, offset, rows: (.data | length)}'"
run "curl -s -w '\nHTTP %{http_code}\n' \"$BASE/api/v1/audit\" -H \"apikey: $APIKEY\""

say "52. Long code / many columns: 25-column table, 100 KB text value, ~50 KB edge function code"
python3 - "$BASE" "$CONSOLE_TOKEN" "$APIKEY" "$REF" <<'PY' > /tmp/e2e-step52.log 2>&1
import json, re, subprocess, sys
base, console_token, key, ref = sys.argv[1:5]
def curl(method, url, headers, data=None):
    cmd = ["curl", "-s", "-w", "\nHTTP %{http_code}", "-X", method, url]
    for k, v in headers.items():
        cmd += ["-H", f"{k}: {v}"]
    if data is not None:
        cmd += ["--data-binary", "@-"]
    p = subprocess.run(cmd, input=json.dumps(data).encode() if data is not None else None,
                       capture_output=True)
    return p.stdout.decode()
H_CONSOLE = {"Authorization": f"Bearer {console_token}", "Content-Type": "application/json"}
H_KEY = {"apikey": key, "Content-Type": "application/json"}
# 25 columns, all text
cols = [{"name": f"c{i:02d}", "type": "text"} for i in range(1, 26)]
out = curl("POST", f"{base}/api/v1/{ref}/tables", H_CONSOLE,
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
out = curl("POST", f"{base}/functions/v1/{ref}", H_CONSOLE, {"slug": "big_fn", "code": code})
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

say "54. External fetch: real public API, secret as Authorization header, redirect followed"
# Secret value is a throwaway test token; set it without `run` so the
# value is never echoed into the log, and the functions below only ever
# return booleans about it — never the value itself.
curl -s -X POST $BASE/api/v1/$REF/secrets -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d '{"key":"API_TOKEN","value":"e2e-bearer-9f2c41"}' | tee -a "$LOG"; echo | tee -a "$LOG"
run "curl -s -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"ext_get\",\"code\":\"const r = await fetch(\\\"https://httpbin.org/get\\\"); const j = await r.json(); return {status: r.status, url: j.url, origin: j.origin};\"}'"
EXT_GET=$(curl -s -X POST $BASE/functions/v1/$REF/ext_get -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{}')
echo "$EXT_GET" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$EXT_GET" | jq -r .url)" != "https://httpbin.org/get" ]; then echo "EXTERNAL FETCH FAILED — httpbin /get did not return its real URL" | tee -a "$LOG"; exit 1; fi
run "curl -s -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"ext_auth\",\"code\":\"const res = await fetch(\\\"https://httpbin.org/headers\\\", { headers: { Authorization: \\\"Bearer \\\" + ctx.secrets.API_TOKEN } }); const data = await res.json(); return { status: res.status, auth_received: data.headers.Authorization === \\\"Bearer \\\" + ctx.secrets.API_TOKEN };\"}'"
EXT_AUTH=$(curl -s -X POST $BASE/functions/v1/$REF/ext_auth -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{}')
echo "$EXT_AUTH" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$EXT_AUTH" | jq -r .auth_received)" != "true" ]; then echo "SECRET AUTH FAILED — httpbin did not receive the Authorization header" | tee -a "$LOG"; exit 1; fi
run "curl -s -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"ext_redirect\",\"code\":\"const r = await fetch(\\\"https://httpbin.org/redirect/1\\\"); const j = await r.json(); return {status: r.status, url: j.url};\"}'"
EXT_RED=$(curl -s -X POST $BASE/functions/v1/$REF/ext_redirect -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{}')
echo "$EXT_RED" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$EXT_RED" | jq -r .url)" != "https://httpbin.org/get" ]; then echo "REDIRECT FOLLOW FAILED — public redirect did not land on /get" | tee -a "$LOG"; exit 1; fi

say "55. SSRF: metadata IP, localhost, and non-http scheme must be blocked with 400 (not 500)"
run "curl -s -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"ext_ssrf_meta\",\"code\":\"const r = await fetch(\\\"http://169.254.169.254/\\\"); return {status: r.status};\"}'"
CODE=$(curl -s -o /tmp/ssrf-body.json -w '%{http_code}' -X POST $BASE/functions/v1/$REF/ext_ssrf_meta -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{}')
echo "HTTP $CODE $(cat /tmp/ssrf-body.json)" | tee -a "$LOG"
if [ "$CODE" != "400" ] || ! grep -q "fetch blocked" /tmp/ssrf-body.json; then echo "SSRF METADATA CHECK FAILED" | tee -a "$LOG"; exit 1; fi
run "curl -s -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"ext_ssrf_local\",\"code\":\"const r = await fetch(\\\"http://127.0.0.1:3000/health\\\"); return {status: r.status};\"}'"
CODE=$(curl -s -o /tmp/ssrf-body.json -w '%{http_code}' -X POST $BASE/functions/v1/$REF/ext_ssrf_local -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{}')
echo "HTTP $CODE $(cat /tmp/ssrf-body.json)" | tee -a "$LOG"
if [ "$CODE" != "400" ] || ! grep -q "fetch blocked" /tmp/ssrf-body.json; then echo "SSRF LOCALHOST CHECK FAILED" | tee -a "$LOG"; exit 1; fi
run "curl -s -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"ext_ssrf_ftp\",\"code\":\"const r = await fetch(\\\"ftp://example.com/x\\\"); return {status: r.status};\"}'"
CODE=$(curl -s -o /tmp/ssrf-body.json -w '%{http_code}' -X POST $BASE/functions/v1/$REF/ext_ssrf_ftp -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{}')
echo "HTTP $CODE $(cat /tmp/ssrf-body.json)" | tee -a "$LOG"
if [ "$CODE" != "400" ] || ! grep -q "fetch blocked" /tmp/ssrf-body.json; then echo "SSRF SCHEME CHECK FAILED" | tee -a "$LOG"; exit 1; fi

say "56. SSRF via redirect: public URL redirecting to a private IP must be blocked"
# NOTE: httpbin.org/redirect-to refuses internal targets itself ("Forbidden
# redirect target"), so it cannot prove OUR redirect check — postman-echo
# issues a real 302 to the private IP, which our re-validation must block.
run "curl -s -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"ext_ssrf_redirect\",\"code\":\"const r = await fetch(\\\"https://postman-echo.com/redirect-to?url=http%3A%2F%2F127.0.0.1%3A3000%2Fhealth\\\"); return {status: r.status};\"}'"
CODE=$(curl -s -o /tmp/ssrf-body.json -w '%{http_code}' -X POST $BASE/functions/v1/$REF/ext_ssrf_redirect -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{}')
echo "HTTP $CODE $(cat /tmp/ssrf-body.json)" | tee -a "$LOG"
if [ "$CODE" != "400" ] || ! grep -q "fetch blocked" /tmp/ssrf-body.json; then echo "SSRF REDIRECT CHECK FAILED" | tee -a "$LOG"; exit 1; fi

say "57. Test secret cleanup: delete API_TOKEN, list no longer shows it"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/secrets/API_TOKEN -H \"Authorization: Bearer $CONSOLE_TOKEN\""
SECRET_LIST=$(curl -s $BASE/api/v1/$REF/secrets -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$SECRET_LIST" | tee -a "$LOG"
if echo "$SECRET_LIST" | grep -q "API_TOKEN"; then echo "SECRET CLEANUP FAILED" | tee -a "$LOG"; exit 1; fi

say "60. Password recovery (2.2): unknown email still 200, real email queues a reset mail, token resets the password"
run "curl -s -X POST $BASE/auth/$REF/signup -H 'Content-Type: application/json' -d '{\"email\":\"rec@example.com\",\"password\":\"RecPass123\"}' | jq '{user}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/auth/$REF/recover -H 'Content-Type: application/json' -d '{\"email\":\"nobody@example.com\"}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/auth/$REF/recover -H 'Content-Type: application/json' -d '{\"email\":\"rec@example.com\"}'"
OUTBOX=$(curl -s $BASE/api/v1/$REF/outbox -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$OUTBOX" | jq -r '.[0] | {to_email, subject, kind}' | tee -a "$LOG"
if [ "$(echo "$OUTBOX" | jq -r '.[0].kind')" != "reset" ]; then echo "RECOVERY OUTBOX FAILED — newest mail is not a reset mail" | tee -a "$LOG"; exit 1; fi
RESET_TOKEN=$(echo "$OUTBOX" | jq -r '.[0].body' | grep -o 'token=[A-Za-z0-9_-]*' | cut -d= -f2)
if [ -z "$RESET_TOKEN" ]; then echo "RECOVERY FAILED — no token in outbox mail" | tee -a "$LOG"; exit 1; fi
run "curl -s \"$BASE/auth/$REF/reset-password?token=$RESET_TOKEN\""
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/auth/$REF/reset-password -H 'Content-Type: application/json' -d \"{\\\"token\\\":\\\"$RESET_TOKEN\\\",\\\"password\\\":\\\"RecPass456\\\"}\""
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/auth/$REF/login -H 'Content-Type: application/json' -d '{\"email\":\"rec@example.com\",\"password\":\"RecPass123\"}'"
run "curl -s -X POST $BASE/auth/$REF/login -H 'Content-Type: application/json' -d '{\"email\":\"rec@example.com\",\"password\":\"RecPass456\"}' | jq '{user}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/auth/$REF/reset-password -H 'Content-Type: application/json' -d \"{\\\"token\\\":\\\"$RESET_TOKEN\\\",\\\"password\\\":\\\"RecPass789\\\"}\""

say "61. Magic link (2.3): unknown email still 200, token verifies to a JWT, single use"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/auth/$REF/magic-link -H 'Content-Type: application/json' -d '{\"email\":\"nobody@example.com\"}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/auth/$REF/magic-link -H 'Content-Type: application/json' -d '{\"email\":\"rec@example.com\"}'"
OUTBOX=$(curl -s $BASE/api/v1/$REF/outbox -H "Authorization: Bearer $CONSOLE_TOKEN")
if [ "$(echo "$OUTBOX" | jq -r '.[0].kind')" != "magic" ]; then echo "MAGIC LINK OUTBOX FAILED — newest mail is not a magic mail" | tee -a "$LOG"; exit 1; fi
MAGIC_TOKEN=$(echo "$OUTBOX" | jq -r '.[0].body' | grep -o 'token=[A-Za-z0-9_-]*' | cut -d= -f2)
MAGIC_LOGIN=$(curl -s -X POST $BASE/auth/$REF/magic-link/verify -H 'Content-Type: application/json' -d "{\"token\":\"$MAGIC_TOKEN\"}")
echo "$MAGIC_LOGIN" | jq '{user}' | tee -a "$LOG"
MAGIC_JWT=$(echo "$MAGIC_LOGIN" | jq -r .token)
if [ -z "$MAGIC_JWT" ] || [ "$MAGIC_JWT" = "null" ]; then echo "MAGIC LINK VERIFY FAILED — no JWT returned" | tee -a "$LOG"; exit 1; fi
run "curl -s $BASE/auth/$REF/me -H \"Authorization: Bearer $MAGIC_JWT\""
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/auth/$REF/magic-link/verify -H 'Content-Type: application/json' -d \"{\\\"token\\\":\\\"$MAGIC_TOKEN\\\"}\""

say "62. Email templates (2.13): defaults listed, custom template used by the mailer, delete restores default"
run "curl -s $BASE/api/v1/$REF/email-templates -H \"Authorization: Bearer $CONSOLE_TOKEN\" | jq 'map({kind, custom})'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/email-templates -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"kind\":\"reset\",\"subject\":\"CUSTOM RESET SUBJECT\",\"body\":\"Hi {{email}}, reset here: {{link}}\"}'"
run "curl -s $BASE/api/v1/$REF/email-templates -H \"Authorization: Bearer $CONSOLE_TOKEN\" | jq '.[] | select(.kind==\"reset\") | {subject, custom}'"
run "curl -s -X POST $BASE/auth/$REF/recover -H 'Content-Type: application/json' -d '{\"email\":\"rec@example.com\"}'"
OUTBOX_SUBJ=$(curl -s $BASE/api/v1/$REF/outbox -H "Authorization: Bearer $CONSOLE_TOKEN" | jq -r '.[0].subject')
echo "newest outbox subject: $OUTBOX_SUBJ" | tee -a "$LOG"
if [ "$OUTBOX_SUBJ" != "CUSTOM RESET SUBJECT" ]; then echo "TEMPLATE FAILED — custom subject was not used" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/email-templates/reset -H \"Authorization: Bearer $CONSOLE_TOKEN\""
run "curl -s $BASE/api/v1/$REF/email-templates -H \"Authorization: Bearer $CONSOLE_TOKEN\" | jq '.[] | select(.kind==\"reset\") | {subject, custom}'"

say "63. MFA TOTP (2.7): enroll, verify, login requires challenge, challenge returns JWT"
MFA_SIGNUP=$(curl -s -X POST $BASE/auth/$REF/signup -H 'Content-Type: application/json' -d '{"email":"mfa@example.com","password":"MfaPass123"}')
MFA_TOKEN=$(echo "$MFA_SIGNUP" | jq -r .token)
ENROLL=$(curl -s -X POST $BASE/auth/$REF/mfa/enroll -H "Authorization: Bearer $MFA_TOKEN")
echo "$ENROLL" | jq '{otpauth_url}' | tee -a "$LOG"
MFA_SECRET=$(echo "$ENROLL" | jq -r .secret)
if [ -z "$MFA_SECRET" ] || [ "$MFA_SECRET" = "null" ]; then echo "MFA ENROLL FAILED — no secret" | tee -a "$LOG"; exit 1; fi
MFA_CODE=$(python3 - "$MFA_SECRET" <<'PY'
import base64, hashlib, hmac, sys, time
secret = sys.argv[1]
key = base64.b32decode(secret + "=" * ((8 - len(secret) % 8) % 8))
counter = int(time.time()) // 30
msg = counter.to_bytes(8, "big")
digest = hmac.new(key, msg, hashlib.sha1).digest()
off = digest[-1] & 0x0F
code = ((digest[off] & 0x7F) << 24 | (digest[off+1] & 0xFF) << 16 |
        (digest[off+2] & 0xFF) << 8 | (digest[off+3] & 0xFF)) % 1_000_000
print(f"{code:06d}")
PY
)
echo "TOTP code: $MFA_CODE" | tee -a "$LOG"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/auth/$REF/mfa/verify -H \"Authorization: Bearer $MFA_TOKEN\" -H 'Content-Type: application/json' -d \"{\\\"code\\\":\\\"$MFA_CODE\\\"}\""
MFA_LOGIN=$(curl -s -X POST $BASE/auth/$REF/login -H 'Content-Type: application/json' -d '{"email":"mfa@example.com","password":"MfaPass123"}')
echo "$MFA_LOGIN" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$MFA_LOGIN" | jq -r .mfa_required)" != "true" ]; then echo "MFA LOGIN FAILED — login returned a JWT instead of mfa_required" | tee -a "$LOG"; exit 1; fi
MFA_CHALLENGE_TOKEN=$(echo "$MFA_LOGIN" | jq -r .mfa_token)
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/auth/$REF/mfa/challenge -H 'Content-Type: application/json' -d \"{\\\"mfa_token\\\":\\\"$MFA_CHALLENGE_TOKEN\\\",\\\"code\\\":\\\"000000\\\"}\""
MFA_JWT=$(curl -s -X POST $BASE/auth/$REF/mfa/challenge -H 'Content-Type: application/json' -d "{\"mfa_token\":\"$MFA_CHALLENGE_TOKEN\",\"code\":\"$MFA_CODE\"}" | jq -r .token)
if [ -z "$MFA_JWT" ] || [ "$MFA_JWT" = "null" ]; then echo "MFA CHALLENGE FAILED — no JWT returned" | tee -a "$LOG"; exit 1; fi
run "curl -s $BASE/auth/$REF/me -H \"Authorization: Bearer $MFA_JWT\""

say "64. Auth hooks (2.9): signup hook calls the edge function, row recorded, delivery logged"
run "curl -s -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"hook_calls\",\"columns\":[{\"name\":\"event\",\"type\":\"text\"},{\"name\":\"email\",\"type\":\"text\"}]}'"
HOOK_CODE='const r = await fetch(ctx.baseUrl + "/api/v1/" + ctx.project + "/tables/hook_calls", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({event: input.event, email: input.user.email})}); const j = await r.json(); return {ok: r.ok, id: j.id || null};'
HOOK_PAYLOAD=$(jq -n --arg slug hook_fn --arg code "$HOOK_CODE" '{slug:$slug, code:$code}')
curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/functions/v1/$REF -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d "$HOOK_PAYLOAD" | tee -a "$LOG"; echo | tee -a "$LOG"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/auth-hooks -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"event\":\"signup\",\"function_slug\":\"hook_fn\"}'"
run "curl -s -X POST $BASE/auth/$REF/signup -H 'Content-Type: application/json' -d '{\"email\":\"hookuser@example.com\",\"password\":\"HookPass123\"}' | jq '{user}'"
HOOK_ROWS=$(curl -s "$BASE/api/v1/$REF/tables/hook_calls" -H "apikey: $APIKEY")
echo "$HOOK_ROWS" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$HOOK_ROWS" | jq -r '.count')" != "1" ]; then echo "AUTH HOOK FAILED — hook function did not record the signup" | tee -a "$LOG"; exit 1; fi
run "curl -s $BASE/api/v1/$REF/auth-hook-deliveries -H \"Authorization: Bearer $CONSOLE_TOKEN\" | jq '.[] | {event, status, http_status}'"

say "65. User management (2.11): ban blocks login, unban restores it, password + metadata change"
REC_ID=$(curl -s "$BASE/auth/$REF/users" -H "Authorization: Bearer $CONSOLE_TOKEN" | jq -r '.data[] | select(.email=="rec@example.com") | .id')
echo "rec user id=$REC_ID" | tee -a "$LOG"
run "curl -s -X PATCH $BASE/auth/$REF/users/$REC_ID -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"banned\":true}' | jq '{email, banned}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/auth/$REF/login -H 'Content-Type: application/json' -d '{\"email\":\"rec@example.com\",\"password\":\"RecPass456\"}'"
run "curl -s -X PATCH $BASE/auth/$REF/users/$REC_ID -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"banned\":false,\"password\":\"RecPass999\",\"metadata\":{\"plan\":\"pro\"}}' | jq '{email, banned, metadata}'"
run "curl -s -X POST $BASE/auth/$REF/login -H 'Content-Type: application/json' -d '{\"email\":\"rec@example.com\",\"password\":\"RecPass999\"}' | jq '{user}'"
USERS_LIST=$(curl -s "$BASE/auth/$REF/users" -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$USERS_LIST" | jq '.data[] | select(.email=="rec@example.com") | {banned, metadata, last_sign_in_at}' | tee -a "$LOG"
if [ "$(echo "$USERS_LIST" | jq -r '.data[] | select(.email=="rec@example.com") | .metadata.plan')" != "pro" ]; then echo "METADATA FAILED — plan was not stored" | tee -a "$LOG"; exit 1; fi
if [ "$(echo "$USERS_LIST" | jq -r '.data[] | select(.email=="rec@example.com") | .last_sign_in_at')" = "null" ]; then echo "LAST SIGN-IN FAILED — last_sign_in_at is null after login" | tee -a "$LOG"; exit 1; fi

say "66. Sessions (2.12): login creates one session, revoke kills the JWT, login again works"
SESS_SIGNUP=$(curl -s -X POST $BASE/auth/$REF/signup -H 'Content-Type: application/json' -d '{"email":"sess@example.com","password":"SessPass123"}')
SESS_TOKEN=$(echo "$SESS_SIGNUP" | jq -r .token)
SESS_LIST=$(curl -s $BASE/auth/$REF/sessions -H "Authorization: Bearer $SESS_TOKEN")
echo "$SESS_LIST" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$SESS_LIST" | jq 'length')" != "1" ]; then echo "SESSIONS FAILED — expected exactly 1 session after one login" | tee -a "$LOG"; exit 1; fi
SESS_ID=$(echo "$SESS_LIST" | jq -r '.[0].id')
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/auth/$REF/sessions/$SESS_ID -H \"Authorization: Bearer $SESS_TOKEN\""
run "curl -s -w '\nHTTP %{http_code}\n' $BASE/auth/$REF/me -H \"Authorization: Bearer $SESS_TOKEN\""
run "curl -s -w '\nHTTP %{http_code}\n' \"$BASE/api/v1/$REF/tables/todos?limit=1\" -H \"Authorization: Bearer $SESS_TOKEN\""
run "curl -s -X POST $BASE/auth/$REF/login -H 'Content-Type: application/json' -d '{\"email\":\"sess@example.com\",\"password\":\"SessPass123\"}' | jq '{user}'"

say "67. GitHub OAuth unconfigured must fail 501 (never a fake login)"
run "curl -s -w '\nHTTP %{http_code}\n' $BASE/auth/github/url"
run "curl -s -w '\nHTTP %{http_code}\n' \"$BASE/auth/github/callback?code=dummy\""

say "68. CAPTCHA optional: with no Turnstile/hCaptcha key set, signup works without a captcha_token"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/auth/$REF/signup -H 'Content-Type: application/json' -d '{\"email\":\"nocaptcha@example.com\",\"password\":\"NoCapPass123\"}'"

say "69. Outbox (console-user): queued mail listed, end-user JWT cannot read it"
run "curl -s $BASE/api/v1/$REF/outbox -H \"Authorization: Bearer $CONSOLE_TOKEN\" | jq '{count: length, kinds: [.[].kind] | unique}'"
USER_JWT69=$(curl -s -X POST $BASE/auth/$REF/login -H 'Content-Type: application/json' -d '{"email":"nocaptcha@example.com","password":"NoCapPass123"}' | jq -r .token)
run "curl -s -w '\nHTTP %{http_code}\n' $BASE/api/v1/$REF/outbox -H \"Authorization: Bearer $USER_JWT69\""

say "70. Webhooks (1.5): test-send + INSERT delivery with HMAC signature + delivery log"
cat > /tmp/e2e-wh.py <<'PY'
import http.server
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        body = self.rfile.read(n)
        with open('/tmp/e2e-webhook.log','ab') as f:
            f.write(body + b'\n')
            f.write(('SIG:' + (self.headers.get('X-ForgeBase-Signature') or '') + '\n').encode())
        self.send_response(200); self.end_headers(); self.wfile.write(b'ok')
    def log_message(self, *a): pass
http.server.HTTPServer(('127.0.0.1', 18099), H).serve_forever()
PY
rm -f /tmp/e2e-webhook.log
nohup python3 /tmp/e2e-wh.py > /tmp/e2e-wh-server.log 2>&1 &
sleep 1
WH=$(curl -s -X POST $BASE/api/v1/$REF/webhooks -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d '{"table_name":"todos","events":["insert"],"url":"http://127.0.0.1:18099/hook","secret":"e2e-webhook-secret"}')
echo "$WH" | tee -a "$LOG"; echo | tee -a "$LOG"
WH_ID=$(echo "$WH" | jq -r .id)
if [ -z "$WH_ID" ] || [ "$WH_ID" = "null" ]; then echo "WEBHOOK CREATE FAILED" | tee -a "$LOG"; exit 1; fi
if echo "$WH" | grep -q "e2e-webhook-secret"; then echo "WEBHOOK SECRET LEAKED IN RESPONSE — FAIL" | tee -a "$LOG"; exit 1; fi
TEST_SEND=$(curl -s -X POST $BASE/api/v1/$REF/webhooks/$WH_ID/test -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "test-send: $TEST_SEND" | tee -a "$LOG"
if [ "$(echo "$TEST_SEND" | jq -r .delivered)" != "true" ]; then echo "WEBHOOK TEST-SEND FAILED" | tee -a "$LOG"; exit 1; fi
curl -s -X POST "$BASE/api/v1/$REF/tables/todos" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"title":"Webhook proof row","done":false}' | tee -a "$LOG"; echo | tee -a "$LOG"
sleep 2
echo "--- webhook receiver log:" | tee -a "$LOG"; cat /tmp/e2e-webhook.log | tee -a "$LOG"
if ! grep -q '"event":"INSERT"' /tmp/e2e-webhook.log || ! grep -q '"table":"todos"' /tmp/e2e-webhook.log || ! grep -q 'Webhook proof row' /tmp/e2e-webhook.log; then echo "WEBHOOK DELIVERY FAILED — INSERT payload not received" | tee -a "$LOG"; exit 1; fi
python3 - <<'PY' | tee -a "$LOG"
import hmac, hashlib, json
lines = open('/tmp/e2e-webhook.log').read().strip().split('\n')
ok = True
for i in range(0, len(lines), 2):
    body, sig = lines[i], lines[i+1][4:]
    expect = hmac.new(b'e2e-webhook-secret', body.encode(), hashlib.sha256).hexdigest()
    print('payload event:', json.loads(body)['event'], '| HMAC ok:', sig == expect)
    ok = ok and sig == expect
assert ok, "HMAC signature mismatch"
print("WEBHOOK HMAC OK")
PY
DELIV=$(curl -s $BASE/api/v1/$REF/webhooks/$WH_ID/deliveries -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$DELIV" | jq -r '.[] | {event, http_status, attempts}' | tee -a "$LOG"
if [ "$(echo "$DELIV" | jq -r '.[] | select(.event=="INSERT") | .http_status')" != "200" ]; then echo "WEBHOOK DELIVERY LOG FAILED — no 200 INSERT delivery" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/webhooks/$WH_ID -H \"Authorization: Bearer $CONSOLE_TOKEN\""
fuser -k 18099/tcp 2>/dev/null; true

say "71. RPC functions (1.12): create add(a,b), call returns 5, list, delete"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/rpc -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"add\",\"args\":[{\"name\":\"a\",\"type\":\"integer\"},{\"name\":\"b\",\"type\":\"integer\"}],\"returns\":\"integer\",\"language\":\"sql\",\"body\":\"SELECT a + b\"}'"
ADD_RES=$(curl -s -X POST $BASE/api/v1/$REF/rpc/add -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"args":{"a":2,"b":3}}')
echo "$ADD_RES" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$ADD_RES" | jq -r '.data[0].add')" != "5" ]; then echo "RPC CALL FAILED — add(2,3) did not return 5" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/rpc/add -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"args\":{\"a\":2}}'"
run "curl -s $BASE/api/v1/$REF/rpc -H \"Authorization: Bearer $CONSOLE_TOKEN\" | jq 'map(.name)'"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/rpc/add -H \"Authorization: Bearer $CONSOLE_TOKEN\""
run "curl -s $BASE/api/v1/$REF/rpc -H \"Authorization: Bearer $CONSOLE_TOKEN\""

say "72. Triggers (1.13): RPC trigger function writes to a log table on INSERT"
run "curl -s -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"trigger_log\",\"columns\":[{\"name\":\"event\",\"type\":\"text\"},{\"name\":\"title\",\"type\":\"text\"}]}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/rpc -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"log_todo_insert\",\"args\":[],\"returns\":\"trigger\",\"language\":\"plpgsql\",\"body\":\"BEGIN INSERT INTO trigger_log (event, title) VALUES ('\"'\"'insert'\"'\"', NEW.title); RETURN NEW; END\"}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables/todos/triggers -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"trg_log_insert\",\"timing\":\"AFTER\",\"events\":[\"INSERT\"],\"function_name\":\"log_todo_insert\"}'"
run "curl -s $BASE/api/v1/$REF/tables/todos/triggers -H \"Authorization: Bearer $CONSOLE_TOKEN\""
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables/todos/triggers -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"trg_bad\",\"timing\":\"AFTER\",\"events\":[\"INSERT\"],\"function_name\":\"add\"}'"
curl -s -X POST "$BASE/api/v1/$REF/tables/todos" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"title":"Trigger proof","done":false}' | tee -a "$LOG"; echo | tee -a "$LOG"
TRIG_ROWS=$(curl -s "$BASE/api/v1/$REF/tables/trigger_log" -H "apikey: $APIKEY")
echo "$TRIG_ROWS" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$TRIG_ROWS" | jq -r '.data[] | select(.title=="Trigger proof") | .event')" != "insert" ]; then echo "TRIGGER FAILED — no log row for the insert" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/tables/todos/triggers/trg_log_insert -H \"Authorization: Bearer $CONSOLE_TOKEN\""
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/rpc/log_todo_insert -H \"Authorization: Bearer $CONSOLE_TOKEN\""

say "73. Indexes (1.14): create on todos.title, list shows it, drop removes it"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables/todos/indexes -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"columns\":[\"title\"]}'"
IDX_LIST=$(curl -s $BASE/api/v1/$REF/tables/todos/indexes -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$IDX_LIST" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$IDX_LIST" | grep -q "idx_todos_title"; then echo "INDEX CREATE FAILED — idx_todos_title not listed" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/tables/todos/indexes/idx_todos_title -H \"Authorization: Bearer $CONSOLE_TOKEN\""
IDX_LIST2=$(curl -s $BASE/api/v1/$REF/tables/todos/indexes -H "Authorization: Bearer $CONSOLE_TOKEN")
if echo "$IDX_LIST2" | grep -q "idx_todos_title"; then echo "INDEX DROP FAILED — idx_todos_title still listed" | tee -a "$LOG"; exit 1; fi
echo "index dropped, remaining: $IDX_LIST2" | tee -a "$LOG"

say "74. Extensions (1.11): enable pg_trgm, verify installed, disable again"
run "curl -s $BASE/api/v1/extensions -H \"Authorization: Bearer $CONSOLE_TOKEN\" | jq 'map(select(.name==\"pg_trgm\" or .name==\"vector\")) | map({name, installed})'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/extensions -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"pg_trgm\"}'"
EXT_LIST=$(curl -s $BASE/api/v1/extensions -H "Authorization: Bearer $CONSOLE_TOKEN")
if [ "$(echo "$EXT_LIST" | jq -r '.[] | select(.name=="pg_trgm") | .installed')" != "true" ]; then echo "EXTENSION ENABLE FAILED — pg_trgm not installed" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/extensions -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"not_a_real_extension\"}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/extensions/pg_trgm -H \"Authorization: Bearer $CONSOLE_TOKEN\""
EXT_LIST2=$(curl -s $BASE/api/v1/extensions -H "Authorization: Bearer $CONSOLE_TOKEN")
if [ "$(echo "$EXT_LIST2" | jq -r '.[] | select(.name=="pg_trgm") | .installed')" != "false" ]; then echo "EXTENSION DISABLE FAILED — pg_trgm still installed" | tee -a "$LOG"; exit 1; fi

say "75. Roles (1.10): create role, list shows it, drop it (postgres name is reserved)"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/roles -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"e2e_role_1\",\"password\":\"RolePass123\"}'"
ROLE_LIST=$(curl -s $BASE/api/v1/roles -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$ROLE_LIST" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$ROLE_LIST" | grep -q "e2e_role_1"; then echo "ROLE CREATE FAILED — e2e_role_1 not listed" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/roles -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"postgres\",\"password\":\"RolePass123\"}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/roles/e2e_role_1 -H \"Authorization: Bearer $CONSOLE_TOKEN\""
ROLE_LIST2=$(curl -s $BASE/api/v1/roles -H "Authorization: Bearer $CONSOLE_TOKEN")
if echo "$ROLE_LIST2" | grep -q "e2e_role_1"; then echo "ROLE DROP FAILED — e2e_role_1 still listed" | tee -a "$LOG"; exit 1; fi

say "76. Saved SQL queries (1.9): save, list, run via the SQL endpoint, delete"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/saved-queries -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d \"{\\\"name\\\":\\\"e2e all todos\\\",\\\"sql\\\":\\\"SELECT title, done FROM todos ORDER BY created_at DESC\\\",\\\"project_ref\\\":\\\"$REF\\\"}\""
SQ_LIST=$(curl -s "$BASE/api/v1/saved-queries?project_ref=$REF" -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$SQ_LIST" | tee -a "$LOG"; echo | tee -a "$LOG"
SQ_ID=$(echo "$SQ_LIST" | jq -r '.[] | select(.name=="e2e all todos") | .id')
if [ -z "$SQ_ID" ] || [ "$SQ_ID" = "null" ]; then echo "SAVED QUERY FAILED — not listed" | tee -a "$LOG"; exit 1; fi
SQ_SQL=$(echo "$SQ_LIST" | jq -r '.[] | select(.name=="e2e all todos") | .sql')
SQ_RUN=$(curl -s -X POST $BASE/api/v1/sql -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d "{\"sql\":$(echo "$SQ_SQL" | jq -Rs .),\"projectRef\":\"$REF\"}")
echo "$SQ_RUN" | jq '{rowCount, columns}' | tee -a "$LOG"
if [ "$(echo "$SQ_RUN" | jq -r .rowCount)" = "0" ]; then echo "SAVED QUERY RUN FAILED — 0 rows for a table with rows" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/saved-queries/$SQ_ID -H \"Authorization: Bearer $CONSOLE_TOKEN\""
run "curl -s \"$BASE/api/v1/saved-queries?project_ref=$REF\" -H \"Authorization: Bearer $CONSOLE_TOKEN\""

say "77. GraphQL basic (1.4): filter + limit returns real rows, unknown field errors honestly"
GQL=$(curl -s -X POST $BASE/graphql/v1/$REF -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"query":"{ todos(done_eq: false, limit: 2) { title done } }"}')
echo "$GQL" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$GQL" | jq -r '.data.todos | length')" = "0" ]; then echo "GRAPHQL FAILED — filter query returned no rows" | tee -a "$LOG"; exit 1; fi
if echo "$GQL" | grep -q '"errors"'; then echo "GRAPHQL FAILED — valid query returned errors" | tee -a "$LOG"; exit 1; fi
GQL_BAD=$(curl -s -X POST $BASE/graphql/v1/$REF -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"query":"{ todos { nosuchfield } }"}')
echo "$GQL_BAD" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$GQL_BAD" | grep -q "Cannot query field"; then echo "GRAPHQL FAILED — unknown field did not error" | tee -a "$LOG"; exit 1; fi

say "78. Vector (1.2): enable extension, vector column, similarity orders nearest first"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/extensions -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"vector\"}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"embeddings\",\"columns\":[{\"name\":\"label\",\"type\":\"text\"},{\"name\":\"vec\",\"type\":\"vector\",\"dimensions\":3}]}'"
run "curl -s -X POST $BASE/api/v1/$REF/tables/embeddings -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"label\":\"near\",\"vec\":[1,0,0]}'"
run "curl -s -X POST $BASE/api/v1/$REF/tables/embeddings -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"label\":\"far\",\"vec\":[0,1,0]}'"
SIM=$(curl -s -X POST $BASE/api/v1/$REF/tables/embeddings/similarity -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"column":"vec","vector":[0.9,0.1,0],"limit":2}')
echo "$SIM" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$SIM" | jq -r '.data[0].label')" != "near" ]; then echo "SIMILARITY FAILED — nearest row is not first" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables/embeddings -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"label\":\"wrongdim\",\"vec\":[1,2]}'"

say "79. Vault (1.6): encrypt + decrypt round-trips through the SQL endpoint"
VAULT=$(curl -s -X POST $BASE/api/v1/sql -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d "{\"sql\":\"SELECT vault.decrypt(vault.encrypt('e2e-vault-secret','k'),'k') AS plain\",\"projectRef\":\"$REF\"}")
echo "$VAULT" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$VAULT" | jq -r '.rows[0].plain')" != "e2e-vault-secret" ]; then echo "VAULT FAILED — decrypt did not return the original value" | tee -a "$LOG"; exit 1; fi

say "80. Schema export / apply (1.15): export contains todos, apply adds a column"
EXPORT=$(curl -s $BASE/api/v1/$REF/schema/export -H "Authorization: Bearer $CONSOLE_TOKEN" | jq -r .sql)
echo "$EXPORT" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$EXPORT" | grep -q "CREATE TABLE" || ! echo "$EXPORT" | grep -q "todos"; then echo "SCHEMA EXPORT FAILED — no CREATE TABLE todos" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/schema/apply -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"sql\":\"ALTER TABLE todos ADD COLUMN e2e_note text;\"}'"
COLS_AFTER=$(curl -s $BASE/api/v1/$REF/tables -H "Authorization: Bearer $CONSOLE_TOKEN" | jq -r '.[] | select(.name=="todos") | .columns | map(.name) | join(",")')
echo "todos columns after apply: $COLS_AFTER" | tee -a "$LOG"
if ! echo "$COLS_AFTER" | grep -q "e2e_note"; then echo "SCHEMA APPLY FAILED — e2e_note column not in registry" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/schema/apply -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"sql\":\"DROP TABLE forge.console_users;\"}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/schema/apply -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"sql\":\"CREATE EXTENSION hstore;\"}'"

say "81. Column privileges (1.17): anon read strips the column, authenticated write is 400, removal restores"
POLICY_ANON_SELECT=$(curl -s $BASE/api/v1/$REF/tables/todos/policies -H "Authorization: Bearer $CONSOLE_TOKEN" | jq -r '.[] | select(.role=="anon" and .operation=="select") | .id')
echo "removing step-37 anon select deny policy: $POLICY_ANON_SELECT" | tee -a "$LOG"
curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/tables/todos/policies/$POLICY_ANON_SELECT -H "Authorization: Bearer $CONSOLE_TOKEN" | tee -a "$LOG"; echo | tee -a "$LOG"
# Default-deny 015: tanpa policy, anon select 403 — jadi ganti deny tadi
# dengan ALLOW supaya anon read di langkah ini bisa jalan.
run "curl -s -X POST $BASE/api/v1/$REF/tables/todos/policies -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"role\":\"anon\",\"operation\":\"select\",\"allowed\":true}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables/todos/column-privileges -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"column\":\"title\",\"role\":\"anon\",\"can_read\":false,\"can_write\":true}'"
ANON_READ=$(curl -s "$BASE/api/v1/$REF/tables/todos?limit=1" -H "apikey: $ANONKEY")
echo "anon read with title denied: $ANON_READ" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$ANON_READ" | jq -r '.data[0] | has("title")')" != "false" ]; then echo "COLUMN PRIVILEGE FAILED — anon still sees title" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables/todos/column-privileges -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"column\":\"title\",\"role\":\"authenticated\",\"can_read\":true,\"can_write\":false}'"
# Row gate harus lolos dulu supaya yang menolak write adalah cek kolom
# (bukan default-deny 015): beri policy ALLOW insert untuk authenticated.
# Tanpa ini langkah ini tidak pernah bisa mencapai 400 cek kolom — baik
# di Fase 1 maupun Fase 2 (checkPolicy 403 saat tidak ada policy).
run "curl -s -X POST $BASE/api/v1/$REF/tables/todos/policies -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"role\":\"authenticated\",\"operation\":\"insert\",\"allowed\":true}'"
COL_USER=$(curl -s -X POST $BASE/auth/$REF/signup -H 'Content-Type: application/json' -d '{"email":"colpriv@example.com","password":"ColPass123"}')
COL_TOKEN=$(echo "$COL_USER" | jq -r .token)
WRITE_DENIED=$(curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables/todos -H "Authorization: Bearer $COL_TOKEN" -H 'Content-Type: application/json' -d '{"title":"blocked write","done":false}')
echo "$WRITE_DENIED" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$WRITE_DENIED" | grep -q "HTTP 400" || ! echo "$WRITE_DENIED" | grep -q "column privilege denies authenticated writes to column title"; then echo "COLUMN PRIVILEGE FAILED — authenticated write to title was not rejected with 400 naming the column" | tee -a "$LOG"; exit 1; fi
PRIV_IDS=$(curl -s $BASE/api/v1/$REF/tables/todos/column-privileges -H "Authorization: Bearer $CONSOLE_TOKEN" | jq -r '.[].id')
for PRIV_ID in $PRIV_IDS; do
  curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/tables/todos/column-privileges/$PRIV_ID -H "Authorization: Bearer $CONSOLE_TOKEN" | tee -a "$LOG"; echo | tee -a "$LOG"
done
ANON_RESTORED=$(curl -s "$BASE/api/v1/$REF/tables/todos?limit=1" -H "apikey: $ANONKEY")
echo "anon read after removal: $ANON_RESTORED" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$ANON_RESTORED" | jq -r '.data[0] | has("title")')" != "true" ]; then echo "COLUMN PRIVILEGE RESTORE FAILED — anon still missing title" | tee -a "$LOG"; exit 1; fi
run "curl -s -X POST $BASE/api/v1/$REF/tables/todos -H \"Authorization: Bearer $COL_TOKEN\" -H 'Content-Type: application/json' -d '{\"title\":\"allowed again\",\"done\":false}' | jq '{title}'"
# Bersihkan policy ALLOW insert sementara (kembalikan state pra-langkah).
POLICY_AUTH_INSERT=$(curl -s $BASE/api/v1/$REF/tables/todos/policies -H "Authorization: Bearer $CONSOLE_TOKEN" | jq -r '.[] | select(.role=="authenticated" and .operation=="insert") | .id')
curl -s -o /dev/null -w 'HTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/tables/todos/policies/$POLICY_AUTH_INSERT -H "Authorization: Bearer $CONSOLE_TOKEN" | tee -a "$LOG"
# Kembalikan state pra-langkah: hapus ALLOW anon select, buat ulang deny
# dari langkah 37.
POLICY_ANON_ALLOW=$(curl -s $BASE/api/v1/$REF/tables/todos/policies -H "Authorization: Bearer $CONSOLE_TOKEN" | jq -r '.[] | select(.role=="anon" and .operation=="select") | .id')
curl -s -o /dev/null -w 'HTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/tables/todos/policies/$POLICY_ANON_ALLOW -H "Authorization: Bearer $CONSOLE_TOKEN" | tee -a "$LOG"
run "curl -s -X POST $BASE/api/v1/$REF/tables/todos/policies -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"role\":\"anon\",\"operation\":\"select\",\"allowed\":false}'"

say "90. Realtime Postgres Changes (4.1): subscribe + INSERT change event over WebSocket"
RT90=$(RT_GROUP=changes NODE_PATH=$PWD/node_modules node test-realtime.js 2>&1)
echo "$RT90" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$RT90" | grep -q "REALTIME TEST: ALL PASS"; then echo "STEP 90 FAILED" | tee -a "$LOG"; exit 1; fi

say "91. Realtime Broadcast (4.2): two sockets in a room, message relayed to the other member only"
RT91=$(RT_GROUP=broadcast NODE_PATH=$PWD/node_modules node test-realtime.js 2>&1)
echo "$RT91" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$RT91" | grep -q "REALTIME TEST: ALL PASS"; then echo "STEP 91 FAILED" | tee -a "$LOG"; exit 1; fi

say "92. Realtime Presence (4.3): track a user, sync seen by the other member, leave on close"
RT92=$(RT_GROUP=presence NODE_PATH=$PWD/node_modules node test-realtime.js 2>&1)
echo "$RT92" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$RT92" | grep -q "REALTIME TEST: ALL PASS"; then echo "STEP 92 FAILED" | tee -a "$LOG"; exit 1; fi

say "93. Realtime authorization (4.4): private channel rejects anon / accepts api key, RLS deny-anon blocks WS subscribe"
RT93=$(RT_GROUP=auth NODE_PATH=$PWD/node_modules node test-realtime.js 2>&1)
echo "$RT93" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$RT93" | grep -q "REALTIME TEST: ALL PASS"; then echo "STEP 93 FAILED" | tee -a "$LOG"; exit 1; fi

say "94. Realtime broadcast from database (4.5) + ping/pong: DB change arrives as broadcast on db:<table>"
RT94=$(RT_GROUP=dbcast NODE_PATH=$PWD/node_modules node test-realtime.js 2>&1)
echo "$RT94" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$RT94" | grep -q "REALTIME TEST: ALL PASS"; then echo "STEP 94 FAILED" | tee -a "$LOG"; exit 1; fi

say "95. Signed URLs (3.7): private file downloads with no auth until expiry, then 403"
SIGNED=$(curl -s -X POST $BASE/storage/v1/$REF/buckets/private/signed-url -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"path":"hello.txt","expires_in":2}')
echo "$SIGNED" | tee -a "$LOG"; echo | tee -a "$LOG"
if echo "$SIGNED" | grep -q "$APIKEY"; then echo "SIGNED URL LEAKED THE API KEY — FAIL" | tee -a "$LOG"; exit 1; fi
SIGNED_URL=$(echo "$SIGNED" | jq -r .signed_url)
if [ -z "$SIGNED_URL" ] || [ "$SIGNED_URL" = "null" ]; then echo "SIGNED URL FAILED — no signed_url returned" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' \"$BASE$SIGNED_URL\""
SIGNED_BODY=$(curl -s "$BASE$SIGNED_URL")
if [ "$SIGNED_BODY" != "hello forgebase" ]; then echo "SIGNED URL FAILED — anon download did not return the file" | tee -a "$LOG"; exit 1; fi
sleep 3
SIGNED_EXPIRED=$(curl -s -w '\nHTTP %{http_code}\n' "$BASE$SIGNED_URL")
echo "$SIGNED_EXPIRED" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$SIGNED_EXPIRED" | grep -q "HTTP 403"; then echo "SIGNED URL FAILED — expired URL did not return 403" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/storage/v1/$REF/buckets/private/signed-url -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"path\":\"no-such-file.txt\",\"expires_in\":60}'"

say "96. Storage policies (3.2): deny-anon-read on a private bucket -> 403, allow -> 200, delete restores 401"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/storage/v1/$REF/buckets/private/policies -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"role\":\"anon\",\"can_read\":false,\"can_write\":false}'"
POLICY_DENY=$(curl -s -w '\nHTTP %{http_code}\n' $BASE/storage/v1/$REF/buckets/private/hello.txt)
echo "$POLICY_DENY" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$POLICY_DENY" | grep -q "HTTP 403"; then echo "STORAGE POLICY FAILED — deny-anon-read did not return 403" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/storage/v1/$REF/buckets/private/policies -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"role\":\"anon\",\"can_read\":true,\"can_write\":false}'"
POLICY_ALLOW=$(curl -s -w '\nHTTP %{http_code}\n' $BASE/storage/v1/$REF/buckets/private/hello.txt)
echo "$POLICY_ALLOW" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$POLICY_ALLOW" | grep -q "hello forgebase" || ! echo "$POLICY_ALLOW" | grep -q "HTTP 200"; then echo "STORAGE POLICY FAILED — allow-anon-read did not return the file" | tee -a "$LOG"; exit 1; fi
POLICY_ID=$(curl -s $BASE/storage/v1/$REF/buckets/private/policies -H "Authorization: Bearer $CONSOLE_TOKEN" | jq -r '.[] | select(.role=="anon") | .id')
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/storage/v1/$REF/buckets/private/policies/$POLICY_ID -H \"Authorization: Bearer $CONSOLE_TOKEN\""
POLICY_RESTORED=$(curl -s -w '\nHTTP %{http_code}\n' $BASE/storage/v1/$REF/buckets/private/hello.txt)
echo "$POLICY_RESTORED" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$POLICY_RESTORED" | grep -q "HTTP 401"; then echo "STORAGE POLICY FAILED — after deleting the policy, anon download did not return to 401" | tee -a "$LOG"; exit 1; fi

say "97. Image transformations (3.3): real resize + format change, non-image and bad params are 400"
python3 - <<'PY'
import struct, zlib
def chunk(t, d):
    c = struct.pack('>I', len(d)) + t + d
    return c + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
sig = b'\x89PNG\r\n\x1a\n'
ihdr = struct.pack('>IIBBBBB', 100, 60, 8, 2, 0, 0, 0)
raw = b''.join(b'\x00' + b'\xff\x00\x00' * 100 for _ in range(60))
idat = zlib.compress(raw)
open('/tmp/e2e-100x60.png', 'wb').write(sig + chunk(b'IHDR', ihdr) + chunk(b'IDAT', idat) + chunk(b'IEND', b''))
print("fixture 100x60 PNG written")
PY
run "curl -s -X POST $BASE/storage/v1/$REF/buckets/docs/upload -H \"apikey: $APIKEY\" -F file=@/tmp/e2e-100x60.png"
curl -s "$BASE/storage/v1/$REF/buckets/docs/e2e-100x60.png?width=20" -o /tmp/e2e-20.png -w 'resized HTTP %{http_code} %{content_type}\n' | tee -a "$LOG"
file /tmp/e2e-20.png | tee -a "$LOG"
if ! file /tmp/e2e-20.png | grep -q "20 x 12"; then echo "IMAGE TRANSFORM FAILED — resized image is not 20x12" | tee -a "$LOG"; exit 1; fi
curl -s "$BASE/storage/v1/$REF/buckets/docs/e2e-100x60.png?format=webp" -o /tmp/e2e-100.webp -w 'webp HTTP %{http_code} %{content_type}\n' | tee -a "$LOG"
file /tmp/e2e-100.webp | tee -a "$LOG"
if ! file /tmp/e2e-100.webp | grep -qi "Web/P image"; then echo "IMAGE TRANSFORM FAILED — format=webp did not return a WebP image" | tee -a "$LOG"; exit 1; fi
echo "hello text" > /tmp/e2e-plain.txt
run "curl -s -X POST $BASE/storage/v1/$REF/buckets/docs/upload -H \"apikey: $APIKEY\" -F file=@/tmp/e2e-plain.txt"
run "curl -s -w '\nHTTP %{http_code}\n' \"$BASE/storage/v1/$REF/buckets/docs/e2e-plain.txt?width=20\""
if ! curl -s "$BASE/storage/v1/$REF/buckets/docs/e2e-plain.txt?width=20" -w '%{http_code}' -o /dev/null | grep -q "400"; then echo "IMAGE TRANSFORM FAILED — non-image with width did not return 400" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' \"$BASE/storage/v1/$REF/buckets/docs/e2e-100x60.png?width=abc\""
if ! curl -s "$BASE/storage/v1/$REF/buckets/docs/e2e-100x60.png?width=abc" -w '%{http_code}' -o /dev/null | grep -q "400"; then echo "IMAGE TRANSFORM FAILED — width=abc did not return 400" | tee -a "$LOG"; exit 1; fi

say "98. Resumable uploads (3.4): upload chunk 1, stop, resume the rest, final file byte-identical"
node - "$BASE" "$APIKEY" "$REF" <<'NODE' > /tmp/e2e-step98.log 2>&1
const fs = require('fs');
const crypto = require('crypto');
const [base, key, ref] = process.argv.slice(2);
const buf = Buffer.concat([Buffer.alloc(5000, 0x41), Buffer.alloc(5000, 0x42), Buffer.alloc(3000, 0x43)]);
const chunkSize = 5000, total = Math.ceil(buf.length / chunkSize);
const H = { apikey: key, 'Content-Type': 'application/json' };
(async () => {
  const init = await fetch(`${base}/storage/v1/${ref}/buckets/docs/resumable/init`, { method: 'POST', headers: H, body: JSON.stringify({ path: 'resumed.bin', total_size: buf.length, total_chunks: total, chunk_size: chunkSize }) });
  const j = await init.json();
  if (init.status !== 201) throw new Error('init failed: ' + JSON.stringify(j));
  const id = j.upload_id;
  console.log('init upload_id=' + id);
  // Upload chunk 0 only, then "interrupt" (stop here as if the client died).
  let r = await fetch(`${base}/storage/v1/${ref}/buckets/docs/resumable/${id}/chunk/0`, { method: 'POST', headers: { apikey: key, 'Content-Type': 'application/octet-stream' }, body: buf.subarray(0, 5000) });
  if (r.status !== 200) throw new Error('chunk 0 failed: ' + r.status);
  console.log('chunk 0 uploaded, client interrupted');
  // Resume: ask the server which chunks are missing.
  const st = await (await fetch(`${base}/storage/v1/${ref}/buckets/docs/resumable/${id}`, { headers: { apikey: key } })).json();
  console.log('resume status: ' + JSON.stringify(st));
  if (JSON.stringify(st.missing_chunks) !== '[1,2]') throw new Error('resume status wrong: ' + JSON.stringify(st));
  for (const i of st.missing_chunks) {
    r = await fetch(`${base}/storage/v1/${ref}/buckets/docs/resumable/${id}/chunk/${i}`, { method: 'POST', headers: { apikey: key, 'Content-Type': 'application/octet-stream' }, body: buf.subarray(i * chunkSize, Math.min(buf.length, (i + 1) * chunkSize)) });
    if (r.status !== 200) throw new Error('chunk ' + i + ' failed: ' + r.status);
    console.log('resumed chunk ' + i);
  }
  r = await fetch(`${base}/storage/v1/${ref}/buckets/docs/resumable/${id}/complete`, { method: 'POST', headers: { apikey: key } });
  const done = await r.json();
  if (r.status !== 200) throw new Error('complete failed: ' + JSON.stringify(done));
  console.log('complete: ' + JSON.stringify(done));
  const dl = Buffer.from(await (await fetch(`${base}/storage/v1/${ref}/buckets/docs/resumed.bin`, { headers: { apikey: key } })).arrayBuffer());
  const want = crypto.createHash('sha256').update(buf).digest('hex');
  const got = crypto.createHash('sha256').update(dl).digest('hex');
  console.log('sha256 original=' + want + ' downloaded=' + got);
  if (want !== got) throw new Error('resumed file is NOT byte-identical');
  console.log('STEP 98 OK: resumed file is byte-identical');
})().catch((e) => { console.error(e.message); process.exit(1); });
NODE
STEP98=$?
cat /tmp/e2e-step98.log | tee -a "$LOG"
if [ "$STEP98" -ne 0 ]; then echo "STEP 98 FAILED" | tee -a "$LOG"; exit 1; fi

say "99. S3 compatibility (3.5): real SigV4 PutObject/GetObject/ListObjectsV2/DeleteObject round-trip"
cat > /tmp/e2e-s3.mjs <<'MJS'
const crypto = await import('node:crypto');
const [base, key, ref] = process.argv.slice(2);
function hmac(k, d) { return crypto.createHmac('sha256', k).update(d, 'utf8').digest(); }
async function s3(method, path, body, query = {}) {
  const now = new Date();
  const amz = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const date = amz.slice(0, 8);
  const region = 'us-east-1';
  const payloadHash = crypto.createHash('sha256').update(body || Buffer.alloc(0)).digest('hex');
  const url = new URL(base + path);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const canonUri = url.pathname.split('/').map((s) => encodeURIComponent(decodeURIComponent(s))).join('/');
  const pairs = [...url.searchParams.entries()].sort();
  const canonQ = pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  const headers = { host: url.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amz };
  const signed = Object.keys(headers).sort();
  const canonH = signed.map((h) => `${h}:${String(headers[h]).trim()}`).join('\n') + '\n';
  const canonReq = [method, canonUri, canonQ, canonH, signed.join(';'), payloadHash].join('\n');
  const scope = `${date}/${region}/s3/aws4_request`;
  const sts = ['AWS4-HMAC-SHA256', amz, scope, crypto.createHash('sha256').update(canonReq, 'utf8').digest('hex')].join('\n');
  let k = hmac('AWS4' + key, date); k = hmac(k, region); k = hmac(k, 's3'); k = hmac(k, 'aws4_request');
  const sig = crypto.createHmac('sha256', k).update(sts, 'utf8').digest('hex');
  const auth = `AWS4-HMAC-SHA256 Credential=${ref}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${sig}`;
  const res = await fetch(url, { method, headers: { Authorization: auth, 'x-amz-date': amz, 'x-amz-content-sha256': payloadHash, 'Content-Type': 'application/octet-stream' }, body: body || undefined });
  return { status: res.status, text: await res.text(), headers: res.headers };
}
function fail(msg) { console.error(msg); process.exit(1); }
const put = await s3('PUT', `/s3/v1/${ref}/docs/s3-e2e.txt`, Buffer.from('hello s3 e2e'));
console.log('PUT', put.status);
if (put.status !== 200) fail('S3 PUT failed: ' + put.text);
const get = await s3('GET', `/s3/v1/${ref}/docs/s3-e2e.txt`);
console.log('GET', get.status, get.text);
if (get.status !== 200 || get.text !== 'hello s3 e2e') fail('S3 GET failed');
const list = await s3('GET', `/s3/v1/${ref}/docs`, null, { 'list-type': '2' });
console.log('LIST', list.status, list.text.slice(0, 300));
if (list.status !== 200 || !list.text.includes('<Key>s3-e2e.txt</Key>')) fail('S3 LIST did not include the object');
const head = await s3('HEAD', `/s3/v1/${ref}/docs/s3-e2e.txt`);
console.log('HEAD', head.status, 'content-length=' + head.headers.get('content-length'));
if (head.status !== 200) fail('S3 HEAD failed');
const del = await s3('DELETE', `/s3/v1/${ref}/docs/s3-e2e.txt`);
console.log('DELETE', del.status);
if (del.status !== 204) fail('S3 DELETE failed');
const list2 = await s3('GET', `/s3/v1/${ref}/docs`, null, { 'list-type': '2' });
if (list2.text.includes('<Key>s3-e2e.txt</Key>')) fail('S3 DELETE did not remove the object from the list');
const bad = await fetch(`${base}/s3/v1/${ref}/docs?list-type=2`, { headers: { Authorization: 'AWS4-HMAC-SHA256 Credential=x/20261202/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=00' } });
console.log('BAD SIG', bad.status);
if (bad.status !== 401) fail('S3 bad signature was not rejected with 401');
console.log('STEP 99 OK: SigV4 Put/Get/List/Head/Delete round-trip verified');
MJS
node /tmp/e2e-s3.mjs "$BASE" "$APIKEY" "$REF" > /tmp/e2e-step99.log 2>&1
STEP99=$?
cat /tmp/e2e-step99.log | tee -a "$LOG"
if [ "$STEP99" -ne 0 ]; then echo "STEP 99 FAILED" | tee -a "$LOG"; exit 1; fi

say "100. File metadata search (3.8): search/mime/size filters return only matching files"
echo "search me" > /tmp/search-me.txt
echo "other file" > /tmp/other-file.txt
run "curl -s -X POST $BASE/storage/v1/$REF/buckets/docs/upload -H \"apikey: $APIKEY\" -F file=@/tmp/search-me.txt"
run "curl -s -X POST $BASE/storage/v1/$REF/buckets/docs/upload -H \"apikey: $APIKEY\" -F file=@/tmp/other-file.txt"
SEARCH_RES=$(curl -s "$BASE/storage/v1/$REF/buckets/docs/files?search=search-me" -H "apikey: $APIKEY")
echo "$SEARCH_RES" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$SEARCH_RES" | jq 'length')" != "1" ] || ! echo "$SEARCH_RES" | grep -q "search-me.txt"; then echo "METADATA SEARCH FAILED — search=search-me did not return exactly that file" | tee -a "$LOG"; exit 1; fi
MIME_RES=$(curl -s "$BASE/storage/v1/$REF/buckets/docs/files?mime=image/png" -H "apikey: $APIKEY")
echo "$MIME_RES" | jq -r '.[].path' | tee -a "$LOG"
if ! echo "$MIME_RES" | grep -q "e2e-100x60.png" || echo "$MIME_RES" | grep -q "search-me.txt"; then echo "METADATA SEARCH FAILED — mime=image/png filter wrong" | tee -a "$LOG"; exit 1; fi
SIZE_RES=$(curl -s "$BASE/storage/v1/$REF/buckets/docs/files?min_size=10000" -H "apikey: $APIKEY")
echo "$SIZE_RES" | jq -r '.[].path' | tee -a "$LOG"
if ! echo "$SIZE_RES" | grep -q "resumed.bin" || echo "$SIZE_RES" | grep -q "search-me.txt"; then echo "METADATA SEARCH FAILED — min_size=10000 filter wrong" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' \"$BASE/storage/v1/$REF/buckets/docs/files?min_size=abc\" -H \"apikey: $APIKEY\""

say "101. Function logs (5.4): console.log/console.error lines are stored per invocation, newest first"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"log_fn\",\"code\":\"console.log(\\\"e2e-log-marker\\\"); console.error(\\\"e2e-error-marker\\\"); return {logged: true};\"}'"
LOG_INV=$(curl -s -X POST $BASE/functions/v1/$REF/log_fn -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{}')
echo "$LOG_INV" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$LOG_INV" | jq -r .logged)" != "true" ]; then echo "LOG FN INVOKE FAILED" | tee -a "$LOG"; exit 1; fi
LOGS=$(curl -s "$BASE/functions/v1/$REF/log_fn/logs" -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$LOGS" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$LOGS" | grep -q "e2e-log-marker" || ! echo "$LOGS" | grep -q "e2e-error-marker"; then echo "FUNCTION LOGS FAILED — console lines not stored" | tee -a "$LOG"; exit 1; fi
if [ "$(echo "$LOGS" | jq -r '.data[0].level')" != "error" ]; then echo "FUNCTION LOGS FAILED — newest-first order wrong (expected error first)" | tee -a "$LOG"; exit 1; fi
RUNS101=$(curl -s "$BASE/functions/v1/$REF/log_fn/runs" -H "Authorization: Bearer $CONSOLE_TOKEN")
if [ "$(echo "$RUNS101" | jq -r '.data[0].status')" != "success" ]; then echo "FUNCTION RUNS FAILED — manual run not recorded as success" | tee -a "$LOG"; exit 1; fi
# A function that logs then throws keeps its earlier lines plus the error.
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"throw_fn\",\"code\":\"console.log(\\\"e2e-before-throw\\\"); throw new Error(\\\"e2e-boom\\\");\"}'"
curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/functions/v1/$REF/throw_fn -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{}' | tee -a "$LOG"; echo | tee -a "$LOG"
THROW_LOGS=$(curl -s "$BASE/functions/v1/$REF/throw_fn/logs" -H "Authorization: Bearer $CONSOLE_TOKEN")
if ! echo "$THROW_LOGS" | grep -q "e2e-before-throw" || ! echo "$THROW_LOGS" | grep -q "e2e-boom"; then echo "FUNCTION LOGS FAILED — lines before a throw were not stored" | tee -a "$LOG"; exit 1; fi

say "102. Scheduled functions (5.3): a '* * * * *' schedule really fires on time via the ticker"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"cron_fn\",\"code\":\"console.log(\\\"e2e-cron-tick-marker\\\"); return {tick: true};\"}'"
SCHED=$(curl -s -X POST $BASE/functions/v1/$REF/cron_fn/schedule -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d '{"cron":"* * * * *"}')
echo "$SCHED" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$SCHED" | jq -r .cron)" != "* * * * *" ]; then echo "CRON SCHEDULE SET FAILED" | tee -a "$LOG"; exit 1; fi
CRON_FOUND=0
for _ in $(seq 1 15); do
  sleep 5
  CRON_RUNS=$(curl -s "$BASE/functions/v1/$REF/cron_fn/runs" -H "Authorization: Bearer $CONSOLE_TOKEN")
  if [ "$(echo "$CRON_RUNS" | jq -r '.count')" != "0" ]; then CRON_FOUND=1; break; fi
done
if [ "$CRON_FOUND" != "1" ]; then echo "CRON FAILED — no scheduled run appeared within 75 s" | tee -a "$LOG"; exit 1; fi
echo "$CRON_RUNS" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$CRON_RUNS" | jq -r '.data[0].trigger')" != "cron" ] || [ "$(echo "$CRON_RUNS" | jq -r '.data[0].status')" != "success" ]; then echo "CRON FAILED — run record is not a successful cron run" | tee -a "$LOG"; exit 1; fi
CRON_LOGS=$(curl -s "$BASE/functions/v1/$REF/cron_fn/logs" -H "Authorization: Bearer $CONSOLE_TOKEN")
if ! echo "$CRON_LOGS" | grep -q "e2e-cron-tick-marker"; then echo "CRON FAILED — cron run wrote no log line" | tee -a "$LOG"; exit 1; fi
SCHED_AFTER=$(curl -s "$BASE/functions/v1/$REF/cron_fn/schedule" -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$SCHED_AFTER" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$SCHED_AFTER" | jq -r .last_status)" != "success" ]; then echo "CRON FAILED — schedule last_status is not success after the run" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/functions/v1/$REF/cron_fn/schedule -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"cron\":\"not a cron\"}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/functions/v1/$REF/cron_fn/schedule -H \"Authorization: Bearer $CONSOLE_TOKEN\""
run "curl -s -w '\nHTTP %{http_code}\n' $BASE/functions/v1/$REF/cron_fn/schedule -H \"Authorization: Bearer $CONSOLE_TOKEN\""

say "103. Function versioning (5.7): deploy v1, deploy v2, rollback to v1 restores v1 output"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"ver_fn\",\"code\":\"return {v: 1};\"}'"
V1_OUT=$(curl -s -X POST $BASE/functions/v1/$REF/ver_fn -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{}')
if [ "$(echo "$V1_OUT" | jq -r .v)" != "1" ]; then echo "VERSIONING FAILED — v1 invoke did not return 1" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"ver_fn\",\"code\":\"return {v: 2};\"}'"
V2_OUT=$(curl -s -X POST $BASE/functions/v1/$REF/ver_fn -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{}')
if [ "$(echo "$V2_OUT" | jq -r .v)" != "2" ]; then echo "VERSIONING FAILED — v2 invoke did not return 2" | tee -a "$LOG"; exit 1; fi
VERS=$(curl -s "$BASE/functions/v1/$REF/ver_fn/versions" -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$VERS" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$VERS" | jq 'length')" != "2" ]; then echo "VERSIONING FAILED — expected 2 versions after two deploys" | tee -a "$LOG"; exit 1; fi
V1_CODE=$(curl -s "$BASE/functions/v1/$REF/ver_fn/versions/1" -H "Authorization: Bearer $CONSOLE_TOKEN" | jq -r .code)
if ! echo "$V1_CODE" | grep -q "v: 1"; then echo "VERSIONING FAILED — version 1 code is not the v1 code" | tee -a "$LOG"; exit 1; fi
ROLLBACK=$(curl -s -X POST $BASE/functions/v1/$REF/ver_fn/versions/1/rollback -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$ROLLBACK" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$ROLLBACK" | jq -r .version)" != "3" ]; then echo "VERSIONING FAILED — rollback did not create version 3" | tee -a "$LOG"; exit 1; fi
V1_AGAIN=$(curl -s -X POST $BASE/functions/v1/$REF/ver_fn -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{}')
if [ "$(echo "$V1_AGAIN" | jq -r .v)" != "1" ]; then echo "VERSIONING FAILED — invoke after rollback did not return v1 output" | tee -a "$LOG"; exit 1; fi
VERS_AFTER=$(curl -s "$BASE/functions/v1/$REF/ver_fn/versions" -H "Authorization: Bearer $CONSOLE_TOKEN")
if [ "$(echo "$VERS_AFTER" | jq 'length')" != "3" ]; then echo "VERSIONING FAILED — history was mutated instead of appended (expected 3 versions)" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/functions/v1/$REF/ver_fn/versions/99/rollback -H \"Authorization: Bearer $CONSOLE_TOKEN\""

say "104. NPM compatibility (5.2): allowlisted require works, Node internals are rejected"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"npm_fn\",\"code\":\"const dayjs = require(\\\"dayjs\\\"); const {v4} = require(\\\"uuid\\\"); return {d: dayjs(\\\"2026-12-02\\\").format(\\\"YYYY-MM-DD\\\"), id: v4()};\"}'"
NPM_OUT=$(curl -s -X POST $BASE/functions/v1/$REF/npm_fn -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{}')
echo "$NPM_OUT" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$NPM_OUT" | jq -r .d)" != "2026-12-02" ]; then echo "NPM FAILED — dayjs did not format the date" | tee -a "$LOG"; exit 1; fi
if ! echo "$NPM_OUT" | jq -r .id | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'; then echo "NPM FAILED — uuid v4 is not a valid v4 UUID" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"bad_require\",\"code\":\"const fs = require(\\\"fs\\\"); return {};\"}'"
BAD_REQ=$(curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/functions/v1/$REF/bad_require -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{}')
echo "$BAD_REQ" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$BAD_REQ" | grep -q "HTTP 500" || ! echo "$BAD_REQ" | grep -q "require('fs') is not allowed"; then echo "NPM FAILED — require('fs') was not rejected with a clear error" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"bad_require2\",\"code\":\"const cp = require(\\\"child_process\\\"); return {};\"}'"
BAD_REQ2=$(curl -s -X POST $BASE/functions/v1/$REF/bad_require2 -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{}')
if ! echo "$BAD_REQ2" | grep -q "require('child_process') is not allowed"; then echo "NPM FAILED — require('child_process') was not rejected" | tee -a "$LOG"; exit 1; fi
echo "$BAD_REQ2" | tee -a "$LOG"; echo | tee -a "$LOG"

say "105. Usage (6.10): real counts move after real actions (rows, file, function invoke, API calls)"
USAGE_BEFORE=$(curl -s $BASE/api/v1/$REF/usage -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$USAGE_BEFORE" | jq '{total_rows, storage, functions, requests}' | tee -a "$LOG"
REST_BEFORE=$(echo "$USAGE_BEFORE" | jq -r '.requests.by_group.rest // 0')
FUNC_BEFORE=$(echo "$USAGE_BEFORE" | jq -r '.requests.by_group.functions // 0')
ROWS_BEFORE=$(echo "$USAGE_BEFORE" | jq -r '.total_rows')
curl -s -X POST "$BASE/api/v1/$REF/tables/todos" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"title":"Usage proof row","done":false}' | tee -a "$LOG"; echo | tee -a "$LOG"
curl -s -X POST $BASE/storage/v1/$REF/buckets/docs/upload -H "apikey: $APIKEY" -F file=@/tmp/hello.txt | tee -a "$LOG"; echo | tee -a "$LOG"
curl -s -X POST $BASE/functions/v1/$REF/hello -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"name":"usage"}' | tee -a "$LOG"; echo | tee -a "$LOG"
USAGE_AFTER=$(curl -s $BASE/api/v1/$REF/usage -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$USAGE_AFTER" | jq '{total_rows, storage, functions, requests}' | tee -a "$LOG"
REST_AFTER=$(echo "$USAGE_AFTER" | jq -r '.requests.by_group.rest // 0')
FUNC_AFTER=$(echo "$USAGE_AFTER" | jq -r '.requests.by_group.functions // 0')
ROWS_AFTER=$(echo "$USAGE_AFTER" | jq -r '.total_rows')
if [ "$ROWS_AFTER" -le "$ROWS_BEFORE" ]; then echo "USAGE FAILED — total_rows did not move ($ROWS_BEFORE -> $ROWS_AFTER)" | tee -a "$LOG"; exit 1; fi
if [ "$REST_AFTER" -le "$REST_BEFORE" ]; then echo "USAGE FAILED — rest request count did not move ($REST_BEFORE -> $REST_AFTER)" | tee -a "$LOG"; exit 1; fi
if [ "$FUNC_AFTER" -le "$FUNC_BEFORE" ]; then echo "USAGE FAILED — functions request count did not move ($FUNC_BEFORE -> $FUNC_AFTER)" | tee -a "$LOG"; exit 1; fi
if [ "$(echo "$USAGE_AFTER" | jq -r '.storage.files')" -lt 1 ]; then echo "USAGE FAILED — storage.files is 0 after an upload" | tee -a "$LOG"; exit 1; fi
if [ "$(echo "$USAGE_AFTER" | jq -r '.storage.bytes_disk')" -lt 1 ]; then echo "USAGE FAILED — storage.bytes_disk is 0 after an upload" | tee -a "$LOG"; exit 1; fi
if [ "$(echo "$USAGE_AFTER" | jq -r '.functions.total_invocations')" -lt 1 ]; then echo "USAGE FAILED — function invocations is 0 after an invoke" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' $BASE/api/v1/$REF/usage -H \"apikey: $APIKEY\""

say "106. Advisors (6.15): policy-less table is flagged, adding a policy clears the flag"
run "curl -s -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"advisor_probe\",\"columns\":[{\"name\":\"note\",\"type\":\"text\"}]}'"
ADV_BEFORE=$(curl -s $BASE/api/v1/$REF/advisors -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$ADV_BEFORE" | jq -r '.findings[] | select(.check=="rls_disabled") | .object_name' | tee -a "$LOG"
if ! echo "$ADV_BEFORE" | jq -e '.findings[] | select(.check=="rls_disabled" and .object_name=="advisor_probe")' > /dev/null; then echo "ADVISORS FAILED — advisor_probe without policies was not flagged rls_disabled" | tee -a "$LOG"; exit 1; fi
if ! echo "$ADV_BEFORE" | jq -e '.findings[] | select(.check=="missing_index" and .object_name=="advisor_probe")' > /dev/null; then echo "ADVISORS FAILED — advisor_probe without an index was not flagged missing_index" | tee -a "$LOG"; exit 1; fi
run "curl -s -X POST $BASE/api/v1/$REF/tables/advisor_probe/policies -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"role\":\"anon\",\"operation\":\"select\",\"allowed\":true}'"
ADV_AFTER=$(curl -s $BASE/api/v1/$REF/advisors -H "Authorization: Bearer $CONSOLE_TOKEN")
if echo "$ADV_AFTER" | jq -e '.findings[] | select(.check=="rls_disabled" and .object_name=="advisor_probe")' > /dev/null; then echo "ADVISORS FAILED — rls_disabled flag did not clear after adding a policy" | tee -a "$LOG"; exit 1; fi
echo "advisor flag cleared after policy added" | tee -a "$LOG"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/tables/advisor_probe/schema -H \"Authorization: Bearer $CONSOLE_TOKEN\""

say "107. Log drains (6.8): audited console action reaches a real local receiver as a JSON batch"
cat > /tmp/e2e-drain.py <<'PY'
import http.server
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        body = self.rfile.read(n)
        with open('/tmp/e2e-drain.log','ab') as f:
            f.write(body + b'\n')
        self.send_response(200); self.end_headers(); self.wfile.write(b'ok')
    def log_message(self, *a): pass
http.server.HTTPServer(('127.0.0.1', 18098), H).serve_forever()
PY
rm -f /tmp/e2e-drain.log
nohup python3 /tmp/e2e-drain.py > /tmp/e2e-drain-server.log 2>&1 &
sleep 1
DRAIN=$(curl -s -X POST $BASE/api/v1/$REF/log-drains -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d '{"url":"http://127.0.0.1:18098/drain","secret_header_name":"X-Drain-Secret","secret_header_value":"e2e-drain-secret"}')
echo "$DRAIN" | tee -a "$LOG"; echo | tee -a "$LOG"
DRAIN_ID=$(echo "$DRAIN" | jq -r .id)
if [ -z "$DRAIN_ID" ] || [ "$DRAIN_ID" = "null" ]; then echo "LOG DRAIN CREATE FAILED" | tee -a "$LOG"; exit 1; fi
if echo "$DRAIN" | grep -q "e2e-drain-secret"; then echo "LOG DRAIN SECRET LEAKED IN RESPONSE — FAIL" | tee -a "$LOG"; exit 1; fi
TEST_DRAIN=$(curl -s -X POST $BASE/api/v1/$REF/log-drains/$DRAIN_ID/test -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "test-send: $TEST_DRAIN" | tee -a "$LOG"
if [ "$(echo "$TEST_DRAIN" | jq -r .delivered)" != "true" ]; then echo "LOG DRAIN TEST-SEND FAILED" | tee -a "$LOG"; exit 1; fi
curl -s -X POST $BASE/api/v1/$REF/tables -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d '{"name":"drain_probe","columns":[{"name":"x","type":"text"}]}' | tee -a "$LOG"; echo | tee -a "$LOG"
sleep 2
echo "--- drain receiver log:" | tee -a "$LOG"; cat /tmp/e2e-drain.log | tee -a "$LOG"
if ! grep -q '"action":"table.create"' /tmp/e2e-drain.log || ! grep -q "\"project_ref\":\"$REF\"" /tmp/e2e-drain.log || ! grep -q 'drain_probe' /tmp/e2e-drain.log; then echo "LOG DRAIN FAILED — audited table.create payload not received" | tee -a "$LOG"; exit 1; fi
DELIV_DRAIN=$(curl -s $BASE/api/v1/$REF/log-drains/$DRAIN_ID/deliveries -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$DELIV_DRAIN" | jq -r '.[] | {event, http_status}' | tee -a "$LOG"
if [ "$(echo "$DELIV_DRAIN" | jq -r '.[] | select(.event=="audit") | .http_status' | head -1)" != "200" ]; then echo "LOG DRAIN DELIVERY LOG FAILED — no 200 audit delivery" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/log-drains/$DRAIN_ID -H \"Authorization: Bearer $CONSOLE_TOKEN\""
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/tables/drain_probe/schema -H \"Authorization: Bearer $CONSOLE_TOKEN\""
fuser -k 18098/tcp 2>/dev/null; true

say "108. Management API (6.13): token creates/lists/deletes a project, revoked token gets 401"
MGMT_TOKEN_RES=$(curl -s -X POST $BASE/api/v1/management-tokens -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d '{"name":"e2e-mgmt-token"}')
echo "$MGMT_TOKEN_RES" | jq '{id, name, token_prefix, token: (.token | .[0:12] + "...")}' | tee -a "$LOG"
MGMT_TOKEN=$(echo "$MGMT_TOKEN_RES" | jq -r .token)
MGMT_TOKEN_ID=$(echo "$MGMT_TOKEN_RES" | jq -r .id)
if [ -z "$MGMT_TOKEN" ] || [ "$MGMT_TOKEN" = "null" ] || ! echo "$MGMT_TOKEN" | grep -q "^fbm_"; then echo "MGMT TOKEN CREATE FAILED — no fbm_ token returned" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' $BASE/api/v1/management/projects -H \"Authorization: Bearer $CONSOLE_TOKEN\""
MGMT_PROJ=$(curl -s -X POST $BASE/api/v1/management/projects -H "Authorization: Bearer $MGMT_TOKEN" -H 'Content-Type: application/json' -d '{"name":"Mgmt E2E"}')
echo "$MGMT_PROJ" | tee -a "$LOG"; echo | tee -a "$LOG"
MGMT_REF=$(echo "$MGMT_PROJ" | jq -r .ref)
if [ "$MGMT_REF" != "mgmt-e2e" ]; then echo "MGMT CREATE PROJECT FAILED — ref is $MGMT_REF" | tee -a "$LOG"; exit 1; fi
MGMT_LIST=$(curl -s $BASE/api/v1/management/projects -H "Authorization: Bearer $MGMT_TOKEN")
if ! echo "$MGMT_LIST" | grep -q "mgmt-e2e"; then echo "MGMT LIST FAILED — mgmt-e2e not listed" | tee -a "$LOG"; exit 1; fi
MGMT_KEYS=$(curl -s $BASE/api/v1/management/projects/$MGMT_REF/keys -H "Authorization: Bearer $MGMT_TOKEN")
if ! echo "$MGMT_KEYS" | jq -r .apiKey | grep -q "^fbk_"; then echo "MGMT KEYS FAILED — no fbk_ api key returned" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/management/projects/$MGMT_REF -H \"Authorization: Bearer $MGMT_TOKEN\""
MGMT_LIST2=$(curl -s $BASE/api/v1/management/projects -H "Authorization: Bearer $MGMT_TOKEN")
if echo "$MGMT_LIST2" | grep -q "mgmt-e2e"; then echo "MGMT DELETE FAILED — mgmt-e2e still listed" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/management-tokens/$MGMT_TOKEN_ID -H \"Authorization: Bearer $CONSOLE_TOKEN\""
MGMT_REVOKED=$(curl -s -o /dev/null -w '%{http_code}' $BASE/api/v1/management/projects -H "Authorization: Bearer $MGMT_TOKEN")
echo "revoked token HTTP $MGMT_REVOKED" | tee -a "$LOG"
if [ "$MGMT_REVOKED" != "401" ]; then echo "MGMT REVOKE FAILED — revoked token did not return 401" | tee -a "$LOG"; exit 1; fi

say "109. Backups + restore (6.1/1.16): backup, delete row/table/file, restore brings them back"
run "curl -s -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"backup_probe\",\"columns\":[{\"name\":\"label\",\"type\":\"text\"}]}'"
run "curl -s -X POST $BASE/api/v1/$REF/tables/backup_probe -H \"apikey: $APIKEY\" -H 'Content-Type: application/json' -d '{\"label\":\"backup-proof-row\"}'"
echo "backup-proof-file" > /tmp/backup-proof.txt
run "curl -s -X POST $BASE/storage/v1/$REF/buckets/docs/upload -H \"apikey: $APIKEY\" -F file=@/tmp/backup-proof.txt"
BK109=$(curl -s -X POST $BASE/api/v1/$REF/backups -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$BK109" | tee -a "$LOG"; echo | tee -a "$LOG"
BK_ID=$(echo "$BK109" | jq -r .id)
if [ -z "$BK_ID" ] || [ "$BK_ID" = "null" ]; then echo "BACKUP CREATE FAILED" | tee -a "$LOG"; exit 1; fi
BK_LIST=$(curl -s $BASE/api/v1/$REF/backups -H "Authorization: Bearer $CONSOLE_TOKEN")
if ! echo "$BK_LIST" | grep -q "$BK_ID"; then echo "BACKUP LIST FAILED — backup id not listed" | tee -a "$LOG"; exit 1; fi
for RID in $(curl -s "$BASE/api/v1/$REF/tables/backup_probe?limit=100" -H "apikey: $APIKEY" | jq -r '.data[].id'); do
  curl -s -X DELETE "$BASE/api/v1/$REF/tables/backup_probe?id=eq.$RID" -H "apikey: $APIKEY" >/dev/null
done
run "curl -s \"$BASE/api/v1/$REF/tables/backup_probe\" -H \"apikey: $APIKEY\" | jq '{count}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/tables/backup_probe/schema -H \"Authorization: Bearer $CONSOLE_TOKEN\""
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/storage/v1/$REF/buckets/docs/backup-proof.txt -H \"apikey: $APIKEY\""
if curl -s $BASE/api/v1/$REF/tables -H "Authorization: Bearer $CONSOLE_TOKEN" | grep -q "backup_probe"; then echo "BACKUP SETUP FAILED — backup_probe table still listed after drop" | tee -a "$LOG"; exit 1; fi
RESTORE109=$(curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/backups/$BK_ID/restore -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$RESTORE109" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$RESTORE109" | grep -q "HTTP 200" || ! echo "$RESTORE109" | grep -q '"ok":true'; then echo "RESTORE FAILED — restore did not return 200 ok" | tee -a "$LOG"; exit 1; fi
if ! curl -s $BASE/api/v1/$REF/tables -H "Authorization: Bearer $CONSOLE_TOKEN" | grep -q "backup_probe"; then echo "RESTORE FAILED — backup_probe table not back after restore" | tee -a "$LOG"; exit 1; fi
RESTORED_ROWS=$(curl -s "$BASE/api/v1/$REF/tables/backup_probe" -H "apikey: $APIKEY")
echo "$RESTORED_ROWS" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$RESTORED_ROWS" | jq -r '.data[] | select(.label=="backup-proof-row") | .label')" != "backup-proof-row" ]; then echo "RESTORE FAILED — backup-proof-row not back after restore" | tee -a "$LOG"; exit 1; fi
RESTORED_FILE=$(curl -s $BASE/storage/v1/$REF/buckets/docs/backup-proof.txt -H "apikey: $APIKEY")
echo "restored file content: $RESTORED_FILE" | tee -a "$LOG"
if [ "$RESTORED_FILE" != "backup-proof-file" ]; then echo "RESTORE FAILED — backup-proof.txt content not back after restore" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/backups/$BK_ID -H \"Authorization: Bearer $CONSOLE_TOKEN\""
BK_LIST2=$(curl -s $BASE/api/v1/$REF/backups -H "Authorization: Bearer $CONSOLE_TOKEN")
if echo "$BK_LIST2" | grep -q "$BK_ID"; then echo "BACKUP DELETE FAILED — backup id still listed" | tee -a "$LOG"; exit 1; fi

say "110. Organizations (6.12): create org, add members, transfer project, member visibility"
E2E2_EMAIL="e2e2-$(date +%s)@forgebase.local"
E2E3_EMAIL="e2e3-$(date +%s)@forgebase.local"
E2E4_EMAIL="e2e4-$(date +%s)@forgebase.local"
SIGNUP2=$(curl -s -X POST $BASE/auth/signup -H 'Content-Type: application/json' -d "{\"email\":\"$E2E2_EMAIL\",\"password\":\"E2ePass12345\"}")
ORGMEMBER_TOKEN=$(jget "$SIGNUP2" .token)
SIGNUP3=$(curl -s -X POST $BASE/auth/signup -H 'Content-Type: application/json' -d "{\"email\":\"$E2E3_EMAIL\",\"password\":\"E2ePass12345\"}")
ORGVIEWER_TOKEN=$(jget "$SIGNUP3" .token)
ORGVIEWER_ID=$(jget "$SIGNUP3" .user.id)
SIGNUP4=$(curl -s -X POST $BASE/auth/signup -H 'Content-Type: application/json' -d "{\"email\":\"$E2E4_EMAIL\",\"password\":\"E2ePass12345\"}")
NONMEMBER_TOKEN=$(jget "$SIGNUP4" .token)
if [ -z "$ORGMEMBER_TOKEN" ] || [ "$ORGMEMBER_TOKEN" = "null" ] || [ -z "$ORGVIEWER_TOKEN" ] || [ "$ORGVIEWER_TOKEN" = "null" ] || [ -z "$NONMEMBER_TOKEN" ] || [ "$NONMEMBER_TOKEN" = "null" ]; then echo "ORG SETUP FAILED — could not sign up second/third/fourth console users" | tee -a "$LOG"; exit 1; fi
ORG=$(curl -s -X POST $BASE/api/v1/organizations -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d '{"name":"E2E Org"}')
echo "$ORG" | tee -a "$LOG"; echo | tee -a "$LOG"
ORG_ID=$(echo "$ORG" | jq -r .id)
if [ -z "$ORG_ID" ] || [ "$ORG_ID" = "null" ]; then echo "ORG CREATE FAILED — no org id returned" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/organizations/$ORG_ID/members -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"email\":\"$E2E2_EMAIL\",\"role\":\"admin\"}'"
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/organizations/$ORG_ID/members -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"email\":\"$E2E3_EMAIL\",\"role\":\"viewer\"}'"
ADD_GHOST=$(curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/organizations/$ORG_ID/members -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d '{"email":"ghost@forgebase.local","role":"admin"}')
echo "$ADD_GHOST" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$ADD_GHOST" | grep -q "HTTP 400"; then echo "ORG MEMBER ADD FAILED — nonexistent console user was not rejected with 400" | tee -a "$LOG"; exit 1; fi
MEMBERS=$(curl -s $BASE/api/v1/organizations/$ORG_ID/members -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$MEMBERS" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$MEMBERS" | jq 'length')" != "3" ]; then echo "ORG MEMBERS FAILED — expected 3 members (owner + admin + viewer)" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/projects/$REF/transfer -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"org_id\":\"$ORG_ID\"}'"
TRANSFER_NONOWNER=$(curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/projects/$REF/transfer -H "Authorization: Bearer $ORGMEMBER_TOKEN" -H 'Content-Type: application/json' -d '{"org_id":null}')
echo "$TRANSFER_NONOWNER" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$TRANSFER_NONOWNER" | grep -q "HTTP 404"; then echo "ORG TRANSFER FAILED — non-owner was able to transfer the project" | tee -a "$LOG"; exit 1; fi
ORG_PROJECTS=$(curl -s $BASE/api/v1/organizations/$ORG_ID/projects -H "Authorization: Bearer $ORGMEMBER_TOKEN")
echo "$ORG_PROJECTS" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$ORG_PROJECTS" | grep -q "$REF"; then echo "ORG VISIBILITY FAILED — member with the admin role cannot see the transferred project in the org" | tee -a "$LOG"; exit 1; fi
MEMBER_TABLES=$(curl -s -o /dev/null -w '%{http_code}' $BASE/api/v1/$REF/tables -H "Authorization: Bearer $ORGMEMBER_TOKEN")
echo "member with admin role GET tables HTTP $MEMBER_TABLES" | tee -a "$LOG"
if [ "$MEMBER_TABLES" != "200" ]; then echo "ORG VISIBILITY FAILED — member with admin role GET tables returned $MEMBER_TABLES" | tee -a "$LOG"; exit 1; fi

say "111. Team roles (6.11): viewer read OK / write 403, role change works, owner can delete, non-member 404"
VIEWER_GET=$(curl -s -o /dev/null -w '%{http_code}' $BASE/api/v1/$REF/tables -H "Authorization: Bearer $ORGVIEWER_TOKEN")
echo "viewer GET tables HTTP $VIEWER_GET" | tee -a "$LOG"
if [ "$VIEWER_GET" != "200" ]; then echo "VIEWER FAILED — viewer GET tables returned $VIEWER_GET" | tee -a "$LOG"; exit 1; fi
VIEWER_USAGE=$(curl -s -o /dev/null -w '%{http_code}' $BASE/api/v1/$REF/usage -H "Authorization: Bearer $ORGVIEWER_TOKEN")
echo "viewer GET usage HTTP $VIEWER_USAGE" | tee -a "$LOG"
if [ "$VIEWER_USAGE" != "200" ]; then echo "VIEWER FAILED — viewer GET usage returned $VIEWER_USAGE" | tee -a "$LOG"; exit 1; fi
VIEWER_WRITE=$(curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables -H "Authorization: Bearer $ORGVIEWER_TOKEN" -H 'Content-Type: application/json' -d '{"name":"viewer_probe","columns":[{"name":"x","type":"text"}]}')
echo "$VIEWER_WRITE" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$VIEWER_WRITE" | grep -q "HTTP 403"; then echo "VIEWER FAILED — viewer create-table was not rejected with 403" | tee -a "$LOG"; exit 1; fi
VIEWER_IP=$(curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/ip-allowlist -H "Authorization: Bearer $ORGVIEWER_TOKEN" -H 'Content-Type: application/json' -d '{"cidr":"10.0.0.0/8"}')
echo "$VIEWER_IP" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$VIEWER_IP" | grep -q "HTTP 403"; then echo "VIEWER FAILED — viewer ip-allowlist write was not rejected with 403" | tee -a "$LOG"; exit 1; fi
# Viewer through the SQL editor (projectRef rides in the body, not the
# URL): read-only SELECT works, any write is 403.
VIEWER_SQL_READ=$(curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/sql -H "Authorization: Bearer $ORGVIEWER_TOKEN" -H 'Content-Type: application/json' -d "{\"sql\":\"SELECT count(*) AS c FROM todos\",\"projectRef\":\"$REF\"}")
echo "$VIEWER_SQL_READ" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$VIEWER_SQL_READ" | grep -q "HTTP 200"; then echo "VIEWER FAILED — viewer read-only SQL was not 200" | tee -a "$LOG"; exit 1; fi
VIEWER_SQL_WRITE=$(curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/sql -H "Authorization: Bearer $ORGVIEWER_TOKEN" -H 'Content-Type: application/json' -d "{\"sql\":\"INSERT INTO todos (title, done) VALUES ('viewer-nope', false)\",\"allowWrite\":true,\"projectRef\":\"$REF\"}")
echo "$VIEWER_SQL_WRITE" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$VIEWER_SQL_WRITE" | grep -q "HTTP 403"; then echo "VIEWER FAILED — viewer write SQL was not rejected with 403" | tee -a "$LOG"; exit 1; fi
NONMEMBER_GET=$(curl -s -w '\nHTTP %{http_code}\n' $BASE/api/v1/$REF/tables -H "Authorization: Bearer $NONMEMBER_TOKEN")
echo "$NONMEMBER_GET" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$NONMEMBER_GET" | grep -q "HTTP 404"; then echo "NON-MEMBER FAILED — non-member GET tables was not 404" | tee -a "$LOG"; exit 1; fi
NONMEMBER_PROJ=$(curl -s -o /dev/null -w '%{http_code}' $BASE/projects/$REF -H "Authorization: Bearer $NONMEMBER_TOKEN")
echo "non-member GET /projects/:ref HTTP $NONMEMBER_PROJ" | tee -a "$LOG"
if [ "$NONMEMBER_PROJ" != "404" ]; then echo "NON-MEMBER FAILED — non-member GET /projects/:ref returned $NONMEMBER_PROJ" | tee -a "$LOG"; exit 1; fi
# Role change: owner promotes the viewer to admin -> write works; back to viewer -> 403 again.
run "curl -s -w '\nHTTP %{http_code}\n' -X PATCH $BASE/api/v1/organizations/$ORG_ID/members/$ORGVIEWER_ID -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"role\":\"admin\"}'"
PROMOTED_WRITE=$(curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables -H "Authorization: Bearer $ORGVIEWER_TOKEN" -H 'Content-Type: application/json' -d '{"name":"promoted_probe","columns":[{"name":"x","type":"text"}]}')
echo "$PROMOTED_WRITE" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$PROMOTED_WRITE" | grep -q "HTTP 201"; then echo "ROLE CHANGE FAILED — promoted admin could not create a table" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/tables/promoted_probe/schema -H \"Authorization: Bearer $ORGVIEWER_TOKEN\""
run "curl -s -w '\nHTTP %{http_code}\n' -X PATCH $BASE/api/v1/organizations/$ORG_ID/members/$ORGVIEWER_ID -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"role\":\"viewer\"}'"
VIEWER_WRITE2=$(curl -s -o /dev/null -w '%{http_code}' -X POST $BASE/api/v1/$REF/tables -H "Authorization: Bearer $ORGVIEWER_TOKEN" -H 'Content-Type: application/json' -d '{"name":"viewer_probe2","columns":[{"name":"x","type":"text"}]}')
echo "viewer after demotion POST create-table HTTP $VIEWER_WRITE2" | tee -a "$LOG"
if [ "$VIEWER_WRITE2" != "403" ]; then echo "ROLE CHANGE FAILED — demoted viewer could still write ($VIEWER_WRITE2)" | tee -a "$LOG"; exit 1; fi
# Member removal: owner removes the viewer -> the project is 404 for them.
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/organizations/$ORG_ID/members/$ORGVIEWER_ID -H \"Authorization: Bearer $CONSOLE_TOKEN\""
REMOVED_GET=$(curl -s -o /dev/null -w '%{http_code}' $BASE/api/v1/$REF/tables -H "Authorization: Bearer $ORGVIEWER_TOKEN")
echo "removed member GET tables HTTP $REMOVED_GET" | tee -a "$LOG"
if [ "$REMOVED_GET" != "404" ]; then echo "MEMBER REMOVE FAILED — removed member still sees the project ($REMOVED_GET)" | tee -a "$LOG"; exit 1; fi
# Owner delete: org member with the admin role (non-owner) cannot delete, the project owner can.
DEL_PROBE=$(curl -s -X POST $BASE/projects -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d '{"name":"Org Delete Probe"}')
DEL_REF=$(echo "$DEL_PROBE" | jq -r .ref)
run "curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/projects/$DEL_REF/transfer -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"org_id\":\"$ORG_ID\"}'"
DEL_BY_MEMBER=$(curl -s -o /dev/null -w '%{http_code}' -X DELETE $BASE/projects/$DEL_REF -H "Authorization: Bearer $ORGMEMBER_TOKEN")
echo "org member with admin role DELETE project HTTP $DEL_BY_MEMBER" | tee -a "$LOG"
if [ "$DEL_BY_MEMBER" != "404" ]; then echo "OWNER DELETE FAILED — org member with admin role (non-owner) delete returned $DEL_BY_MEMBER, expected 404" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/projects/$DEL_REF -H \"Authorization: Bearer $CONSOLE_TOKEN\""

say "112. IP allowlist (6.3): 127.0.0.1 passes, TEST-NET-3 range blocks local requests, clearing restores access"
LOCAL=http://127.0.0.1:3000
ALLOW1=$(curl -s -X POST $BASE/api/v1/$REF/ip-allowlist -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d '{"cidr":"127.0.0.1"}')
echo "$ALLOW1" | tee -a "$LOG"; echo | tee -a "$LOG"
ALLOW1_ID=$(echo "$ALLOW1" | jq -r .id)
if [ -z "$ALLOW1_ID" ] || [ "$ALLOW1_ID" = "null" ]; then echo "IP ALLOWLIST FAILED — could not add 127.0.0.1" | tee -a "$LOG"; exit 1; fi
BAD_CIDR=$(curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/ip-allowlist -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d '{"cidr":"not-an-ip"}')
echo "$BAD_CIDR" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$BAD_CIDR" | grep -q "HTTP 400"; then echo "IP ALLOWLIST FAILED — invalid CIDR was not rejected with 400" | tee -a "$LOG"; exit 1; fi
PASS127=$(curl -s -o /dev/null -w '%{http_code}' $LOCAL/api/v1/$REF/tables -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "allowlist 127.0.0.1, local GET tables HTTP $PASS127" | tee -a "$LOG"
if [ "$PASS127" != "200" ]; then echo "IP ALLOWLIST FAILED — listed IP 127.0.0.1 got $PASS127" | tee -a "$LOG"; exit 1; fi
ALLOW2=$(curl -s -X POST $BASE/api/v1/$REF/ip-allowlist -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d '{"cidr":"203.0.113.0/24"}')
ALLOW2_ID=$(echo "$ALLOW2" | jq -r .id)
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/ip-allowlist/$ALLOW1_ID -H \"Authorization: Bearer $CONSOLE_TOKEN\""
BLOCKED=$(curl -s -w '\nHTTP %{http_code}\n' $LOCAL/api/v1/$REF/tables -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$BLOCKED" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$BLOCKED" | grep -q "HTTP 403" || ! echo "$BLOCKED" | grep -q "IP allowlist"; then echo "IP ALLOWLIST FAILED — unlisted local IP was not blocked with a 403 allowlist message" | tee -a "$LOG"; exit 1; fi
PASS_XFF=$(curl -s -o /dev/null -w '%{http_code}' $LOCAL/api/v1/$REF/tables -H "Authorization: Bearer $CONSOLE_TOKEN" -H "X-Forwarded-For: 203.0.113.5")
echo "allowlist 203.0.113.0/24, X-Forwarded-For 203.0.113.5 GET tables HTTP $PASS_XFF" | tee -a "$LOG"
if [ "$PASS_XFF" != "200" ]; then echo "IP ALLOWLIST FAILED — CIDR member 203.0.113.5 got $PASS_XFF" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/$REF/ip-allowlist/$ALLOW2_ID -H \"Authorization: Bearer $CONSOLE_TOKEN\""
CLEARED=$(curl -s -o /dev/null -w '%{http_code}' $LOCAL/api/v1/$REF/tables -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "allowlist cleared, local GET tables HTTP $CLEARED" | tee -a "$LOG"
if [ "$CLEARED" != "200" ]; then echo "IP ALLOWLIST FAILED — cleared allowlist still blocks ($CLEARED)" | tee -a "$LOG"; exit 1; fi

say "113. Custom domain (6.2): a DOMAIN-configured instance answers on that host with the domain in /health"
# /etc/hosts is read-only on this VM, so the Host: header is the
# documented fallback for a local check (real DNS is the buyer's job).
if ! grep -q "forgebase.test" /etc/hosts 2>/dev/null; then
  echo "127.0.0.1 forgebase.test" | sudo tee -a /etc/hosts >/dev/null 2>&1 || true
fi
if grep -q "forgebase.test" /etc/hosts 2>/dev/null; then DOMAIN_URL=http://forgebase.test:3001; DOMAIN_HOST_OPT=""; else DOMAIN_URL=http://127.0.0.1:3001; DOMAIN_HOST_OPT='-H "Host: forgebase.test"'; fi
DOMAIN=forgebase.test PORT=3001 RATE_LIMIT_GLOBAL=10000 nohup node dist/index.js > /tmp/forgebase-e2e-domain.log 2>&1 &
DOMAIN_PID=$!
DOMAIN_UP=0
for _ in $(seq 1 15); do
  sleep 1
  if curl -s -m 2 $DOMAIN_URL/health >/dev/null 2>&1; then DOMAIN_UP=1; break; fi
done
if [ "$DOMAIN_UP" != "1" ]; then echo "DOMAIN FAILED — second instance did not come up on :3001" | tee -a "$LOG"; kill $DOMAIN_PID 2>/dev/null; fuser -k 3001/tcp 2>/dev/null; true; exit 1; fi
if [ -n "$DOMAIN_HOST_OPT" ]; then DOMAIN_HEALTH=$(curl -s -H "Host: forgebase.test" $DOMAIN_URL/health); else DOMAIN_HEALTH=$(curl -s $DOMAIN_URL/health); fi
echo "domain instance /health: $DOMAIN_HEALTH" | tee -a "$LOG"
if [ "$(echo "$DOMAIN_HEALTH" | jq -r .domain)" != "forgebase.test" ]; then echo "DOMAIN FAILED — /health did not reflect the configured domain" | tee -a "$LOG"; kill $DOMAIN_PID 2>/dev/null; fuser -k 3001/tcp 2>/dev/null; true; exit 1; fi
kill $DOMAIN_PID 2>/dev/null; sleep 1; fuser -k 3001/tcp 2>/dev/null; true
echo "domain instance stopped" | tee -a "$LOG"

say "114. SSL enforcement (6.4): FORCE_HTTPS instance redirects plain HTTP to https + HSTS; default instance does not"
FORCE_HTTPS=true PORT=3002 RATE_LIMIT_GLOBAL=10000 nohup node dist/index.js > /tmp/forgebase-e2e-https.log 2>&1 &
HTTPS_PID=$!
HTTPS_UP=0
for _ in $(seq 1 15); do
  sleep 1
  CODE=$(curl -s -m 2 -o /dev/null -w '%{http_code}' http://127.0.0.1:3002/health || true)
  if [ "$CODE" = "301" ]; then HTTPS_UP=1; break; fi
done
if [ "$HTTPS_UP" != "1" ]; then echo "FORCE_HTTPS FAILED — second instance did not come up on :3002" | tee -a "$LOG"; kill $HTTPS_PID 2>/dev/null; fuser -k 3002/tcp 2>/dev/null; true; exit 1; fi
HTTPS_HEADERS=$(curl -s -i http://127.0.0.1:3002/health)
echo "$HTTPS_HEADERS" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$HTTPS_HEADERS" | grep -qi "^HTTP/1.1 301" || ! echo "$HTTPS_HEADERS" | grep -qi "^location: https://127.0.0.1:3002/health" || ! echo "$HTTPS_HEADERS" | grep -qi "^strict-transport-security: max-age=31536000; includeSubDomains"; then echo "FORCE_HTTPS FAILED — no 301 to https with HSTS header" | tee -a "$LOG"; kill $HTTPS_PID 2>/dev/null; fuser -k 3002/tcp 2>/dev/null; true; exit 1; fi
HTTPS_PROXIED=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3002/health -H "X-Forwarded-Proto: https")
echo "FORCE_HTTPS instance with X-Forwarded-Proto: https HTTP $HTTPS_PROXIED" | tee -a "$LOG"
if [ "$HTTPS_PROXIED" != "200" ]; then echo "FORCE_HTTPS FAILED — proxied https request was redirected ($HTTPS_PROXIED)" | tee -a "$LOG"; kill $HTTPS_PID 2>/dev/null; fuser -k 3002/tcp 2>/dev/null; true; exit 1; fi
kill $HTTPS_PID 2>/dev/null; sleep 1; fuser -k 3002/tcp 2>/dev/null; true
DEFAULT_HEADERS=$(curl -s -i http://127.0.0.1:3000/health)
echo "$DEFAULT_HEADERS" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$DEFAULT_HEADERS" | grep -qi "^HTTP/1.1 200"; then echo "FORCE_HTTPS FAILED — default instance /health is not 200" | tee -a "$LOG"; exit 1; fi
if echo "$DEFAULT_HEADERS" | grep -qi "^strict-transport-security:"; then echo "FORCE_HTTPS FAILED — default instance sends HSTS without FORCE_HTTPS" | tee -a "$LOG"; exit 1; fi

say "115. MCP server (6.9): initialize + tools/list + tools/call return real data"
MCP_INIT=$(curl -s -X POST $BASE/mcp -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"e2e","version":"0"}}}')
echo "$MCP_INIT" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$MCP_INIT" | jq -r .result.protocolVersion)" != "2024-11-05" ] || [ "$(echo "$MCP_INIT" | jq -r .result.serverInfo.name)" != "forgebase" ] || ! echo "$MCP_INIT" | jq -e '.result.capabilities.tools' > /dev/null; then echo "MCP INITIALIZE FAILED — no protocol version / capabilities / serverInfo" | tee -a "$LOG"; exit 1; fi
MCP_TOOLS=$(curl -s -X POST $BASE/mcp -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}')
echo "$MCP_TOOLS" | jq -r '.result.tools[].name' | tee -a "$LOG"; echo | tee -a "$LOG"
for TOOL in list_projects create_project list_tables run_sql invoke_function list_users; do
  if ! echo "$MCP_TOOLS" | jq -e ".result.tools[] | select(.name==\"$TOOL\")" > /dev/null; then echo "MCP TOOLS/LIST FAILED — tool $TOOL missing" | tee -a "$LOG"; exit 1; fi
done
MCP_PROJECTS=$(curl -s -X POST $BASE/mcp -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_projects","arguments":{}}}')
echo "$MCP_PROJECTS" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$MCP_PROJECTS" | jq -r '.result.content[0].text' | jq -e ".[] | select(.ref==\"$REF\")" > /dev/null; then echo "MCP LIST_PROJECTS FAILED — real project list does not contain $REF" | tee -a "$LOG"; exit 1; fi
MCP_TABLES=$(curl -s -X POST $BASE/mcp -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d "{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"tools/call\",\"params\":{\"name\":\"list_tables\",\"arguments\":{\"projectRef\":\"$REF\"}}}")
echo "$MCP_TABLES" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$MCP_TABLES" | jq -r '.result.content[0].text' | jq -e '.[] | select(.name=="todos")' > /dev/null; then echo "MCP LIST_TABLES FAILED — real tables do not contain todos" | tee -a "$LOG"; exit 1; fi
MCP_SQL=$(curl -s -X POST $BASE/mcp -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d "{\"jsonrpc\":\"2.0\",\"id\":5,\"method\":\"tools/call\",\"params\":{\"name\":\"run_sql\",\"arguments\":{\"projectRef\":\"$REF\",\"sql\":\"SELECT count(*) AS c FROM todos\"}}}")
echo "$MCP_SQL" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$MCP_SQL" | jq -r '.result.content[0].text | fromjson | .rows[0].c | tonumber >= 1')" != "true" ]; then echo "MCP RUN_SQL FAILED — count(*) from todos did not return >= 1" | tee -a "$LOG"; exit 1; fi
MCP_FN=$(curl -s -X POST $BASE/mcp -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d "{\"jsonrpc\":\"2.0\",\"id\":6,\"method\":\"tools/call\",\"params\":{\"name\":\"invoke_function\",\"arguments\":{\"projectRef\":\"$REF\",\"slug\":\"hello\",\"input\":{\"name\":\"mcp-e2e\"}}}}")
echo "$MCP_FN" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$MCP_FN" | jq -r '.result.content[0].text | fromjson | .hello')" != "world" ]; then echo "MCP INVOKE_FUNCTION FAILED — hello function did not return {hello: world}" | tee -a "$LOG"; exit 1; fi
MCP_NOAUTH=$(curl -s -o /dev/null -w '%{http_code}' -X POST $BASE/mcp -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":7,"method":"tools/list"}')
echo "MCP without auth HTTP $MCP_NOAUTH" | tee -a "$LOG"
if [ "$MCP_NOAUTH" != "401" ]; then echo "MCP AUTH FAILED — unauthenticated tools/list returned $MCP_NOAUTH" | tee -a "$LOG"; exit 1; fi
MCP_UNKNOWN=$(curl -s -X POST $BASE/mcp -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":8,"method":"resources/list"}')
echo "$MCP_UNKNOWN" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$MCP_UNKNOWN" | jq -r .error.code)" != "-32601" ]; then echo "MCP FAILED — unknown method did not return JSON-RPC -32601" | tee -a "$LOG"; exit 1; fi

say "116. Table Editor spreadsheet (8.2): server-side filter + search + sort + inline PATCH round-trip"
run "curl -s -w '\\nHTTP %{http_code}\\n' -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"sheet\",\"columns\":[{\"name\":\"name\",\"type\":\"text\",\"nullable\":false},{\"name\":\"score\",\"type\":\"integer\",\"nullable\":true}]}'"
curl -s -X POST $BASE/api/v1/$REF/tables/sheet -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"name":"Alpha","score":1}' > /dev/null
SHEET_BETA=$(curl -s -X POST $BASE/api/v1/$REF/tables/sheet -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"name":"Beta","score":2}')
SHEET_BETA_ID=$(jget "$SHEET_BETA" .id)
curl -s -X POST $BASE/api/v1/$REF/tables/sheet -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"name":"Gamma","score":3}' > /dev/null
FILTERED=$(curl -s "$BASE/api/v1/$REF/tables/sheet?name=eq.Beta" -H "apikey: $APIKEY")
echo "$FILTERED" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$FILTERED" | jq -r .count)" != "1" ] || [ "$(echo "$FILTERED" | jq -r '.data[0].name')" != "Beta" ]; then echo "SPREADSHEET FAILED — name=eq.Beta did not return exactly the Beta row" | tee -a "$LOG"; exit 1; fi
SEARCHED=$(curl -s "$BASE/api/v1/$REF/tables/sheet?search=alp" -H "apikey: $APIKEY")
echo "$SEARCHED" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$SEARCHED" | jq -r .count)" != "1" ] || [ "$(echo "$SEARCHED" | jq -r '.data[0].name')" != "Alpha" ]; then echo "SPREADSHEET FAILED — search=alp did not return exactly the Alpha row" | tee -a "$LOG"; exit 1; fi
SORTED=$(curl -s "$BASE/api/v1/$REF/tables/sheet?order=name.desc" -H "apikey: $APIKEY")
echo "$SORTED" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$SORTED" | jq -r '.data[0].name')" != "Gamma" ] || [ "$(echo "$SORTED" | jq -r '.data[2].name')" != "Alpha" ]; then echo "SPREADSHEET FAILED — order=name.desc did not reverse the rows" | tee -a "$LOG"; exit 1; fi
PATCHED=$(curl -s -X PATCH "$BASE/api/v1/$REF/tables/sheet?id=eq.$SHEET_BETA_ID" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"score":22}')
echo "$PATCHED" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$PATCHED" | jq -r '.[0].score')" != "22" ]; then echo "SPREADSHEET FAILED — PATCH did not update the cell" | tee -a "$LOG"; exit 1; fi
AFTER_PATCH=$(curl -s "$BASE/api/v1/$REF/tables/sheet?id=eq.$SHEET_BETA_ID" -H "apikey: $APIKEY")
if [ "$(echo "$AFTER_PATCH" | jq -r '.data[0].score')" != "22" ]; then echo "SPREADSHEET FAILED — GET after PATCH does not show the new value" | tee -a "$LOG"; exit 1; fi

say "117. API Docs try-it-out code path (8.4): the exact requests the try-it UI sends"
TRY_ROWS=$(curl -s -w '\nHTTP %{http_code}\n' "$BASE/api/v1/$REF/tables/sheet?limit=20" -H "apikey: $APIKEY")
echo "$TRY_ROWS" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$TRY_ROWS" | grep -q "HTTP 200" || ! echo "$TRY_ROWS" | grep -q "Beta"; then echo "TRY-IT FAILED — list-rows request (api key) did not return 200 with the rows" | tee -a "$LOG"; exit 1; fi
TRY_TABLES=$(curl -s -w '\nHTTP %{http_code}\n' "$BASE/api/v1/$REF/tables" -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$TRY_TABLES" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$TRY_TABLES" | grep -q "HTTP 200" || ! echo "$TRY_TABLES" | grep -q "sheet"; then echo "TRY-IT FAILED — list-tables request (console JWT) did not return 200 with the tables" | tee -a "$LOG"; exit 1; fi
TRY_INSERT=$(curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REF/tables/sheet -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"name":"TryIt","score":9}')
echo "$TRY_INSERT" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$TRY_INSERT" | grep -q "HTTP 201" || ! echo "$TRY_INSERT" | grep -q "TryIt"; then echo "TRY-IT FAILED — insert-row request did not return 201 with the row" | tee -a "$LOG"; exit 1; fi

say "118. Logs viewer (8.5): real function logs + audit entries, filters work"
run "curl -s -w '\\nHTTP %{http_code}\\n' -X POST $BASE/functions/v1/$REF -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"slug\":\"logs_fn\",\"code\":\"console.log(\\\"e2e-logs-marker\\\"); return {logged: true};\"}'"
curl -s -X POST $BASE/functions/v1/$REF/logs_fn -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{}' > /dev/null
LOGS_FN=$(curl -s "$BASE/api/v1/$REF/logs?type=function&function=logs_fn" -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$LOGS_FN" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$LOGS_FN" | grep -q "e2e-logs-marker"; then echo "LOGS FAILED — function marker not in the logs endpoint" | tee -a "$LOG"; exit 1; fi
LOGS_ERR=$(curl -s "$BASE/api/v1/$REF/logs?type=function&function=logs_fn&level=error" -H "Authorization: Bearer $CONSOLE_TOKEN")
if echo "$LOGS_ERR" | grep -q "e2e-logs-marker"; then echo "LOGS FAILED — level=error filter did not exclude the info line" | tee -a "$LOG"; exit 1; fi
LOGS_OTHER=$(curl -s "$BASE/api/v1/$REF/logs?type=function&function=no_such_fn" -H "Authorization: Bearer $CONSOLE_TOKEN")
if [ "$(echo "$LOGS_OTHER" | jq -r .count)" != "0" ]; then echo "LOGS FAILED — filter for an unknown function did not return empty" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\\nHTTP %{http_code}\\n' -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"audit_probe\",\"columns\":[{\"name\":\"x\",\"type\":\"text\",\"nullable\":true}]}'"
LOGS_AUDIT=$(curl -s "$BASE/api/v1/$REF/logs?type=audit&action=table.create" -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$LOGS_AUDIT" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$LOGS_AUDIT" | grep -q "audit_probe"; then echo "LOGS FAILED — audit entry for the table.create action not in the logs endpoint" | tee -a "$LOG"; exit 1; fi
LOGS_AUDIT_NO=$(curl -s "$BASE/api/v1/$REF/logs?type=audit&action=table.drop" -H "Authorization: Bearer $CONSOLE_TOKEN")
if echo "$LOGS_AUDIT_NO" | grep -q "audit_probe"; then echo "LOGS FAILED — action=table.drop filter did not exclude the create entry" | tee -a "$LOG"; exit 1; fi
LOGS_NOAUTH=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/$REF/logs?type=function")
if [ "$LOGS_NOAUTH" != "401" ]; then echo "LOGS FAILED — unauthenticated logs request returned $LOGS_NOAUTH, expected 401" | tee -a "$LOG"; exit 1; fi

say "119. Per-project settings enforcement (8.7): allow_signup off/on, password length, max upload size, default bucket visibility"
SETTINGS_DEFAULTS=$(curl -s $BASE/api/v1/$REF/settings -H "Authorization: Bearer $CONSOLE_TOKEN")
echo "$SETTINGS_DEFAULTS" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$SETTINGS_DEFAULTS" | jq -r .allow_signup)" != "true" ] || [ "$(echo "$SETTINGS_DEFAULTS" | jq -r .password_min_length)" != "8" ]; then echo "SETTINGS FAILED — defaults are not allow_signup=true / password_min_length=8" | tee -a "$LOG"; exit 1; fi
run "curl -s -X PUT $BASE/api/v1/$REF/settings -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"allow_signup\":false}'"
SIGNUP_OFF=$(curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/auth/$REF/signup -H 'Content-Type: application/json' -d '{"email":"settings-off@example.com","password":"password123"}')
echo "$SIGNUP_OFF" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$SIGNUP_OFF" | grep -q "HTTP 403" || ! echo "$SIGNUP_OFF" | grep -q "signups are disabled"; then echo "SETTINGS FAILED — signup with allow_signup=false did not return 403" | tee -a "$LOG"; exit 1; fi
run "curl -s -X PUT $BASE/api/v1/$REF/settings -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"allow_signup\":true,\"password_min_length\":12}'"
SIGNUP_SHORT=$(curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/auth/$REF/signup -H 'Content-Type: application/json' -d '{"email":"settings-short@example.com","password":"short123"}')
echo "$SIGNUP_SHORT" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$SIGNUP_SHORT" | grep -q "HTTP 400" || ! echo "$SIGNUP_SHORT" | grep -q "at least 12 characters"; then echo "SETTINGS FAILED — 8-char password with min length 12 did not return 400" | tee -a "$LOG"; exit 1; fi
SIGNUP_ON=$(curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/auth/$REF/signup -H 'Content-Type: application/json' -d '{"email":"settings-on@example.com","password":"longpassword123"}')
echo "$SIGNUP_ON" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$SIGNUP_ON" | grep -q "HTTP 201"; then echo "SETTINGS FAILED — signup with allow_signup=true did not return 201" | tee -a "$LOG"; exit 1; fi
run "curl -s -X PUT $BASE/api/v1/$REF/settings -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"password_min_length\":8,\"max_upload_bytes\":10}'"
run "curl -s -X POST $BASE/storage/v1/$REF/buckets -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"e2e_settings\",\"public\":true}'"
head -c 100 /dev/zero > /tmp/e2e-big.bin
UPLOAD_BIG=$(curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/storage/v1/$REF/buckets/e2e_settings/upload -H "apikey: $APIKEY" -F "file=@/tmp/e2e-big.bin;filename=big.bin")
echo "$UPLOAD_BIG" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$UPLOAD_BIG" | grep -q "HTTP 400" || ! echo "$UPLOAD_BIG" | grep -q "max upload size"; then echo "SETTINGS FAILED — 100-byte upload with max 10 bytes did not return 400" | tee -a "$LOG"; exit 1; fi
run "curl -s -X PUT $BASE/api/v1/$REF/settings -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"max_upload_bytes\":null,\"default_bucket_public\":true}'"
UPLOAD_OK=$(curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/storage/v1/$REF/buckets/e2e_settings/upload -H "apikey: $APIKEY" -F "file=@/tmp/e2e-big.bin;filename=big.bin")
echo "$UPLOAD_OK" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$UPLOAD_OK" | grep -q "HTTP 201"; then echo "SETTINGS FAILED — upload after restoring no limit did not return 201" | tee -a "$LOG"; exit 1; fi
PUB_BUCKET=$(curl -s -X POST $BASE/storage/v1/$REF/buckets -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d '{"name":"e2e_pub"}')
echo "$PUB_BUCKET" | tee -a "$LOG"; echo | tee -a "$LOG"
if [ "$(echo "$PUB_BUCKET" | jq -r .public)" != "true" ]; then echo "SETTINGS FAILED — bucket created without a public flag was not public with default_bucket_public=true" | tee -a "$LOG"; exit 1; fi
run "curl -s -X PUT $BASE/api/v1/$REF/settings -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"default_bucket_public\":false}'"
PRIV_BUCKET=$(curl -s -X POST $BASE/storage/v1/$REF/buckets -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d '{"name":"e2e_priv"}')
if [ "$(echo "$PRIV_BUCKET" | jq -r .public)" != "false" ]; then echo "SETTINGS FAILED — bucket created without a public flag was not private after restoring default_bucket_public=false" | tee -a "$LOG"; exit 1; fi

say "120. Python client (7.2): test-client.py ALL PASS against the live backend"
python3 ../clients/forgebase-py/test-client.py --base "$BASE" --console-token "$CONSOLE_TOKEN" 2>&1 | tee -a "$LOG"
if [ "${PIPESTATUS[0]}" != "0" ]; then echo "PYTHON CLIENT FAILED — test-client.py did not exit 0" | tee -a "$LOG"; exit 1; fi

say "121. Public signup + no global role: every account is a plain console user, isolated per project"
# 121a. /auth/signup with a short password must fail 400 (min 12)
SHORT_SIGNUP=$(curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/auth/signup -H 'Content-Type: application/json' -d '{"email":"short-signup@forgebase.local","password":"short"}')
echo "$SHORT_SIGNUP" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$SHORT_SIGNUP" | grep -q "HTTP 400" || ! echo "$SHORT_SIGNUP" | grep -q "at least 12 characters"; then echo "SIGNUP FAILED — short password on /auth/signup did not return 400" | tee -a "$LOG"; exit 1; fi
# 121b. public signup creates a plain console user — the response carries no role at all
USERB_EMAIL="userb-$(date +%s)@forgebase.local"
SIGNUP_B=$(curl -s -X POST $BASE/auth/signup -H 'Content-Type: application/json' -d "{\"email\":\"$USERB_EMAIL\",\"password\":\"UserBPass1234\"}")
echo "$SIGNUP_B" | tee -a "$LOG"; echo | tee -a "$LOG"
USERB_TOKEN=$(jget "$SIGNUP_B" .token)
if [ -z "$USERB_TOKEN" ] || [ "$USERB_TOKEN" = "null" ]; then echo "SIGNUP FAILED — /auth/signup did not return a token" | tee -a "$LOG"; exit 1; fi
if [ "$(echo "$SIGNUP_B" | jq -r '.user.role')" != "null" ]; then echo "SIGNUP FAILED — signup response still carries a role: $SIGNUP_B" | tee -a "$LOG"; exit 1; fi
# 121c. the old privileged-signup alias is gone entirely (404, not a user)
ALIAS_CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST $BASE/auth/admin/signup -H 'Content-Type: application/json' -d '{"email":"ghost@forgebase.local","password":"GhostPass123"}')
if [ "$ALIAS_CODE" != "404" ]; then echo "ALIAS FAILED — POST /auth/admin/signup returned $ALIAS_CODE, expected 404" | tee -a "$LOG"; exit 1; fi
ALIAS_LOGIN_CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST $BASE/auth/admin/login -H 'Content-Type: application/json' -d '{"email":"ghost@forgebase.local","password":"GhostPass123"}')
if [ "$ALIAS_LOGIN_CODE" != "404" ]; then echo "ALIAS FAILED — POST /auth/admin/login returned $ALIAS_LOGIN_CODE, expected 404" | tee -a "$LOG"; exit 1; fi
# 121d. B creates their own project and uses it end to end
PROJB=$(curl -s -X POST $BASE/projects -H "Authorization: Bearer $USERB_TOKEN" -H 'Content-Type: application/json' -d "{\"name\":\"User B Project $(date +%s)\"}")
echo "$PROJB" | tee -a "$LOG"; echo | tee -a "$LOG"
REFB=$(jget "$PROJB" .ref)
if [ -z "$REFB" ] || [ "$REFB" = "null" ]; then echo "SIGNUP FAILED — user B could not create a project" | tee -a "$LOG"; exit 1; fi
run "curl -s -w '\\nHTTP %{http_code}\\n' -X POST $BASE/api/v1/$REFB/tables -H \"Authorization: Bearer $USERB_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"notes\",\"columns\":[{\"name\":\"body\",\"type\":\"text\"}]}'"
INSERT_B=$(curl -s -w '\nHTTP %{http_code}\n' -X POST $BASE/api/v1/$REFB/tables/notes -H "Authorization: Bearer $USERB_TOKEN" -H 'Content-Type: application/json' -d '{"body":"hello from B"}')
echo "$INSERT_B" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$INSERT_B" | grep -q "HTTP 201"; then echo "SIGNUP FAILED — user B could not insert a row in their own project" | tee -a "$LOG"; exit 1; fi
# 121e. isolation is symmetric now — no global owner sees everything.
# A (the first account) cannot see or touch B's project, and vice versa.
for OTHER in "$CONSOLE_TOKEN" "$USERB_TOKEN"; do
  if [ "$OTHER" = "$CONSOLE_TOKEN" ]; then TGT="$REFB"; TGTNAME="B"; else TGT="$REF"; TGTNAME="A"; fi
  GET_OTHER=$(curl -s -o /dev/null -w '%{http_code}' $BASE/projects/$TGT -H "Authorization: Bearer $OTHER")
  if [ "$GET_OTHER" != "404" ]; then echo "ISOLATION FAILED — a user read $TGTNAME's project (HTTP $GET_OTHER, expected 404)" | tee -a "$LOG"; exit 1; fi
  LIST_OTHER=$(curl -s $BASE/projects -H "Authorization: Bearer $OTHER")
  if echo "$LIST_OTHER" | grep -q "$TGT"; then echo "ISOLATION FAILED — $TGTNAME's project appears in another user's project list" | tee -a "$LOG"; exit 1; fi
  TABLE_OTHER=$(curl -s -o /dev/null -w '%{http_code}' -X POST $BASE/api/v1/$TGT/tables -H "Authorization: Bearer $OTHER" -H 'Content-Type: application/json' -d '{"name":"intrude","columns":[]}')
  if [ "$TABLE_OTHER" != "404" ]; then echo "ISOLATION FAILED — a user created a table in $TGTNAME's project (HTTP $TABLE_OTHER, expected 404)" | tee -a "$LOG"; exit 1; fi
  SECRET_OTHER=$(curl -s -o /dev/null -w '%{http_code}' $BASE/api/v1/$TGT/secrets -H "Authorization: Bearer $OTHER")
  if [ "$SECRET_OTHER" != "404" ]; then echo "ISOLATION FAILED — a user listed $TGTNAME's secrets (HTTP $SECRET_OTHER, expected 404)" | tee -a "$LOG"; exit 1; fi
  SQL_OTHER=$(curl -s -o /dev/null -w '%{http_code}' -X POST $BASE/api/v1/sql -H "Authorization: Bearer $OTHER" -H 'Content-Type: application/json' -d "{\"sql\":\"SELECT 1\",\"projectRef\":\"$TGT\"}")
  if [ "$SQL_OTHER" != "404" ]; then echo "ISOLATION FAILED — a user ran SQL against $TGTNAME's project (HTTP $SQL_OTHER, expected 404)" | tee -a "$LOG"; exit 1; fi
  DEL_OTHER=$(curl -s -o /dev/null -w '%{http_code}' -X DELETE $BASE/projects/$TGT -H "Authorization: Bearer $OTHER")
  if [ "$DEL_OTHER" != "404" ]; then echo "ISOLATION FAILED — a user deleted $TGTNAME's project (HTTP $DEL_OTHER, expected 404)" | tee -a "$LOG"; exit 1; fi
done
# 121f. the console_users table has no role column at all (DB-level proof).
if command -v psql >/dev/null && [ -f .env ]; then
  DB_URL=$(grep -E '^DATABASE_URL=' .env | cut -d= -f2-)
  ROLE_COLS=$(psql "$DB_URL" -t -A -c "SELECT count(*) FROM information_schema.columns WHERE table_schema='forge' AND table_name='console_users' AND column_name='role'")
  OLD_TABLE=$(psql "$DB_URL" -t -A -c "SELECT count(*) FROM information_schema.tables WHERE table_schema='forge' AND table_name='admins'")
  echo "console_users.role columns: $ROLE_COLS, forge.admins tables: $OLD_TABLE" | tee -a "$LOG"
  if [ "$ROLE_COLS" != "0" ] || [ "$OLD_TABLE" != "0" ]; then echo "ROLE FAILED — role column or old admins table still exists" | tee -a "$LOG"; exit 1; fi
else
  echo "role-column check skipped (no psql/.env)" | tee -a "$LOG"
fi
# cleanup B's project (as B)
run "curl -s -w '\\nHTTP %{http_code}\\n' -X DELETE $BASE/projects/$REFB -H \"Authorization: Bearer $USERB_TOKEN\""
echo "STEP 121 OK: public signup, no role, no privileged alias, symmetric isolation" | tee -a "$LOG"

say "122. jsonb regression fixes: JSON-encoded string + array round-trip, plain string still 400"
run "curl -s -w '\\nHTTP %{http_code}\\n' -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"jtest\",\"columns\":[{\"name\":\"label\",\"type\":\"text\"},{\"name\":\"data\",\"type\":\"jsonb\"}]}'"
JSTR=$(curl -s -w '\n%{http_code}' -X POST $BASE/api/v1/$REF/tables/jtest -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"label":"s","data":"\"TEST string\""}')
echo "$JSTR" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$JSTR" | grep -q "201"; then echo "JSONB STRING FAILED — JSON-encoded string insert did not return 201" | tee -a "$LOG"; exit 1; fi
JSTR_GET=$(curl -s "$BASE/api/v1/$REF/tables/jtest?label=eq.s" -H "apikey: $APIKEY")
if [ "$(echo "$JSTR_GET" | jq -r '.data[0].data')" != "TEST string" ]; then echo "JSONB STRING FAILED — round-trip value wrong: $JSTR_GET" | tee -a "$LOG"; exit 1; fi
JARR=$(curl -s -w '\n%{http_code}' -X POST $BASE/api/v1/$REF/tables/jtest -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"label":"a","data":["x","y",3]}')
echo "$JARR" | tee -a "$LOG"; echo | tee -a "$LOG"
if ! echo "$JARR" | grep -q "201"; then echo "JSONB ARRAY FAILED — JS array insert did not return 201" | tee -a "$LOG"; exit 1; fi
JARR_GET=$(curl -s "$BASE/api/v1/$REF/tables/jtest?label=eq.a" -H "apikey: $APIKEY")
if [ "$(echo "$JARR_GET" | jq -c '.data[0].data')" != '["x","y",3]' ]; then echo "JSONB ARRAY FAILED — round-trip value wrong: $JARR_GET" | tee -a "$LOG"; exit 1; fi
JOBJ=$(curl -s -w '\n%{http_code}' -X POST $BASE/api/v1/$REF/tables/jtest -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"label":"o","data":{"k":1}}')
if ! echo "$JOBJ" | grep -q "201"; then echo "JSONB OBJECT FAILED — object insert did not return 201" | tee -a "$LOG"; exit 1; fi
JPLAIN=$(curl -s -o /dev/null -w '%{http_code}' -X POST $BASE/api/v1/$REF/tables/jtest -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"label":"p","data":"TEST plain"}')
if [ "$JPLAIN" != "400" ]; then echo "JSONB PLAIN FAILED — plain string insert returned $JPLAIN, expected 400" | tee -a "$LOG"; exit 1; fi
echo "STEP 122 OK: jsonb string/array/object round-trip, plain string 400" | tee -a "$LOG"

say "123. Invalid filter values must be 400, never 500"
for F in "id=eq.not-a-uuid" "id=eq." "done=eq.maybe"; do
  CODE=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/$REF/tables/todos?$F" -H "apikey: $APIKEY")
  if [ "$CODE" != "400" ]; then echo "FILTER FAILED — $F returned $CODE, expected 400" | tee -a "$LOG"; exit 1; fi
done
GOODF=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/$REF/tables/todos?id=eq.$TODO1_ID" -H "apikey: $APIKEY")
if [ "$GOODF" != "200" ]; then echo "FILTER FAILED — valid uuid filter returned $GOODF, expected 200" | tee -a "$LOG"; exit 1; fi
echo "STEP 123 OK: bad uuid/empty/boolean filters 400, valid uuid filter 200" | tee -a "$LOG"

say "124. Refresh token rotation: new refresh token returned, old one dead, chain works"
FRESH_LOGIN=$(curl -s -X POST $BASE/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"$E2E_EMAIL\",\"password\":\"E2ePass12345\"}")
RT1=$(echo "$FRESH_LOGIN" | jq -r '.refreshToken')
if [ -z "$RT1" ] || [ "$RT1" = "null" ]; then echo "REFRESH FAILED — fresh login returned no refresh token" | tee -a "$LOG"; exit 1; fi
R1=$(curl -s -X POST $BASE/auth/refresh -H 'Content-Type: application/json' -d "{\"refreshToken\":\"$RT1\"}")
RT2=$(echo "$R1" | jq -r '.refreshToken')
TOK2=$(echo "$R1" | jq -r '.token')
if [ -z "$RT2" ] || [ "$RT2" = "null" ]; then echo "REFRESH FAILED — /auth/refresh did not return a new refreshToken: $R1" | tee -a "$LOG"; exit 1; fi
if [ "$RT2" = "$RT1" ]; then echo "REFRESH FAILED — refresh token was not rotated" | tee -a "$LOG"; exit 1; fi
R2=$(curl -s -w '\n%{http_code}' -X POST $BASE/auth/refresh -H 'Content-Type: application/json' -d "{\"refreshToken\":\"$RT2\"}")
if ! echo "$R2" | grep -q "200"; then echo "REFRESH FAILED — second refresh with rotated token failed: $R2" | tee -a "$LOG"; exit 1; fi
OLD_CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST $BASE/auth/refresh -H 'Content-Type: application/json' -d "{\"refreshToken\":\"$RT1\"}")
if [ "$OLD_CODE" != "401" ]; then echo "REFRESH FAILED — old refresh token returned $OLD_CODE, expected 401" | tee -a "$LOG"; exit 1; fi
TOK2_CODE=$(curl -s -o /dev/null -w '%{http_code}' $BASE/projects -H "Authorization: Bearer $TOK2")
if [ "$TOK2_CODE" != "200" ]; then echo "REFRESH FAILED — token from refresh returned $TOK2_CODE on /projects" | tee -a "$LOG"; exit 1; fi
echo "STEP 124 OK: refresh rotates, chain works, old token 401" | tee -a "$LOG"

say "125. Pagination past 1000 rows: 1050 rows via batch, offset pages return the tail"
run "curl -s -w '\\nHTTP %{http_code}\\n' -X POST $BASE/api/v1/$REF/tables -H \"Authorization: Bearer $CONSOLE_TOKEN\" -H 'Content-Type: application/json' -d '{\"name\":\"big\",\"columns\":[{\"name\":\"label\",\"type\":\"text\"}]}'"
node -e "
const BASE = 'http://localhost:3000';
const REF = '$REF';
const KEY = '$APIKEY';
(async () => {
  for (let b = 0; b < 21; b++) {
    const ops = [];
    for (let i = 0; i < 50; i++) ops.push({ method: 'insert', table: 'big', row: { label: 'row-' + (b * 50 + i) } });
    const r = await fetch(BASE + '/api/v1/' + REF + '/batch', { method: 'POST', headers: { apikey: KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: ops }) });
    if (!r.ok) { console.error('batch failed', b, r.status, await r.text()); process.exit(1); }
  }
  console.log('inserted 1050 rows');
})();" | tee -a "$LOG"
BIG_COUNT=$(curl -s "$BASE/api/v1/$REF/tables/big?limit=0&offset=0" -H "apikey: $APIKEY" | jq -r '.count')
if [ "$BIG_COUNT" != "1050" ]; then echo "PAGINATION FAILED — count is $BIG_COUNT, expected 1050" | tee -a "$LOG"; exit 1; fi
BIG_P1=$(curl -s "$BASE/api/v1/$REF/tables/big?limit=1000&offset=0&order=label.asc" -H "apikey: $APIKEY" | jq -r '.data | length')
if [ "$BIG_P1" != "1000" ]; then echo "PAGINATION FAILED — first page has $BIG_P1 rows, expected 1000" | tee -a "$LOG"; exit 1; fi
BIG_P2=$(curl -s "$BASE/api/v1/$REF/tables/big?limit=1000&offset=1000&order=label.asc" -H "apikey: $APIKEY")
if [ "$(echo "$BIG_P2" | jq -r '.data | length')" != "50" ]; then echo "PAGINATION FAILED — second page wrong: $BIG_P2" | tee -a "$LOG"; exit 1; fi
BIG_P3=$(curl -s "$BASE/api/v1/$REF/tables/big?limit=20&offset=1040&order=label.asc" -H "apikey: $APIKEY" | jq -r '.data | length')
if [ "$BIG_P3" != "10" ]; then echo "PAGINATION FAILED — tail page has $BIG_P3 rows, expected 10" | tee -a "$LOG"; exit 1; fi
echo "STEP 125 OK: 1050 rows, pages 1000 + 50 + tail 10" | tee -a "$LOG"

say "126. OAuth endpoints return honest 501 when unconfigured (asserted)"
for OAUTH_URL in "$BASE/auth/google/url" "$BASE/auth/github/url" "$BASE/auth/google/callback?code=dummy" "$BASE/auth/github/callback?code=dummy"; do
  CODE=$(curl -s -o /dev/null -w '%{http_code}' "$OAUTH_URL")
  if [ "$CODE" != "501" ]; then echo "OAUTH FAILED — $OAUTH_URL returned $CODE, expected 501" | tee -a "$LOG"; exit 1; fi
done
echo "STEP 126 OK: google/github url + callback all 501 when unconfigured" | tee -a "$LOG"

say "58. Cleanup: delete project"
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/projects/$REF -H \"Authorization: Bearer $CONSOLE_TOKEN\""
run "curl -s -w '\nHTTP %{http_code}\n' -X DELETE $BASE/api/v1/organizations/$ORG_ID -H \"Authorization: Bearer $CONSOLE_TOKEN\""
run "curl -s $BASE/projects -H \"Authorization: Bearer $CONSOLE_TOKEN\""

echo "E2E DONE — full log: $LOG" | tee -a "$LOG"
