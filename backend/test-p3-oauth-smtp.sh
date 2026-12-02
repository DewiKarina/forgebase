#!/usr/bin/env bash
# ForgeBase Fase 3 item 19 — E2E test: OAuth state/PKCE + SMTP wajib di produksi.
#
#   ./test-p3-oauth-smtp.sh   (from backend/)
#
# Spins up the backend against a FRESH local Postgres DB (forgebase_p3_19)
# plus mock Google / mock GitHub / mock SMTP servers (Node stdlib only).
# Three server runs, same DB:
#   A. :3319 NODE_ENV=production, TANPA SMTP — OAuth state/PKCE + gate SMTP
#   B. :3320 dev + mock SMTP — reset/magic lewat SMTP, end-to-end
#   C. :3321 dev, tanpa SMTP — perilaku lama (outbox) tetap + ditandai dev
#
# Checks (ringkas):
#   A1. URL authorize Google/GitHub (+ per-project) memuat state + PKCE S256
#   A2. Alur lengkap state+PKCE benar -> 302/200, token berfungsi
#   A3. State palsu / tanpa state / kedaluwarsa / dipakai-ulang -> 401
#   A4. PKCE verifier salah (ditukar di DB) -> token exchange ditolak -> 401
#   A5. State lintas alur (console <-> proyek) -> 401
#   A6. Produksi tanpa SMTP: recover + magic-link -> 503, TANPA baris outbox
#       baru dan TANPA token reset/magic baru di DB
#   A8. (Fase 4 item 6) Produksi tanpa SMTP: resend-confirmation -> 503,
#       TANPA token confirm baru dan TANPA baris outbox confirm baru
#       (signup sendiri tetap 201 — confirm best-effort, lihat A7)
#   B1. Dev + SMTP: recover -> 200 delivery=smtp, link reset DITERIMA mock
#       SMTP, token dari email bisa reset password + login password baru
#   B2. Dev + SMTP: magic-link -> 200 delivery=smtp, link diterima SMTP,
#       verify -> 200 + token berfungsi, pakai ulang -> 400
#   B3. (Fase 4 item 6) Dev + SMTP: link confirm dari signup DITERIMA mock
#       SMTP, token bisa dipakai confirm (GET) + login email_verified=true;
#       resend untuk user belum terverifikasi -> 200 + 1 pesan SMTP baru,
#       token lama hangus, token baru bisa confirm
#   C1. Dev tanpa SMTP: recover/magic -> 200 delivery=outbox-dev + baris
#       outbox tercatat (perilaku lama dipertahankan, ditandai dev)
#   C2. (Fase 4 item 6) Dev tanpa SMTP: confirm signup + resend tetap
#       jalan via outbox-dev (perilaku lama dipertahankan)
#
# Keluar 0 bila semua cek lolos, 1 bila ada yang gagal.
set -u
cd "$(dirname "$0")"

DB_NAME=forgebase_f4_smtp
export DATABASE_URL="postgres://forgebase:forgebase123@localhost:5432/$DB_NAME"
export FORGE_JWT_SECRET="f4-smtp-test-secret-that-is-long-enough-0123456789"
export RATE_LIMIT_GLOBAL=10000
MOCK_GOOGLE=http://127.0.0.1:3322
MOCK_GITHUB=http://127.0.0.1:3323
MOCK_SMTP_PORT=3325
LOG_DIR=/tmp/forgebase-f4-smtp
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/test-p3-oauth-smtp.log"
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

