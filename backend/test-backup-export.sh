#!/usr/bin/env bash
# ForgeBase Base Server item 3 — E2E test: export / import proyek lengkap.
#
# Alur: buat proyek throwaway -> tabel (FK, numeric/date/bigint/jsonb/
# vector) + data + indeks + RPC + trigger + policy + column privilege +
# webhook + edge function (+jadwal) + secret + settings + bucket + 1 file
# storage -> export JSON -> HAPUS proyek sumber -> restore ke proyek BARU
# -> bandingkan skema + data + file field-per-field (harus identik).
# Juga: flag export, kasus negatif (409/400/404), CLI backup export/import,
# dan regresi backup server-side lama (POST /backups + restore).
#
# Men-start backend sendiri di :3103 melawan Postgres lokal, DB throwaway
# forgebase_bs_backup (fresh tiap run). TIDAK menyentuh :3000 (server Tim
# ForgeBase Port) atau proyek lain.
#
# Usage: ./test-backup-export.sh   (dari backend/)
# Env overrides: DATABASE_URL (default
#   postgres://forgebase:forgebase123@localhost:5432/forgebase_bs_backup),
#   FORGE_JWT_SECRET (default nilai tes lokal).
# Keluar 0 bila semua cek lolos, 1 bila ada yang gagal.
set -u
BACKEND="$(cd "$(dirname "$0")" && pwd)"
REPO="$(dirname "$BACKEND")"
PORT="${PORT:-3103}"
BASE="http://127.0.0.1:$PORT"
export DATABASE_URL="${DATABASE_URL:-postgres://forgebase:forgebase123@localhost:5432/forgebase_bs_backup}"
export FORGE_JWT_SECRET="${FORGE_JWT_SECRET:-bs-backup-test-secret-1234567890}"
LOG_DIR="$HOME/workspace/forgebase-bs-backup-tests"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/test-backup-export.log"
: > "$LOG"
PASS=0; FAIL=0
FAILED_TESTS=()
SERVER_PID=""

say() { echo "### $*" | tee -a "$LOG"; }
note() { echo "$*" | tee -a "$LOG"; }

check() { # check "<nama>" "<kondisi shell>"
  if eval "$2"; then echo "PASS: $1" | tee -a "$LOG"; PASS=$((PASS+1));
  else echo "FAIL: $1" | tee -a "$LOG"; FAIL=$((FAIL+1)); FAILED_TESTS+=("$1"); fi
}
check_code() { # check_code "<nama>" "<want>" "<got>"
  if [ "$2" = "$3" ]; then echo "PASS: $1 (HTTP $3)" | tee -a "$LOG"; PASS=$((PASS+1));
  else echo "FAIL: $1 — want HTTP $2, got $3" | tee -a "$LOG"; FAIL=$((FAIL+1)); FAILED_TESTS+=("$1 (HTTP want $2 got $3)"); fi
}
code_of() { echo "$1" | tail -1; }
body_of() { echo "$1" | sed '$d'; }

stop_server() {
  if [ -n "$SERVER_PID" ]; then kill "$SERVER_PID" 2>/dev/null || true; wait "$SERVER_PID" 2>/dev/null || true; SERVER_PID=""; fi
  local lpid
  lpid=$(ss -ltnp 2>/dev/null | grep ":$PORT " | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2 || true)
  if [ -n "$lpid" ]; then kill "$lpid" 2>/dev/null || true; sleep 1; fi
}
trap stop_server EXIT

start_server() {
  local slog="$LOG_DIR/server-3103.log"
  : > "$slog"
  cd "$BACKEND"
  PORT="$PORT" HOST=127.0.0.1 DATABASE_URL="$DATABASE_URL" FORGE_JWT_SECRET="$FORGE_JWT_SECRET" \
    STORAGE_DIR="$LOG_DIR/storage" ALLOW_EPHEMERAL_STORAGE=true NODE_ENV=test \
    npx tsx src/index.ts > "$slog" 2>&1 &
  SERVER_PID=$!
  for i in $(seq 1 30); do
    if curl -fsS "$BASE/health" >/dev/null 2>&1 && grep -q 'listening on' "$slog" 2>/dev/null; then break; fi
    sleep 1
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
      echo "FAIL: server mati saat start; lihat $slog" | tee -a "$LOG"; tail -n 20 "$slog" | tee -a "$LOG"
      FAIL=$((FAIL+1)); FAILED_TESTS+=("server gagal start"); return 1
    fi
    if [ "$i" = 30 ]; then echo "FAIL: server tidak kunjung up; lihat $slog" | tee -a "$LOG"; FAIL=$((FAIL+1)); return 1; fi
  done
  note "server up di :$PORT (pid $SERVER_PID), log $slog"
  return 0
}

