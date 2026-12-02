#!/usr/bin/env bash
# ForgeBase Fase 2 item 11 + 13 — E2E test: CORS allowlist per proyek +
# rate limit per proyek/key + migrasi berversi (checksum + backfill).
#
# Men-start backend sendiri di :3004 melawan Postgres lokal. TIDAK
# menyentuh DB/proyek lain: memakai DB forgebase_p2_limits (fresh) dan
# forgebase_p2_limits_legacy (simulasi DB lama pra-pelacak).
#
# Usage: ./test-p2-limits.sh   (dari backend/ salinan p2-limits)
#
# Env overrides: PORT (default 3004), DATABASE_URL (default
#   postgres://forgebase:forgebase123@localhost:5432/forgebase_p2_limits),
#   LEGACY_DATABASE_URL (default .../forgebase_p2_limits_legacy),
#   FORGE_JWT_SECRET (default nilai tes lokal). DB legacy dibuat dari
#   tree backend commit 760dbf2b (git archive) — migrate.ts LAMA yang
#   belum punya pelacak — bukan dari repo kerja saat ini.
# Keluar 0 bila semua cek lolos, 1 bila ada yang gagal.
set -u
BACKEND="$(cd "$(dirname "$0")" && pwd)"
REPO="$(dirname "$BACKEND")"
# Jumlah file migrasi di repo ini (berubah saat migrasi baru ditambah —
# jangan hardcode 16/21 di cek-cek bawah).
N_MIG=$(ls "$BACKEND/migrations/"*.sql | wc -l)
# Migrasi Fase 2 (bernopol >=018) belum ada di DB legacy, jadi saat
# backfill mereka DIJALANKAN (bukan di-backfill). 2 migrasi dasar tanpa
# marker (012 no-op + 015 seed) juga selalu dijalankan.
N_P2=$(ls "$BACKEND/migrations/"*.sql | grep -cE '/0(18|19|[2-9][0-9])_')
NAP_EXPECT=$((2 + N_P2))
PORT="${PORT:-3004}"
BASE="http://127.0.0.1:$PORT"
export DATABASE_URL="${DATABASE_URL:-postgres://forgebase:forgebase123@localhost:5432/forgebase_p2_limits}"
LEGACY_DATABASE_URL="${LEGACY_DATABASE_URL:-postgres://forgebase:forgebase123@localhost:5432/forgebase_p2_limits_legacy}"
export FORGE_JWT_SECRET="${FORGE_JWT_SECRET:-test-secret-1234567890abcdef1234567890abcdef}"
export PORT
LOG_DIR="$HOME/workspace/forgebase-p2-limits-tests"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/test-p2-limits.log"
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
  # `npx tsx` men-start node sebagai proses anak terpisah; membunuh npx
  # SAJA tidak mematikan server (anak yatim tetap memegang port — ini
  # yang membuat health check dijawab server basi dan log dicek sebelum
  # server baru sempat menulis). Bunuh apa pun yang masih listen di
  # $PORT, lalu tunggu sampai port benar-benar bebas.
  for _ in $(seq 1 10); do
    local lpid
    lpid=$(ss -ltnp 2>/dev/null | grep ":$PORT " | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2 || true)
    [ -z "$lpid" ] && break
    kill "$lpid" 2>/dev/null || true
    sleep 1
  done
  if ss -ltnp 2>/dev/null | grep -q ":$PORT "; then
    echo "WARN: port $PORT masih terpegang setelah stop_server" | tee -a "$LOG"
  fi
}
trap stop_server EXIT

# start_server "<db-url>" "<log-suffix>" — men-start backend di :$PORT,
# menunggu /health (maks 30 dtk). Gagal -> FAIL + exit 1.
start_server() {
  local db_url="$1" suffix="$2"
  local slog="$LOG_DIR/server-$suffix.log"
  : > "$slog"
  cd "$BACKEND"
  DATABASE_URL="$db_url" RATE_LIMIT_GLOBAL=100000 RATE_LIMIT_PROJECT_PER_MINUTE=300 \
    STORAGE_DIR="$LOG_DIR/storage-$suffix" \
    npx tsx src/index.ts > "$slog" 2>&1 &
  SERVER_PID=$!
  for i in $(seq 1 30); do
    if curl -fsS "$BASE/health" >/dev/null 2>&1 && grep -q 'listening on' "$slog" 2>/dev/null; then break; fi
    sleep 1
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
      echo "FAIL: server ($suffix) mati saat start; lihat $slog" | tee -a "$LOG"
      tail -n 20 "$slog" | tee -a "$LOG"
      FAIL=$((FAIL+1)); FAILED_TESTS+=("server $suffix gagal start")
      SERVER_PID=""
      return 1
    fi
    if [ "$i" = 30 ]; then echo "FAIL: server ($suffix) tidak kunjung up; lihat $slog" | tee -a "$LOG"; FAIL=$((FAIL+1)); return 1; fi
  done
  note "server ($suffix) up (pid $SERVER_PID), log $slog"
  return 0
}

