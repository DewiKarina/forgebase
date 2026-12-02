#!/usr/bin/env bash
# ForgeBase Fase 4 (lanjutan) — E2E test: rollover jendela rate limit 60 detik.
#
# Membuktikan ember rate limit per proyek (store Postgres, migrasi 026,
# forge.project_rate_limits) benar-benar MERESET counter saat jendela
# 60 detik berganti — bagian yang belum diuji test-p4-ratelimit.sh
# (tes itu hanya membuktikan counter berbagi lintas replica + fallback).
#
# Alur: limit 5/menit di proyek throwaway lokal -> 5x 200 (limit habis)
# -> request ke-6 429 -> TUNGGU jendela 60 detik berganti (dicek dari
# window_start_ms di DB, bukan dari tebakan waktu) -> request
# berikutnya 200 lagi DAN kuota penuh 5 tersedia di jendela baru
# (5x 200, lalu ke-6 429 lagi). Setiap fase dicatat dengan timestamp
# supaya rollover terbukti dari log.
#
# Men-start backend sendiri di :3102 melawan Postgres lokal.
# TIDAK menyentuh live / DB lain: memakai DB throwaway
# forgebase_bs_ratelimit_rollover (fresh tiap run). JANGAN pakai :3000
# (server Tim ForgeBase Port) atau :3011/:3012 (tes Fase 4).
#
# Usage: ./test-p4-ratelimit-rollover.sh   (dari backend/)
#
# Env overrides: DATABASE_URL (default
#   postgres://forgebase:forgebase123@localhost:5432/forgebase_bs_ratelimit_rollover),
#   FORGE_JWT_SECRET (default nilai tes lokal).
# Keluar 0 bila semua cek lolos, 1 bila ada yang gagal.
# Total waktu jalan: ~75 detik (menunggu satu jendela 60 detik penuh).
set -u
BACKEND="$(cd "$(dirname "$0")" && pwd)"
N_MIG=$(ls "$BACKEND/migrations/"*.sql | wc -l)
PORT="${PORT:-3102}"
BASE="http://127.0.0.1:$PORT"
export DATABASE_URL="${DATABASE_URL:-postgres://forgebase:forgebase123@localhost:5432/forgebase_bs_ratelimit_rollover}"
export FORGE_JWT_SECRET="${FORGE_JWT_SECRET:-test-secret-1234567890abcdef1234567890abcdef}"
LOG_DIR="$HOME/workspace/forgebase-bs-ratelimit-tests"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/test-p4-ratelimit-rollover.log"
: > "$LOG"
PASS=0; FAIL=0
FAILED_TESTS=()
SERVER_PID=""

ts() { date -u '+%Y-%m-%dT%H:%M:%S.%3NZ'; }
epoch_ms() { date +%s%3N; }

say() { echo "### [$1] $2" | tee -a "$LOG"; }
note() { echo "[$1] $2" | tee -a "$LOG"; }

check() { # check "<nama>" "<kondisi shell>"
  if eval "$2"; then echo "PASS: $1" | tee -a "$LOG"; PASS=$((PASS+1));
  else echo "FAIL: $1" | tee -a "$LOG"; FAIL=$((FAIL+1)); FAILED_TESTS+=("$1"); fi
}
check_code() { # check_code "<nama>" "<want>" "<got>"
  if [ "$2" = "$3" ]; then echo "PASS: $1 (HTTP $3)" | tee -a "$LOG"; PASS=$((PASS+1));
  else echo "FAIL: $1 — want HTTP $2, got $3" | tee -a "$LOG"; FAIL=$((FAIL+1)); FAILED_TESTS+=("$1 (HTTP want $2 got $3)"); fi
}
code_of() { echo "$1" | tail -1; }

db_count() { psql "$DATABASE_URL" -tA -c "SELECT count FROM forge.project_rate_limits WHERE project_ref='$REF';" 2>/dev/null | tr -d ' '; }
db_window() { psql "$DATABASE_URL" -tA -c "SELECT window_start_ms FROM forge.project_rate_limits WHERE project_ref='$REF';" 2>/dev/null | tr -d ' '; }

