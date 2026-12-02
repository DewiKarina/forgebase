#!/usr/bin/env bash
# Tim ForgeBase Base Server — Item 5 (kesiapan produksi).
# Bukti lokal: NODE_ENV=production + mock SMTP -> reset/magic/confirm
# terkirim via SMTP dan bisa dipakai end-to-end; outbox tetap kosong;
# SMTP mati di tengah jalan -> 503 fail-closed (tanpa fallback outbox).
#
#   bash test-prodready-smtp.sh   (from backend/)
#
# Server :3330, DB segar forgebase_bs_prodready, mock SMTP :3326
# (Node stdlib saja, tanpa kredensial/SMTP asli apa pun).
# Keluar 0 bila semua cek lolos, 1 bila ada yang gagal.
set -u
cd "$(dirname "$0")"

DB_NAME=forgebase_bs_prodready
export DATABASE_URL="postgres://forgebase:forgebase123@localhost:5432/$DB_NAME"
export FORGE_JWT_SECRET="bs-prodready-test-secret-that-is-long-enough-0123456789"
export RATE_LIMIT_GLOBAL=10000
MOCK_SMTP_PORT=3326
PORT=3330
LOG_DIR="$PWD/../logs-prodready"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/test-prodready-smtp.log"
: > "$LOG"
PASS=0; FAIL=0; FAILED_TESTS=()

say() { echo "### $*" | tee -a "$LOG"; }
note() { echo "    $*" | tee -a "$LOG"; }
check() { # check "<nama>" "<kondisi shell>"
  if eval "$2"; then echo "PASS: $1" | tee -a "$LOG"; PASS=$((PASS+1));
  else echo "FAIL: $1" | tee -a "$LOG"; FAIL=$((FAIL+1)); FAILED_TESTS+=("$1"); fi
}
code_of() { echo "$1" | tail -1; }
body_of() { echo "$1" | sed '$d'; }
psqlc() { psql "$DATABASE_URL" -tA -v ON_ERROR_STOP=1 -c "$1"; }

# --- mock SMTP (Node stdlib): terima + simpan pesan mentah ---------------
cat > "$LOG_DIR/mock-smtp.cjs" <<'SMTPJS'
const net = require("net");
const fs = require("fs");
const CAPTURE = process.argv[2];
fs.writeFileSync(CAPTURE, "");
const server = net.createServer((sock) => {
  sock.write("220 mock-smtp ForgeBase prodready test SMTP\r\n");
  let buf = "", inData = false, data = "";
  sock.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\r\n")) !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      if (inData) {
        if (line === ".") {
          inData = false;
          fs.appendFileSync(CAPTURE, "=====MSG=====\n" + data + "\n");
          data = "";
          sock.write("250 OK: message queued\r\n");
        } else { data += line + "\n"; }
        continue;
      }
      const up = line.toUpperCase();
      if (up.startsWith("EHLO") || up.startsWith("HELO")) sock.write("250-mock\r\n250 AUTH\r\n");
      else if (up.startsWith("MAIL FROM")) sock.write("250 OK\r\n");
      else if (up.startsWith("RCPT TO")) sock.write("250 OK\r\n");
      else if (up === "DATA") { inData = true; sock.write("354 End data with <CR><LF>.<CR><LF>\r\n"); }
      else if (up === "RSET") sock.write("250 OK\r\n");
      else if (up === "QUIT") { sock.write("221 Bye\r\n"); sock.end(); }
      else sock.write("250 OK\r\n");
    }
  });
});
server.listen(3326, "127.0.0.1", () => console.log("mock smtp on 3326"));
SMTPJS

CAPTURE="$LOG_DIR/smtp-captured.txt"
node "$LOG_DIR/mock-smtp.cjs" "$CAPTURE" > "$LOG_DIR/mock-smtp.log" 2>&1 &
MOCK_SMTP_PID=$!
sleep 1
kill -0 $MOCK_SMTP_PID 2>/dev/null || { echo "mock smtp failed to start"; cat "$LOG_DIR/mock-smtp.log"; exit 1; }
trap 'kill $MOCK_SMTP_PID ${SERVER_PID:-} 2>/dev/null; exit ${FAIL:-1}' EXIT

# --- fresh DB + migrate ----------------------------------------------------
say "0. Fresh DB $DB_NAME + migrate"
psql "postgres://forgebase:forgebase123@localhost:5432/postgres" \
  -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='$DB_NAME' AND pid <> pg_backend_pid()" >> "$LOG" 2>&1 || true