# --- mock Google + GitHub (Node stdlib only) ------------------------------
# Token endpoint memvalidasi PKCE: bila file expected-verifier ada dan
# berisi nilai, code_verifier yang dikirim server HARUS sama persis —
# kalau tidak, 400 (provider menolak exchange). Skrip tes menulis file
# itu dari DB sebelum tiap callback, dan untuk skenario "verifier salah"
# menukar isi DB-nya (bukan file-nya).
cat > /tmp/f4-smtp-mock-oauth.cjs <<'MOCKJS'
const http = require("http");
const fs = require("fs");
const crypto = require("crypto");
const good = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const bad = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = good.publicKey.export({ format: "jwk" });
jwk.kid = "test-key-1"; jwk.alg = "RS256"; jwk.use = "sig";
function b64u(buf) { return Buffer.from(buf).toString("base64url"); }
function sign(key, payload) {
  const h = b64u(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "test-key-1" }));
  const b = b64u(JSON.stringify(payload));
  return h + "." + b + "." + b64u(crypto.sign("RSA-SHA256", Buffer.from(h + "." + b), key));
}
function idToken(key, overrides) {
  const now = Math.floor(Date.now() / 1000);
  return sign(key, Object.assign({
    iss: "https://accounts.google.com", aud: "test-google-client-id",
    sub: "mock-google-user-1", email: "oauth-test@forgebase.local",
    email_verified: true, iat: now, exp: now + 3600,
  }, overrides || {}));
}
// returns null when PKCE is fine, or an error string when it is not
function pkceCheck(body, expectedFile) {
  const params = new URLSearchParams(body);
  const v = params.get("code_verifier");
  if (!v) return "missing_verifier";
  let expected = "";
  try { expected = fs.readFileSync(expectedFile, "utf8").trim(); } catch { expected = ""; }
  if (expected && v !== expected) return "pkce_mismatch";
  return null;
}
const google = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (req.method === "POST" && u.pathname === "/token") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const pkceErr = pkceCheck(body, "/tmp/f4-smtp-expected-verifier-google.txt");
      if (pkceErr) { console.log("PKCE reject google: " + pkceErr);
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: pkceErr })); return;
      }
      const code = new URLSearchParams(body).get("code");
      let out;
      if (code === "valid") out = { access_token: "tok-valid", id_token: idToken(good.privateKey) };
      else if (code === "bad-sig") out = { access_token: "tok-bad", id_token: idToken(bad.privateKey) };
      else if (code === "expired") out = { access_token: "tok-exp", id_token: idToken(good.privateKey, { exp: Math.floor(Date.now() / 1000) - 10 }) };
      else if (code === "no-id-token") out = { access_token: "tok-userinfo" };
      else if (code === "bad-userinfo") out = { access_token: "tok-bad-userinfo" };
      else { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "invalid_grant" })); return; }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out));
    });
    return;
  }
  if (req.method === "GET" && u.pathname === "/jwks") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ keys: [jwk] })); return;
  }
  if (req.method === "GET" && u.pathname === "/userinfo") {
    if (req.headers.authorization === "Bearer tok-userinfo") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ sub: "mock-userinfo-sub-1", email: "oauth-userinfo@forgebase.local", email_verified: true }));
    } else {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_token" }));
    }
    return;
  }
  res.writeHead(404); res.end();
});
const github = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (req.method === "POST" && u.pathname === "/token") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let json = {};
      try { json = JSON.parse(body); } catch { /* ignore */ }
      const v = json.code_verifier;
      if (!v) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "missing_verifier" })); return; }
      let expected = "";
      try { expected = fs.readFileSync("/tmp/f4-smtp-expected-verifier-github.txt", "utf8").trim(); } catch { expected = ""; }
      if (expected && v !== expected) { console.log("PKCE reject github: pkce_mismatch"); res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "pkce_mismatch" })); return; }
      if (json.code === "valid-gh") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: "gh-tok-valid" }));
      } else {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "bad_verification_code" }));
      }
    });
    return;
  }
  if (req.method === "GET" && u.pathname === "/emails") {
    if (req.headers.authorization === "Bearer gh-tok-valid") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([{ email: "gh-user@forgebase.local", primary: true, verified: true }]));
    } else {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "Bad credentials" }));
    }
    return;
  }
  res.writeHead(404); res.end();
});
google.listen(3322, "127.0.0.1", () => console.log("mock google on 3322"));
github.listen(3323, "127.0.0.1", () => console.log("mock github on 3323"));
MOCKJS