ensure_db() {
  local url="$1" db="${1##*/}"
  local drop_file
  drop_file=$(mktemp /tmp/bs-backup-drop-XXXXXX.sql)
  chmod 644 "$drop_file"
  cat > "$drop_file" <<'SQL'
DROP SCHEMA IF EXISTS forge CASCADE;
DROP SCHEMA IF EXISTS vault CASCADE;
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT nspname FROM pg_namespace WHERE nspname LIKE 'p\_%' ESCAPE '\' LOOP
    EXECUTE 'DROP SCHEMA ' || quote_ident(r.nspname) || ' CASCADE';
  END LOOP;
END $$;
SQL
  if su postgres -c "psql -lqt" >/dev/null 2>&1; then
    su postgres -c "psql -c 'CREATE DATABASE $db OWNER forgebase;'" >/dev/null 2>&1 || true
    su postgres -c "psql -d $db -f $drop_file" >/dev/null 2>&1 || true
    su postgres -c "psql -d $db -c 'CREATE EXTENSION IF NOT EXISTS vector;'" >/dev/null 2>&1 || true
    rm -f "$drop_file"
    return 0
  fi
  psql "$url" -f "$drop_file" >/dev/null 2>&1 || { rm -f "$drop_file"; echo "FAIL: tidak bisa menyiapkan DB $db" | tee -a "$LOG"; exit 1; }
  rm -f "$drop_file"
}

# =====================================================================
say "0. tsc --noEmit harus lolos"
cd "$BACKEND"
if npx tsc --noEmit >>"$LOG" 2>&1; then echo "PASS: tsc --noEmit lolos" | tee -a "$LOG"; PASS=$((PASS+1));
else echo "FAIL: tsc --noEmit" | tee -a "$LOG"; FAIL=$((FAIL+1)); FAILED_TESTS+=("tsc --noEmit"); fi

say "1. Siapkan DB + start server :3103"
ensure_db "$DATABASE_URL"
start_server || { echo "ABORT: server gagal start" | tee -a "$LOG"; exit 1; }
VECTOR_OK=$(psql "$DATABASE_URL" -tA -c "SELECT count(*) FROM pg_extension WHERE extname='vector';" 2>/dev/null | tr -d ' ')
check "ekstensi vector tersedia (kolom vector ikut diuji)" "[ \"$VECTOR_OK\" = 1 ]"
if [ "$VECTOR_OK" = 1 ]; then
  EMBED_COL=',{"name":"embedding","type":"vector","dimensions":3}'
  EMBED_A=',"embedding":"[0.1,0.2,0.3]"'
  EMBED_B=',"embedding":"[0.4,0.5,0.6]"'
else
  EMBED_COL=''; EMBED_A=''; EMBED_B=''
  note "PERINGATAN: vector tidak tersedia — kolom vector dilewati"
fi

say "2. Console signup + proyek sumber"
EMAIL="bsbackup-$(date +%s)@forgebase.local"
PASSWD="BsBackup123456"
SIGNUP=$(curl -s -X POST "$BASE/auth/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWD\"}")
TOKEN=$(echo "$SIGNUP" | jq -r .token)
check "console signup berhasil" "[ -n \"$TOKEN\" ] && [ \"$TOKEN\" != null ]"
PROJ=$(curl -s -X POST "$BASE/projects" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"name":"BS Backup Src"}')
SRC=$(echo "$PROJ" | jq -r .ref)
SRC_APIKEY=$(echo "$PROJ" | jq -r .apiKey)
SRC_ANONKEY=$(echo "$PROJ" | jq -r .anonKey)
check "proyek sumber dibuat (ref=$SRC)" "[ -n \"$SRC\" ] && [ \"$SRC\" != null ]"

AUTH_H=(-H "Authorization: Bearer $TOKEN")
API_H=(-H "apikey: $SRC_APIKEY")