psql "postgres://forgebase:forgebase123@localhost:5432/postgres" -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS $DB_NAME" -c "CREATE DATABASE $DB_NAME" >> "$LOG" 2>&1 \
  || { echo "DB setup failed; see $LOG"; exit 1; }
npx tsx src/migrate.ts > "$LOG_DIR/migrate.log" 2>&1 || { echo "MIGRATION FAILED"; cat "$LOG_DIR/migrate.log"; exit 1; }
check "migrasi selesai (tabel forge.users ada)" "[ \"$(psqlc "SELECT 1 FROM pg_tables WHERE schemaname='forge' AND tablename='users'")\" = 1 ]"

# --- start server: NODE_ENV=production + mock SMTP -------------------------
say "1. Start server :$PORT NODE_ENV=production + mock SMTP"
setsid env \
  PORT=$PORT NODE_ENV=production ALLOW_EPHEMERAL_STORAGE=true \
  PUBLIC_URL="http://127.0.0.1:$PORT" \
  SMTP_HOST=127.0.0.1 SMTP_PORT=$MOCK_SMTP_PORT \
  SMTP_USER="test@forgebase.local" SMTP_PASS="testpass" \
  SMTP_FROM="ForgeBase <noreply@forgebase.local>" \
  npx tsx src/index.ts > "$LOG_DIR/server-$PORT.log" 2>&1 &
SERVER_PID=$!
BASE="http://127.0.0.1:$PORT"
for i in $(seq 1 40); do
  curl -fsS "$BASE/health" >/dev/null 2>&1 && break
  sleep 1
  if [ "$i" = "40" ]; then echo "SERVER :$PORT DID NOT START"; tail -20 "$LOG_DIR/server-$PORT.log"; exit 1; fi
done
note "server up :$PORT (pid $SERVER_PID, NODE_ENV=production, smtp=mock)"
check "GET /health 200 di production" "[ \"$(curl -s -o /dev/null -w '%{http_code}' "$BASE/health")\" = 200 ]"

smtp_text() { python3 -c "import quopri,sys; sys.stdout.write(quopri.decodestring(open('$CAPTURE','rb').read()).decode('utf-8','replace'))"; }
smtp_count() { grep -c "=====MSG=====" "$CAPTURE" || true; }
outbox_count() { # $1=token $2=ref $3=kind $4=email
  curl -s "$BASE/api/v1/$2/outbox?limit=100" -H "Authorization: Bearer $1" \
    | jq -r --arg k "$3" --arg e "$4" '[.[] | select(.kind==$k and .to_email==$e)] | length'
}

# --- setup console + project + end-user ------------------------------------
say "2. Setup console + project + end-user"
TS=$(date +%s)
CEMAIL="bs-$TS@forgebase.local"
CSIGNUP=$(curl -s -X POST "$BASE/auth/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$CEMAIL\",\"password\":\"BsConsolePass123\"}")
CTOKEN=$(echo "$CSIGNUP" | jq -r .token)
check "console signup memberi token" "[ -n \"$CTOKEN\" ] && [ \"$CTOKEN\" != null ]"
PROJ=$(curl -s -X POST "$BASE/projects" -H "Authorization: Bearer $CTOKEN" -H 'Content-Type: application/json' -d '{"name":"BS Prodready"}')
REF=$(echo "$PROJ" | jq -r .ref)
check "project dibuat (ref=$REF)" "[ -n \"$REF\" ] && [ \"$REF\" != null ]"
UEMAIL="user-bs-$TS@forgebase.local"
S=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL\",\"password\":\"UserBsPass12345\"}")
check "end-user signup di production+SMTP -> 201" "[ \"$(code_of "$S")\" = 201 ]"
sleep 1