# --- mock SMTP (Node stdlib only): terima + simpan pesan mentah -----------
cat > /tmp/f4-smtp-mock-smtp.cjs <<'SMTPJS'
const net = require("net");
const fs = require("fs");
const CAPTURE = "/tmp/f4-smtp-smtp-captured.txt";
fs.writeFileSync(CAPTURE, "");
const server = net.createServer((sock) => {
  sock.write("220 mock-smtp ForgeBase test SMTP\r\n");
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
server.listen(3325, "127.0.0.1", () => console.log("mock smtp on 3325"));
SMTPJS

node /tmp/f4-smtp-mock-oauth.cjs > "$LOG_DIR/mock-oauth.log" 2>&1 &
MOCK_OAUTH_PID=$!
node /tmp/f4-smtp-mock-smtp.cjs > "$LOG_DIR/mock-smtp.log" 2>&1 &
MOCK_SMTP_PID=$!
sleep 1
kill -0 $MOCK_OAUTH_PID 2>/dev/null || { echo "mock oauth failed to start"; cat "$LOG_DIR/mock-oauth.log"; exit 1; }
kill -0 $MOCK_SMTP_PID 2>/dev/null || { echo "mock smtp failed to start"; cat "$LOG_DIR/mock-smtp.log"; exit 1; }
trap 'kill $MOCK_OAUTH_PID $MOCK_SMTP_PID ${SERVER_PID:-} 2>/dev/null; exit ${FAIL:-1}' EXIT

# --- fresh DB + migrate ----------------------------------------------------
say "0. Fresh DB forgebase_f4_smtp + migrate (025_oauth_states.sql)"
psql "postgres://forgebase:forgebase123@localhost:5432/postgres" \
  -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='$DB_NAME' AND pid <> pg_backend_pid()" >> "$LOG" 2>&1 || true
if ! psql "postgres://forgebase:forgebase123@localhost:5432/postgres" -v ON_ERROR_STOP=1 \
    -c "DROP DATABASE IF EXISTS $DB_NAME" -c "CREATE DATABASE $DB_NAME" >> "$LOG" 2>&1; then
  note "forgebase role cannot create DB, trying postgres superuser via sudo"
  sudo -u postgres psql -v ON_ERROR_STOP=1 \
    -c "DROP DATABASE IF EXISTS $DB_NAME" -c "CREATE DATABASE $DB_NAME OWNER forgebase" >> "$LOG" 2>&1 \
    || { echo "DB setup failed; see $LOG"; exit 1; }
fi
npx tsx src/migrate.ts > "$LOG_DIR/migrate.log" 2>&1 || { echo "MIGRATION FAILED"; cat "$LOG_DIR/migrate.log"; exit 1; }
grep -q "025_oauth_states.sql applied" "$LOG_DIR/migrate.log" && echo "PASS: migrasi 025_oauth_states.sql teraplikasi" | tee -a "$LOG" && PASS=$((PASS+1)) \
  || { echo "FAIL: migrasi 025 tidak teraplikasi"; tail -5 "$LOG_DIR/migrate.log"; FAIL=$((FAIL+1)); FAILED_TESTS+=("migrasi 025 teraplikasi"); }
check "tabel forge.oauth_states ada" "[ \"$(psqlc "SELECT 1 FROM pg_tables WHERE schemaname='forge' AND tablename='oauth_states'")\" = 1 ]"

# --- helpers ---------------------------------------------------------------
# start_server <port> <node_env-or-empty> [smtp|nosmtp]
start_server() {
  local port="$1" node_env="$2" smtp="$3"
  local -a envs=(
    "PORT=$port" "RATE_LIMIT_GLOBAL=10000"
    "GOOGLE_CLIENT_ID=test-google-client-id" "GOOGLE_CLIENT_SECRET=test-google-client-secret"
    "GOOGLE_REDIRECT_URI=http://127.0.0.1:$port/auth/google/callback"
    "GOOGLE_TOKEN_URL=$MOCK_GOOGLE/token" "GOOGLE_USERINFO_URL=$MOCK_GOOGLE/userinfo" "GOOGLE_JWKS_URL=$MOCK_GOOGLE/jwks"
    "GITHUB_CLIENT_ID=test-github-client-id" "GITHUB_CLIENT_SECRET=test-github-client-secret"
    "GITHUB_REDIRECT_URI=http://127.0.0.1:$port/auth/github/callback"
    "GITHUB_TOKEN_URL=$MOCK_GITHUB/token" "GITHUB_EMAILS_URL=$MOCK_GITHUB/emails"
  )
  [ -n "$node_env" ] && envs+=("NODE_ENV=$node_env")
  [ "$node_env" = "production" ] && envs+=("ALLOW_EPHEMERAL_STORAGE=true")
  if [ "$smtp" = "smtp" ]; then
    envs+=("SMTP_HOST=127.0.0.1" "SMTP_PORT=$MOCK_SMTP_PORT" "SMTP_USER=test@forgebase.local" "SMTP_PASS=testpass" "SMTP_FROM=ForgeBase <noreply@forgebase.local>")
  fi
  # setsid: the server runs in its own process group, so stop_server can
  # kill the whole npx -> tsx -> node tree (plain `kill $SERVER_PID` only
  # kills the npx wrapper and orphans the node server).
  setsid env "${envs[@]}" npx tsx src/index.ts > "$LOG_DIR/server-$port.log" 2>&1 &
  SERVER_PID=$!
  local base="http://127.0.0.1:$port"
  for i in $(seq 1 40); do
    curl -fsS "$base/health" >/dev/null 2>&1 && break
    sleep 1
    if [ "$i" = "40" ]; then echo "SERVER :$port DID NOT START"; tail -20 "$LOG_DIR/server-$port.log"; exit 1; fi
  done
  note "server up :$port (pid $SERVER_PID, NODE_ENV=${node_env:-dev}, smtp=$smtp)"
}
stop_server() { kill -- -$SERVER_PID 2>/dev/null; wait $SERVER_PID 2>/dev/null; sleep 1; }

url_param() { # $1 = {"url": ...} json, $2 = param name -> value ('' bila absen)
  echo "$1" | jq -r .url 2>/dev/null | sed -n "s/.*[?&]$2=\([^&]*\).*/\1/p"
}
state_hash() { printf '%s' "$1" | sha256sum | cut -d' ' -f1; }
# verifier_for_state <raw-state> -> code_verifier dari DB (introspeksi tes)
verifier_for_state() { psqlc "SELECT code_verifier FROM forge.oauth_states WHERE state_hash='$(state_hash "$1")'"; }
# expect_verifier <provider google|github> <raw-state> — tulis verifier benar
# ke file yang dibaca mock, supaya mock menolak verifier yang berbeda.
expect_verifier() { verifier_for_state "$2" > "/tmp/f4-smtp-expected-verifier-$1.txt"; }
# fresh_state_for <base> <url-path> [auth-header] -> raw state dari URL authorize
fresh_state_for() {
  local base="$1" path="$2" auth="${3:-}"
  local res
  if [ -n "$auth" ]; then res=$(curl -s "$base$path" -H "Authorization: Bearer $auth");
  else res=$(curl -s "$base$path"); fi
  url_param "$res" "state"
}
# smtp_text — isi capture SMTP dengan quoted-printable soft-break (= di
# akhir baris) digabung kembali, supaya URL panjang bisa di-grep utuh.
smtp_text() { python3 -c "import quopri,sys; sys.stdout.write(quopri.decodestring(open('/tmp/f4-smtp-smtp-captured.txt','rb').read()).decode('utf-8','replace'))"; }

outbox_count() { # $1 = base, $2 = console token, $3 = ref, $4 = kind, $5 = email
  curl -s "$1/api/v1/$3/outbox?limit=100" -H "Authorization: Bearer $2" \
    | jq -r --arg k "$4" --arg e "$5" '[.[] | select(.kind==$k and .to_email==$e)] | length'
}

# ===========================================================================
# RUN A — :3319, NODE_ENV=production, tanpa SMTP
# ===========================================================================
say "RUN A — production tanpa SMTP (:3319)"
start_server 3319 production nosmtp
BASE=http://127.0.0.1:3319
: > /tmp/f4-smtp-expected-verifier-google.txt
: > /tmp/f4-smtp-expected-verifier-github.txt

say "A1. URL authorize console Google memuat state + PKCE S256"
URL_RES=$(curl -s "$BASE/auth/google/url")
check "google/url 200 + accounts.google.com" "echo \"\$URL_RES\" | grep -q 'accounts.google.com/o/oauth2/v2/auth'"
check "google/url memuat state" "echo \"\$URL_RES\" | grep -q 'state='"
check "google/url memuat code_challenge" "echo \"\$URL_RES\" | grep -q 'code_challenge='"
check "google/url code_challenge_method=S256" "echo \"\$URL_RES\" | grep -q 'code_challenge_method=S256'"

say "A2. Alur lengkap console Google (state+PKCE benar) -> 302 + token jalan"
ST=$(fresh_state_for "$BASE" "/auth/google/url")
check "state dari /auth/google/url tidak kosong" "[ -n \"$ST\" ]"
expect_verifier google "$ST"
CB=$(curl -s -D - -o /dev/null "$BASE/auth/google/callback?code=valid&state=$ST")
LOC=$(echo "$CB" | grep -i "^location:" | tr -d '\r')
check "callback state benar -> 302" "echo \"$CB\" | grep -qi '^HTTP/.* 302'"
CTOKEN=$(echo "$LOC" | sed -n 's/.*console_token=\([^&]*\).*/\1/p')
check "redirect membawa console_token + email benar" "[ -n \"$CTOKEN\" ] && echo \"$LOC\" | grep -q 'console_email=oauth-test%40forgebase.local'"
check "token dari callback Google bisa GET /projects" "[ \"$(curl -s -o /dev/null -w '%{http_code}' "$BASE/projects" -H "Authorization: Bearer $CTOKEN")\" = 200 ]"

say "A3. State palsu / tanpa state / kedaluwarsa / dipakai-ulang DITOLAK (401)"
C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/google/callback?code=valid")
check "callback tanpa state -> 400" "[ \"$C\" = 400 ]"
C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/google/callback?code=valid&state=state-palsu-yang-tidak-ada")
check "callback state palsu -> 401" "[ \"$C\" = 401 ]"
C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/google/callback?code=valid&state=$ST")
check "callback state dipakai-ulang -> 401" "[ \"$C\" = 401 ]"
ST_EXP=$(fresh_state_for "$BASE" "/auth/google/url")
psqlc "UPDATE forge.oauth_states SET expires_at = now() - interval '1 minute' WHERE state_hash='$(state_hash "$ST_EXP")'" >/dev/null
C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/google/callback?code=valid&state=$ST_EXP")
check "callback state kedaluwarsa -> 401" "[ \"$C\" = 401 ]"

say "A4. PKCE verifier salah -> exchange ditolak provider -> 401"
ST_BAD=$(fresh_state_for "$BASE" "/auth/google/url")
expect_verifier google "$ST_BAD"
# tukar verifier yang disimpan server dengan nilai salah; mock tetap
# mengharapkan verifier asli dari file -> exchange 400 -> server 401.
psqlc "UPDATE forge.oauth_states SET code_verifier = 'verifier-salah-yang-tidak-cocok' WHERE state_hash='$(state_hash "$ST_BAD")'" >/dev/null
C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/google/callback?code=valid&state=$ST_BAD")
check "callback verifier PKCE salah -> 401" "[ \"$C\" = 401 ]"
check "mock Google mencatat penolakan PKCE" "grep -q 'PKCE reject google: pkce_mismatch' \"$LOG_DIR/mock-oauth.log\""

say "A5. Per-project Google: setup + alur lengkap + state lintas alur ditolak"
TS=$(date +%s)
CEMAIL="p3a-$TS@forgebase.local"
CSIGNUP=$(curl -s -X POST "$BASE/auth/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$CEMAIL\",\"password\":\"P3aConsolePass123\"}")
CTOKEN_A=$(echo "$CSIGNUP" | jq -r .token)
check "console signup (run A) memberi token" "[ -n \"$CTOKEN_A\" ] && [ \"$CTOKEN_A\" != null ]"
PROJ=$(curl -s -X POST "$BASE/projects" -H "Authorization: Bearer $CTOKEN_A" -H 'Content-Type: application/json' -d '{"name":"P3 OAuth SMTP"}')
REF=$(echo "$PROJ" | jq -r .ref)
check "project dibuat (ref=$REF)" "[ -n \"$REF\" ] && [ \"$REF\" != null ]"
SET=$(curl -s -w '\n%{http_code}' -X PUT "$BASE/api/v1/$REF/settings" -H "Authorization: Bearer $CTOKEN_A" -H 'Content-Type: application/json' \
  -d "{\"google_oauth_enabled\":true,\"google_client_id\":\"test-google-client-id\",\"google_client_secret\":\"test-google-client-secret\",\"google_redirect_uri\":\"http://127.0.0.1:3319/auth/$REF/google/callback\"}")
check "PUT settings Google proyek 200" "[ \"$(code_of "$SET")\" = 200 ]"
PURL=$(curl -s "$BASE/auth/$REF/google/url" -H "Authorization: Bearer $CTOKEN_A")
check "per-project google/url memuat state + PKCE" "echo \"\$PURL\" | grep -q 'state=' && echo \"\$PURL\" | grep -q 'code_challenge_method=S256'"
PST=$(url_param "$PURL" "state")
expect_verifier google "$PST"
PCB=$(curl -s -w '\n%{http_code}' "$BASE/auth/$REF/google/callback?code=valid&state=$PST")
check "per-project callback state benar -> 200" "[ \"$(code_of "$PCB")\" = 200 ]"
UTOKEN=$(echo "$(body_of "$PCB")" | jq -r .token)
check "per-project callback memberi end-user JWT" "[ -n \"$UTOKEN\" ] && [ \"$UTOKEN\" != null ]"
check "end-user JWT dari Google bisa GET /me" "[ \"$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/$REF/me" -H "Authorization: Bearer $UTOKEN")\" = 200 ]"
C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/$REF/google/callback?code=valid&state=$PST")
check "per-project state dipakai-ulang -> 401" "[ \"$C\" = 401 ]"
# state lintas alur: state console dipakai di callback proyek, dan sebaliknya
ST_CONSOLE=$(fresh_state_for "$BASE" "/auth/google/url")
C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/$REF/google/callback?code=valid&state=$ST_CONSOLE")
check "state console di callback proyek -> 401" "[ \"$C\" = 401 ]"
PST2=$(fresh_state_for "$BASE" "/auth/$REF/google/url" "$CTOKEN_A")
C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/google/callback?code=valid&state=$PST2")
check "state proyek di callback console -> 401" "[ \"$C\" = 401 ]"

say "A6. Console GitHub: state+PKCE, alur lengkap, reuse ditolak"
GURL=$(curl -s "$BASE/auth/github/url")
check "github/url memuat state + PKCE S256" "echo \"\$GURL\" | grep -q 'state=' && echo \"\$GURL\" | grep -q 'code_challenge_method=S256'"
GST=$(url_param "$GURL" "state")
expect_verifier github "$GST"
GCB=$(curl -s -D - -o /dev/null "$BASE/auth/github/callback?code=valid-gh&state=$GST")
GLOC=$(echo "$GCB" | grep -i "^location:" | tr -d '\r')
check "github callback state benar -> 302" "echo \"$GCB\" | grep -qi '^HTTP/.* 302'"
check "github redirect membawa email benar" "echo \"$GLOC\" | grep -q 'console_email=gh-user%40forgebase.local'"
C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/github/callback?code=valid-gh&state=$GST")
check "github state dipakai-ulang -> 401" "[ \"$C\" = 401 ]"
C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/github/callback?code=valid-gh&state=state-github-palsu")
check "github state palsu -> 401" "[ \"$C\" = 401 ]"
GST_BAD=$(fresh_state_for "$BASE" "/auth/github/url")
expect_verifier github "$GST_BAD"
psqlc "UPDATE forge.oauth_states SET code_verifier = 'verifier-github-salah' WHERE state_hash='$(state_hash "$GST_BAD")'" >/dev/null
C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/github/callback?code=valid-gh&state=$GST_BAD")
check "github verifier PKCE salah -> 401" "[ \"$C\" = 401 ]"
check "mock GitHub mencatat penolakan PKCE" "grep -q 'PKCE reject github: pkce_mismatch' \"$LOG_DIR/mock-oauth.log\""

say "A7. Produksi tanpa SMTP: recover + magic-link GAGAL 503, tanpa bocor ke outbox"
UEMAIL="user-a-$TS@forgebase.local"
S=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL\",\"password\":\"UserAPass12345\"}")
check "end-user signup tetap 201 di produksi tanpa SMTP (confirm best-effort)" "[ \"$(code_of "$S")\" = 201 ]"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/recover" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL\"}")
check "recover produksi tanpa SMTP -> 503" "[ \"$(code_of "$R")\" = 503 ]"
RBODY=$(body_of "$R")
check "pesan 503 menyebut email/SMTP" "echo \"\$RBODY\" | grep -qi smtp"
check "recover 503 TIDAK menambah outbox reset" "[ \"$(outbox_count "$BASE" "$CTOKEN_A" "$REF" reset "$UEMAIL")\" = 0 ]"
check "recover 503 TIDAK membuat token reset di DB" "[ \"$(psqlc "SELECT count(*) FROM forge.auth_tokens WHERE project_ref='$REF' AND kind='reset'")\" = 0 ]"
M=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/magic-link" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL\"}")
check "magic-link produksi tanpa SMTP -> 503" "[ \"$(code_of "$M")\" = 503 ]"
check "magic-link 503 TIDAK menambah outbox magic" "[ \"$(outbox_count "$BASE" "$CTOKEN_A" "$REF" magic "$UEMAIL")\" = 0 ]"
check "magic-link 503 TIDAK membuat token magic di DB" "[ \"$(psqlc "SELECT count(*) FROM forge.auth_tokens WHERE project_ref='$REF' AND kind='magic'")\" = 0 ]"
R2=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/recover" -H 'Content-Type: application/json' -d '{"email":"tidak-ada@forgebase.local"}')
check "recover email tak dikenal di produksi tanpa SMTP juga 503" "[ \"$(code_of "$R2")\" = 503 ]"

