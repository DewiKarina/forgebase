#!/usr/bin/env bash
# ForgeBase Fase 2 item 12 — E2E test: upload overwrite + enforcement
# batas ukuran di semua jalur (tunggal, resumable, S3-compat).
#
# Run from backend/:  ./test-p2-storage.sh
# Requires: local Postgres 16, curl, jq, node_modules installed.
# Starts the real server on :3005, runs migrations on its own DB, and
# stops the server at the end. Exit 0 when every check passes.
#
# Env overrides: PORT, STORAGE_DIR, DATABASE_URL, FORGE_JWT_SECRET.
# DATABASE_URL defaults to a local-socket URL (peer auth as the current
# OS user); for a TCP URL, include a password, e.g.
#   DATABASE_URL="postgres://postgres:<pass>@127.0.0.1:5432/forgebase_p2_storage"
set -u
cd "$(dirname "$0")"
PORT="${PORT:-3005}"
BASE="http://127.0.0.1:$PORT"
STORAGE_DIR="${STORAGE_DIR:-/tmp/forgebase-p2-storage-test}"
DATABASE_URL="${DATABASE_URL:-postgres://root@/forgebase_p2_storage?host=/var/run/postgresql}"
export DATABASE_URL
export FORGE_JWT_SECRET="${FORGE_JWT_SECRET:-test-secret-that-is-long-enough-0123456789abcdef}"
LOG="/tmp/forgebase-p2-storage-test.log"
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
code_of() { echo "$1" | tail -1; }
body_of() { echo "$1" | sed '$d'; }

SRV_PID=""
start_server() {
  env STORAGE_DIR="$STORAGE_DIR" PORT="$PORT" \
    ./node_modules/.bin/tsx src/index.ts >>"$LOG" 2>&1 &
  SRV_PID=$!
  for _ in $(seq 1 40); do
    if curl -s "$BASE/health" | grep -q '"ok":true'; then return 0; fi
    sleep 0.5
  done
  echo "server did not come up; log:"; tail -30 "$LOG"; return 1
}
stop_server() { kill "$SRV_PID" 2>/dev/null; wait "$SRV_PID" 2>/dev/null; }
trap stop_server EXIT

rm -rf "$STORAGE_DIR"
say "0. Migrate test DB"
./node_modules/.bin/tsx src/migrate.ts >>"$LOG" 2>&1 \
  && echo "PASS: migrations applied" && PASS=$((PASS+1)) \
  || { echo "FAIL: migrations"; FAIL=$((FAIL+1)); exit 1; }

say "1. Start server (dev, disk driver, port $PORT)"
start_server || exit 1

say "2. Console signup + project"
EMAIL="p2storage-$(date +%s)@forgebase.local"
SIGNUP=$(curl -s -X POST "$BASE/auth/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"P2StoragePass123\"}")
TOKEN=$(echo "$SIGNUP" | jq -r .token)
PROJ=$(curl -s -X POST "$BASE/projects" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"name":"P2 Storage"}')
REF=$(echo "$PROJ" | jq -r .ref)
APIKEY=$(echo "$PROJ" | jq -r .apiKey)
check "project created" "non-empty" "$([ -n "$REF" ] && [ -n "$APIKEY" ] && [ "$REF" != null ] && echo non-empty || echo empty)"

