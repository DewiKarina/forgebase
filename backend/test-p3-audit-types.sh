#!/usr/bin/env bash
# ForgeBase Fase 3 item 18 — E2E test: audit trail data end-user +
# tipe kolom baru (numeric / date / bigint).
#
# Men-start SATU server terhadap Postgres lokal (DB di bawah):
#   - server utama :3118 (npx tsx src/index.ts) — REST + tulis audit
#     + GET /api/v1/:ref/data-audit (hook registerDataAuditRoutes
#     sudah diterapkan di src/index.ts; harness sementara sudah dihapus).
#
# Usage: ./test-p3-audit-types.sh   (dari backend/, atau di mana saja)
#
# Env overrides: PORT (default 3118), DATABASE_URL, FORGE_JWT_SECRET.
set -u
REPO="$(cd "$(dirname "$0")/.." && pwd)"
BACKEND="$REPO/backend"
PORT="${PORT:-3118}"
BASE="http://127.0.0.1:$PORT"
export DATABASE_URL="${DATABASE_URL:-postgres://forgebase:forgebase123@localhost:5432/forgebase_p3_18}"
export FORGE_JWT_SECRET="${FORGE_JWT_SECRET:-test-secret-for-local-p3-18-only-0123456789abcdef}"
export PORT
LOG_DIR="$HOME/workspace/forgebase-p3-18-tests"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/test-p3-audit-types.log"
: > "$LOG"
PASS=0; FAIL=0; FAILED_TESTS=()

say() { echo "### $*" | tee -a "$LOG"; }
note() { echo "$*" | tee -a "$LOG"; }
check() { # check "<nama>" "<kondisi shell>"
  if eval "$2"; then echo "PASS: $1" | tee -a "$LOG"; PASS=$((PASS+1));
  else echo "FAIL: $1" | tee -a "$LOG"; FAIL=$((FAIL+1)); FAILED_TESTS+=("$1"); fi
}
code_of() { echo "$1" | tail -1; }
body_of() { echo "$1" | sed '$d'; }
psqlq() { psql "$DATABASE_URL" -tA -q -c "$1"; }

# --- siapkan DB (pola skrip realtime/oauth: user forgebase tidak bisa
# CREATE DATABASE, jadi buat lewat postgres; tanpa ini server gagal
# start dengan 3D000 database does not exist di cell yang DB-nya
# belum pernah dibuat) -------------------------------------------
DB_NAME="${DATABASE_URL##*/}"
sudo -u postgres psql -c "DROP DATABASE IF EXISTS $DB_NAME" >> "$LOG" 2>&1 || { echo "drop DB gagal; lihat $LOG"; exit 1; }
sudo -u postgres psql -c "CREATE DATABASE $DB_NAME OWNER forgebase" >> "$LOG" 2>&1 || { echo "create DB gagal; lihat $LOG"; exit 1; }

# --- start servers ------------------------------------------------------
say "0. Start server utama :$PORT"
# setsid: server jadi pemimpin process group sendiri, supaya trap
# membunuh juga child node-nya (kill pada wrapper npx/tsx saja
# meninggalkan server yatim yang mengunci port).
cd "$BACKEND"
SERVER_PID=""
cleanup() {
  [ -n "$SERVER_PID" ] && kill -- -$SERVER_PID 2>/dev/null || true
}
trap cleanup EXIT
setsid npx tsx src/index.ts > "$LOG_DIR/server.log" 2>&1 &
SERVER_PID=$!
for i in $(seq 1 30); do
  if curl -fsS "$BASE/health" >/dev/null 2>&1; then break; fi
  sleep 1
  if [ "$i" = 30 ]; then echo "server utama tidak naik; lihat $LOG_DIR/server.log"; exit 1; fi