say "A8. Produksi tanpa SMTP: resend-confirmation GAGAL 503, tanpa token/outbox confirm"
check "signup produksi tanpa SMTP TIDAK membuat token confirm" "[ \"$(psqlc "SELECT count(*) FROM forge.auth_tokens WHERE project_ref='$REF' AND kind='confirm'")\" = 0 ]"
check "signup produksi tanpa SMTP TIDAK menulis outbox confirm" "[ \"$(outbox_count "$BASE" "$CTOKEN_A" "$REF" confirm "$UEMAIL")\" = 0 ]"
RC=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/resend-confirmation" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL\"}")
check "resend-confirmation produksi tanpa SMTP -> 503" "[ \"$(code_of "$RC")\" = 503 ]"
RCBODY=$(body_of "$RC")
check "pesan 503 resend-confirmation menyebut email/SMTP" "echo \"\$RCBODY\" | grep -qi smtp"
check "resend 503 TIDAK membuat token confirm di DB" "[ \"$(psqlc "SELECT count(*) FROM forge.auth_tokens WHERE project_ref='$REF' AND kind='confirm'")\" = 0 ]"
check "resend 503 TIDAK menambah outbox confirm" "[ \"$(outbox_count "$BASE" "$CTOKEN_A" "$REF" confirm "$UEMAIL")\" = 0 ]"
RC2=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/resend-confirmation" -H 'Content-Type: application/json' -d '{"email":"tidak-ada@forgebase.local"}')
check "resend email tak dikenal di produksi tanpa SMTP juga 503" "[ \"$(code_of "$RC2")\" = 503 ]"
stop_server

