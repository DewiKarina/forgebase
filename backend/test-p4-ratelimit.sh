#!/usr/bin/env bash
# ForgeBase Fase 4 item 1 — E2E test: rate limit per proyek lintas replica.
#
# Membuktikan ember rate limit per proyek disimpan di Postgres (migrasi
# 026, forge.project_rate_limits) sehingga DUA proses server terpisah
# dengan DB yang sama berbagi counter yang sama: limit yang dihabiskan
# lewat instance A ikut menolak request di instance B. Juga membuktikan
# fallback ke ember in-memory bila store DB gagal (tabel di-drop saat
# server jalan -> request tetap 200 + log fallback).
#
# Men-start backend sendiri di :3011 (A) dan :3012 (B) melawan Postgres
# lokal. TIDAK menyentuh DB/proyek lain: memakai DB throwaway
# forgebase_f4_ratelimit (fresh tiap run).
#
# Usage: ./test-p4-ratelimit.sh   (dari backend/)
#
# Env overrides: DATABASE_URL (default
#   postgres://forgebase:forgebase123@localhost:5432/forgebase_f4_ratelimit),
#   FORGE_JWT_SECRET (default nilai tes lokal).
# Keluar 0 bila semua cek lolos, 1 bila ada yang gagal.
set -u
BACKEND="$(cd "$(dirname "$0")" && pwd)"
REPO="$(dirname "$BACKEND")"
N_MIG=$(ls "$BACKEND/migrations/"*.sql | wc -l)
PORT_A="${PORT_A:-3011}"
PORT_B="${PORT_B:-3012}"
BASE_A="http://127.0.0.1:$PORT_A"
BASE_B="http://127.0.0.1:$PORT_B"
export DATABASE_URL="${DATABASE_URL:-postgres://forgebase:forgebase123@localhost:5432/forgebase_f4_ratelimit}"
export FORGE_JWT_SECRET="${FORGE_JWT_SECRET:-test-secret-1234567890abcdef1234567890abcdef}"
LOG_DIR="$HOME/workspace/forgebase-f4-ratelimit-tests"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/test-p4-ratelimit.log"
: > "$LOG"
PASS=0; FAIL=0
FAILED_TESTS=()
declare -A SERVER_PIDS=()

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

# stop_servers — matikan semua server yang di-start tes ini + apa pun
# yang masih listen di $PORT_A / $PORT_B (anak yatim npx tsx).
stop_servers() {
  for port in "$PORT_A" "$PORT_B"; do
    for _ in $(seq 1 10); do
      local lpid
      lpid=$(ss -ltnp 2>/dev/null | grep ":$port " | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2 || true)
      [ -z "$lpid" ] && break
      kill "$lpid" 2>/dev/null || true
      sleep 1
    done
  done
  for pid in "${SERVER_PIDS[@]}"; do
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  done
  SERVER_PIDS=()
}
trap stop_servers EXIT

# start_server "<port>" "<log-suffix>" — men-start backend di port itu
# melawan $DATABASE_URL, menunggu /health (maks 30 dtk). Server HARUS
# di-start BERURUTAN (A dulu, baru B): dua server yang start persis
# bersamaan bisa berebut mencatat migrasi 026 di forge.schema_migrations.
start_server() {
  local port="$1" suffix="$2"
  local slog="$LOG_DIR/server-$suffix.log"
  : > "$slog"
  cd "$BACKEND"
  DATABASE_URL="$DATABASE_URL" PORT="$port" RATE_LIMIT_GLOBAL=100000 RATE_LIMIT_PROJECT_PER_MINUTE=300 \
    STORAGE_DIR="$LOG_DIR/storage-$suffix" \
    npx tsx src/index.ts > "$slog" 2>&1 &
  local pid=$!
  SERVER_PIDS["$suffix"]=$pid
  local base="http://127.0.0.1:$port"
  for i in $(seq 1 30); do
    if curl -fsS "$base/health" >/dev/null 2>&1 && grep -q 'listening on' "$slog" 2>/dev/null; then break; fi
    sleep 1
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "FAIL: server ($suffix) mati saat start; lihat $slog" | tee -a "$LOG"
      tail -n 20 "$slog" | tee -a "$LOG"
      FAIL=$((FAIL+1)); FAILED_TESTS+=("server $suffix gagal start")
      return 1
    fi
    if [ "$i" = 30 ]; then echo "FAIL: server ($suffix) tidak kunjung up; lihat $slog" | tee -a "$LOG"; FAIL=$((FAIL+1)); return 1; fi
  done
  note "server ($suffix) up di :$port (pid $pid), log $slog"
  return 0
}