done
note "server utama naik"
check "migrasi 024 tercatat" "[ \"$(psqlq "SELECT count(*) FROM forge.schema_migrations WHERE name='024_audit_trail.sql'")\" = 1 ]"
check "tabel forge.data_audit_log ada" "[ \"$(psqlq "SELECT count(*) FROM information_schema.tables WHERE table_schema='forge' AND table_name='data_audit_log'")\" = 1 ]"

# --- console user + project + end user ----------------------------------
say "1. Console signup + project + end-user signup"
EMAIL="p3audit-$(date +%s)@forgebase.local"
SIGNUP=$(curl -s -X POST "$BASE/auth/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"P3AuditPass12345\"}")
CTOKEN=$(echo "$SIGNUP" | jq -r .token)
PROJ=$(curl -s -X POST "$BASE/projects" -H "Authorization: Bearer $CTOKEN" -H 'Content-Type: application/json' -d '{"name":"P3 Audit Types"}')
REF=$(echo "$PROJ" | jq -r .ref)
APIKEY=$(echo "$PROJ" | jq -r .apiKey)
check "project dibuat (ref=$REF)" "[ -n \"$REF\" ] && [ \"$REF\" != null ] && [ -n \"$APIKEY\" ]"
UEMAIL="user-$(date +%s)@example.com"
USIGNUP=$(curl -s -X POST "$BASE/auth/$REF/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL\",\"password\":\"UserPass12345\"}")
UTOKEN=$(echo "$USIGNUP" | jq -r .token)
USER_ID=$(echo "$USIGNUP" | jq -r .user.id)
check "end-user signup" "[ -n \"$UTOKEN\" ] && [ \"$UTOKEN\" != null ]"

# --- tipe kolom baru: buat tabel ----------------------------------------
say "2. Buat tabel ledger (numeric/date/bigint) + validasi tipe ditolak"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/tables" -H "Authorization: Bearer $CTOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"ledger","columns":[{"name":"amount","type":"numeric","precision":10,"scale":2,"nullable":false},{"name":"rate","type":"numeric"},{"name":"day","type":"date","nullable":false},{"name":"big_id","type":"bigint","nullable":false},{"name":"note","type":"text"}]}')
check "tabel ledger dibuat (201)" "[ \"$(code_of "$R")\" = 201 ]"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/tables" -H "Authorization: Bearer $CTOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"bad1","columns":[{"name":"x","type":"array"}]}')
check "tipe array ditolak (400)" "[ \"$(code_of "$R")\" = 400 ]"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/tables" -H "Authorization: Bearer $CTOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"bad2","columns":[{"name":"x","type":"numeric","scale":2}]}')
check "numeric scale tanpa precision ditolak (400)" "[ \"$(code_of "$R")\" = 400 ]"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/tables" -H "Authorization: Bearer $CTOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"bad3","columns":[{"name":"x","type":"numeric","precision":0}]}')
check "numeric precision 0 ditolak (400)" "[ \"$(code_of "$R")\" = 400 ]"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/tables" -H "Authorization: Bearer $CTOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"bad4","columns":[{"name":"x","type":"integer","precision":5}]}')
check "precision di kolom integer ditolak (400)" "[ \"$(code_of "$R")\" = 400 ]"
check "tipe fisik Postgres benar" "[ \"$(psqlq "SELECT data_type FROM information_schema.columns WHERE table_schema='p_$REF' AND table_name='ledger' AND column_name='amount'")\" = numeric ] && [ \"$(psqlq "SELECT data_type FROM information_schema.columns WHERE table_schema='p_$REF' AND table_name='ledger' AND column_name='day'")\" = date ] && [ \"$(psqlq "SELECT data_type FROM information_schema.columns WHERE table_schema='p_$REF' AND table_name='ledger' AND column_name='big_id'")\" = bigint ]"
check "numeric(10,2) tersimpan di registry" "psqlq \"SELECT columns::text FROM forge.project_tables WHERE project_ref='$REF' AND table_name='ledger'\" | grep -q '\"precision\": 10'"