# ensure_db "<db-url>" — buat DB bila belum ada (via su postgres bila
# tersedia); bila DB sudah ada, kosongkan skema forge/vault DAN semua
# skema per-proyek p_* supaya tes mulai dari keadaan fresh. (Tanpa
# drop p_*, tabel fisik dari run sebelumnya membuat create table
# menjawab 409 sementara registry forge.project_tables kosong — GET
# lalu 404.)
# CATATAN: SQL drop ditulis ke file sementara dan dijalankan dengan
# `psql -f`, BUKAN `psql -c "..."` — blok DO memakai dollar-quote
# `$$` yang akan mengembang menjadi PID bila melewati dua lapis shell
# (`su -c "..."`), merusak seluruh perintah (pernah terjadi: `DO 42198
# DECLARE...`, tidak ada skema yang ter-drop). Gagal total -> exit 1.
ensure_db() {
  local url="$1" db="${1##*/}"
  local drop_file
  drop_file=$(mktemp /tmp/p2-drop-XXXXXX.sql)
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
    # Kosongkan bila sudah ada isinya (fresh untuk tes ini).
    su postgres -c "psql -d $db -f $drop_file" >/dev/null 2>&1 || true
    rm -f "$drop_file"
    return 0
  fi
  # Fallback tanpa akses superuser: kosongkan skema lewat URL itu sendiri.
  psql "$url" -f "$drop_file" >/dev/null 2>&1 || {
    rm -f "$drop_file"
    echo "FAIL: tidak bisa menyiapkan DB $db (butuh akses postgres)" | tee -a "$LOG"; exit 1; }
  rm -f "$drop_file"
}

mig_count() { # mig_count "<db-url>" -> jumlah baris forge.schema_migrations
  psql "$1" -tA -c "SELECT count(*) FROM forge.schema_migrations;" 2>/dev/null | tr -d ' '
}

# =====================================================================
say "0. tsc --noEmit harus lolos"
cd "$BACKEND"
if npx tsc --noEmit >>"$LOG" 2>&1; then echo "PASS: tsc --noEmit lolos" | tee -a "$LOG"; PASS=$((PASS+1));
else echo "FAIL: tsc --noEmit" | tee -a "$LOG"; FAIL=$((FAIL+1)); FAILED_TESTS+=("tsc --noEmit"); fi

# =====================================================================
say "1. DB fresh: server start menjalankan migrasi otomatis"
ensure_db "$DATABASE_URL"
start_server "$DATABASE_URL" fresh || { echo "ABORT: server fresh gagal start" | tee -a "$LOG"; exit 1; }
check "$N_MIG migrasi tercatat di forge.schema_migrations" "[ \"$(mig_count "$DATABASE_URL")\" = $N_MIG ]"
check "tabel pelacak punya kolom checksum + applied_at" \
  "psql \"$DATABASE_URL\" -tA -c \"SELECT column_name FROM information_schema.columns WHERE table_schema='forge' AND table_name='schema_migrations' ORDER BY 1;\" | grep -q checksum && psql \"$DATABASE_URL\" -tA -c \"SELECT column_name FROM information_schema.columns WHERE table_schema='forge' AND table_name='schema_migrations' ORDER BY 1;\" | grep -q applied_at"
check "log fresh: ${N_MIG}x 'migration ... applied'" \
  "[ \"\$(grep -c 'migration .* applied\$' \"$LOG_DIR/server-fresh.log\")\" = $N_MIG ]"

say "2. Restart: migrasi yang sudah teraplikasi TIDAK dijalankan ulang"
stop_server
start_server "$DATABASE_URL" fresh-restart || { echo "ABORT: server restart gagal start" | tee -a "$LOG"; exit 1; }
check "log restart: ${N_MIG}x 'already applied, skipping'" \
  "[ \"\$(grep -c 'already applied, skipping' \"$LOG_DIR/server-fresh-restart.log\")\" = $N_MIG ]"
check "log restart: 0x 'migration ... applied' (tidak ada yang diulang)" \
  "[ \"\$(grep -c 'migration .* applied\$' \"$LOG_DIR/server-fresh-restart.log\" || true)\" = 0 ]"
check "jumlah tercatat tetap $N_MIG setelah restart" "[ \"$(mig_count "$DATABASE_URL")\" = $N_MIG ]"