mkbucket() { # mkbucket <name> [max_upload_bytes-json-or-empty]
  if [ -n "${2:-}" ]; then
    curl -s -X POST "$BASE/storage/v1/$REF/buckets" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d "{\"name\":\"$1\",\"public\":true,\"max_upload_bytes\":$2}"
  else
    curl -s -X POST "$BASE/storage/v1/$REF/buckets" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d "{\"name\":\"$1\",\"public\":true}"
  fi
}
say "3. Buckets: small (limit 100), projlim (inherit), unl (0=unlimited), def (inherit)"
check "bucket small created with limit 100" "100" "$(mkbucket small 100 | jq -r .max_upload_bytes)"
check "bucket projlim created, limit null" "null" "$(mkbucket projlim | jq -r .max_upload_bytes)"
check "bucket unl created with limit 0" "0" "$(mkbucket unl 0 | jq -r .max_upload_bytes)"
check "bucket def created, limit null" "null" "$(mkbucket def | jq -r .max_upload_bytes)"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/storage/v1/$REF/buckets" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"name":"badlim","public":true,"max_upload_bytes":-1}')
check "bucket create with max_upload_bytes=-1 rejected 400" "400" "$(code_of "$R")"
R=$(curl -s -w '\n%{http_code}' -X PATCH "$BASE/storage/v1/$REF/buckets/small" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"max_upload_bytes":-5}')
check "bucket PATCH with max_upload_bytes=-5 rejected 400" "400" "$(code_of "$R")"
check "bucket list shows max_upload_bytes" "100" "$(curl -s "$BASE/storage/v1/$REF/buckets" -H "Authorization: Bearer $TOKEN" | jq -r '.[] | select(.name=="small") | .max_upload_bytes')"

# Test files: 10B, exactly 100B, 150B, 1MiB.
printf '0123456789' > /tmp/p2-10.txt
head -c 100 /dev/zero | tr '\0' 'a' > /tmp/p2-100.txt
head -c 150 /dev/zero | tr '\0' 'x' > /tmp/p2-150.txt
head -c 1048576 /dev/zero | tr '\0' 'y' > /tmp/p2-1m.bin
printf 'v2-content' > /tmp/p2-v2.txt
printf 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' > /tmp/p2-c0.bin
printf 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' > /tmp/p2-c1.bin

up() { # up <bucket> <file> <filename> [query, e.g. ?overwrite=true]
  local bucket="$1" file="$2" name="$3" query="${4:-}"
  curl -s -X POST "$BASE/storage/v1/$REF/buckets/$bucket/upload$query" -H "apikey: $APIKEY" -F "file=@$file;filename=$name"
}
dl() { curl -s "$BASE/storage/v1/$REF/buckets/$1/$2"; }
list_paths() { curl -s "$BASE/storage/v1/$REF/buckets/$1/files" -H "apikey: $APIKEY" | jq -r '.[].path' | sort | tr '\n' ' '; }

say "4. Single upload, bucket small (limit 100)"
R=$(up small /tmp/p2-10.txt a.txt)
check "under-limit upload 201, path a.txt" "a.txt" "$(echo "$R" | jq -r .path)"
check "under-limit download content" "0123456789" "$(dl small a.txt)"
R=$(up small /tmp/p2-100.txt edge.txt)
check "exactly-at-limit (100B) upload 201" "edge.txt" "$(echo "$R" | jq -r .path)"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/storage/v1/$REF/buckets/small/upload" -H "apikey: $APIKEY" -F "file=@/tmp/p2-150.txt;filename=big.txt")
check "over-limit (150B) upload rejected 400" "400" "$(code_of "$R")"
check_contains "over-limit error names the limit" "exceeds the max upload size of 100 bytes" "$(body_of "$R")"
check "over-limit file not listed" "absent" "$(list_paths small | grep -q 'big.txt' && echo present || echo absent)"
check "over-limit file not on disk" "absent" "$([ -f "$STORAGE_DIR/$REF/small/big.txt" ] && echo present || echo absent)"

say "5. Single upload, chunked (no Content-Length) over limit"
# Hand-built multipart body sent with Transfer-Encoding: chunked, so no
# Content-Length header exists — the stream cap must catch it.
BOUNDARY="----p2chunkedboundary"
{ printf -- '--%s\r\nContent-Disposition: form-data; name="file"; filename="chunked.txt"\r\nContent-Type: text/plain\r\n\r\n' "$BOUNDARY"
  head -c 150 /dev/zero | tr '\0' 'x'
  printf '\r\n--%s--\r\n' "$BOUNDARY"; } > /tmp/p2-chunked-body.bin
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/storage/v1/$REF/buckets/small/upload" -H "apikey: $APIKEY" -H "Transfer-Encoding: chunked" -H "Content-Type: multipart/form-data; boundary=$BOUNDARY" --data-binary @/tmp/p2-chunked-body.bin)
check "chunked over-limit upload rejected 400" "400" "$(code_of "$R")"
check "chunked over-limit file not listed" "absent" "$(list_paths small | grep -q 'chunked.txt' && echo present || echo absent)"
check "chunked over-limit file not on disk" "absent" "$([ -f "$STORAGE_DIR/$REF/small/chunked.txt" ] && echo present || echo absent)"