# policy: end-user boleh baca/tulis ledger (default-deny pasca 015)
for op in select insert update delete; do
  curl -s -o /dev/null -X POST "$BASE/api/v1/$REF/tables/ledger/policies" -H "Authorization: Bearer $CTOKEN" -H 'Content-Type: application/json' \
    -d "{\"role\":\"authenticated\",\"operation\":\"$op\",\"allowed\":true}"
done

# --- insert + serialisasi ----------------------------------------------
say "3. Insert baris (service key) + serialisasi bigint/date/numeric"
BIG="9007199254740993"  # 2^53+1 — di atas Number aman JS
R1=$(curl -s -X POST "$BASE/api/v1/$REF/tables/ledger" -H "apikey: $APIKEY" -H 'Content-Type: application/json' \
  -d "{\"amount\":\"1234.56\",\"rate\":0.15,\"day\":\"2026-12-02\",\"big_id\":\"$BIG\",\"note\":\"baris besar\"}")
ID1=$(echo "$R1" | jq -r .id)
check "insert 1 (id ada)" "[ -n \"$ID1\" ] && [ \"$ID1\" != null ]"
check "bigint besar kembali sebagai string utuh" "[ \"$(echo "$R1" | jq -r .big_id)\" = \"$BIG\" ]"
check "date kembali YYYY-MM-DD" "[ \"$(echo "$R1" | jq -r .day)\" = 2026-12-02 ]"
check "numeric kembali sebagai string presisi" "[ \"$(echo "$R1" | jq -r .amount)\" = 1234.56 ]"
R2=$(curl -s -X POST "$BASE/api/v1/$REF/tables/ledger" -H "apikey: $APIKEY" -H 'Content-Type: application/json' \
  -d "{\"amount\":99.9,\"rate\":\"0.5\",\"day\":\"2026-11-30\",\"big_id\":42,\"note\":\"baris kecil\"}")
ID2=$(echo "$R2" | jq -r .id)
check "insert 2 (bigint angka kecil + numeric angka) ok" "[ -n \"$ID2\" ] && [ \"$ID2\" != null ] && [ \"$(echo "$R2" | jq -r .big_id)\" = 42 ]"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/tables/ledger" -H "apikey: $APIKEY" -H 'Content-Type: application/json' \
  -d '{"amount":1,"day":"2026-02-30","big_id":1}')
check "date tidak valid 2026-02-30 ditolak (400)" "[ \"$(code_of "$R")\" = 400 ]"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/tables/ledger" -H "apikey: $APIKEY" -H 'Content-Type: application/json' \
  -d '{"amount":1,"day":"2026-12-02","big_id":9007199254740993}')
check "bigint besar sebagai angka JSON ditolak (400)" "[ \"$(code_of "$R")\" = 400 ]"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/tables/ledger" -H "apikey: $APIKEY" -H 'Content-Type: application/json' \
  -d '{"amount":"abc","day":"2026-12-02","big_id":1}')
check "numeric bukan angka ditolak (400)" "[ \"$(code_of "$R")\" = 400 ]"

