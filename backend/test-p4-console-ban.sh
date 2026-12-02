#!/usr/bin/env bash
# ForgeBase Fase 4 item 4 — E2E test: akun console yang di-ban langsung
# ditolak 401 di route platform (platformB.ts / platformExtras.ts),
# SEGERA setelah ban — token JWT 15 menit yang masih berlaku TIDAK
# lagi lolos. Sebelum perbaikan ini, route-route tersebut hanya memakai
# requireConsoleUser() stateless (verifikasi signature saja).
#
# Yang diuji (token yang sama, sebelum vs sesudah ban via flag DB):
#   GET /projects                                (console.ts, sudah benar — kontrol)
#   POST /api/v1/projects/:ref/transfer          (platformB.ts)
#   GET /api/v1/organizations                    (platformB.ts)
#   POST /api/v1/management-tokens               (platformExtras.ts)
#   GET /api/v1/:ref/tables/todos (Bearer JWT konsol, data-plane —
#     ditutup hook enforceConsoleAccess di platformB.ts)
#   Celah ban Fase 4 (sebelumnya 200 sesudah ban, kini harus 401):
#   GET /api/v1/audit                            (audit.ts)
#   GET/POST/DELETE /api/v1/extensions           (dbExtras.ts)
#   GET/POST/DELETE /api/v1/roles                (dbExtras.ts)
#   GET/POST/DELETE /api/v1/saved-queries        (dbExtras.ts)
#   GET /api/v1/management/projects (token fbm_) (platformExtras.ts)
# Akun kedua yang tidak di-ban harus tetap jalan normal.
# TAMBAHAN Base Server item 1 — celah ban Realtime (WS):
#   §2a  baseline WS sebelum ban (konsol A + end-user A subscribe/join)
#   §3   ban end-user A via flag DB (tanpa cabut sesi)
#   §4c  WS sesudah ban: konsol A + end-user A ditolak 401
#   §5b  WS akun B (tidak di-ban) tetap subscribe/join
#   (detail WS di test-p4-ws-ban.mjs)
#
# Men-start backend sendiri di :3013 melawan Postgres lokal, DB
# throwaway forgebase_f4_console_ban (fresh tiap run).
#
# Usage: ./test-p4-console-ban.sh   (dari backend/)
#
# Env overrides: DATABASE_URL (default
#   postgres://forgebase:forgebase123@localhost:5432/forgebase_f4_console_ban),
#   FORGE_JWT_SECRET (default nilai tes lokal).
# Keluar 0 bila semua cek lolos, 1 bila ada yang gagal.
set -u
BACKEND="$(cd "$(dirname "$0")" && pwd)"
PORT="${PORT:-3013}"
BASE="http://127.0.0.1:$PORT"
export DATABASE_URL="${DATABASE_URL:-postgres://forgebase:forgebase123@localhost:5432/forgebase_f4_console_ban}"
export FORGE_JWT_SECRET="${FORGE_JWT_SECRET:-test-secret-1234567890abcdef1234567890abcdef}"
export PORT
LOG_DIR="$HOME/workspace/forgebase-f4-console-ban-tests"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/test-p4-console-ban.log"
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
psqlq() { psql "$DATABASE_URL" -t -A -c "$1"; }
http() { # http <method> <path> [bearer] [json-body] -> body + "\n<code>"
  local method="$1" path="$2" bearer="${3:-}" data="${4:-}"
  local args=(-s -w '\n%{http_code}')
  [ -n "$bearer" ] && args+=(-H "Authorization: Bearer $bearer")
  [ -n "$data" ] && args+=(-H 'Content-Type: application/json' -d "$data")
  curl "${args[@]}" -X "$method" "$BASE$path"
}

