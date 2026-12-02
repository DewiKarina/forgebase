#!/usr/bin/env bash
# ForgeBase Google OAuth test with a MOCK Google (no real Google calls,
# no real credentials). Run from backend/:
#   ./test-google-oauth.sh
# Starts a mock token/JWKS/userinfo server on 127.0.0.1:3101 and the
# backend on :3100 with GOOGLE_* pointed at the mock, then checks:
#   1. GET /auth/google/url -> 200 with the real Google auth URL
#   2. callback with a mocked valid id_token -> 302 redirect with a
#      working ForgeBase JWT (user created on first login, linked on
#      the second)
#   3. callback with a bad-signature / expired id_token -> 401
#   4. callback with no id_token -> userinfo fallback works
#   5. callback with a bad access token -> 401
#   6. callback with no code / ?error= -> 400
# The 501-when-unconfigured case is covered by E2E step 126 (the normal
# backend runs without GOOGLE_* env vars).
set -u
cd "$(dirname "$0")"
# Port backend bisa dioverride (TEST_PORT) supaya bisa jalan berdampingan
# dengan server lain — default 3100 seperti dulu.
PORT="${TEST_PORT:-3100}"
BASE=http://localhost:$PORT
MOCK=http://127.0.0.1:3101
LOG=/tmp/forgebase-google-oauth.log
: > "$LOG"
FAIL=0
say() { echo "### $*" | tee -a "$LOG"; }
fail() { echo "FAIL: $*" | tee -a "$LOG"; FAIL=1; }