# --- select / order / filter -------------------------------------------
say "4. Select + order + filter pada ketiga tipe"
R=$(curl -s "$BASE/api/v1/$REF/tables/ledger?order=big_id.desc" -H "apikey: $APIKEY")
check "order big_id desc: besar dulu" "[ \"$(echo "$R" | jq -r '.data[0].big_id')\" = \"$BIG\" ]"
R=$(curl -s "$BASE/api/v1/$REF/tables/ledger?order=day.asc" -H "apikey: $APIKEY")
check "order day asc: 11-30 dulu" "[ \"$(echo "$R" | jq -r '.data[0].day')\" = 2026-11-30 ]"
R=$(curl -s "$BASE/api/v1/$REF/tables/ledger?amount=gt.100" -H "apikey: $APIKEY")
check "filter amount gt.100 -> 1" "[ \"$(echo "$R" | jq -r .count)\" = 1 ]"
R=$(curl -s "$BASE/api/v1/$REF/tables/ledger?day=eq.2026-12-02" -H "apikey: $APIKEY")
check "filter day eq -> 1" "[ \"$(echo "$R" | jq -r .count)\" = 1 ]"
R=$(curl -s "$BASE/api/v1/$REF/tables/ledger?big_id=gt.9007199254740992" -H "apikey: $APIKEY")
check "filter big_id gt 2^53 -> 1" "[ \"$(echo "$R" | jq -r .count)\" = 1 ]"
R=$(curl -s "$BASE/api/v1/$REF/tables/ledger?big_id=in.($BIG,42)" -H "apikey: $APIKEY")
check "filter big_id in.(besar,42) -> 2" "[ \"$(echo "$R" | jq -r .count)\" = 2 ]"
R=$(curl -s -w '\n%{http_code}' "$BASE/api/v1/$REF/tables/ledger?big_id=eq.abc" -H "apikey: $APIKEY")
check "filter big_id bukan angka -> 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(curl -s -w '\n%{http_code}' "$BASE/api/v1/$REF/tables/ledger?day=eq.2026-02-30" -H "apikey: $APIKEY")
check "filter day tidak valid -> 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(curl -s -w '\n%{http_code}' "$BASE/api/v1/$REF/tables/ledger?amount=eq.xyz" -H "apikey: $APIKEY")
check "filter amount bukan angka -> 400" "[ \"$(code_of "$R")\" = 400 ]"

# --- update / delete + audit via psql -----------------------------------
say "5. PATCH + DELETE, lalu periksa forge.data_audit_log langsung"
R=$(curl -s "$BASE/api/v1/$REF/tables/ledger?id=eq.$ID1" -H "apikey: $APIKEY" -X PATCH -H 'Content-Type: application/json' -d '{"amount":"2000.00","note":"diubah"}')
check "PATCH 1 baris" "[ \"$(echo "$R" | jq -r 'length')\" = 1 ]"
check "PATCH day tetap YYYY-MM-DD" "[ \"$(echo "$R" | jq -r '.[0].day')\" = 2026-12-02 ]"
R=$(curl -s "$BASE/api/v1/$REF/tables/ledger?id=eq.$ID2" -H "apikey: $APIKEY" -X DELETE)
check "DELETE 1 baris" "[ \"$(echo "$R" | jq -r .deleted)\" = 1 ]"
check "audit: 2 insert tercatat" "[ \"$(psqlq "SELECT count(*) FROM forge.data_audit_log WHERE project_ref='$REF' AND table_name='ledger' AND action='insert'")\" = 2 ]"
check "audit: 1 update tercatat" "[ \"$(psqlq "SELECT count(*) FROM forge.data_audit_log WHERE project_ref='$REF' AND table_name='ledger' AND action='update'")\" = 1 ]"
check "audit: 1 delete tercatat" "[ \"$(psqlq "SELECT count(*) FROM forge.data_audit_log WHERE project_ref='$REF' AND table_name='ledger' AND action='delete'")\" = 1 ]"
check "audit update: before.amount 1234.56, after.amount 2000.00" "[ \"$(psqlq "SELECT (before->>'amount') || '/' || (after->>'amount') FROM forge.data_audit_log WHERE project_ref='$REF' AND action='update' ORDER BY created_at DESC LIMIT 1")\" = 1234.56/2000.00 ]"
check "audit delete: before.big_id 42, after null" "[ \"$(psqlq "SELECT (before->>'big_id') || '/' || coalesce(after::text,'NULL') FROM forge.data_audit_log WHERE project_ref='$REF' AND action='delete' ORDER BY created_at DESC LIMIT 1")\" = 42/NULL ]"
check "audit insert: actor service, row_id = id baris" "[ \"$(psqlq "SELECT actor_type || '/' || (row_id = '$ID1')::text FROM forge.data_audit_log WHERE project_ref='$REF' AND action='insert' AND row_id='$ID1'")\" = service/true ]"
check "audit insert: after.big_id string utuh 2^53+1" "[ \"$(psqlq "SELECT after->>'big_id' FROM forge.data_audit_log WHERE project_ref='$REF' AND action='insert' AND row_id='$ID1'")\" = $BIG ]"
check "audit read: ada entri read ringkas (row_count, tanpa isi)" "[ \"$(psqlq "SELECT count(*) FROM forge.data_audit_log WHERE project_ref='$REF' AND table_name='ledger' AND action='read' AND row_count IS NOT NULL AND before IS NULL AND after IS NULL")\" -ge 1 ]"
check "audit read: filter tersimpan" "[ \"$(psqlq "SELECT count(*) FROM forge.data_audit_log WHERE project_ref='$REF' AND action='read' AND filter LIKE '%big_id%'")\" -ge 1 ]"