# stop_server — matikan server yang di-start tes ini + apa pun yang
# masih listen di $PORT (anak yatim npx tsx). HANYA port tes sendiri.
stop_server() {
  for _ in $(seq 1 10); do
    local lpid
    lpid=$(ss -ltnp 2>/dev/null | grep ":$PORT " | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2 || true)
    [ -z "$lpid" ] && break
    kill "$lpid" 2>/dev/null || true
    sleep 1
  done
  if [ -n "$SERVER_PID" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
    SERVER_PID=""
  fi
}
trap stop_server EXIT

start_server() {
  local slog="$LOG_DIR/server-rollover.log"
  : > "$slog"
  cd "$BACKEND"
  DATABASE_URL="$DATABASE_URL" PORT="$PORT" RATE_LIMIT_GLOBAL=100000 RATE_LIMIT_PROJECT_PER_MINUTE=300 \
    STORAGE_DIR="$LOG_DIR/storage-rollover" \
    npx tsx src/index.ts > "$slog" 2>&1 &
  SERVER_PID=$!
  for i in $(seq 1 30); do
    if curl -fsS "$BASE/health" >/dev/null 2>&1 && grep -q 'listening on' "$slog" 2>/dev/null; then break; fi
    sleep 1
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
      echo "FAIL: server mati saat start; lihat $slog" | tee -a "$LOG"
      tail -n 20 "$slog" | tee -a "$LOG"
      FAIL=$((FAIL+1)); FAILED_TESTS+=("server gagal start")
      return 1
    fi
    if [ "$i" = 30 ]; then echo "FAIL: server tidak kunjung up; lihat $slog" | tee -a "$LOG"; FAIL=$((FAIL+1)); return 1; fi
  done
  note "$(ts)" "server up di :$PORT (pid $SERVER_PID), log $slog"
  return 0
}

# ensure_db — buat DB bila belum ada; bila sudah ada, kosongkan skema
# forge/vault + semua skema per-proyek p_* supaya tes mulai fresh.
# (Pola yang sama dengan test-p4-ratelimit.sh: SQL drop lewat file
# sementara + `psql -f`, bukan `-c`, supaya dollar-quote $$ di blok
# DO tidak mengembang jadi PID.)
ensure_db() {
  local url="$1" db="${1##*/}"
  local drop_file
  drop_file=$(mktemp /tmp/bs-rollover-drop-XXXXXX.sql)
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
    rm -f "$drop_file"
    return 0
  fi
  psql "$url" -f "$drop_file" >/dev/null 2>&1 || {
    rm -f "$drop_file"
    echo "FAIL: tidak bisa menyiapkan DB $db (butuh akses postgres)" | tee -a "$LOG"; exit 1; }
  rm -f "$drop_file"
}

# =====================================================================
say "$(ts)" "0. tsc --noEmit harus lolos"
cd "$BACKEND"
if npx tsc --noEmit >>"$LOG" 2>&1; then echo "PASS: tsc --noEmit lolos" | tee -a "$LOG"; PASS=$((PASS+1));
else echo "FAIL: tsc --noEmit" | tee -a "$LOG"; FAIL=$((FAIL+1)); FAILED_TESTS+=("tsc --noEmit"); fi

# =====================================================================
say "$(ts)" "1. Setup: DB fresh + server :$PORT + migrasi 026"
ensure_db "$DATABASE_URL"
start_server || { echo "ABORT: server gagal start" | tee -a "$LOG"; exit 1; }
check "migrasi 026_project_rate_limits.sql tercatat" \
  "[ \"\$(psql \"$DATABASE_URL\" -tA -c \"SELECT count(*) FROM forge.schema_migrations WHERE name='026_project_rate_limits.sql';\")\" = 1 ]"

say "$(ts)" "2. Setup: console user + proyek limit 5 + tabel"
EMAIL="rollover-$(date +%s)@forgebase.local"
SIGNUP=$(curl -s -X POST "$BASE/auth/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"Rollover123456\"}")
TOKEN=$(echo "$SIGNUP" | jq -r .token)
check "console signup berhasil" "[ -n \"$TOKEN\" ] && [ \"$TOKEN\" != null ]"
PROJ=$(curl -s -X POST "$BASE/projects" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"name":"Rollover Limit"}')
REF=$(echo "$PROJ" | jq -r .ref); KEY=$(echo "$PROJ" | jq -r .apiKey)
check "proyek dibuat (ref=$REF)" "[ -n \"$REF\" ] && [ \"$REF\" != null ]"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/tables" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"name":"todos","columns":[{"name":"title","type":"text","nullable":false}]}')
check_code "tabel todos dibuat" 201 "$(code_of "$R")"
R=$(curl -s -X PUT "$BASE/api/v1/$REF/settings" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"rate_limit_per_minute":5}')
echo "$R" > "$LOG_DIR/settings-rollover.json"
check "PUT settings: rate_limit_per_minute=5 tersimpan" "jq -e '.rate_limit_per_minute == 5' \"$LOG_DIR/settings-rollover.json\" >/dev/null"

# =====================================================================
say "$(ts)" "3. FASE A — habiskan limit di jendela pertama (5x 200, lalu 429)"
T_A0=$(ts); E_A0=$(epoch_ms)
CODES=""
for i in 1 2 3 4 5; do
  CODES="$CODES $(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/$REF/tables/todos" -H "apikey: $KEY")"