say "3. Tabel authors + books (FK) + seed 6 baris"
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$BASE/api/v1/$SRC/tables" "${AUTH_H[@]}" -H 'Content-Type: application/json' \
  -d "{\"name\":\"authors\",\"columns\":[{\"name\":\"name\",\"type\":\"text\",\"nullable\":false},{\"name\":\"country\",\"type\":\"text\"},{\"name\":\"score\",\"type\":\"numeric\",\"precision\":10,\"scale\":2},{\"name\":\"born\",\"type\":\"date\"},{\"name\":\"big\",\"type\":\"bigint\"}$EMBED_COL]}" \
  | grep -q 201 && echo "PASS: tabel authors" | tee -a "$LOG" && PASS=$((PASS+1)) || { echo "FAIL: tabel authors" | tee -a "$LOG"; FAIL=$((FAIL+1)); FAILED_TESTS+=("tabel authors"); }
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$BASE/api/v1/$SRC/tables" "${AUTH_H[@]}" -H 'Content-Type: application/json' \
  -d '{"name":"books","columns":[{"name":"title","type":"text","nullable":false},{"name":"word_count","type":"integer","nullable":false},{"name":"rating","type":"real"},{"name":"published","type":"boolean"},{"name":"note","type":"text"},{"name":"meta","type":"jsonb"},{"name":"author_id","type":"uuid","references":{"table":"authors","column":"id","onDelete":"cascade"}}]}' \
  | grep -q 201 && echo "PASS: tabel books (FK cascade)" | tee -a "$LOG" && PASS=$((PASS+1)) || { echo "FAIL: tabel books" | tee -a "$LOG"; FAIL=$((FAIL+1)); FAILED_TESTS+=("tabel books"); }
A1=$(curl -s -X POST "$BASE/api/v1/$SRC/tables/authors" "${API_H[@]}" -H 'Content-Type: application/json' -d "{\"name\":\"Pramoedya\",\"country\":\"Indonesia\",\"score\":1234.56,\"born\":\"1925-02-06\",\"big\":\"9007199254740993\"$EMBED_A}" | jq -r .id)
A2=$(curl -s -X POST "$BASE/api/v1/$SRC/tables/authors" "${API_H[@]}" -H 'Content-Type: application/json' -d "{\"name\":\"Tolkien\",\"country\":\"UK\",\"score\":99.9,\"born\":\"1892-01-03\",\"big\":42$EMBED_B}" | jq -r .id)
check "seed 2 authors" "[ -n \"$A1\" ] && [ \"$A1\" != null ] && [ -n \"$A2\" ] && [ \"$A2\" != null ]"
for row in \
  "{\"title\":\"Bab 1\",\"word_count\":1200,\"rating\":4.5,\"published\":true,\"meta\":{\"tags\":[\"a\",\"b\"],\"pages\":300},\"author_id\":\"$A1\"}" \
  "{\"title\":\"Bab 2\",\"word_count\":800,\"rating\":3.5,\"published\":false,\"note\":\"draft\",\"author_id\":\"$A1\"}" \
  "{\"title\":\"bab 3\",\"word_count\":500,\"published\":true,\"author_id\":\"$A2\"}" \
  "{\"title\":\"Epilog\",\"word_count\":2000,\"rating\":5.0,\"published\":true,\"note\":\"akhir\",\"meta\":null,\"author_id\":\"$A2\"}" ; do
  curl -s -o /dev/null -X POST "$BASE/api/v1/$SRC/tables/books" "${API_H[@]}" -H 'Content-Type: application/json' -d "$row"
done
R=$(curl -s "$BASE/api/v1/$SRC/tables/books?limit=100" "${API_H[@]}")
check "seed 4 books" "[ \"$(echo "$R" | jq -r .count)\" = 4 ]"

say "4. Indeks + RPC + trigger + policy + column privilege + webhook"
C=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/v1/$SRC/tables/books/indexes" "${AUTH_H[@]}" -H 'Content-Type: application/json' -d '{"columns":["word_count"],"unique":false}')
check_code "indeks idx_books_word_count" 201 "$C"
C=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/v1/$SRC/tables/authors/indexes" "${AUTH_H[@]}" -H 'Content-Type: application/json' -d '{"columns":["name"],"unique":true}')
check_code "indeks unik idx_authors_name" 201 "$C"
C=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/v1/$SRC/rpc" "${AUTH_H[@]}" -H 'Content-Type: application/json' -d '{"name":"add_two","args":[{"name":"a","type":"integer"},{"name":"b","type":"integer"}],"returns":"integer","language":"sql","body":"SELECT a + b"}')
check_code "RPC add_two" 201 "$C"
C=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/v1/$SRC/rpc" "${AUTH_H[@]}" -H 'Content-Type: application/json' -d '{"name":"trg_books_touch","args":[],"returns":"trigger","language":"plpgsql","body":"BEGIN RETURN NEW; END;"}')
check_code "RPC trigger trg_books_touch" 201 "$C"
C=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/v1/$SRC/tables/books/triggers" "${AUTH_H[@]}" -H 'Content-Type: application/json' -d '{"name":"trg_books_audit","timing":"AFTER","events":["INSERT"],"function_name":"trg_books_touch"}')
check_code "trigger trg_books_audit" 201 "$C"
C=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/v1/$SRC/tables/books/policies" "${AUTH_H[@]}" -H 'Content-Type: application/json' -d '{"role":"anon","operation":"select","allowed":true}')
check_code "policy anon select books" 201 "$C"
C=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/v1/$SRC/tables/authors/column-privileges" "${AUTH_H[@]}" -H 'Content-Type: application/json' -d '{"column":"country","role":"anon","can_read":false,"can_write":false}')
check_code "column privilege authors.country" 201 "$C"
C=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/v1/$SRC/webhooks" "${AUTH_H[@]}" -H 'Content-Type: application/json' -d '{"table_name":"books","events":["insert"],"url":"https://example.com/hook-bs-test","secret":"whsec-test-secret-123"}')
check_code "webhook books insert" 201 "$C"

say "5. Secret + edge function (+jadwal) + settings + bucket + file storage"
SECRET_VALUE="bs-test-secret-value-9f27"
C=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/v1/$SRC/secrets" "${AUTH_H[@]}" -H 'Content-Type: application/json' -d "{\"key\":\"BS_TEST_KEY\",\"value\":\"$SECRET_VALUE\"}")
check_code "secret BS_TEST_KEY dibuat" 201 "$C"
C=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/functions/v1/$SRC" "${AUTH_H[@]}" -H 'Content-Type: application/json' -d '{"slug":"hello","code":"module.exports = async () => ({ ok: true });","auth_role":"anon","methods":["POST"],"secret_keys":["BS_TEST_KEY"]}')
check_code "edge function hello (secret_keys=BS_TEST_KEY)" 201 "$C"
C=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/functions/v1/$SRC/hello/schedule" "${AUTH_H[@]}" -H 'Content-Type: application/json' -d '{"cron":"0 0 * * *"}')
check_code "jadwal cron hello" 201 "$C"
C=$(curl -s -o /dev/null -w '%{http_code}' -X PUT "$BASE/api/v1/$SRC/settings" "${AUTH_H[@]}" -H 'Content-Type: application/json' -d '{"password_min_length":12,"max_upload_bytes":1048576,"allowed_origins":["https://app.example.com"],"rate_limit_per_minute":500,"default_bucket_public":false,"allow_signup":true}')
check_code "settings proyek diubah" 200 "$C"
C=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/storage/v1/$SRC/buckets" "${AUTH_H[@]}" -H 'Content-Type: application/json' -d '{"name":"files","public":true,"max_upload_bytes":null}')
check_code "bucket files" 201 "$C"
C=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/storage/v1/$SRC/buckets/files/policies" "${AUTH_H[@]}" -H 'Content-Type: application/json' -d '{"role":"anon","can_read":true,"can_write":false}')
check_code "storage policy files/anon" 201 "$C"
printf 'ForgeBase backup test file\nline 2\n' > "$LOG_DIR/hello.txt"
FILE_SHA=$(sha256sum "$LOG_DIR/hello.txt" | cut -d' ' -f1)
UP=$(curl -s -w '\n%{http_code}' -X POST "$BASE/storage/v1/$SRC/buckets/files/upload" "${API_H[@]}" -F "file=@$LOG_DIR/hello.txt;filename=hello.txt")
check_code "upload hello.txt" 201 "$(code_of "$UP")"
check "upload mengembalikan path hello.txt" "[ \"$(body_of "$UP" | jq -r .path)\" = hello.txt ]"

say "6. Snapshot sumber (sebelum export)"
SNAP="$LOG_DIR/snap"; mkdir -p "$SNAP"
curl -s "$BASE/api/v1/$SRC/tables" "${AUTH_H[@]}" | jq -S . > "$SNAP/tables.json"
curl -s "$BASE/api/v1/$SRC/tables/authors?limit=100" "${API_H[@]}" | jq -S '.data | sort_by(.id)' > "$SNAP/authors.json"
curl -s "$BASE/api/v1/$SRC/tables/books?limit=100" "${API_H[@]}" | jq -S '.data | sort_by(.id)' > "$SNAP/books.json"
curl -s "$BASE/api/v1/$SRC/tables/authors/indexes" "${AUTH_H[@]}" | jq -S . > "$SNAP/idx-authors.json"
curl -s "$BASE/api/v1/$SRC/tables/books/indexes" "${AUTH_H[@]}" | jq -S . > "$SNAP/idx-books.json"
curl -s "$BASE/api/v1/$SRC/tables/books/triggers" "${AUTH_H[@]}" | jq -S . > "$SNAP/triggers-books.json"
curl -s "$BASE/api/v1/$SRC/rpc" "${AUTH_H[@]}" | jq -S . > "$SNAP/rpc.json"
curl -s "$BASE/api/v1/$SRC/tables/books/policies" "${AUTH_H[@]}" | jq -S 'map(del(.id, .created_at))' > "$SNAP/policies-books.json"
curl -s "$BASE/api/v1/$SRC/tables/authors/column-privileges" "${AUTH_H[@]}" | jq -S 'map(del(.id, .created_at, .project_ref))' > "$SNAP/colpriv-authors.json"
curl -s "$BASE/api/v1/$SRC/webhooks" "${AUTH_H[@]}" | jq -S 'map(del(.id, .created_at))' > "$SNAP/webhooks.json"
curl -s "$BASE/functions/v1/$SRC" "${AUTH_H[@]}" | jq -S 'map(del(.updated_at) | .secret_keys = [])' > "$SNAP/functions.json"
curl -s "$BASE/functions/v1/$SRC/schedules" "${AUTH_H[@]}" | jq -S 'map(del(.last_run_at, .last_status, .last_error, .next_run_at, .updated_at, .created_at))' > "$SNAP/schedules.json"
curl -s "$BASE/api/v1/$SRC/settings" "${AUTH_H[@]}" | jq -S . > "$SNAP/settings.json"
curl -s "$BASE/storage/v1/$SRC/buckets" "${AUTH_H[@]}" | jq -S 'map(del(.id, .created_at, .project_ref))' > "$SNAP/buckets.json"
curl -s "$BASE/storage/v1/$SRC/buckets/files/files" "${API_H[@]}" | jq -S 'map(del(.id, .created_at))' > "$SNAP/files.json"
curl -s "$BASE/storage/v1/$SRC/policies" "${AUTH_H[@]}" | jq -S 'map(del(.id, .project_ref, .created_at))' > "$SNAP/storage-policies.json"
curl -s "$BASE/api/v1/$SRC/secrets" "${AUTH_H[@]}" | jq -S 'map(del(.created_at))' > "$SNAP/secrets.json"
curl -s "$BASE/storage/v1/$SRC/buckets/files/hello.txt" "${API_H[@]}" -o "$SNAP/hello.txt"
check "snapshot file storage sha256 cocok" "[ \"$(sha256sum "$SNAP/hello.txt" | cut -d' ' -f1)\" = \"$FILE_SHA\" ]"
check "snapshot 2 authors + 4 books" "[ \"$(jq -r length "$SNAP/authors.json")\" = 2 ] && [ \"$(jq -r length "$SNAP/books.json")\" = 4 ]"

say "7. Export proyek sumber"
EXP="$LOG_DIR/export.json"
curl -s "$BASE/api/v1/$SRC/export" "${AUTH_H[@]}" > "$EXP"
check "export format + version" "[ \"$(jq -r .format "$EXP")\" = forgebase-project-export ] && [ \"$(jq -r .version "$EXP")\" = 1 ]"
check "export memuat 2 tabel + 6 baris + 1 file" "[ \"$(jq -r '.tables | length' "$EXP")\" = 2 ] && [ \"$(jq -r '[.tables[].rows | length] | add' "$EXP")\" = 6 ] && [ \"$(jq -r '.storage | length' "$EXP")\" = 1 ]"
check "export file sha256 cocok" "[ \"$(jq -r '.storage[0].sha256' "$EXP")\" = \"$FILE_SHA\" ]"
check "export TIDAK memuat nilai secret" "! grep -qF \"$SECRET_VALUE\" \"$EXP\""
check "export TIDAK memuat apiKey/anonKey sumber" "! grep -qF \"$SRC_APIKEY\" \"$EXP\" && ! grep -qF \"$SRC_ANONKEY\" \"$EXP\""
check "export memuat webhook secret (by design, untuk restore identik)" "grep -qF whsec-test-secret-123 \"$EXP\""
check "export memuat nama secret saja (tanpa nilai)" "[ \"$(jq -r '.secrets[0].key' "$EXP")\" = BS_TEST_KEY ]"
check "export flag include_data=0 -> rows kosong" "[ \"$(curl -s "$BASE/api/v1/$SRC/export?include_data=0" "${AUTH_H[@]}" | jq -r '[.tables[].rows | length] | add')\" = 0 ]"
check "export flag include_storage_content=0 -> content null" "[ \"$(curl -s "$BASE/api/v1/$SRC/export?include_storage_content=0" "${AUTH_H[@]}" | jq -r '.storage[0].content_base64')\" = null ]"
C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/nope-not-exist/export" "${AUTH_H[@]}")
check_code "export proyek tak ada -> 404" 404 "$C"

say "8. Hapus proyek sumber, lalu restore ke proyek baru"
C=$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$BASE/projects/$SRC" "${AUTH_H[@]}")
check_code "proyek sumber dihapus" 204 "$C"
C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/projects/$SRC" "${AUTH_H[@]}")
check_code "proyek sumber sudah 404" 404 "$C"
DST_PROJ=$(curl -s -X POST "$BASE/projects" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"name":"BS Backup Dst"}')
DST=$(echo "$DST_PROJ" | jq -r .ref)
DST_APIKEY=$(echo "$DST_PROJ" | jq -r .apiKey)
check "proyek target dibuat (ref=$DST)" "[ -n \"$DST\" ] && [ \"$DST\" != null ] && [ \"$DST\" != \"$SRC\" ]"
IMP=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$DST/import" "${AUTH_H[@]}" -F "backup=@$EXP;type=application/json")
check_code "import multipart -> 201" 201 "$(code_of "$IMP")"
IMP_BODY=$(body_of "$IMP")
echo "$IMP_BODY" | jq . > "$LOG_DIR/import-result.json"
check "import summary: 2 tabel, 6 baris" "[ \"$(echo "$IMP_BODY" | jq -r '.imported.tables')\" = 2 ] && [ \"$(echo "$IMP_BODY" | jq -r '.imported.rows')\" = 6 ]"
check "import summary: 2 indeks, 1 trigger, 2 RPC" "[ \"$(echo "$IMP_BODY" | jq -r '.imported.indexes')\" = 2 ] && [ \"$(echo "$IMP_BODY" | jq -r '.imported.triggers')\" = 1 ] && [ \"$(echo "$IMP_BODY" | jq -r '.imported.rpc_functions')\" = 2 ]"
check "import summary: 1 policy, 1 colpriv, 1 webhook, 1 fn, 1 jadwal, 1 bucket, 1 file" "[ \"$(echo "$IMP_BODY" | jq -r '.imported.policies')\" = 1 ] && [ \"$(echo "$IMP_BODY" | jq -r '.imported.column_privileges')\" = 1 ] && [ \"$(echo "$IMP_BODY" | jq -r '.imported.webhooks')\" = 1 ] && [ \"$(echo "$IMP_BODY" | jq -r '.imported.functions')\" = 1 ] && [ \"$(echo "$IMP_BODY" | jq -r '.imported.function_schedules')\" = 1 ] && [ \"$(echo "$IMP_BODY" | jq -r '.imported.buckets')\" = 1 ] && [ \"$(echo "$IMP_BODY" | jq -r '.imported.files')\" = 1 ]"
check "import warning: secret tidak direstore" "jq -r '.warnings | join(\" \")' \"$LOG_DIR/import-result.json\" | grep -q 'BS_TEST_KEY'"
check "import warning: secret_keys fungsi dibersihkan" "jq -r '.warnings | join(\" \")' \"$LOG_DIR/import-result.json\" | grep -q 'secret_keys'"

say "9. Bandingkan target vs snapshot (field-per-field)"
DST_API_H=(-H "apikey: $DST_APIKEY")
cmp_json() { # cmp_json "<nama>" "<file snapshot>" "<json target>"
  local name="$1" snap="$2" got="$3"
  echo "$got" > "$LOG_DIR/cmp-got.json"
  if diff -u "$snap" "$LOG_DIR/cmp-got.json" > "$LOG_DIR/cmp.diff" 2>&1; then
    echo "PASS: $name identik" | tee -a "$LOG"; PASS=$((PASS+1))
  else
    echo "FAIL: $name BERBEDA" | tee -a "$LOG"; sed 's/^/    /' "$LOG_DIR/cmp.diff" | tee -a "$LOG" | head -40
    FAIL=$((FAIL+1)); FAILED_TESTS+=("$name berbeda")
  fi
}
cmp_json "tabel + kolom" "$SNAP/tables.json" "$(curl -s "$BASE/api/v1/$DST/tables" "${AUTH_H[@]}" | jq -S .)"
cmp_json "baris authors (id/created_at ikut)" "$SNAP/authors.json" "$(curl -s "$BASE/api/v1/$DST/tables/authors?limit=100" "${DST_API_H[@]}" | jq -S '.data | sort_by(.id)')"
cmp_json "baris books (id/created_at ikut)" "$SNAP/books.json" "$(curl -s "$BASE/api/v1/$DST/tables/books?limit=100" "${DST_API_H[@]}" | jq -S '.data | sort_by(.id)')"
# Definisi indeks memuat nama skema p_<ref> — normalisasi dulu.
curl -s "$BASE/api/v1/$DST/tables/authors/indexes" "${AUTH_H[@]}" | jq -S . | sed "s/p_${DST}/p_${SRC}/g" > "$LOG_DIR/cmp-idx-a.json"
cmp_json "indeks authors (definisi ternormalisasi)" "$SNAP/idx-authors.json" "$(cat "$LOG_DIR/cmp-idx-a.json")"
curl -s "$BASE/api/v1/$DST/tables/books/indexes" "${AUTH_H[@]}" | jq -S . | sed "s/p_${DST}/p_${SRC}/g" > "$LOG_DIR/cmp-idx-b.json"
cmp_json "indeks books (definisi ternormalisasi)" "$SNAP/idx-books.json" "$(cat "$LOG_DIR/cmp-idx-b.json")"
cmp_json "trigger books" "$SNAP/triggers-books.json" "$(curl -s "$BASE/api/v1/$DST/tables/books/triggers" "${AUTH_H[@]}" | jq -S .)"
cmp_json "daftar RPC (metadata)" "$SNAP/rpc.json" "$(curl -s "$BASE/api/v1/$DST/rpc" "${AUTH_H[@]}" | jq -S .)"
cmp_json "policy books" "$SNAP/policies-books.json" "$(curl -s "$BASE/api/v1/$DST/tables/books/policies" "${AUTH_H[@]}" | jq -S 'map(del(.id, .created_at))')"
cmp_json "column privilege authors" "$SNAP/colpriv-authors.json" "$(curl -s "$BASE/api/v1/$DST/tables/authors/column-privileges" "${AUTH_H[@]}" | jq -S 'map(del(.id, .created_at, .project_ref))')"
cmp_json "webhook (tanpa id)" "$SNAP/webhooks.json" "$(curl -s "$BASE/api/v1/$DST/webhooks" "${AUTH_H[@]}" | jq -S 'map(del(.id, .created_at))')"
cmp_json "edge function (secret_keys dibersihkan -> [])" "$SNAP/functions.json" "$(curl -s "$BASE/functions/v1/$DST" "${AUTH_H[@]}" | jq -S 'map(del(.updated_at) | .secret_keys = [])')"
cmp_json "jadwal function" "$SNAP/schedules.json" "$(curl -s "$BASE/functions/v1/$DST/schedules" "${AUTH_H[@]}" | jq -S 'map(del(.last_run_at, .last_status, .last_error, .next_run_at, .updated_at, .created_at))')"
cmp_json "settings proyek" "$SNAP/settings.json" "$(curl -s "$BASE/api/v1/$DST/settings" "${AUTH_H[@]}" | jq -S .)"
cmp_json "bucket files" "$SNAP/buckets.json" "$(curl -s "$BASE/storage/v1/$DST/buckets" "${AUTH_H[@]}" | jq -S 'map(del(.id, .created_at, .project_ref))')"
cmp_json "metadata file storage" "$SNAP/files.json" "$(curl -s "$BASE/storage/v1/$DST/buckets/files/files" "${DST_API_H[@]}" | jq -S 'map(del(.id, .created_at))')"
cmp_json "storage policy" "$SNAP/storage-policies.json" "$(curl -s "$BASE/storage/v1/$DST/policies" "${AUTH_H[@]}" | jq -S 'map(del(.id, .project_ref, .created_at))')"
# Secret: target harus KOSONG (nilai tidak direstore).
check "target tidak punya secret (harus dibuat ulang manual)" "[ \"$(curl -s "$BASE/api/v1/$DST/secrets" "${AUTH_H[@]}" | jq -r length)\" = 0 ]"
# Isi file storage: byte-identik.
curl -s "$BASE/storage/v1/$DST/buckets/files/hello.txt" "${DST_API_H[@]}" -o "$LOG_DIR/hello-dst.txt"
check "file storage byte-identik (sha256)" "[ \"$(sha256sum "$LOG_DIR/hello-dst.txt" | cut -d' ' -f1)\" = \"$FILE_SHA\" ]"
# Nilai yang hanya bisa dicek lewat DB: kode edge function + secret webhook.
FN_CODE_SRC=$(jq -r '.functions[0].code' "$EXP")
FN_CODE_DST=$(psql "$DATABASE_URL" -tA -c "SELECT code FROM forge.functions WHERE project_ref='$DST' AND slug='hello';")
check "kode edge function identik (via psql)" "[ \"$FN_CODE_DST\" = \"$FN_CODE_SRC\" ]"
WH_DST=$(psql "$DATABASE_URL" -tA -c "SELECT secret FROM forge.webhooks WHERE project_ref='$DST' AND table_name='books';")
check "secret webhook identik (via psql)" "[ \"$WH_DST\" = whsec-test-secret-123 ]"
# PENTING: definisi fungsi memuat $function$ — JANGAN pernah dimasukkan ke
# kondisi check() (eval): di bawah set -u, $function memicu "unbound
# variable" di subshell pipeline, dan trap EXIT lalu membunuh server tes
# (pelajaran mahal run ke-2). Selalu lewat file.
psql "$DATABASE_URL" -tA -c "SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='p_${DST}' AND p.proname='add_two';" > "$LOG_DIR/rpc-def.txt"
check "definisi RPC add_two memuat body asli (via psql)" "grep -q 'SELECT a + b' \"$LOG_DIR/rpc-def.txt\""
check "definisi RPC add_two memakai skema target" "grep -q \"p_${DST}\" \"$LOG_DIR/rpc-def.txt\""

say "10. Fungsional di proyek hasil restore"
R=$(curl -s "$BASE/api/v1/$DST/tables/books?limit=100" "${DST_API_H[@]}")
check "baca baris di target dengan api key BARU" "[ \"$(echo "$R" | jq -r .count)\" = 4 ]"
RPC_R=$(curl -s -X POST "$BASE/api/v1/$DST/rpc/add_two" "${DST_API_H[@]}" -H 'Content-Type: application/json' -d '{"args":{"a":2,"b":3}}')
check "RPC add_two(2,3)=5 di target" "[ \"$(echo "$RPC_R" | jq -r '.data[0].add_two')\" = 5 ]"
NEW_BOOK=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$DST/tables/books" "${DST_API_H[@]}" -H 'Content-Type: application/json' -d "{\"title\":\"Bab Baru\",\"word_count\":100,\"published\":true,\"author_id\":\"$A1\"}")
check_code "insert baris baru di target (trigger AFTER INSERT aktif)" 201 "$(code_of "$NEW_BOOK")"

say "11. Kasus negatif import"
IMP2=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/v1/$DST/import" "${AUTH_H[@]}" -F "backup=@$EXP;type=application/json")
check_code "import ke proyek tidak kosong -> 409" 409 "$IMP2"
echo '{"format":"bukan-forgebase","version":99}' > "$LOG_DIR/garbage.json"
IMP3=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/v1/$DST/import" "${AUTH_H[@]}" -F "backup=@$LOG_DIR/garbage.json;type=application/json")
# Target sudah tidak kosong -> 409 mendahului validasi isi; pakai proyek kosong baru untuk uji 400.
DST2_PROJ=$(curl -s -X POST "$BASE/projects" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"name":"BS Backup Empty"}')
DST2=$(echo "$DST2_PROJ" | jq -r .ref)
IMP4=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/v1/$DST2/import" "${AUTH_H[@]}" -F "backup=@$LOG_DIR/garbage.json;type=application/json")
check_code "import dokumen format salah -> 400" 400 "$IMP4"
printf 'bukan json {{{' > "$LOG_DIR/notjson.json"
IMP5=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/v1/$DST2/import" "${AUTH_H[@]}" -F "backup=@$LOG_DIR/notjson.json;type=application/json")
check_code "import file bukan JSON -> 400" 400 "$IMP5"
check "garbage import tidak mengotori target kosong" "[ \"$(curl -s "$BASE/api/v1/$DST2/tables" "${AUTH_H[@]}" | jq -r length)\" = 0 ]"
# Import JSON body (bukan multipart) ke proyek kosong -> 201.
IMP6=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$DST2/import" "${AUTH_H[@]}" -H 'Content-Type: application/json' --data-binary "@$EXP")
check_code "import JSON body ke proyek kosong -> 201" 201 "$(code_of "$IMP6")"
check "import JSON body: 6 baris" "[ \"$(body_of "$IMP6" | jq -r '.imported.rows')\" = 6 ]"

say "12. Regresi backup server-side lama (pg_dump) di proyek hasil restore"
BK=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$DST/backups" "${AUTH_H[@]}")
check_code "POST /backups lama -> 201" 201 "$(code_of "$BK")"
BK_ID=$(body_of "$BK" | jq -r .id)
RS=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$DST/backups/$BK_ID/restore" "${AUTH_H[@]}")
check_code "POST /backups/:id/restore lama -> 200" 200 "$(code_of "$RS")"
R=$(curl -s "$BASE/api/v1/$DST/tables/books?limit=100" "${DST_API_H[@]}")
check "sesudah restore lama: 5 books tetap ada" "[ \"$(echo "$R" | jq -r .count)\" = 5 ]"

say "13. CLI backup export / import"
HOME_TMP="$(mktemp -d)"
export HOME="$HOME_TMP"
CLI="node $REPO/cli/bin/forgebase.mjs"
$CLI login --url "$BASE" --email "$EMAIL" --password "$PASSWD" >>"$LOG" 2>&1
CLI_LOGIN_RC=$?
check "CLI login" "[ \"$CLI_LOGIN_RC\" = 0 ] && [ -f \"$HOME_TMP/.forgebaserc\" ]"
rm -f "$LOG_DIR/cli-export.json"
$CLI backup export --project "$DST" --file "$LOG_DIR/cli-export.json" >>"$LOG" 2>&1
check "CLI backup export menulis file" "[ -f \"$LOG_DIR/cli-export.json\" ] && [ \"$(jq -r .format "$LOG_DIR/cli-export.json")\" = forgebase-project-export ]"
$CLI backup import --create "BS Backup CLI" --file "$LOG_DIR/cli-export.json" >>"$LOG" 2>&1
CLI_RC=$?
check "CLI backup import --create berhasil" "[ \"$CLI_RC\" = 0 ]"
CLI_REF=$(curl -s "$BASE/projects" "${AUTH_H[@]}" | jq -r '.[] | select(.name=="BS Backup CLI") | .ref')
check "proyek CLI ditemukan" "[ -n \"$CLI_REF\" ] && [ \"$CLI_REF\" != null ]"
if [ -n "$CLI_REF" ] && [ "$CLI_REF" != null ]; then
  CLI_KEYS=$(curl -s "$BASE/projects/$CLI_REF/keys" "${AUTH_H[@]}")
  CLI_APIKEY=$(echo "$CLI_KEYS" | jq -r .apiKey)
  R=$(curl -s "$BASE/api/v1/$CLI_REF/tables/books?limit=100" -H "apikey: $CLI_APIKEY")
  check "proyek CLI: 5 books (termasuk Bab Baru)" "[ \"$(echo "$R" | jq -r .count)\" = 5 ]"
  C=$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$BASE/projects/$CLI_REF" "${AUTH_H[@]}")
  check_code "bersihkan proyek CLI" 204 "$C"
fi
export HOME="$HOME"

say "14. Bersih-bersih proyek tes"
C=$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$BASE/projects/$DST" "${AUTH_H[@]}")
check_code "hapus proyek target" 204 "$C"
C=$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$BASE/projects/$DST2" "${AUTH_H[@]}")
check_code "hapus proyek target ke-2" 204 "$C"

echo "==================================================" | tee -a "$LOG"
echo "HASIL: PASS=$PASS FAIL=$FAIL (log: $LOG)" | tee -a "$LOG"
if [ "$FAIL" -gt 0 ]; then
  echo "Tes gagal:" | tee -a "$LOG"
  printf ' - %s\n' "${FAILED_TESTS[@]}" | tee -a "$LOG"
  exit 1
fi
echo "SEMUA CEK LOLOS" | tee -a "$LOG"
exit 0