# --- actor authenticated (end-user JWT) ---------------------------------
say "6. Tulis + baca sebagai end-user (actor authenticated)"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/tables/ledger" -H "Authorization: Bearer $UTOKEN" -H 'Content-Type: application/json' \
  -d '{"amount":"5.00","rate":1,"day":"2026-12-01","big_id":7,"note":"dari user"}')
check "end-user insert 201" "[ \"$(code_of "$R")\" = 201 ]"
ID3=$(body_of "$R" | jq -r .id)
curl -s -o /dev/null "$BASE/api/v1/$REF/tables/ledger?day=eq.2026-12-01" -H "Authorization: Bearer $UTOKEN"
check "audit end-user insert: actor authenticated + user id" "[ \"$(psqlq "SELECT actor_type || '/' || actor_id FROM forge.data_audit_log WHERE project_ref='$REF' AND action='insert' AND row_id='$ID3'")\" = authenticated/$USER_ID ]"
check "audit end-user insert: actor_email cocok" "[ \"$(psqlq "SELECT actor_email FROM forge.data_audit_log WHERE project_ref='$REF' AND action='insert' AND row_id='$ID3'")\" = $UEMAIL ]"
check "audit end-user read: actor authenticated" "[ \"$(psqlq "SELECT count(*) FROM forge.data_audit_log WHERE project_ref='$REF' AND action='read' AND actor_type='authenticated' AND actor_id='$USER_ID'")\" -ge 1 ]"

# --- upsert: audit update dengan before ----------------------------------
say "7. Upsert (on_conflict=id) dicatat sebagai update + before benar"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/tables/ledger?on_conflict=id" -H "apikey: $APIKEY" -H 'Content-Type: application/json' \
  -d "{\"id\":\"$ID1\",\"amount\":\"3000.00\",\"rate\":0.15,\"day\":\"2026-12-02\",\"big_id\":\"$BIG\",\"note\":\"upsert\"}")
check "upsert update -> 200" "[ \"$(code_of "$R")\" = 200 ]"
check "audit upsert: update ke-2, before.amount 2000.00 after 3000.00" "[ \"$(psqlq "SELECT (before->>'amount') || '/' || (after->>'amount') FROM forge.data_audit_log WHERE project_ref='$REF' AND action='update' AND row_id='$ID1' ORDER BY created_at DESC LIMIT 1")\" = 2000.00/3000.00 ]"

# --- truncation payload >7KB --------------------------------------------
say "8. Baris >7KB: audit after dipotong + truncated=true"
HUGE=$(python3 -c "print('x'*8000)")
R=$(curl -s -X POST "$BASE/api/v1/$REF/tables/ledger" -H "apikey: $APIKEY" -H 'Content-Type: application/json' \
  -d "{\"amount\":\"1.00\",\"day\":\"2026-12-03\",\"big_id\":9,\"note\":\"$HUGE\"}")