done
T_A1=$(ts)
note "$T_A1" "hammer jendela-1 (5x):$CODES  (mulai $T_A0)"
check "jendela-1: 5x 200" "[ \"$CODES\" = ' 200 200 200 200 200' ]"
check "DB: count=5 setelah 5 request" "[ \"$(db_count)\" = 5 ]"
WIN1=$(db_window)
note "$(ts)" "DB window_start_ms jendela-1 = $WIN1 (epoch ms)"
check "DB: window_start_ms jendela-1 tercatat" "[ -n \"$WIN1\" ]"

# Request ke-6 di jendela yang sama HARUS 429.
R6=$(curl -s -D "$LOG_DIR/headers-429-window1.txt" -o /dev/null -w '%{http_code}' "$BASE/api/v1/$REF/tables/todos" -H "apikey: $KEY")
T_429=$(ts)
note "$T_429" "request ke-6 jendela-1 -> HTTP $R6 (limit habis)"
check_code "jendela-1: request ke-6 ditolak 429" 429 "$R6"
check "header 429: X-RateLimit-Remaining: 0" "grep -qi '^x-ratelimit-remaining: 0' \"$LOG_DIR/headers-429-window1.txt\""
RESET_HDR=$(grep -i '^x-ratelimit-reset:' "$LOG_DIR/headers-429-window1.txt" | tr -d '\r' | awk '{print $2}')
note "$(ts)" "header X-RateLimit-Reset jendela-1 = ${RESET_HDR}s"
check "header 429: Retry-After ada" "grep -qi '^retry-after:' \"$LOG_DIR/headers-429-window1.txt\""

# =====================================================================
say "$(ts)" "4. FASE B — jendela BELUM berganti: request masih 429"
# Hitung sisa jendela dari DB (bukan tebakan): tidur sampai ~5 detik
# sebelum window_start + 60 detik, lalu buktikan masih 429.
NOW_MS=$(epoch_ms)
REMAIN_MS=$((WIN1 + 60000 - NOW_MS))
note "$(ts)" "sisa jendela-1 menurut DB = ${REMAIN_MS}ms (window_start=$WIN1, now=$NOW_MS)"
SLEEP_S=$(( (REMAIN_MS - 5000) / 1000 ))
if [ "$SLEEP_S" -gt 0 ]; then
  note "$(ts)" "tidur ${SLEEP_S}s (sampai ~5 dtk sebelum jendela berganti)..."
  sleep "$SLEEP_S"