say "3. Confirm signup lewat SMTP (production)"
check "mock SMTP menerima email confirm signup" "[ \"$(smtp_count)\" = 1 ]"
check "confirm signup TIDAK masuk outbox" "[ \"$(outbox_count "$CTOKEN" "$REF" confirm "$UEMAIL")\" = 0 ]"
CONFIRM_TOKEN=$(smtp_text | grep -o 'confirm?token=[A-Za-z0-9_-]*' | tail -1 | cut -d= -f2)
check "link confirm ada di email SMTP" "[ -n \"$CONFIRM_TOKEN\" ]"
check "link confirm memakai PUBLIC_URL" "smtp_text | grep -q 'http://127.0.0.1:3330/auth/'"
CB=$(curl -s -w '\n%{http_code}' "$BASE/auth/$REF/confirm?token=$CONFIRM_TOKEN")
check "GET confirm token dari email -> 200" "[ \"$(code_of "$CB")\" = 200 ]"
check "confirm menjawab email_verified=true" "[ \"$(echo "$(body_of "$CB")" | jq -r .email_verified)\" = true ]"
L_VER=$(curl -s -X POST "$BASE/auth/$REF/login" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL\",\"password\":\"UserBsPass12345\"}")
check "login sesudah confirm email_verified=true" "echo \"\$L_VER\" | jq -e '.user.email_verified == true' >/dev/null"

say "4. Reset password lewat SMTP (production), end-to-end"
BEFORE=$(smtp_count)
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/recover" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL\"}")
check "recover production+SMTP -> 200" "[ \"$(code_of "$R")\" = 200 ]"
RB=$(body_of "$R")
check "recover production+SMTP delivery=smtp" "echo \"\$RB\" | jq -e '.delivery == \"smtp\"' >/dev/null"
sleep 1
check "mock SMTP menerima 1 pesan reset baru" "[ \"$(smtp_count)\" = \"$((BEFORE + 1))\" ]"
check "reset TIDAK masuk outbox" "[ \"$(outbox_count "$CTOKEN" "$REF" reset "$UEMAIL")\" = 0 ]"
RESET_TOKEN=$(smtp_text | grep -o 'reset-password?token=[A-Za-z0-9_-]*' | tail -1 | cut -d= -f2)
check "link reset ada di email SMTP" "[ -n \"$RESET_TOKEN\" ]"
V=$(curl -s -w '\n%{http_code}' "$BASE/auth/$REF/reset-password?token=$RESET_TOKEN")
VB=$(body_of "$V")
check "GET reset-password token dari email -> 200 valid" "[ \"$(code_of "$V")\" = 200 ] && echo \"\$VB\" | jq -e '.valid == true' >/dev/null"
RP=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/reset-password" -H 'Content-Type: application/json' -d "{\"token\":\"$RESET_TOKEN\",\"password\":\"UserBsNewPass12345\"}")
check "POST reset-password token dari email -> 200" "[ \"$(code_of "$RP")\" = 200 ]"
check "login password baru -> 200" "[ \"$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/auth/$REF/login" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL\",\"password\":\"UserBsNewPass12345\"}")\" = 200 ]"
check "login password lama -> 401" "[ \"$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/auth/$REF/login" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL\",\"password\":\"UserBsPass12345\"}")\" = 401 ]"
check "token reset dipakai-ulang -> 400" "[ \"$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/auth/$REF/reset-password" -H 'Content-Type: application/json' -d "{\"token\":\"$RESET_TOKEN\",\"password\":\"UserBsXyz12345\"}")\" = 400 ]"

say "5. Magic link lewat SMTP (production), end-to-end"
M=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/magic-link" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL\"}")
check "magic-link production+SMTP -> 200" "[ \"$(code_of "$M")\" = 200 ]"
MB=$(body_of "$M")
check "magic-link production+SMTP delivery=smtp" "echo \"\$MB\" | jq -e '.delivery == \"smtp\"' >/dev/null"
sleep 1
check "magic link TIDAK masuk outbox" "[ \"$(outbox_count "$CTOKEN" "$REF" magic "$UEMAIL")\" = 0 ]"
MAGIC_TOKEN=$(smtp_text | grep -o 'magic-link/verify?token=[A-Za-z0-9_-]*' | tail -1 | cut -d= -f2)
check "link magic ada di email SMTP" "[ -n \"$MAGIC_TOKEN\" ]"
MV=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/magic-link/verify" -H 'Content-Type: application/json' -d "{\"token\":\"$MAGIC_TOKEN\"}")
MVB=$(body_of "$MV")
check "magic verify token dari email -> 200 + JWT" "[ \"$(code_of "$MV")\" = 200 ] && echo \"\$MVB\" | jq -e '.token | length > 10' >/dev/null"
MTOKEN=$(echo "$MVB" | jq -r .token)
check "JWT dari magic link bisa GET /me" "[ \"$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/$REF/me" -H "Authorization: Bearer $MTOKEN")\" = 200 ]"
check "magic token dipakai-ulang -> 400" "[ \"$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/auth/$REF/magic-link/verify" -H 'Content-Type: application/json' -d "{\"token\":\"$MAGIC_TOKEN\"}")\" = 400 ]"