# =====================================================================
say "3. Item 11 — setup: console user + 2 proyek + tabel"
EMAIL="p2limits-$(date +%s)@forgebase.local"
SIGNUP=$(curl -s -X POST "$BASE/auth/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"P2Limits123456\"}")
TOKEN=$(echo "$SIGNUP" | jq -r .token)
check "console signup berhasil" "[ -n \"$TOKEN\" ] && [ \"$TOKEN\" != null ]"
PROJA=$(curl -s -X POST "$BASE/projects" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"name":"Proj A"}')
PROJB=$(curl -s -X POST "$BASE/projects" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"name":"Proj B"}')
REFA=$(echo "$PROJA" | jq -r .ref); KEYA=$(echo "$PROJA" | jq -r .apiKey)
REFB=$(echo "$PROJB" | jq -r .ref); KEYB=$(echo "$PROJB" | jq -r .apiKey)
check "proyek A + B dibuat" "[ -n \"$REFA\" ] && [ \"$REFA\" != null ] && [ -n \"$REFB\" ] && [ \"$REFB\" != null ]"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REFA/tables" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"name":"todos","columns":[{"name":"title","type":"text","nullable":false}]}')
check_code "tabel todos proyek A" 201 "$(code_of "$R")"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REFB/tables" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"name":"todos","columns":[{"name":"title","type":"text","nullable":false}]}')
check_code "tabel todos proyek B" 201 "$(code_of "$R")"

say "4. Item 11 — validasi pengaturan CORS / rate limit"
R=$(curl -s -w '\n%{http_code}' -X PUT "$BASE/api/v1/$REFA/settings" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"allowed_origins":["*"]}')
check_code "allowed_origins ['*'] ditolak 400" 400 "$(code_of "$R")"
R=$(curl -s -w '\n%{http_code}' -X PUT "$BASE/api/v1/$REFA/settings" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"allowed_origins":["https://app.example.com/x"]}')
check_code "allowed_origins dengan path ditolak 400" 400 "$(code_of "$R")"
R=$(curl -s -w '\n%{http_code}' -X PUT "$BASE/api/v1/$REFA/settings" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"rate_limit_per_minute":0}')
check_code "rate_limit_per_minute 0 ditolak 400" 400 "$(code_of "$R")"
R=$(curl -s -X PUT "$BASE/api/v1/$REFA/settings" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"allowed_origins":["https://app.example.com"],"rate_limit_per_minute":5}')
echo "$R" > "$LOG_DIR/settings-a.json"
check "PUT settings A: allowlist + limit 5 tersimpan" "jq -e '.allowed_origins == [\"https://app.example.com\"] and .rate_limit_per_minute == 5' \"$LOG_DIR/settings-a.json\" >/dev/null"
R=$(curl -s "$BASE/api/v1/$REFB/settings" -H "Authorization: Bearer $TOKEN")
echo "$R" > "$LOG_DIR/settings-b.json"
check "GET settings B: default allowlist [] + limit null" "jq -e '.allowed_origins == [] and .rate_limit_per_minute == null' \"$LOG_DIR/settings-b.json\" >/dev/null"

say "5. Item 11 — CORS: origin tak terdaftar ditolak, terdaftar diizinkan"
# Preflight = OPTIONS; header ACAO yang dicari di respons.
acao_of() { # acao_of "<url>" "<origin>" -> nilai ACAO (kosong bila tidak ada)
  curl -s -D - -o /dev/null -X OPTIONS "$1" -H "Origin: $2" -H "Access-Control-Request-Method: GET" \
    | grep -i '^access-control-allow-origin:' | head -1 | tr -d '\r' | sed 's/^[^:]*: *//'
}
check "preflight origin jahat di A: TANPA ACAO" "[ -z \"$(acao_of "$BASE/api/v1/$REFA/tables/todos" "https://evil.example.com")\" ]"
check "preflight origin terdaftar di A: ACAO=https://app.example.com" \
  "[ \"$(acao_of "$BASE/api/v1/$REFA/tables/todos" "https://app.example.com")\" = \"https://app.example.com\" ]"
check "preflight origin A di B (tidak terdaftar di B): TANPA ACAO" \
  "[ -z \"$(acao_of "$BASE/api/v1/$REFB/tables/todos" "https://app.example.com")\" ]"
check "preflight localhost (konsol dev) di B: ACAO tetap ada (konsol tidak diblokir)" \
  "[ \"$(acao_of "$BASE/api/v1/$REFB/tables/todos" "http://localhost:5173")\" = \"http://localhost:5173\" ]"