fi
T_B=$(ts)
CODE_B=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/$REF/tables/todos" -H "apikey: $KEY")
note "$T_B" "request ~5 dtk sebelum rollover -> HTTP $CODE_B (harus tetap 429)"
check_code "menjelang rollover: masih 429" 429 "$CODE_B"
check "DB: count jendela-1 naik (request 429 ikut dihitung)" "[ \"$(db_count)\" -ge 6 ]"

# =====================================================================
say "$(ts)" "5. FASE C — TUNGGU jendela 60 detik berganti, buktikan reset"
# Tidur sampai window_start + 60 dtk + buffer 2 dtk.
NOW_MS=$(epoch_ms)
WAIT_MS=$((WIN1 + 62000 - NOW_MS))
WAIT_S=$(( (WAIT_MS + 999) / 1000 ))
note "$(ts)" "tidur ${WAIT_S}s sampai lewat window_start+62 dtk (rollover)..."
sleep "$WAIT_S"
T_C0=$(ts); E_C0=$(epoch_ms)
note "$T_C0" "jendela-1 berakhir pada epoch $((WIN1 + 60000)) ms; sekarang $E_C0 ms"

# Request pertama di jendela baru HARUS 200, Remaining 4 (kuota penuh
# 5, satu terpakai), dan DB harus menunjukkan window_start BARU +
# count=1.
R_NEW=$(curl -s -D "$LOG_DIR/headers-200-window2.txt" -o /dev/null -w '%{http_code}' "$BASE/api/v1/$REF/tables/todos" -H "apikey: $KEY")
T_C1=$(ts)
note "$T_C1" "request pertama jendela-2 -> HTTP $R_NEW (harus 200 = counter reset)"
check_code "jendela-2: request pertama 200 lagi (rollover)" 200 "$R_NEW"
check "header jendela-2: X-RateLimit-Remaining: 4 (kuota penuh 5, 1 terpakai)" \
  "grep -qi '^x-ratelimit-remaining: 4' \"$LOG_DIR/headers-200-window2.txt\""
WIN2=$(db_window)
note "$(ts)" "DB window_start_ms jendela-2 = $WIN2 (jendela-1 = $WIN1)"
check "DB: window_start_ms BERUBAH (jendela baru dimulai)" "[ -n \"$WIN2\" ] && [ \"$WIN2\" -gt \"$WIN1\" ]"
check "DB: count jendela-2 = 1 (reset, bukan lanjut)" "[ \"$(db_count)\" = 1 ]"

# Kuota PENUH tersedia di jendela baru: 4 request lagi harus 200,
# lalu yang ke-6 di jendela baru harus 429 lagi.
CODES2=""
for i in 1 2 3 4; do
  CODES2="$CODES2 $(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/$REF/tables/todos" -H "apikey: $KEY")"
done
note "$(ts)" "hammer jendela-2 (4x lanjutan):$CODES2"
check "jendela-2: 4x 200 lanjutan (total 5 di jendela baru)" "[ \"$CODES2\" = ' 200 200 200 200' ]"
check "DB: count jendela-2 = 5 (kuota penuh terpakai)" "[ \"$(db_count)\" = 5 ]"
CODE_W2_6=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/$REF/tables/todos" -H "apikey: $KEY")
note "$(ts)" "request ke-6 jendela-2 -> HTTP $CODE_W2_6 (harus 429 lagi)"
check_code "jendela-2: request ke-6 ditolak 429 lagi (limit baru ditegakkan)" 429 "$CODE_W2_6"

stop_server
echo "==================================================" | tee -a "$LOG"
echo "PASS=$PASS FAIL=$FAIL" | tee -a "$LOG"
if [ "$FAIL" -gt 0 ]; then
  echo "FAILED: ${FAILED_TESTS[*]}" | tee -a "$LOG"
  exit 1
fi
echo "SEMUA TES LOLOS — rollover jendela 60 detik terbukti" | tee -a "$LOG"
exit 0
