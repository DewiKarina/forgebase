#!/usr/bin/env bash
# Storage persistence + overwrite E2E test (Fase 1 item 4).
# Run from backend/:  ./test-storage-persistence.sh
# Requires: local Postgres with the forgebase DB migrated (npm run migrate),
# a free port 3101, curl, jq. Starts the real server twice (restart in
# the middle) and checks files survive + overwrite works.
# Env overrides: PORT, STORAGE_DIR, DATABASE_URL.
set -u
cd "$(dirname "$0")"
PORT="${PORT:-3101}"
BASE="http://127.0.0.1:$PORT"
STORAGE_DIR="${STORAGE_DIR:-/tmp/forgebase-test-storage}"
DATABASE_URL="${DATABASE_URL:-postgres://forgebase:forgebase123@localhost:5432/forgebase}"
export FORGE_JWT_SECRET="${FORGE_JWT_SECRET:-test-secret-that-is-long-enough-0123456789abcdef}"
export DATABASE_URL
LOG="/tmp/forgebase-storage-test.log"
: > "$LOG"
PASS=0; FAIL=0
say() { echo "### $*" | tee -a "$LOG"; }
check() { # check <desc> <expected> <actual>
  if [ "$2" = "$3" ]; then PASS=$((PASS+1)); echo "PASS: $1" | tee -a "$LOG";
  else FAIL=$((FAIL+1)); echo "FAIL: $1 (expected [$2], got [$3])" | tee -a "$LOG"; fi
}
check_contains() { # check_contains <desc> <needle> <haystack>
  if echo "$3" | grep -qF "$2"; then PASS=$((PASS+1)); echo "PASS: $1" | tee -a "$LOG";
  else FAIL=$((FAIL+1)); echo "FAIL: $1 (missing [$2] in [$3])" | tee -a "$LOG"; fi
}

start_server() { # start_server <extra env...>
  env STORAGE_DIR="$STORAGE_DIR" PORT="$PORT" "$@" \
    ./node_modules/.bin/tsx src/index.ts >>"$LOG" 2>&1 &
  SRV_PID=$!
  for _ in $(seq 1 40); do
    if curl -s "$BASE/health" | grep -q '"ok":true'; then return 0; fi
    sleep 0.5
  done
  echo "server did not come up; log:"; tail -30 "$LOG"; return 1
}
stop_server() { kill "$SRV_PID" 2>/dev/null; wait "$SRV_PID" 2>/dev/null; }

rm -rf "$STORAGE_DIR"
say "0. Volume guard: NODE_ENV=production without STORAGE_PERSISTENT must refuse to start"
env STORAGE_DIR="$STORAGE_DIR" PORT="$PORT" NODE_ENV=production \
  ./node_modules/.bin/tsx src/index.ts >>"$LOG" 2>&1 &
GUARD_PID=$!
sleep 4
if kill -0 "$GUARD_PID" 2>/dev/null; then
  kill "$GUARD_PID" 2>/dev/null; wait "$GUARD_PID" 2>/dev/null
  check "production disk without STORAGE_PERSISTENT refuses to start" "refused" "still running"
else
  wait "$GUARD_PID" 2>/dev/null
  GUARD_MSG=$(grep -o "Refusing to start[^\\]*" "$LOG" | head -1)
  check_contains "production disk without STORAGE_PERSISTENT refuses to start" "Refusing to start" "$GUARD_MSG"
fi

say "0b. Volume guard: NODE_ENV=production + STORAGE_PERSISTENT=true must start"
start_server NODE_ENV=production STORAGE_PERSISTENT=true || exit 1
check "server starts with STORAGE_PERSISTENT=true" "up" "up"
stop_server

say "1. Start server (dev, disk driver)"
start_server || exit 1

say "2. Console signup + project + public bucket"
EMAIL="storage-test-$(date +%s)@forgebase.local"
SIGNUP=$(curl -s -X POST "$BASE/auth/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"StoragePass123\"}")
TOKEN=$(echo "$SIGNUP" | jq -r '.token // empty')
check "console signup returns token" "non-empty" "$([ -n "$TOKEN" ] && echo non-empty || echo empty)"
PROJ=$(curl -s -X POST "$BASE/projects" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"name":"Storage Test"}')
REF=$(echo "$PROJ" | jq -r '.ref // empty')
APIKEY=$(echo "$PROJ" | jq -r '.apiKey // empty')
check "project created" "non-empty" "$([ -n "$REF" ] && [ -n "$APIKEY" ] && echo non-empty || echo empty)"
BUCKET=$(curl -s -w '\n%{http_code}' -X POST "$BASE/storage/v1/$REF/buckets" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"name":"files","public":true}')
check "bucket created (201)" "201" "$(echo "$BUCKET" | tail -1)"

say "3. Upload hello.txt v1, download it"
printf 'hello v1' > /tmp/forgebase-hello-v1.txt
UP1=$(curl -s -X POST "$BASE/storage/v1/$REF/buckets/files/upload" -H "apikey: $APIKEY" -F "file=@/tmp/forgebase-hello-v1.txt;filename=hello.txt")
check "upload v1 path" "hello.txt" "$(echo "$UP1" | jq -r '.path')"
DL1=$(curl -s "$BASE/storage/v1/$REF/buckets/files/hello.txt")
check "download v1 content" "hello v1" "$DL1"

say "4. Upload same name WITHOUT overwrite -> hello-2.txt, original untouched"
printf 'hello v2-no-overwrite' > /tmp/forgebase-hello-v2.txt
UP2=$(curl -s -X POST "$BASE/storage/v1/$REF/buckets/files/upload" -H "apikey: $APIKEY" -F "file=@/tmp/forgebase-hello-v2.txt;filename=hello.txt")
check "second upload path is hello-2.txt" "hello-2.txt" "$(echo "$UP2" | jq -r '.path')"
check "original hello.txt still v1" "hello v1" "$(curl -s "$BASE/storage/v1/$REF/buckets/files/hello.txt")"

say "5. Upload same name WITH ?overwrite=true -> replaces hello.txt, no hello-3.txt"
printf 'hello v2-overwritten' > /tmp/forgebase-hello-v3.txt
UP3=$(curl -s -X POST "$BASE/storage/v1/$REF/buckets/files/upload?overwrite=true" -H "apikey: $APIKEY" -F "file=@/tmp/forgebase-hello-v3.txt;filename=hello.txt")
check "overwrite upload path is hello.txt" "hello.txt" "$(echo "$UP3" | jq -r '.path')"
check "hello.txt is now v2-overwritten" "hello v2-overwritten" "$(curl -s "$BASE/storage/v1/$REF/buckets/files/hello.txt")"
FILES=$(curl -s "$BASE/storage/v1/$REF/buckets/files/files" -H "apikey: $APIKEY")
check "no hello-3.txt exists" "absent" "$(echo "$FILES" | grep -q 'hello-3.txt' && echo present || echo absent)"

say "6. RESTART server process, download again (persistence across restart)"
stop_server
start_server || exit 1
check "hello.txt survives restart" "hello v2-overwritten" "$(curl -s "$BASE/storage/v1/$REF/buckets/files/hello.txt")"
check "hello-2.txt survives restart" "hello v2-no-overwrite" "$(curl -s "$BASE/storage/v1/$REF/buckets/files/hello-2.txt")"
stop_server

echo "=== storage persistence test: PASS=$PASS FAIL=$FAIL ===" | tee -a "$LOG"
[ "$FAIL" = 0 ]