# Request biasa (bukan preflight) dengan Origin terdaftar di B/lokalhost:
# ACAO harus ikut di respons GET data-plane.
R=$(curl -s -D - -o /dev/null "$BASE/api/v1/$REFB/tables/todos" -H "apikey: $KEYB" -H "Origin: http://localhost:5173")
echo "$R" > "$LOG_DIR/get-b-headers.txt"
check "GET data-plane B dengan Origin localhost: ACAO ada" "grep -qi '^access-control-allow-origin: http://localhost:5173' \"$LOG_DIR/get-b-headers.txt\""

say "6. Item 11 — rate limit per proyek (A limit 5, B default 300)"
# Sampai titik ini proyek A BELUM pernah dipakai data-plane (hanya
# OPTIONS, yang tidak dihitung) — jadi 5 GET pertama harus 200.
CODES=""
for i in 1 2 3 4 5 6 7; do
  CODES="$CODES $(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/$REFA/tables/todos" -H "apikey: $KEYA")"
done
note "hammer A (7x):$CODES"
check "proyek A: 5x 200 lalu 429 429 (limit 5 ditegakkan)" "[ \"$CODES\" = ' 200 200 200 200 200 429 429' ]"
curl -s -D "$LOG_DIR/ratelimit-429-headers.txt" -o "$LOG_DIR/ratelimit-429-body.txt" "$BASE/api/v1/$REFA/tables/todos" -H "apikey: $KEYA"
check "respons 429 A membawa header Retry-After" "grep -qi '^retry-after:' \"$LOG_DIR/ratelimit-429-headers.txt\""
check "respons 429 A menyebut proyek + batasnya" "grep -qi 'rate limit exceeded for project' \"$LOG_DIR/ratelimit-429-body.txt\""
RB=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/$REFB/tables/todos" -H "apikey: $KEYB")
check_code "proyek B tetap 200 setelah A habis (isolasi antar proyek)" 200 "$RB"
RC=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/$REFA/settings" -H "Authorization: Bearer $TOKEN")
check_code "konsol GET settings A tetap 200 (manajemen konsol bukan data-plane)" 200 "$RC"

say "7. Item 11 — limit auth tetap ada (ember RATE_LIMIT_AUTH)"
# Ember auth: 100/menit/IP (sudah dipakai sebagian oleh signup di atas).
# Dipukul lewat POST /auth/refresh dengan token invalid (murah: tanpa
# bcrypt — login salah ~0,5 dtk/req akan melewati jendela 1 menit
# sebelum ember habis, jadi tidak bisa dipakai untuk membuktikan limit).
# 110x refresh invalid harus menghasilkan minimal satu 429.
N429=0
for i in $(seq 1 110); do
  CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/auth/refresh" -H 'Content-Type: application/json' -d '{"refreshToken":"invalid-token"}')
  [ "$CODE" = 429 ] && N429=$((N429+1))
done
note "refresh invalid 110x: $N429 respons 429"
check "limit auth: ada respons 429 setelah ember habis" "[ \"$N429\" -ge 1 ]"

# =====================================================================
say "8. Item 13 — backfill DB legacy (dibuat migrate.ts LAMA, tanpa pelacak)"
stop_server
ensure_db "$LEGACY_DATABASE_URL"
# Migrasi lama = tree backend commit 760dbf2b (pra-pelacak, belum ada
# forge.schema_migrations). Repo kerja kini sudah berisi migrate.ts
# BARU, jadi legacy tidak bisa dibuat dari sana — ekstrak tree lama ke
# temp dir dan jalankan migrate.ts-nya dengan node_modules repo ini.
LEGACY_SRC="$LOG_DIR/legacy-backend-760dbf2b"
rm -rf "$LEGACY_SRC"; mkdir -p "$LEGACY_SRC"
git -C "$REPO" archive 760dbf2b backend | tar -x -C "$LEGACY_SRC"
# Temp dir tidak punya node_modules — symlink dari repo kerja supaya
# migrate.ts lama bisa resolve 'pg' dkk (hanya untuk menjalankan
# migrate lama; tidak mengubah repo kerja).
ln -s "$BACKEND/node_modules" "$LEGACY_SRC/backend/node_modules"
cd "$LEGACY_SRC/backend"
DATABASE_URL="$LEGACY_DATABASE_URL" 
  "$BACKEND/node_modules/.bin/tsx" src/migrate.ts >>"$LOG" 2>&1
check "DB legacy: tabel pelacak BELUM ada setelah migrate lama" \
  "! psql \"$LEGACY_DATABASE_URL\" -tA -c \"SELECT 1 FROM pg_tables WHERE schemaname='forge' AND tablename='schema_migrations';\" | grep -q 1"