say "6. Single upload overwrite modes (bucket small)"
R=$(up small /tmp/p2-v2.txt a.txt)
check "re-upload without overwrite -> a-2.txt" "a-2.txt" "$(echo "$R" | jq -r .path)"
check "original a.txt still v1" "0123456789" "$(dl small a.txt)"
R=$(up small /tmp/p2-v2.txt a.txt "?overwrite=true")
check "re-upload with ?overwrite=true -> a.txt" "a.txt" "$(echo "$R" | jq -r .path)"
check "a.txt now v2-content" "v2-content" "$(dl small a.txt)"
check "no a-3.txt exists" "absent" "$(list_paths small | grep -q 'a-3.txt' && echo present || echo absent)"

say "7. Resumable, bucket small (limit 100)"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/storage/v1/$REF/buckets/small/resumable/init" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"path":"too-big.txt","total_size":150,"total_chunks":2,"chunk_size":100}')
check "resumable init total_size 150 rejected 400" "400" "$(code_of "$R")"
INIT=$(curl -s -X POST "$BASE/storage/v1/$REF/buckets/small/resumable/init" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"path":"r.txt","total_size":80,"total_chunks":2,"chunk_size":40}')
UPID=$(echo "$INIT" | jq -r .upload_id)
check "resumable init 80B ok, overwrite defaults true" "true" "$(echo "$INIT" | jq -r .overwrite)"
curl -s -X POST "$BASE/storage/v1/$REF/buckets/small/resumable/$UPID/chunk/0" -H "apikey: $APIKEY" --data-binary @/tmp/p2-c0.bin >/dev/null
curl -s -X POST "$BASE/storage/v1/$REF/buckets/small/resumable/$UPID/chunk/1" -H "apikey: $APIKEY" --data-binary @/tmp/p2-c1.bin >/dev/null
R=$(curl -s -X POST "$BASE/storage/v1/$REF/buckets/small/resumable/$UPID/complete" -H "apikey: $APIKEY")
check "resumable complete path r.txt" "r.txt" "$(echo "$R" | jq -r .path)"
check "resumable content assembled in order" "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB" "$(dl small r.txt)"
# Default overwrite: same path, different content -> replaced, no r-2.txt.
printf 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC' > /tmp/p2-c0b.bin
printf 'DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD' > /tmp/p2-c1b.bin
INIT=$(curl -s -X POST "$BASE/storage/v1/$REF/buckets/small/resumable/init" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"path":"r.txt","total_size":80,"total_chunks":2,"chunk_size":40}')
UPID=$(echo "$INIT" | jq -r .upload_id)
curl -s -X POST "$BASE/storage/v1/$REF/buckets/small/resumable/$UPID/chunk/0" -H "apikey: $APIKEY" --data-binary @/tmp/p2-c0b.bin >/dev/null
curl -s -X POST "$BASE/storage/v1/$REF/buckets/small/resumable/$UPID/chunk/1" -H "apikey: $APIKEY" --data-binary @/tmp/p2-c1b.bin >/dev/null
R=$(curl -s -X POST "$BASE/storage/v1/$REF/buckets/small/resumable/$UPID/complete" -H "apikey: $APIKEY")
check "resumable re-upload (default overwrite) path r.txt" "r.txt" "$(echo "$R" | jq -r .path)"
check "resumable r.txt now new content" "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD" "$(dl small r.txt)"
check "no r-2.txt after default-overwrite resumable" "absent" "$(list_paths small | grep -q 'r-2.txt' && echo present || echo absent)"
# overwrite:false -> free name, original untouched.
INIT=$(curl -s -X POST "$BASE/storage/v1/$REF/buckets/small/resumable/init" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"path":"r.txt","total_size":80,"total_chunks":2,"chunk_size":40,"overwrite":false}')
UPID=$(echo "$INIT" | jq -r .upload_id)
curl -s -X POST "$BASE/storage/v1/$REF/buckets/small/resumable/$UPID/chunk/0" -H "apikey: $APIKEY" --data-binary @/tmp/p2-c0.bin >/dev/null
curl -s -X POST "$BASE/storage/v1/$REF/buckets/small/resumable/$UPID/chunk/1" -H "apikey: $APIKEY" --data-binary @/tmp/p2-c1.bin >/dev/null
R=$(curl -s -X POST "$BASE/storage/v1/$REF/buckets/small/resumable/$UPID/complete" -H "apikey: $APIKEY")
check "resumable overwrite:false -> r-2.txt" "r-2.txt" "$(echo "$R" | jq -r .path)"
check "resumable r.txt still new content" "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD" "$(dl small r.txt)"
# Limit lowered mid-upload: init 80B, then PATCH limit to 50, complete -> 400; restore 100, complete -> 200.
INIT=$(curl -s -X POST "$BASE/storage/v1/$REF/buckets/small/resumable/init" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"path":"late.txt","total_size":80,"total_chunks":2,"chunk_size":40}')
UPID=$(echo "$INIT" | jq -r .upload_id)
curl -s -X POST "$BASE/storage/v1/$REF/buckets/small/resumable/$UPID/chunk/0" -H "apikey: $APIKEY" --data-binary @/tmp/p2-c0.bin >/dev/null
curl -s -X POST "$BASE/storage/v1/$REF/buckets/small/resumable/$UPID/chunk/1" -H "apikey: $APIKEY" --data-binary @/tmp/p2-c1.bin >/dev/null
curl -s -X PATCH "$BASE/storage/v1/$REF/buckets/small" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"max_upload_bytes":50}' >/dev/null
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/storage/v1/$REF/buckets/small/resumable/$UPID/complete" -H "apikey: $APIKEY")
check "resumable complete after limit lowered to 50 rejected 400" "400" "$(code_of "$R")"
check "late.txt not stored after rejected complete" "absent" "$(list_paths small | grep -q 'late.txt' && echo present || echo absent)"
curl -s -X PATCH "$BASE/storage/v1/$REF/buckets/small" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"max_upload_bytes":100}' >/dev/null
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/storage/v1/$REF/buckets/small/resumable/$UPID/complete" -H "apikey: $APIKEY")
check "resumable complete succeeds after limit restored to 100" "200" "$(code_of "$R")"