# ===========================================================================
# RUN B — :3320, dev + mock SMTP
# ===========================================================================
say "RUN B — dev + mock SMTP (:3320)"
: > /tmp/f4-smtp-smtp-captured.txt
start_server 3320 "" smtp
BASE=http://127.0.0.1:3320

say "B0. Setup console + project + end-user"
TSB=$(date +%s)
CEMAIL_B="p3b-$TSB@forgebase.local"
CSIGNUP_B=$(curl -s -X POST "$BASE/auth/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$CEMAIL_B\",\"password\":\"P3bConsolePass123\"}")
CTOKEN_B=$(echo "$CSIGNUP_B" | jq -r .token)
check "console signup (run B) memberi token" "[ -n \"$CTOKEN_B\" ] && [ \"$CTOKEN_B\" != null ]"
PROJ_B=$(curl -s -X POST "$BASE/projects" -H "Authorization: Bearer $CTOKEN_B" -H 'Content-Type: application/json' -d '{"name":"P3 SMTP B"}')
REF_B=$(echo "$PROJ_B" | jq -r .ref)
check "project run B dibuat (ref=$REF_B)" "[ -n \"$REF_B\" ] && [ \"$REF_B\" != null ]"
UEMAIL_B="user-b-$TSB@forgebase.local"
S_B=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF_B/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL_B\",\"password\":\"UserBPass12345\"}")
check "end-user signup run B 201" "[ \"$(code_of "$S_B")\" = 201 ]"