check "DB legacy: forge.projects sudah ada (migrasi lama jalan)" \
  "psql \"$LEGACY_DATABASE_URL\" -tA -c \"SELECT 1 FROM pg_tables WHERE schemaname='forge' AND tablename='projects';\" | grep -q 1"
# Sekarang start server BARU melawan DB legacy itu.
start_server "$LEGACY_DATABASE_URL" legacy || { echo "ABORT: server legacy gagal start" | tee -a "$LOG"; exit 1; }
check "DB legacy: $N_MIG migrasi tercatat setelah start server baru" "[ \"$(mig_count "$LEGACY_DATABASE_URL")\" = $N_MIG ]"
NBF=$(grep -c 'backfilled (already applied on legacy DB' "$LOG_DIR/server-legacy.log" || true)
NAP=$(grep -c 'migration .* applied$' "$LOG_DIR/server-legacy.log" || true)
note "backfill legacy: $NBF backfilled, $NAP applied (dijalankan)"
check "backfill: 14 migrasi di-backfill tanpa dijalankan ulang" "[ \"$NBF\" = 14 ]"
check "backfill: migrasi tanpa marker + Fase 2 dijalankan ($NAP_EXPECT = 2 dasar + $N_P2 Fase 2)" "[ \"$NAP\" = $NAP_EXPECT ]"
check "DB legacy: tabel Fase 1 (rpc_authorizations) ada + server sehat" \
  "psql \"$LEGACY_DATABASE_URL\" -tA -c \"SELECT 1 FROM pg_tables WHERE schemaname='forge' AND tablename='rpc_authorizations';\" | grep -q 1"
# Restart lagi di DB legacy: semuanya harus skip.
stop_server
start_server "$LEGACY_DATABASE_URL" legacy-restart || { echo "ABORT: server legacy-restart gagal start" | tee -a "$LOG"; exit 1; }
check "log legacy-restart: ${N_MIG}x already applied, skipping" \
  "[ \"\$(grep -c 'already applied, skipping' \"$LOG_DIR/server-legacy-restart.log\")\" = $N_MIG ]"

# =====================================================================
say "9. Item 13 — checksum berubah: server GAGAL START dengan pesan jelas"
stop_server
MIG17="$BACKEND/migrations/017_rpc_auth.sql"
cp "$MIG17" "$LOG_DIR/017_rpc_auth.sql.bak"
printf '\n-- TAMPER-TEST: baris ini mengubah checksum migrasi yang sudah teraplikasi\n' >> "$MIG17"
cd "$BACKEND"
DATABASE_URL="$DATABASE_URL" RATE_LIMIT_GLOBAL=100000 RATE_LIMIT_PROJECT_PER_MINUTE=300 \
  STORAGE_DIR="$LOG_DIR/storage-tamper" \
  timeout 25 npx tsx src/index.ts > "$LOG_DIR/server-tamper.log" 2>&1
TAMPER_RC=$?
cp "$LOG_DIR/017_rpc_auth.sql.bak" "$MIG17"
check "server dengan migrasi diubah: exit non-zero (gagal start)" "[ \"$TAMPER_RC\" != 0 ]"
check "log tamper: menyebut 'Migration checksum mismatch' + 017_rpc_auth.sql" \
  "grep -q 'Migration checksum mismatch' \"$LOG_DIR/server-tamper.log\" && grep -q '017_rpc_auth.sql' \"$LOG_DIR/server-tamper.log\""
check "log tamper: TIDAK ada 'listening on' (benar-benar tidak jalan)" \
  "! grep -q 'listening on' \"$LOG_DIR/server-tamper.log\""
check "file 017 dikembalikan (git diff bersih untuk migrations/)" \
  "[ -z \"\$(cd \"$REPO\" && git diff --name-only -- backend/migrations/)\" ]"
# Bukti pemulihan: server bisa start lagi setelah file dikembalikan.
start_server "$DATABASE_URL" fresh-recovered || { echo "ABORT: server recovered gagal start" | tee -a "$LOG"; exit 1; }
check "server start lagi normal setelah file 017 dikembalikan" "curl -fsS \"$BASE/health\" | grep -q '\"ok\":true'"

stop_server
echo "==================================================" | tee -a "$LOG"
echo "PASS=$PASS FAIL=$FAIL" | tee -a "$LOG"
if [ "$FAIL" -gt 0 ]; then
  echo "FAILED: ${FAILED_TESTS[*]}" | tee -a "$LOG"
  exit 1
fi
echo "SEMUA TES LOLOS" | tee -a "$LOG"
exit 0