ID4=$(echo "$R" | jq -r .id)
check "insert baris besar ok" "[ -n \"$ID4\" ] && [ \"$ID4\" != null ]"
check "audit baris besar: truncated=true + after marker" "[ \"$(psqlq "SELECT truncated::text || '/' || (after->>'truncated') FROM forge.data_audit_log WHERE project_ref='$REF' AND action='insert' AND row_id='$ID4'")\" = true/true ]"

# --- endpoint baca audit (server utama :3118) ---------------------------
say "9. GET /api/v1/:ref/data-audit"
R=$(curl -s "$BASE/api/v1/$REF/data-audit?table=ledger&action=insert" -H "Authorization: Bearer $CTOKEN")
check "owner: filter table+action=insert" "[ \"$(echo "$R" | jq -r .count)\" = 4 ]"
R=$(curl -s "$BASE/api/v1/$REF/data-audit?table=ledger&actor_type=authenticated" -H "Authorization: Bearer $CTOKEN")
check "owner: filter actor_type=authenticated -> 2 (insert+read user)" "[ \"$(echo "$R" | jq -r .count)\" = 2 ]"
R=$(curl -s "$BASE/api/v1/$REF/data-audit?table=ledger&actor=$USER_ID" -H "Authorization: Bearer $CTOKEN")
check "owner: filter actor=<user id> -> 2" "[ \"$(echo "$R" | jq -r .count)\" = 2 ]"
R=$(curl -s "$BASE/api/v1/$REF/data-audit?table=ledger&row_id=$ID1" -H "Authorization: Bearer $CTOKEN")
check "owner: filter row_id -> insert+2 update+read? (semua aksi baris itu)" "[ \"$(echo "$R" | jq -r .count)\" -ge 3 ]"
R=$(curl -s "$BASE/api/v1/$REF/data-audit?table=ledger&limit=1" -H "Authorization: Bearer $CTOKEN")
check "owner: paginasi limit=1" "[ \"$(echo "$R" | jq -r '.data | length')\" = 1 ] && [ \"$(echo "$R" | jq -r .limit)\" = 1 ]"
R=$(curl -s -w '\n%{http_code}' "$BASE/api/v1/$REF/data-audit?table=ledger&action=nope" -H "Authorization: Bearer $CTOKEN")
check "owner: action filter invalid -> 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(curl -s -w '\n%{http_code}' "$BASE/api/v1/$REF/data-audit?table=ledger")
check "anon (tanpa token) -> 401" "[ \"$(code_of "$R")\" = 401 ]"
R=$(curl -s -w '\n%{http_code}' "$BASE/api/v1/$REF/data-audit?table=ledger" -H "apikey: $APIKEY")
check "api key proyek (bukan console) -> 401" "[ \"$(code_of "$R")\" = 401 ]"
EMAIL2="p3audit-lain-$(date +%s)@forgebase.local"
SIGNUP2=$(curl -s -X POST "$BASE/auth/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL2\",\"password\":\"P3AuditPass12345\"}")
CTOKEN2=$(echo "$SIGNUP2" | jq -r .token)
R=$(curl -s -w '\n%{http_code}' "$BASE/api/v1/$REF/data-audit?table=ledger" -H "Authorization: Bearer $CTOKEN2")
check "console user lain (non-pemilik) -> 404" "[ \"$(code_of "$R")\" = 404 ]"
check "audit console lama (forge.audit_log) tidak berubah format" "[ \"$(psqlq "SELECT count(*) FROM forge.audit_log WHERE project_ref='$REF' AND action='table.create'")\" -ge 1 ]"

echo
echo "AUDIT+TYPES: PASS=$PASS FAIL=$FAIL"
[ ${#FAILED_TESTS[@]} -gt 0 ] && printf 'Gagal: %s\n' "${FAILED_TESTS[@]}"
[ "$FAIL" = 0 ]