say "B1. Reset password lewat SMTP mock, end-to-end"
SMTP_BEFORE=$(grep -c "=====MSG=====" /tmp/f4-smtp-smtp-captured.txt || true)
R_B=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF_B/recover" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL_B\"}")
check "recover + SMTP -> 200" "[ \"$(code_of "$R_B")\" = 200 ]"
RBB=$(body_of "$R_B")
check "recover + SMTP delivery=smtp" "echo \"\$RBB\" | jq -e '.delivery == \"smtp\"' >/dev/null"
sleep 1
SMTP_AFTER=$(grep -c "=====MSG=====" /tmp/f4-smtp-smtp-captured.txt || true)
check "mock SMTP menerima 1 pesan baru (reset)" "[ \"$SMTP_AFTER\" = \"$((SMTP_BEFORE + 1))\" ]"
RESET_TOKEN=$(smtp_text | grep -o 'reset-password?token=[A-Za-z0-9_-]*' | tail -1 | cut -d= -f2)
check "link reset ada di email SMTP" "[ -n \"$RESET_TOKEN\" ]"
check "reset link TIDAK masuk outbox (jalur SMTP)" "[ \"$(outbox_count "$BASE" "$CTOKEN_B" "$REF_B" reset "$UEMAIL_B")\" = 0 ]"
V=$(curl -s -w '\n%{http_code}' "$BASE/auth/$REF_B/reset-password?token=$RESET_TOKEN")
VB=$(body_of "$V")
check "GET reset-password token dari email -> 200 valid" "[ \"$(code_of "$V")\" = 200 ] && echo \"\$VB\" | jq -e '.valid == true' >/dev/null"
RP=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF_B/reset-password" -H 'Content-Type: application/json' -d "{\"token\":\"$RESET_TOKEN\",\"password\":\"UserBNewPass12345\"}")
check "POST reset-password token dari email -> 200" "[ \"$(code_of "$RP")\" = 200 ]"
L_NEW=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/auth/$REF_B/login" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL_B\",\"password\":\"UserBNewPass12345\"}")
check "login password baru -> 200" "[ \"$L_NEW\" = 200 ]"
L_OLD=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/auth/$REF_B/login" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL_B\",\"password\":\"UserBPass12345\"}")
check "login password lama -> 401" "[ \"$L_OLD\" = 401 ]"
R_UNK=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF_B/recover" -H 'Content-Type: application/json' -d '{"email":"tidak-ada@forgebase.local"}')
check "recover email tak dikenal + SMTP -> 200 (tanpa enumerasi)" "[ \"$(code_of "$R_UNK")\" = 200 ]"