say "8. S3 PutObject, bucket small (limit 100)"
R=$(curl -s -w '\n%{http_code}' -X PUT "$BASE/s3/v1/$REF/small/s3.txt" -H "apikey: $APIKEY" --data-binary @/tmp/p2-10.txt)
check "S3 PutObject under limit 200" "200" "$(code_of "$R")"
check "S3 GetObject content" "0123456789" "$(curl -s "$BASE/s3/v1/$REF/small/s3.txt" -H "apikey: $APIKEY")"
R=$(curl -s -w '\n%{http_code}' -X PUT "$BASE/s3/v1/$REF/small/s3.txt" -H "apikey: $APIKEY" --data-binary @/tmp/p2-v2.txt)
check "S3 PutObject same key overwrites (200)" "200" "$(code_of "$R")"
check "S3 GetObject now v2-content" "v2-content" "$(curl -s "$BASE/s3/v1/$REF/small/s3.txt" -H "apikey: $APIKEY")"
R=$(curl -s -w '\n%{http_code}' -X PUT "$BASE/s3/v1/$REF/small/s3big.txt" -H "apikey: $APIKEY" --data-binary @/tmp/p2-150.txt)
check "S3 PutObject over limit rejected 400" "400" "$(code_of "$R")"
check_contains "S3 over-limit error is EntityTooLarge XML" "EntityTooLarge" "$(body_of "$R")"
check "S3 over-limit key not listed" "absent" "$(curl -s "$BASE/s3/v1/$REF/small?list-type=2" -H "apikey: $APIKEY" | grep -q 's3big.txt' && echo present || echo absent)"
check "S3 old object untouched after rejected PUT" "v2-content" "$(curl -s "$BASE/s3/v1/$REF/small/s3.txt" -H "apikey: $APIKEY")"
R=$(curl -s -w '\n%{http_code}' -X PUT "$BASE/s3/v1/$REF/small/s3edge.txt" -H "apikey: $APIKEY" --data-binary @/tmp/p2-100.txt)
check "S3 PutObject exactly at limit (100B) 200" "200" "$(code_of "$R")"