stop_server() {
  if [ -n "$SERVER_PID" ]; then kill "$SERVER_PID" 2>/dev/null || true; wait "$SERVER_PID" 2>/dev/null || true; SERVER_PID=""; fi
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

# ensure_db — pola yang sama dengan test-p2-limits.sh (drop lewat file).
ensure_db() {
  local url="$1" db="${1##*/}"
  local drop_file
  drop_file=$(mktemp /tmp/p4-ban-drop-XXXXXX.sql)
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
say "0. tsc --noEmit harus lolos"
cd "$BACKEND"
if npx tsc --noEmit >>"$LOG" 2>&1; then echo "PASS: tsc --noEmit lolos" | tee -a "$LOG"; PASS=$((PASS+1));
else echo "FAIL: tsc --noEmit" | tee -a "$LOG"; FAIL=$((FAIL+1)); FAILED_TESTS+=("tsc --noEmit"); fi

say "1. DB fresh + server start (migrasi otomatis)"
ensure_db "$DATABASE_URL"
SLOG="$LOG_DIR/server.log"
: > "$SLOG"
cd "$BACKEND"
DATABASE_URL="$DATABASE_URL" RATE_LIMIT_GLOBAL=100000 RATE_LIMIT_PROJECT_PER_MINUTE=300 \
  STORAGE_DIR="$LOG_DIR/storage" \
  npx tsx src/index.ts > "$SLOG" 2>&1 &
SERVER_PID=$!
for i in $(seq 1 30); do
  if curl -fsS "$BASE/health" >/dev/null 2>&1 && grep -q 'listening on' "$SLOG" 2>/dev/null; then break; fi
  sleep 1
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "FAIL: server mati saat start; lihat $SLOG" | tee -a "$LOG"; tail -n 20 "$SLOG" | tee -a "$LOG"; exit 1
  fi
  if [ "$i" = 30 ]; then echo "FAIL: server tidak kunjung up" | tee -a "$LOG"; exit 1; fi
done
note "server up (pid $SERVER_PID), log $SLOG"

# =====================================================================
say "2. Baseline: akun A + proyek, semua route platform jalan"
TS=$(date +%s)
EMAIL_A="p4ban-a-$TS@forgebase.local"
R=$(http POST /auth/signup "" "{\"email\":\"$EMAIL_A\",\"password\":\"P4BanPass123456\"}")
check "signup A 201" "[ \"$(code_of "$R")\" = 201 ]"
TOKEN_A=$(echo "$(body_of "$R")" | jq -r .token)
R=$(http POST /projects "$TOKEN_A" '{"name":"P4 Ban A"}')
check "buat proyek A 201" "[ \"$(code_of "$R")\" = 201 ]"
REF_A=$(echo "$(body_of "$R")" | jq -r .ref)
R=$(http POST "/api/v1/$REF_A/tables" "$TOKEN_A" '{"name":"todos","columns":[{"name":"title","type":"text","nullable":false}]}')
check_code "tabel todos A 201" 201 "$(code_of "$R")"
# Policy select untuk role authenticated — tanpa ini subscribe WS
# end-user ditolak 403 default (bukan soal ban), baseline jadi tak valid.
R=$(http POST "/api/v1/$REF_A/tables/todos/policies" "$TOKEN_A" '{"role":"authenticated","operation":"select","allowed":true}')
check_code "policy authenticated select todos A 201" 201 "$(code_of "$R")"

say "2a. Baseline WS (sebelum ban): konsol A + end-user A subscribe/join lolos"
WS_STATE="$LOG_DIR/ws-state.json"
if BASE="$BASE" WS_URL="ws://127.0.0.1:$PORT/realtime/v1" REF_A="$REF_A" TOKEN_A="$TOKEN_A" STATE_FILE="$WS_STATE" node test-p4-ws-ban.mjs before >>"$LOG" 2>&1; then
  echo "PASS: WS baseline sebelum ban (konsol + end-user)" | tee -a "$LOG"; PASS=$((PASS+1));
else
  echo "FAIL: WS baseline sebelum ban — lihat $LOG" | tee -a "$LOG"; FAIL=$((FAIL+1)); FAILED_TESTS+=("WS baseline sebelum ban");
fi

R=$(http GET /projects "$TOKEN_A")
check_code "baseline GET /projects 200" 200 "$(code_of "$R")"
R=$(http POST "/api/v1/projects/$REF_A/transfer" "$TOKEN_A" '{"org_id":null}')
check_code "baseline POST transfer 200" 200 "$(code_of "$R")"
R=$(http GET /api/v1/organizations "$TOKEN_A")
check_code "baseline GET /api/v1/organizations 200" 200 "$(code_of "$R")"
R=$(http POST /api/v1/management-tokens "$TOKEN_A" '{"name":"p4ban-baseline"}')
check_code "baseline POST /api/v1/management-tokens 201" 201 "$(code_of "$R")"
MGMT_A=$(echo "$(body_of "$R")" | jq -r .token)
[ "${MGMT_A#fbm_}" != "$MGMT_A" ] && echo "PASS: baseline fbm_ token tertangkap" | tee -a "$LOG" && PASS=$((PASS+1)) \
  || { echo "FAIL: baseline fbm_ token tidak tertangkap: $MGMT_A" | tee -a "$LOG"; FAIL=$((FAIL+1)); FAILED_TESTS+=("fbm_ token tertangkap"); }
R=$(http GET "/api/v1/$REF_A/tables/todos" "$TOKEN_A")
check_code "baseline GET data-plane (Bearer JWT konsol) 200" 200 "$(code_of "$R")"

say "2b. Baseline celah ban Fase 4: audit / extensions / roles / saved-queries / fbm_"
R=$(http GET /api/v1/audit "$TOKEN_A")
check_code "baseline GET /api/v1/audit 200" 200 "$(code_of "$R")"
R=$(http GET /api/v1/extensions "$TOKEN_A")
check_code "baseline GET /api/v1/extensions 200" 200 "$(code_of "$R")"
R=$(http POST /api/v1/extensions "$TOKEN_A" '{"name":"tidak-ada-ext"}')
check_code "baseline POST /api/v1/extensions (nama di luar allowlist) 400" 400 "$(code_of "$R")"
R=$(http DELETE /api/v1/extensions/tidak-ada-ext "$TOKEN_A")
check_code "baseline DELETE /api/v1/extensions (nama di luar allowlist) 400" 400 "$(code_of "$R")"
R=$(http GET /api/v1/roles "$TOKEN_A")
check_code "baseline GET /api/v1/roles 200" 200 "$(code_of "$R")"
R=$(http POST /api/v1/roles "$TOKEN_A" '{"name":"p4ban_x","password":"short"}')
check_code "baseline POST /api/v1/roles (password <8) 400" 400 "$(code_of "$R")"
R=$(http DELETE "/api/v1/roles/p4ban_x" "$TOKEN_A")
check_code "baseline DELETE /api/v1/roles (role tidak ada) 404" 404 "$(code_of "$R")"
R=$(http GET /api/v1/saved-queries "$TOKEN_A")
check_code "baseline GET /api/v1/saved-queries 200" 200 "$(code_of "$R")"
R=$(http POST /api/v1/saved-queries "$TOKEN_A" '{"name":"p4ban-q","sql":"SELECT 1"}')
check_code "baseline POST /api/v1/saved-queries 201" 201 "$(code_of "$R")"
SQ_ID=$(echo "$(body_of "$R")" | jq -r .id)
R=$(http DELETE "/api/v1/saved-queries/$SQ_ID" "$TOKEN_A")
check_code "baseline DELETE /api/v1/saved-queries 204" 204 "$(code_of "$R")"
R=$(http GET /api/v1/management/projects "$MGMT_A")
check_code "baseline GET /api/v1/management/projects (fbm_) 200" 200 "$(code_of "$R")"

# =====================================================================
say "3. Ban akun A via flag DB (operator), token TIDAK di-refresh"
psqlq "UPDATE forge.console_users SET banned = true, banned_at = now(), banned_reason = 'operator: p4ban-test' WHERE email='$EMAIL_A'" >/dev/null
check "DB: A banned=true" "[ \"$(psqlq "SELECT banned FROM forge.console_users WHERE email='$EMAIL_A'")\" = t ]"
check "DB: refresh token A 0 (trigger cabut)" \
  "[ \"$(psqlq "SELECT count(*) FROM forge.refresh_tokens rt JOIN forge.console_users u ON u.id=rt.console_user_id WHERE u.email='$EMAIL_A'")\" = 0 ]"

# Ban end-user A via flag DB SAJA (tanpa cabut sesi) — supaya WS
# diuji terhadap cek banned di assertSessionLive, bukan sesi dicabut.
EU_ID=$(jq -r .euId "$WS_STATE" 2>/dev/null || echo "")
if [ -n "$EU_ID" ] && [ "$EU_ID" != "null" ]; then
  psqlq "UPDATE forge.users SET banned = true WHERE id='$EU_ID'" >/dev/null
  check "DB: end-user A banned=true" "[ \"$(psqlq "SELECT banned FROM forge.users WHERE id='$EU_ID'")\" = t ]"
else
  echo "FAIL: EU_ID tidak ditemukan di $WS_STATE" | tee -a "$LOG"; FAIL=$((FAIL+1)); FAILED_TESTS+=("EU_ID state WS");
fi

say "4. Token LAMA A langsung ditolak 401 di semua route platform"
R=$(http GET /projects "$TOKEN_A")
check_code "GET /projects token lama A 401" 401 "$(code_of "$R")"
echo "$(body_of "$R")" | grep -q "account is disabled" \
  && echo "PASS: pesan GET /projects 'account is disabled'" | tee -a "$LOG" && PASS=$((PASS+1)) \
  || { echo "FAIL: pesan GET /projects: $(body_of "$R")" | tee -a "$LOG"; FAIL=$((FAIL+1)); FAILED_TESTS+=("pesan GET /projects"); }
R=$(http POST "/api/v1/projects/$REF_A/transfer" "$TOKEN_A" '{"org_id":null}')
check_code "POST transfer token lama A 401" 401 "$(code_of "$R")"
R=$(http GET /api/v1/organizations "$TOKEN_A")
check_code "GET /api/v1/organizations token lama A 401" 401 "$(code_of "$R")"
R=$(http POST /api/v1/management-tokens "$TOKEN_A" '{"name":"p4ban-setelah-ban"}')
check_code "POST /api/v1/management-tokens token lama A 401" 401 "$(code_of "$R")"
R=$(http GET "/api/v1/$REF_A/tables/todos" "$TOKEN_A")
check_code "GET data-plane (Bearer JWT konsol) token lama A 401" 401 "$(code_of "$R")"
R=$(http POST /auth/login "" "{\"email\":\"$EMAIL_A\",\"password\":\"P4BanPass123456\"}")
check_code "login A setelah ban 401" 401 "$(code_of "$R")"

say "4b. Celah ban Fase 4: token LAMA A + fbm_ A langsung ditolak 401"
R=$(http GET /api/v1/audit "$TOKEN_A")
check_code "GET /api/v1/audit token lama A 401" 401 "$(code_of "$R")"
echo "$(body_of "$R")" | grep -q "account is disabled" \
  && echo "PASS: pesan GET /api/v1/audit 'account is disabled'" | tee -a "$LOG" && PASS=$((PASS+1)) \
  || { echo "FAIL: pesan GET /api/v1/audit: $(body_of "$R")" | tee -a "$LOG"; FAIL=$((FAIL+1)); FAILED_TESTS+=("pesan GET /api/v1/audit"); }
R=$(http GET /api/v1/extensions "$TOKEN_A")
check_code "GET /api/v1/extensions token lama A 401" 401 "$(code_of "$R")"
R=$(http POST /api/v1/extensions "$TOKEN_A" '{"name":"tidak-ada-ext"}')
check_code "POST /api/v1/extensions token lama A 401" 401 "$(code_of "$R")"
R=$(http DELETE /api/v1/extensions/tidak-ada-ext "$TOKEN_A")
check_code "DELETE /api/v1/extensions token lama A 401" 401 "$(code_of "$R")"
R=$(http GET /api/v1/roles "$TOKEN_A")
check_code "GET /api/v1/roles token lama A 401" 401 "$(code_of "$R")"
R=$(http POST /api/v1/roles "$TOKEN_A" '{"name":"p4ban_x","password":"short"}')
check_code "POST /api/v1/roles token lama A 401" 401 "$(code_of "$R")"
R=$(http DELETE "/api/v1/roles/p4ban_x" "$TOKEN_A")
check_code "DELETE /api/v1/roles token lama A 401" 401 "$(code_of "$R")"
R=$(http GET /api/v1/saved-queries "$TOKEN_A")
check_code "GET /api/v1/saved-queries token lama A 401" 401 "$(code_of "$R")"
R=$(http POST /api/v1/saved-queries "$TOKEN_A" '{"name":"p4ban-q2","sql":"SELECT 1"}')
check_code "POST /api/v1/saved-queries token lama A 401" 401 "$(code_of "$R")"
R=$(http DELETE "/api/v1/saved-queries/$SQ_ID" "$TOKEN_A")
check_code "DELETE /api/v1/saved-queries token lama A 401" 401 "$(code_of "$R")"
R=$(http GET /api/v1/management/projects "$MGMT_A")
check_code "GET /api/v1/management/projects fbm_ A 401" 401 "$(code_of "$R")"
echo "$(body_of "$R")" | grep -q "account is disabled" \
  && echo "PASS: pesan fbm_ 'account is disabled'" | tee -a "$LOG" && PASS=$((PASS+1)) \
  || { echo "FAIL: pesan fbm_: $(body_of "$R")" | tee -a "$LOG"; FAIL=$((FAIL+1)); FAILED_TESTS+=("pesan fbm_"); }

say "4c. WS sesudah ban: konsol A + end-user A ditolak 401"
if BASE="$BASE" WS_URL="ws://127.0.0.1:$PORT/realtime/v1" REF_A="$REF_A" TOKEN_A="$TOKEN_A" STATE_FILE="$WS_STATE" node test-p4-ws-ban.mjs after-a >>"$LOG" 2>&1; then
  echo "PASS: WS sesudah ban (konsol + end-user A ditolak 401)" | tee -a "$LOG"; PASS=$((PASS+1));
else
  echo "FAIL: WS sesudah ban — lihat $LOG" | tee -a "$LOG"; FAIL=$((FAIL+1)); FAILED_TESTS+=("WS sesudah ban");
fi

say "5. Akun B (tidak di-ban) tetap jalan normal"
EMAIL_B="p4ban-b-$TS@forgebase.local"
R=$(http POST /auth/signup "" "{\"email\":\"$EMAIL_B\",\"password\":\"P4BanPass123456\"}")
check "signup B 201" "[ \"$(code_of "$R")\" = 201 ]"
TOKEN_B=$(echo "$(body_of "$R")" | jq -r .token)
R=$(http GET /projects "$TOKEN_B")
check_code "GET /projects token B 200" 200 "$(code_of "$R")"
R=$(http POST /projects "$TOKEN_B" '{"name":"P4 Ban B"}')
check "buat proyek B 201" "[ \"$(code_of "$R")\" = 201 ]"
REF_B=$(echo "$(body_of "$R")" | jq -r .ref)
R=$(http POST "/api/v1/$REF_B/tables" "$TOKEN_B" '{"name":"todos","columns":[{"name":"title","type":"text","nullable":false}]}')
check_code "tabel todos B 201" 201 "$(code_of "$R")"
R=$(http POST "/api/v1/projects/$REF_B/transfer" "$TOKEN_B" '{"org_id":null}')
check_code "POST transfer token B 200" 200 "$(code_of "$R")"
R=$(http GET /api/v1/organizations "$TOKEN_B")
check_code "GET /api/v1/organizations token B 200" 200 "$(code_of "$R")"
R=$(http POST /api/v1/management-tokens "$TOKEN_B" '{"name":"p4ban-b-ok"}')
check_code "POST /api/v1/management-tokens token B 201" 201 "$(code_of "$R")"
MGMT_B=$(echo "$(body_of "$R")" | jq -r .token)

say "5b. Akun B tetap jalan di route celah ban Fase 4"
R=$(http GET /api/v1/audit "$TOKEN_B")
check_code "GET /api/v1/audit token B 200" 200 "$(code_of "$R")"
R=$(http GET /api/v1/extensions "$TOKEN_B")
check_code "GET /api/v1/extensions token B 200" 200 "$(code_of "$R")"
R=$(http GET /api/v1/roles "$TOKEN_B")
check_code "GET /api/v1/roles token B 200" 200 "$(code_of "$R")"
R=$(http GET /api/v1/saved-queries "$TOKEN_B")
check_code "GET /api/v1/saved-queries token B 200" 200 "$(code_of "$R")"
R=$(http GET /api/v1/management/projects "$MGMT_B")
check_code "GET /api/v1/management/projects fbm_ B 200" 200 "$(code_of "$R")"

if BASE="$BASE" WS_URL="ws://127.0.0.1:$PORT/realtime/v1" REF_A="$REF_A" TOKEN_A="$TOKEN_A" REF_B="$REF_B" TOKEN_B="$TOKEN_B" STATE_FILE="$WS_STATE" node test-p4-ws-ban.mjs after-b >>"$LOG" 2>&1; then
  echo "PASS: WS akun B (tidak di-ban) tetap subscribe/join" | tee -a "$LOG"; PASS=$((PASS+1));
else
  echo "FAIL: WS akun B — lihat $LOG" | tee -a "$LOG"; FAIL=$((FAIL+1)); FAILED_TESTS+=("WS akun B");
fi

stop_server
echo "==================================================" | tee -a "$LOG"
echo "PASS=$PASS FAIL=$FAIL" | tee -a "$LOG"
if [ "$FAIL" -gt 0 ]; then
  echo "FAILED: ${FAILED_TESTS[*]}" | tee -a "$LOG"
  exit 1
fi
echo "SEMUA TES LOLOS" | tee -a "$LOG"
exit 0