# --- mock Google: token endpoint + JWKS + userinfo (Node stdlib only) ---
cat > /tmp/mock-google.cjs <<'MOCKJS'
const http = require("http");
const crypto = require("crypto");
const good = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const bad = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = good.publicKey.export({ format: "jwk" });
jwk.kid = "test-key-1"; jwk.alg = "RS256"; jwk.use = "sig";
function b64u(buf) { return Buffer.from(buf).toString("base64url"); }
function sign(key, payload) {
  const header = b64u(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "test-key-1" }));
  const body = b64u(JSON.stringify(payload));
  const sig = crypto.sign("RSA-SHA256", Buffer.from(header + "." + body), key);
  return header + "." + body + "." + b64u(sig);
}
function idToken(key, overrides) {
  const now = Math.floor(Date.now() / 1000);
  return sign(key, Object.assign({
    iss: "https://accounts.google.com",
    aud: "test-google-client-id",
    sub: "mock-google-user-1",
    email: "oauth-test@forgebase.local",
    email_verified: true,
    iat: now, exp: now + 3600,
  }, overrides || {}));
}
const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (req.method === "POST" && u.pathname === "/token") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const code = new URLSearchParams(body).get("code");
      let out;
      if (code === "valid") out = { access_token: "good-token", id_token: idToken(good.publicKey ? good.privateKey : good.privateKey) };
      else if (code === "bad-sig") out = { access_token: "good-token", id_token: idToken(bad.privateKey, { kid: undefined }) };
      else if (code === "expired") out = { access_token: "good-token", id_token: idToken(good.privateKey, { exp: Math.floor(Date.now() / 1000) - 10 }) };
      else if (code === "no-id-token") out = { access_token: "good-token" };
      else if (code === "bad-userinfo") out = { access_token: "bad-token" };
      else { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "invalid_grant" })); return; }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out));
    });
    return;
  }
  if (req.method === "GET" && u.pathname === "/jwks") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ keys: [jwk] }));
    return;
  }
  if (req.method === "GET" && u.pathname === "/userinfo") {
    if (req.headers.authorization === "Bearer good-token") {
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
server.listen(3101, "127.0.0.1", () => console.log("mock google on 3101"));
MOCKJS
node /tmp/mock-google.cjs > /tmp/mock-google.log 2>&1 &
MOCK_PID=$!
trap 'rc=$?; kill $MOCK_PID $BACKEND_PID 2>/dev/null; exit $rc' EXIT

# --- backend on :3100 with Google pointed at the mock ---
npm run build > /tmp/google-oauth-build.log 2>&1 || { echo "BUILD FAILED"; cat /tmp/google-oauth-build.log; exit 1; }
set -a; [ -f .env ] && . ./.env; set +a
PORT=$PORT RATE_LIMIT_GLOBAL=10000 \
  GOOGLE_CLIENT_ID=test-google-client-id \
  GOOGLE_CLIENT_SECRET=test-secret \
  GOOGLE_REDIRECT_URI=http://localhost:$PORT/auth/google/callback \
  GOOGLE_TOKEN_URL="$MOCK/token" \
  GOOGLE_USERINFO_URL="$MOCK/userinfo" \
  GOOGLE_JWKS_URL="$MOCK/jwks" \
  node dist/index.js > /tmp/google-oauth-backend.log 2>&1 &
BACKEND_PID=$!
for i in $(seq 1 30); do
  curl -s "$BASE/health" | grep -q '"ok":true' && break
  sleep 1
  if [ "$i" = "30" ]; then echo "BACKEND DID NOT START"; tail -20 /tmp/google-oauth-backend.log; exit 1; fi
done

say "1. GET /auth/google/url -> 200, real Google auth URL"
URL_RES=$(curl -s "$BASE/auth/google/url")
echo "$URL_RES" | tee -a "$LOG"
echo "$URL_RES" | grep -q "accounts.google.com/o/oauth2/v2/auth" || fail "auth URL is not Google's"
echo "$URL_RES" | grep -q "client_id=test-google-client-id" || fail "auth URL has wrong client_id"
echo "$URL_RES" | grep -q "redirect_uri=http" || fail "auth URL has no redirect_uri"
# Fase 3 item 19: the authorize URL must carry a single-use `state`
# and a PKCE S256 challenge. Every callback below needs its OWN fresh
# state (states are single-use), so fetch one per call.
fresh_state() {
  curl -s "$BASE/auth/google/url" | jq -r .url \
    | sed -n 's/.*[?&]state=\([^&]*\).*/\1/p'
}
echo "$URL_RES" | grep -q "state=" || fail "auth URL has no state parameter"
echo "$URL_RES" | grep -q "code_challenge=" || fail "auth URL has no PKCE code_challenge"
echo "$URL_RES" | grep -q "code_challenge_method=S256" || fail "auth URL has no code_challenge_method=S256"

say "2. callback with valid id_token -> 302 with working console JWT"
CB=$(curl -s -D - -o /dev/null "$BASE/auth/google/callback?code=valid&state=$(fresh_state)")
echo "$CB" | tee -a "$LOG"
LOC=$(echo "$CB" | grep -i "^location:" | tr -d '\r')
curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/google/callback?code=valid&state=$(fresh_state)" | grep -q "^302$" || fail "callback did not 302"
TOKEN=$(echo "$LOC" | sed -n 's/.*console_token=\([^&]*\).*/\1/p')
REFRESH=$(echo "$LOC" | sed -n 's/.*console_refresh=\([^&]*\).*/\1/p')
echo "$LOC" | grep -q "console_email=oauth-test%40forgebase.local" || fail "redirect has wrong email"
[ -n "$TOKEN" ] || fail "no console_token in redirect"
[ -n "$REFRESH" ] || fail "no console_refresh in redirect"
if [ -n "$TOKEN" ]; then
  PROJ_CODE=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/projects" -H "Authorization: Bearer $TOKEN")
  [ "$PROJ_CODE" = "200" ] || fail "token from Google callback got $PROJ_CODE on /projects"
  # second login with the same Google account links the same user
  CB2=$(curl -s -D - -o /dev/null "$BASE/auth/google/callback?code=valid&state=$(fresh_state)")
  LOC2=$(echo "$CB2" | grep -i "^location:" | tr -d '\r')
  echo "$LOC2" | grep -q "console_email=oauth-test%40forgebase.local" || fail "second login did not link the same user"
fi

say "3. callback with bad-signature / expired id_token -> 401"
for CODE in bad-sig expired; do
  C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/google/callback?code=$CODE&state=$(fresh_state)")
  [ "$C" = "401" ] || fail "code=$CODE returned $C, expected 401"
done

say "4. callback with no id_token -> userinfo fallback works"
CB3=$(curl -s -D - -o /dev/null "$BASE/auth/google/callback?code=no-id-token&state=$(fresh_state)")
LOC3=$(echo "$CB3" | grep -i "^location:" | tr -d '\r')
echo "$LOC3" | tee -a "$LOG"
echo "$LOC3" | grep -q "console_email=oauth-userinfo%40forgebase.local" || fail "userinfo fallback did not return the userinfo email"

say "5. callback with a bad access token -> 401"
C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/google/callback?code=bad-userinfo&state=$(fresh_state)")
[ "$C" = "401" ] || fail "bad-userinfo returned $C, expected 401"

say "6. callback with no code / ?error= -> 400"
C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/google/callback")
[ "$C" = "400" ] || fail "no-code callback returned $C, expected 400"
C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/google/callback?error=access_denied")
[ "$C" = "400" ] || fail "error callback returned $C, expected 400"

say "7. callback without state / with a bogus or reused state -> 401 (Fase 3 item 19)"
C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/google/callback?code=valid")
[ "$C" = "400" ] || fail "no-state callback returned $C, expected 400"
C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/google/callback?code=valid&state=bogus-state-value")
[ "$C" = "401" ] || fail "bogus-state callback returned $C, expected 401"
ST=$(fresh_state)
C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/google/callback?code=valid&state=$ST")
[ "$C" = "302" ] || fail "first use of a fresh state returned $C, expected 302"
C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/google/callback?code=valid&state=$ST")
[ "$C" = "401" ] || fail "reused state returned $C, expected 401"

# cleanup test console users (best effort)
if command -v psql >/dev/null && [ -f .env ]; then
  DB_URL=$(grep -E '^DATABASE_URL=' .env | cut -d= -f2-)
  psql "$DB_URL" -c "DELETE FROM forge.console_users WHERE email IN ('oauth-test@forgebase.local','oauth-userinfo@forgebase.local')" >/dev/null 2>&1 || true
fi

if [ "$FAIL" = "0" ]; then echo "GOOGLE OAUTH MOCK TEST: ALL PASS" | tee -a "$LOG"; else echo "GOOGLE OAUTH MOCK TEST: FAILURES" | tee -a "$LOG"; fi
kill $MOCK_PID $BACKEND_PID 2>/dev/null
trap - EXIT
exit $FAIL