say "9. Project-level limit inheritance (bucket projlim)"
curl -s -X PUT "$BASE/api/v1/$REF/settings" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"max_upload_bytes":100}' >/dev/null
check "project setting max_upload_bytes=100" "100" "$(curl -s "$BASE/api/v1/$REF/settings" -H "Authorization: Bearer $TOKEN" | jq -r .max_upload_bytes)"
R=$(up projlim /tmp/p2-10.txt p.txt)
check "inherited project limit: under-limit 201" "p.txt" "$(echo "$R" | jq -r .path)"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/storage/v1/$REF/buckets/projlim/upload" -H "apikey: $APIKEY" -F "file=@/tmp/p2-150.txt;filename=big2.txt")
check "inherited project limit: over-limit 400" "400" "$(code_of "$R")"
curl -s -X PATCH "$BASE/storage/v1/$REF/buckets/projlim" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"max_upload_bytes":200}' >/dev/null
R=$(up projlim /tmp/p2-150.txt big2.txt)
check "bucket limit 200 overrides project 100: 150B 201" "big2.txt" "$(echo "$R" | jq -r .path)"
curl -s -X PATCH "$BASE/storage/v1/$REF/buckets/projlim" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"max_upload_bytes":null}' >/dev/null
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/storage/v1/$REF/buckets/projlim/upload" -H "apikey: $APIKEY" -F "file=@/tmp/p2-150.txt;filename=big3.txt")
check "bucket limit null reverts to project 100: 150B 400" "400" "$(code_of "$R")"

say "10. Explicit unlimited (bucket unl, max_upload_bytes=0) beats project 100"
R=$(up unl /tmp/p2-150.txt u.txt)
check "bucket 0=unlimited: 150B upload 201 despite project 100" "u.txt" "$(echo "$R" | jq -r .path)"
R=$(curl -s -w '\n%{http_code}' -X PUT "$BASE/s3/v1/$REF/unl/s3u.txt" -H "apikey: $APIKEY" --data-binary @/tmp/p2-150.txt)
check "bucket 0=unlimited: S3 PutObject 150B 200" "200" "$(code_of "$R")"

say "11. Project-level unlimited (0) + default limit"
curl -s -X PUT "$BASE/api/v1/$REF/settings" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"max_upload_bytes":0}' >/dev/null
R=$(up projlim /tmp/p2-150.txt p2.txt)
check "project 0=unlimited: 150B upload 201" "p2.txt" "$(echo "$R" | jq -r .path)"
curl -s -X PUT "$BASE/api/v1/$REF/settings" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"max_upload_bytes":null}' >/dev/null
check "project setting back to null" "null" "$(curl -s "$BASE/api/v1/$REF/settings" -H "Authorization: Bearer $TOKEN" | jq -r .max_upload_bytes)"
R=$(up def /tmp/p2-1m.bin big1m.bin)
check "default limit (no bucket/project limit): 1 MiB upload 201" "big1m.bin" "$(echo "$R" | jq -r .path)"
check "default limit: 1 MiB file size recorded" "1048576" "$(echo "$R" | jq -r .size)"

say "12. Settings validation: max_upload_bytes=-1 rejected"
R=$(curl -s -w '\n%{http_code}' -X PUT "$BASE/api/v1/$REF/settings" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"max_upload_bytes":-1}')
check "PUT settings max_upload_bytes=-1 rejected 400" "400" "$(code_of "$R")"

echo "=== test-p2-storage: PASS=$PASS FAIL=$FAIL ===" | tee -a "$LOG"
[ "$FAIL" = 0 ]