# ensure_db — buat DB bila belum ada; bila sudah ada, kosongkan skema
# forge/vault + semua skema per-proyek p_* supaya tes mulai fresh.
# (Pola yang sama dengan test-p2-limits.sh: SQL drop lewat file
# sementara + `psql -f`, bukan `-c`, supaya dollar-quote $$ di blok
# DO tidak mengembang jadi PID.)
ensure_db() {
  local url="$1" db="${1##*/}"
  local drop_file
  drop_file=$(mktemp /tmp/p4-drop-XXXXXX.sql)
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

mig_count() { # mig_count -> jumlah baris forge.schema_migrations
  psql "$DATABASE_URL" -tA -c "SELECT count(*) FROM forge.schema_migrations;" 2>/dev/null | tr -d ' '
}

# =====================================================================
say "0. tsc --noEmit harus lolos"
cd "$BACKEND"
if npx tsc --noEmit >>"$LOG" 2>&1; then echo "PASS: tsc --noEmit lolos" | tee -a "$LOG"; PASS=$((PASS+1));
else echo "FAIL: tsc --noEmit" | tee -a "$LOG"; FAIL=$((FAIL+1)); FAILED_TESTS+=("tsc --noEmit"); fi

# =====================================================================
say "1. Migrasi 026 teraplikasi saat server A start"
ensure_db "$DATABASE_URL"
start_server "$PORT_A" A || { echo "ABORT: server A gagal start" | tee -a "$LOG"; exit 1; }
check "$N_MIG migrasi tercatat di forge.schema_migrations" "[ \"$(mig_count)\" = $N_MIG ]"
check "migrasi 026_project_rate_limits.sql tercatat" \
  "[ \"\$(psql \"$DATABASE_URL\" -tA -c \"SELECT count(*) FROM forge.schema_migrations WHERE name='026_project_rate_limits.sql';\")\" = 1 ]"
check "tabel forge.project_rate_limits ada" \
  "psql \"$DATABASE_URL\" -tA -c \"SELECT 1 FROM pg_tables WHERE schemaname='forge' AND tablename='project_rate_limits';\" | grep -q 1"
check "log A: 026 'migration ... applied'" "grep -q 'migration 026_project_rate_limits.sql applied' \"$LOG_DIR/server-A.log\""

say "2. Setup: console user + proyek limit 5 + tabel"
EMAIL="p4limit-$(date +%s)@forgebase.local"
SIGNUP=$(curl -s -X POST "$BASE_A/auth/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"P4Limit123456\"}")
TOKEN=$(echo "$SIGNUP" | jq -r .token)
check "console signup berhasil" "[ -n \"$TOKEN\" ] && [ \"$TOKEN\" != null ]"
PROJ=$(curl -s -X POST "$BASE_A/projects" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"name":"P4 Limit"}')
REF=$(echo "$PROJ" | jq -r .ref); KEY=$(echo "$PROJ" | jq -r .apiKey)
check "proyek dibuat" "[ -n \"$REF\" ] && [ \"$REF\" != null ]"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE_A/api/v1/$REF/tables" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"name":"todos","columns":[{"name":"title","type":"text","nullable":false}]}')
check_code "tabel todos dibuat" 201 "$(code_of "$R")"
R=$(curl -s -X PUT "$BASE_A/api/v1/$REF/settings" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"rate_limit_per_minute":5}')
echo "$R" > "$LOG_DIR/settings.json"
check "PUT settings: rate_limit_per_minute=5 tersimpan" "jq -e '.rate_limit_per_minute == 5' \"$LOG_DIR/settings.json\" >/dev/null"

say "3. Server B start melawan DB yang SAMA (setelah A selesai migrasi)"
start_server "$PORT_B" B || { echo "ABORT: server B gagal start" | tee -a "$LOG"; exit 1; }
check "log B: 026 'already applied, skipping' (tidak dijalankan ulang)" \
  "grep -q 'migration 026_project_rate_limits.sql already applied, skipping' \"$LOG_DIR/server-B.log\""
check "jumlah tercatat tetap $N_MIG setelah B start" "[ \"$(mig_count)\" = $N_MIG ]"

say "4. INTI: dua instance berbagi counter yang sama (limit 5)"
# 5 request pertama lewat A harus 200 (jendela baru, DB kosong).
CODES_A=""
for i in 1 2 3 4 5; do
  CODES_A="$CODES_A $(curl -s -o /dev/null -w '%{http_code}' "$BASE_A/api/v1/$REF/tables/todos" -H "apikey: $KEY")"
done
note "hammer A (5x):$CODES_A"
check "instance A: 5x 200 (limit 5 belum habis)" "[ \"$CODES_A\" = ' 200 200 200 200 200' ]"
check "DB: baris counter proyek ada, count=5" \
  "[ \"\$(psql \"$DATABASE_URL\" -tA -c \"SELECT count FROM forge.project_rate_limits WHERE project_ref='$REF';\")\" = 5 ]"
# Request ke-6 — kali ini lewat instance B — HARUS 429 bila counter
# benar-benar berbagi. Dengan ember in-memory lama, B punya ember
# sendiri (count 0) dan akan menjawab 200.
CODE_B=$(curl -s -o /dev/null -w '%{http_code}' "$BASE_B/api/v1/$REF/tables/todos" -H "apikey: $KEY")
check_code "instance B menolak request ke-6 dengan 429 (counter berbagi)" 429 "$CODE_B"
curl -s -D "$LOG_DIR/ratelimit-B-headers.txt" -o /dev/null "$BASE_B/api/v1/$REF/tables/todos" -H "apikey: $KEY"
check "header B: X-RateLimit-Remaining: 0" "grep -qi '^x-ratelimit-remaining: 0' \"$LOG_DIR/ratelimit-B-headers.txt\""
check "header B: Retry-After ada" "grep -qi '^retry-after:' \"$LOG_DIR/ratelimit-B-headers.txt\""
# Dan sebaliknya: A juga tetap menolak (bukan cuma B yang menghitung).
CODE_A6=$(curl -s -o /dev/null -w '%{http_code}' "$BASE_A/api/v1/$REF/tables/todos" -H "apikey: $KEY")
check_code "instance A juga tetap 429 setelah limit habis" 429 "$CODE_A6"

say "5. Fallback: store DB gagal -> in-memory, server tetap jalan"
psql "$DATABASE_URL" -c "DROP TABLE forge.project_rate_limits;" >/dev/null
CODE_FB=$(curl -s -o /dev/null -w '%{http_code}' "$BASE_A/api/v1/$REF/tables/todos" -H "apikey: $KEY")
check_code "tabel di-drop: request tetap 200 (fallback in-memory)" 200 "$CODE_FB"
sleep 1
check "log A: menyebut fallback in-memory saat store DB gagal" \
  "grep -q 'falling back to in-memory' \"$LOG_DIR/server-A.log\""
# Pulihkan tabel (DDL sama seperti migrasi 026) — hitungan DB mulai
# dari nol lagi; request berikutnya harus 200 via DB.
psql "$DATABASE_URL" -c "CREATE TABLE forge.project_rate_limits (project_ref text PRIMARY KEY, window_start_ms bigint NOT NULL, count integer NOT NULL CHECK (count >= 0));" >/dev/null
CODE_REC=$(curl -s -o /dev/null -w '%{http_code}' "$BASE_A/api/v1/$REF/tables/todos" -H "apikey: $KEY")
check_code "tabel dipulihkan: request 200 lagi via DB" 200 "$CODE_REC"
check "DB: counter baru terbentuk (count=1) setelah pemulihan" \
  "[ \"\$(psql \"$DATABASE_URL\" -tA -c \"SELECT count FROM forge.project_rate_limits WHERE project_ref='$REF';\")\" = 1 ]"

stop_servers
echo "==================================================" | tee -a "$LOG"
echo "PASS=$PASS FAIL=$FAIL" | tee -a "$LOG"
if [ "$FAIL" -gt 0 ]; then
  echo "FAILED: ${FAILED_TESTS[*]}" | tee -a "$LOG"
  exit 1
fi
echo "SEMUA TES LOLOS" | tee -a "$LOG"
exit 0