say "B2. Magic link lewat SMTP mock, end-to-end"
M_B=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF_B/magic-link" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL_B\"}")
check "magic-link + SMTP -> 200" "[ \"$(code_of "$M_B")\" = 200 ]"
MBB=$(body_of "$M_B")
check "magic-link + SMTP delivery=smtp" "echo \"\$MBB\" | jq -e '.delivery == \"smtp\"' >/dev/null"
sleep 1
MAGIC_TOKEN=$(smtp_text | grep -o 'magic-link/verify?token=[A-Za-z0-9_-]*' | tail -1 | cut -d= -f2)
check "link magic ada di email SMTP" "[ -n \"$MAGIC_TOKEN\" ]"
check "magic link TIDAK masuk outbox (jalur SMTP)" "[ \"$(outbox_count "$BASE" "$CTOKEN_B" "$REF_B" magic "$UEMAIL_B")\" = 0 ]"
MV=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF_B/magic-link/verify" -H 'Content-Type: application/json' -d "{\"token\":\"$MAGIC_TOKEN\"}")
MVB=$(body_of "$MV")
check "magic verify token dari email -> 200 + JWT" "[ \"$(code_of "$MV")\" = 200 ] && echo \"\$MVB\" | jq -e '.token | length > 10' >/dev/null"
MTOKEN=$(echo "$(body_of "$MV")" | jq -r .token)
check "JWT dari magic link bisa GET /me" "[ \"$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/$REF_B/me" -H "Authorization: Bearer $MTOKEN")\" = 200 ]"
MV2=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/auth/$REF_B/magic-link/verify" -H 'Content-Type: application/json' -d "{\"token\":\"$MAGIC_TOKEN\"}")
check "magic token dipakai-ulang -> 400" "[ \"$MV2\" = 400 ]"

say "B3. Confirm email lewat SMTP mock, end-to-end (Fase 4 item 6)"
CONFIRM_TOKEN_B=$(smtp_text | grep -o 'confirm?token=[A-Za-z0-9_-]*' | tail -1 | cut -d= -f2)
check "link confirm signup ada di email SMTP" "[ -n \"$CONFIRM_TOKEN_B\" ]"
check "link confirm TIDAK masuk outbox (jalur SMTP)" "[ \"$(outbox_count "$BASE" "$CTOKEN_B" "$REF_B" confirm "$UEMAIL_B")\" = 0 ]"
CB_CONF=$(curl -s -w '\n%{http_code}' "$BASE/auth/$REF_B/confirm?token=$CONFIRM_TOKEN_B")
check "GET confirm token dari email -> 200" "[ \"$(code_of "$CB_CONF")\" = 200 ]"
check "GET confirm menjawab email_verified=true" "[ \"$(body_of "$CB_CONF" | jq -r .email_verified)\" = true ]"
L_VER=$(curl -s -X POST "$BASE/auth/$REF_B/login" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL_B\",\"password\":\"UserBNewPass12345\"}")
check "login sesudah confirm email_verified=true" "echo \"\$L_VER\" | jq -e '.user.email_verified == true' >/dev/null"
SMTP_BEFORE_RESEND=$(grep -c "=====MSG=====" /tmp/f4-smtp-smtp-captured.txt || true)
RC_B=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/auth/$REF_B/resend-confirmation" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL_B\"}")
check "resend user terverifikasi + SMTP -> 200 tanpa pesan baru" "[ \"$RC_B\" = 200 ] && [ \"$(grep -c "=====MSG=====" /tmp/f4-smtp-smtp-captured.txt || true)\" = \"$SMTP_BEFORE_RESEND\" ]"
UEMAIL_B2="user-b2-$TSB@forgebase.local"
curl -s -X POST "$BASE/auth/$REF_B/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL_B2\",\"password\":\"UserB2Pass12345\"}" >/dev/null
OLD_B2=$(smtp_text | grep -o 'confirm?token=[A-Za-z0-9_-]*' | tail -1 | cut -d= -f2)
check "user B2 punya token confirm awal dari SMTP" "[ -n \"$OLD_B2\" ]"
SMTP_BEFORE_R2=$(grep -c "=====MSG=====" /tmp/f4-smtp-smtp-captured.txt || true)
RC_B2=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF_B/resend-confirmation" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL_B2\"}")
check "resend user belum terverifikasi + SMTP -> 200" "[ \"$(code_of "$RC_B2")\" = 200 ]"
sleep 1
check "resend + SMTP mengirim 1 pesan baru" "[ \"$(grep -c "=====MSG=====" /tmp/f4-smtp-smtp-captured.txt || true)\" = \"$((SMTP_BEFORE_R2 + 1))\" ]"
NEW_B2=$(smtp_text | grep -o 'confirm?token=[A-Za-z0-9_-]*' | tail -1 | cut -d= -f2)
check "token confirm baru berbeda dari token lama" "[ -n \"$NEW_B2\" ] && [ \"$NEW_B2\" != \"$OLD_B2\" ]"
C_OLD=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/auth/$REF_B/confirm" -H 'Content-Type: application/json' -d "{\"token\":\"$OLD_B2\"}")
check "token confirm lama sesudah resend -> 400" "[ \"$C_OLD\" = 400 ]"
C_NEW=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF_B/confirm" -H 'Content-Type: application/json' -d "{\"token\":\"$NEW_B2\"}")
check "token confirm baru (POST) -> 200" "[ \"$(code_of "$C_NEW")\" = 200 ]"
stop_server