say "6. Resend-confirmation untuk user belum terverifikasi (production+SMTP)"
UEMAIL2="user-bs2-$TS@forgebase.local"
curl -s -X POST "$BASE/auth/$REF/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL2\",\"password\":\"UserBs2Pass12345\"}" >/dev/null
sleep 1
OLD=$(smtp_text | grep -o 'confirm?token=[A-Za-z0-9_-]*' | tail -1 | cut -d= -f2)
check "user ke-2 punya token confirm awal dari SMTP" "[ -n \"$OLD\" ]"
BEFORE_R=$(smtp_count)
RC=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/resend-confirmation" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL2\"}")
check "resend-confirmation production+SMTP -> 200" "[ \"$(code_of "$RC")\" = 200 ]"
sleep 1
check "resend mengirim 1 pesan SMTP baru" "[ \"$(smtp_count)\" = \"$((BEFORE_R + 1))\" ]"
check "resend TIDAK menambah outbox confirm" "[ \"$(outbox_count "$CTOKEN" "$REF" confirm "$UEMAIL2")\" = 0 ]"
NEW=$(smtp_text | grep -o 'confirm?token=[A-Za-z0-9_-]*' | tail -1 | cut -d= -f2)
check "token confirm baru berbeda dari token lama" "[ -n \"$NEW\" ] && [ \"$NEW\" != \"$OLD\" ]"
check "token confirm lama sesudah resend -> 400" "[ \"$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/auth/$REF/confirm" -H 'Content-Type: application/json' -d "{\"token\":\"$OLD\"}")\" = 400 ]"
check "token confirm baru (POST) -> 200" "[ \"$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/auth/$REF/confirm" -H 'Content-Type: application/json' -d "{\"token\":\"$NEW\"}")\" = 200 ]"

say "7. SMTP mati di tengah jalan -> 503 fail-closed, tanpa fallback outbox"
kill $MOCK_SMTP_PID 2>/dev/null; sleep 1
OUTBOX_BEFORE=$(psqlc "SELECT count(*) FROM forge.outbox WHERE project_ref='$REF'")
R_DOWN=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/recover" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL\"}")
check "recover saat SMTP mati -> 503" "[ \"$(code_of "$R_DOWN")\" = 503 ]"
RDB=$(body_of "$R_DOWN")
check "pesan 503 menyebut gagal kirim via SMTP" "echo \"\$RDB\" | grep -qi 'failed to send email via SMTP'"
check "recover 503 saat SMTP mati TIDAK menulis outbox" "[ \"$(psqlc "SELECT count(*) FROM forge.outbox WHERE project_ref='$REF'")\" = \"$OUTBOX_BEFORE\" ]"
# Catatan jujur: di jalur recover, token dibuat SEBELUM sendAuthEmail
# dipanggil, jadi saat SMTP mati 1 baris token (hash-only, raw tidak
# pernah keluar server, TTL 1 jam) tertinggal di DB. Ini TIDAK sama
# dengan kasus "tanpa SMTP" (gate 503 sebelum token dibuat = 0 token).
check "token reset gagal-kirim tertinggal 1 baris hash-only (raw tak terekspos)" "[ \"$(psqlc "SELECT count(*) FROM forge.auth_tokens WHERE project_ref='$REF' AND kind='reset' AND used_at IS NULL")\" = 1 ]"
check "raw token gagal-kirim TIDAK ada di log server" "! grep -q 'reset-password?token=' \"$LOG_DIR/server-$PORT.log\""
kill -- -$SERVER_PID 2>/dev/null; wait $SERVER_PID 2>/dev/null; sleep 1

# --- summary ---------------------------------------------------------------
trap - EXIT
echo "==================================================" | tee -a "$LOG"
echo "BS PRODREADY SMTP: PASS=$PASS FAIL=$FAIL" | tee -a "$LOG"
if [ "$FAIL" != "0" ]; then
  echo "FAILED: ${FAILED_TESTS[*]}" | tee -a "$LOG"
  exit 1
fi
echo "BS PRODREADY SMTP: ALL PASS" | tee -a "$LOG"
exit 0
