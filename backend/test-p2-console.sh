#!/usr/bin/env bash
# ForgeBase Fase 2 item 14 — E2E test: ban + reset password console user.
# Self-contained: buat DB (bila belum ada), jalankan migrasi, start server
# di :3006, jalankan semua cek, matikan server.
# Usage (dari backend/):
#   ./test-p2-console.sh
#   DATABASE_URL=postgres://forgebase:forgebase123@127.0.0.1:5432/forgebase_p2_console \
#   PORT=3006 ./test-p2-console.sh
# Keluar 0 bila semua cek lolos, 1 bila ada yang gagal.
# Prasyarat: Postgres 16 lokal jalan, role forgebase ada, node_modules terinstall.
set -u
cd "$(dirname "$0")"

BASE=${BASE:-http://127.0.0.1:${PORT:-3006}}
DB_URL=${DATABASE_URL:-postgres://forgebase:forgebase123@127.0.0.1:5432/forgebase_p2_console}
DB_NAME=$(echo "$DB_URL" | sed -E 's#.*/([^/?]+).*#\1#')
export FORGE_JWT_SECRET=${FORGE_JWT_SECRET:-test-secret-min-32-chars-long-0123456789}
export DATABASE_URL="$DB_URL"
export PORT=${PORT:-3006}

PASS=0; FAIL=0
# check: kondisi shell (jangan pernah menaruh body JSON di sini — tanda
# kutipnya hancur saat eval; pakai jcheck untuk asersi isi JSON).
check() { # check "<nama>" "<kondisi shell>"
  if eval "$2"; then echo "PASS: $1"; PASS=$((PASS+1)); else echo "FAIL: $1"; FAIL=$((FAIL+1)); fi
}
# jcheck "<nama>" "<body-json>" "<filter-jq>"
jcheck() {
  if echo "$2" | jq -e "$3" >/dev/null 2>&1; then echo "PASS: $1"; PASS=$((PASS+1));
  else echo "FAIL: $1 (body: $2)"; FAIL=$((FAIL+1)); fi
}
code_of() { echo "$1" | tail -1; }
body_of() { echo "$1" | sed '$d'; }
psqlq() { psql "$DB_URL" -t -A -c "$1"; }
http() { # http <method> <path> [bearer] [json-body] -> body + "\n<code>"
  local method="$1" path="$2" bearer="${3:-}" data="${4:-}"
  local args=(-s -w '\n%{http_code}')
  [ -n "$bearer" ] && args+=(-H "Authorization: Bearer $bearer")
  [ -n "$data" ] && args+=(-H 'Content-Type: application/json' -d "$data")
  curl "${args[@]}" -X "$method" "$BASE$path"
}

echo "== 0. Siapkan DB + migrasi + server =="
if ! psql "$DB_URL" -c "SELECT 1" >/dev/null 2>&1; then
  echo "DB $DB_NAME belum ada, mencoba membuat (butuh akses postgres)..."
  su postgres -c "psql -c \"CREATE DATABASE $DB_NAME OWNER forgebase\"" 2>&1 | head -2
  psql "$DB_URL" -c "SELECT 1" >/dev/null 2>&1 || { echo "FAIL: tidak bisa konek ke DB $DB_NAME"; exit 1; }
fi
npx tsx src/migrate.ts >/tmp/forgebase-p2-console-migrate.log 2>&1 \
  || { echo "FAIL: migrasi gagal"; tail -20 /tmp/forgebase-p2-console-migrate.log; exit 1; }
grep -q "020_console_ban_password_reset" /tmp/forgebase-p2-console-migrate.log \
  && echo "PASS: migrasi 020 teraplikasi" && PASS=$((PASS+1)) \
  || { echo "FAIL: migrasi 020 tidak ada di log"; FAIL=$((FAIL+1)); }

SERVER_PID=""
cleanup() { [ -n "$SERVER_PID" ] && kill -- -"$SERVER_PID" 2>/dev/null; }
trap cleanup EXIT
# setsid: server jadi pemimpin process group sendiri, supaya cleanup
# membunuh npx + node tsx-nya (kill pid biasa hanya membunuh wrapper).
DATABASE_URL="$DB_URL" PORT="$PORT" FORGE_JWT_SECRET="$FORGE_JWT_SECRET" \
  setsid npx tsx src/index.ts >/tmp/forgebase-p2-console-server.log 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 30); do
  curl -s "$BASE/health" | grep -q '"ok":true' && break
  sleep 1
done
curl -s "$BASE/health" | grep -q '"ok":true' \
  && echo "PASS: server hidup di $BASE (pgid $SERVER_PID)" && PASS=$((PASS+1)) \
  || { echo "FAIL: server tidak hidup"; tail -20 /tmp/forgebase-p2-console-server.log; exit 1; }

TS=$(date +%s)
EMAIL_A="ban-$TS@forgebase.local"
EMAIL_B="reset-$TS@forgebase.local"
EMAIL_C="opban-$TS@forgebase.local"
PASS_A="BanPass123456"
PASS_B="ResetPass123456"
PASS_B2="ResetPassBaru789"
PASS_C="OpBanPass123456"

echo "== 1. Signup + login akun A (korban ban) =="
R=$(http POST /auth/signup "" "{\"email\":\"$EMAIL_A\",\"password\":\"$PASS_A\"}")
check "signup A 201" "[ \"$(code_of "$R")\" = 201 ]"
TOKEN_A=$(echo "$(body_of "$R")" | jq -r .token)
REFRESH_A=$(echo "$(body_of "$R")" | jq -r .refreshToken)
R=$(http GET /projects "$TOKEN_A")
check "GET /projects token A 200 (baseline)" "[ \"$(code_of "$R")\" = 200 ]"

echo "== 2. Self-deactivate: POST /auth/account/disable =="
R=$(http POST /auth/account/disable "$TOKEN_A" '{}')
check "disable A 200" "[ \"$(code_of "$R")\" = 200 ]"
jcheck "disable A {disabled:true}" "$(body_of "$R")" '.disabled == true'
BANNED=$(psqlq "SELECT banned, banned_reason FROM forge.console_users WHERE email='$EMAIL_A'")
check "DB: A banned=true, reason=self-deactivated" "[ \"$BANNED\" = 't|self-deactivated' ]"
NRT=$(psqlq "SELECT count(*) FROM forge.refresh_tokens rt JOIN forge.console_users u ON u.id=rt.console_user_id WHERE u.email='$EMAIL_A'")
check "DB: refresh token A sudah 0 (dicabut)" "[ \"$NRT\" = 0 ]"

echo "== 3. Akun di-ban: login + refresh + token lama ditolak =="
R=$(http POST /auth/login "" "{\"email\":\"$EMAIL_A\",\"password\":\"$PASS_A\"}")
check "login A ditolak 401" "[ \"$(code_of "$R")\" = 401 ]"
echo "$(body_of "$R")" | grep -q "account is disabled" \
  && echo "PASS: pesan login A 'account is disabled'" && PASS=$((PASS+1)) \
  || { echo "FAIL: pesan login A: $(body_of "$R")"; FAIL=$((FAIL+1)); }
R=$(http POST /auth/refresh "" "{\"refreshToken\":\"$REFRESH_A\"}")
check "refresh A ditolak 401" "[ \"$(code_of "$R")\" = 401 ]"
R=$(http GET /projects "$TOKEN_A")
check "GET /projects token lama A ditolak 401" "[ \"$(code_of "$R")\" = 401 ]"

echo "== 4. Forgot-password akun banned: 200 tapi TIDAK ada email =="
N_BEFORE=$(psqlq "SELECT count(*) FROM forge.console_outbox WHERE to_email='$EMAIL_A'")
R=$(http POST /auth/forgot-password "" "{\"email\":\"$EMAIL_A\"}")
check "forgot-password A 200" "[ \"$(code_of "$R")\" = 200 ]"
jcheck "forgot-password A {ok:true}" "$(body_of "$R")" '.ok == true'
N_AFTER=$(psqlq "SELECT count(*) FROM forge.console_outbox WHERE to_email='$EMAIL_A'")
check "tidak ada email reset untuk A (banned)" "[ \"$N_BEFORE\" = \"$N_AFTER\" ]"

echo "== 5. Signup + login akun B (korban reset) =="
R=$(http POST /auth/signup "" "{\"email\":\"$EMAIL_B\",\"password\":\"$PASS_B\"}")
check "signup B 201" "[ \"$(code_of "$R")\" = 201 ]"
TOKEN_B=$(echo "$(body_of "$R")" | jq -r .token)
REFRESH_B=$(echo "$(body_of "$R")" | jq -r .refreshToken)

echo "== 6. Forgot-password akun tak dikenal: 200, tanpa email (tanpa enumerasi) =="
R=$(http POST /auth/forgot-password "" "{\"email\":\"tidak-ada-$TS@forgebase.local\"}")
check "forgot-password unknown 200" "[ \"$(code_of "$R")\" = 200 ]"
jcheck "forgot-password unknown {ok:true}" "$(body_of "$R")" '.ok == true'
N_UNK=$(psqlq "SELECT count(*) FROM forge.console_outbox WHERE to_email='tidak-ada-$TS@forgebase.local'")
check "tidak ada email untuk alamat tak dikenal" "[ \"$N_UNK\" = 0 ]"

echo "== 7. Forgot-password B -> token dari console_outbox =="
R=$(http POST /auth/forgot-password "" "{\"email\":\"$EMAIL_B\"}")
check "forgot-password B 200" "[ \"$(code_of "$R")\" = 200 ]"
BODY_B=$(psqlq "SELECT body FROM forge.console_outbox WHERE to_email='$EMAIL_B' ORDER BY created_at DESC LIMIT 1")
TOKEN_B_RESET=$(echo "$BODY_B" | grep -o 'token=[A-Za-z0-9_-]*' | head -1 | cut -d= -f2)
check "token reset B ada di console_outbox" "[ -n \"$TOKEN_B_RESET\" ]"
echo "$BODY_B" | grep -q 'within 1 hour' \
  && echo "PASS: isi email reset menyebut TTL 1 jam" && PASS=$((PASS+1)) \
  || { echo "FAIL: isi email reset: $BODY_B"; FAIL=$((FAIL+1)); }

echo "== 8. Token salah / GET validasi =="
R=$(http GET "/auth/reset-password?token=token-salah-123")
check "GET reset-password token salah 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(http GET "/auth/reset-password?token=$TOKEN_B_RESET")
check "GET reset-password token benar 200" "[ \"$(code_of "$R")\" = 200 ]"
jcheck "GET reset-password {valid:true, email=B}" "$(body_of "$R")" ".valid == true and .email == \"$EMAIL_B\""

echo "== 9. POST reset: token salah, password pendek, lalu sukses =="
R=$(http POST /auth/reset-password "" "{\"token\":\"token-salah-123\",\"password\":\"$PASS_B2\"}")
check "POST reset token salah 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(http POST /auth/reset-password "" "{\"token\":\"$TOKEN_B_RESET\",\"password\":\"pendek\"}")
check "POST reset password <12 ditolak 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(http POST /auth/reset-password "" "{\"token\":\"$TOKEN_B_RESET\",\"password\":\"$PASS_B2\"}")
check "POST reset token benar 200" "[ \"$(code_of "$R")\" = 200 ]"
jcheck "POST reset {ok:true}" "$(body_of "$R")" '.ok == true'

echo "== 10. Token sekali pakai + sesi lama mati =="
R=$(http POST /auth/reset-password "" "{\"token\":\"$TOKEN_B_RESET\",\"password\":\"$PASS_B2\"}")
check "pakai ulang token yang sama 400" "[ \"$(code_of "$R")\" = 400 ]"
USED=$(psqlq "SELECT used_at IS NOT NULL FROM forge.console_password_resets t JOIN forge.console_users u ON u.id=t.console_user_id WHERE u.email='$EMAIL_B'")
check "DB: token reset B used_at terisi" "[ \"$USED\" = t ]"
R=$(http POST /auth/login "" "{\"email\":\"$EMAIL_B\",\"password\":\"$PASS_B\"}")
check "login B password lama 401" "[ \"$(code_of "$R")\" = 401 ]"
R=$(http POST /auth/login "" "{\"email\":\"$EMAIL_B\",\"password\":\"$PASS_B2\"}")
check "login B password baru 200" "[ \"$(code_of "$R")\" = 200 ]"
TOKEN_B2=$(echo "$(body_of "$R")" | jq -r .token)
R=$(http POST /auth/refresh "" "{\"refreshToken\":\"$REFRESH_B\"}")
check "refresh lama B ditolak 401 (sesi dicabut)" "[ \"$(code_of "$R")\" = 401 ]"
R=$(http GET /projects "$TOKEN_B2")
check "GET /projects token baru B 200" "[ \"$(code_of "$R")\" = 200 ]"

echo "== 11. Token kedaluwarsa ditolak =="
R=$(http POST /auth/forgot-password "" "{\"email\":\"$EMAIL_B\"}")
check "forgot-password B kedua 200" "[ \"$(code_of "$R")\" = 200 ]"
BODY_B2=$(psqlq "SELECT body FROM forge.console_outbox WHERE to_email='$EMAIL_B' ORDER BY created_at DESC LIMIT 1")
TOKEN_EXP=$(echo "$BODY_B2" | grep -o 'token=[A-Za-z0-9_-]*' | head -1 | cut -d= -f2)
check "token kedua B ada" "[ -n \"$TOKEN_EXP\" ]"
psqlq "UPDATE forge.console_password_resets SET expires_at = now() - interval '1 hour' WHERE id = (SELECT t.id FROM forge.console_password_resets t JOIN forge.console_users u ON u.id=t.console_user_id WHERE u.email='$EMAIL_B' AND t.used_at IS NULL ORDER BY t.created_at DESC LIMIT 1)" >/dev/null
R=$(http GET "/auth/reset-password?token=$TOKEN_EXP")
check "GET reset-password token kedaluwarsa 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(http POST /auth/reset-password "" "{\"token\":\"$TOKEN_EXP\",\"password\":\"ResetLagi123456\"}")
check "POST reset token kedaluwarsa 400" "[ \"$(code_of "$R")\" = 400 ]"

echo "== 12. Ban operator via flag DB (tanpa API) =="
R=$(http POST /auth/signup "" "{\"email\":\"$EMAIL_C\",\"password\":\"$PASS_C\"}")
check "signup C 201" "[ \"$(code_of "$R")\" = 201 ]"
TOKEN_C=$(echo "$(body_of "$R")" | jq -r .token)
REFRESH_C=$(echo "$(body_of "$R")" | jq -r .refreshToken)
psqlq "UPDATE forge.console_users SET banned = true, banned_at = now(), banned_reason = 'operator: spam' WHERE email='$EMAIL_C'" >/dev/null
NRT_C=$(psqlq "SELECT count(*) FROM forge.refresh_tokens rt JOIN forge.console_users u ON u.id=rt.console_user_id WHERE u.email='$EMAIL_C'")
check "trigger: refresh token C 0 setelah ban operator" "[ \"$NRT_C\" = 0 ]"
R=$(http POST /auth/login "" "{\"email\":\"$EMAIL_C\",\"password\":\"$PASS_C\"}")
check "login C (ban operator) 401" "[ \"$(code_of "$R")\" = 401 ]"
R=$(http POST /auth/refresh "" "{\"refreshToken\":\"$REFRESH_C\"}")
check "refresh C (ban operator) 401" "[ \"$(code_of "$R")\" = 401 ]"
R=$(http GET /projects "$TOKEN_C")
check "GET /projects token lama C 401" "[ \"$(code_of "$R")\" = 401 ]"

echo "== 13. Fase 1 tidak rusak: signup+project akun baru =="
EMAIL_D="smoke-$TS@forgebase.local"
R=$(http POST /auth/signup "" "{\"email\":\"$EMAIL_D\",\"password\":\"SmokePass123456\"}")
check "signup D 201" "[ \"$(code_of "$R")\" = 201 ]"
TOKEN_D=$(echo "$(body_of "$R")" | jq -r .token)
R=$(http POST /projects "$TOKEN_D" '{"name":"P2 Console Smoke"}')
check "buat project D 201" "[ \"$(code_of "$R")\" = 201 ]"
REF_D=$(echo "$(body_of "$R")" | jq -r .ref)
R=$(http GET "/projects/$REF_D" "$TOKEN_D")
check "GET project D 200" "[ \"$(code_of "$R")\" = 200 ]"

echo
echo "HASIL: PASS=$PASS FAIL=$FAIL"
[ "$FAIL" = 0 ]