# ===========================================================================
# RUN C — :3321, dev, tanpa SMTP (perilaku lama tetap, ditandai dev)
# ===========================================================================
say "RUN C — dev tanpa SMTP (:3321)"
start_server 3321 "" nosmtp
BASE=http://127.0.0.1:3321

say "C1. Dev tanpa SMTP: recover/magic tetap jalan via outbox, ditandai dev"
TSC=$(date +%s)
CEMAIL_C="p3c-$TSC@forgebase.local"
CSIGNUP_C=$(curl -s -X POST "$BASE/auth/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$CEMAIL_C\",\"password\":\"P3cConsolePass123\"}")
CTOKEN_C=$(echo "$CSIGNUP_C" | jq -r .token)
PROJ_C=$(curl -s -X POST "$BASE/projects" -H "Authorization: Bearer $CTOKEN_C" -H 'Content-Type: application/json' -d '{"name":"P3 Dev C"}')
REF_C=$(echo "$PROJ_C" | jq -r .ref)
UEMAIL_C="user-c-$TSC@forgebase.local"
curl -s -X POST "$BASE/auth/$REF_C/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL_C\",\"password\":\"UserCPass12345\"}" >/dev/null
R_C=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF_C/recover" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL_C\"}")
check "recover dev tanpa SMTP -> 200" "[ \"$(code_of "$R_C")\" = 200 ]"
RCB=$(body_of "$R_C")
check "recover dev delivery=outbox-dev (ditandai dev)" "echo \"\$RCB\" | jq -e '.delivery == \"outbox-dev\"' >/dev/null"
check "recover dev tercatat di outbox" "[ \"$(outbox_count "$BASE" "$CTOKEN_C" "$REF_C" reset "$UEMAIL_C")\" = 1 ]"
M_C=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF_C/magic-link" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL_C\"}")
check "magic-link dev tanpa SMTP -> 200" "[ \"$(code_of "$M_C")\" = 200 ]"
MCB=$(body_of "$M_C")
check "magic-link dev delivery=outbox-dev" "echo \"\$MCB\" | jq -e '.delivery == \"outbox-dev\"' >/dev/null"
check "magic-link dev tercatat di outbox" "[ \"$(outbox_count "$BASE" "$CTOKEN_C" "$REF_C" magic "$UEMAIL_C")\" = 1 ]"

say "C2. Dev tanpa SMTP: confirm signup + resend tetap via outbox-dev (Fase 4 item 6)"
check "confirm signup dev tercatat di outbox" "[ \"$(outbox_count "$BASE" "$CTOKEN_C" "$REF_C" confirm "$UEMAIL_C")\" = 1 ]"
CONFIRM_TOKEN_C=$(curl -s "$BASE/api/v1/$REF_C/outbox?limit=100" -H "Authorization: Bearer $CTOKEN_C" \
  | jq -r --arg e "$UEMAIL_C" '[.[] | select(.kind=="confirm" and .to_email==$e)][0].body' \
  | grep -o 'token=[A-Za-z0-9_-]*' | head -1 | cut -d= -f2)
check "token confirm dev bisa diambil dari outbox" "[ -n \"$CONFIRM_TOKEN_C\" ]"
UEMAIL_C2="user-c2-$TSC@forgebase.local"
curl -s -X POST "$BASE/auth/$REF_C/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL_C2\",\"password\":\"UserC2Pass12345\"}" >/dev/null
check "signup user C2 dev: confirm di outbox" "[ \"$(outbox_count "$BASE" "$CTOKEN_C" "$REF_C" confirm "$UEMAIL_C2")\" = 1 ]"
RC_C=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF_C/resend-confirmation" -H 'Content-Type: application/json' -d "{\"email\":\"$UEMAIL_C2\"}")
check "resend user C2 dev tanpa SMTP -> 200" "[ \"$(code_of "$RC_C")\" = 200 ]"
check "resend dev menambah 1 outbox confirm user C2" "[ \"$(outbox_count "$BASE" "$CTOKEN_C" "$REF_C" confirm "$UEMAIL_C2")\" = 2 ]"
CC_C=$(curl -s -w '\n%{http_code}' "$BASE/auth/$REF_C/confirm?token=$CONFIRM_TOKEN_C")
check "confirm token dari outbox dev -> 200" "[ \"$(code_of "$CC_C")\" = 200 ]"
stop_server

# --- summary ---------------------------------------------------------------
trap - EXIT
kill $MOCK_OAUTH_PID $MOCK_SMTP_PID 2>/dev/null
echo "==================================================" | tee -a "$LOG"
echo "P3 OAUTH+SMTP: PASS=$PASS FAIL=$FAIL" | tee -a "$LOG"
if [ "$FAIL" != "0" ]; then
  echo "FAILED: ${FAILED_TESTS[*]}" | tee -a "$LOG"
  exit 1
fi
echo "P3 OAUTH+SMTP: ALL PASS" | tee -a "$LOG"
exit 0
