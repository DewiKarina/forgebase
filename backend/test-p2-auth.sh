#!/usr/bin/env bash
# ForgeBase Fase 2 item 7 + 16 — E2E test: auth/sesi.
#
# Item 7  — ban menghentikan sesi: token lama user yang di-ban -> 401
#           (di /auth/:ref/me DAN di invoke fungsi via requireProjectAccess),
#           refresh token lama -> 401, login baru -> 401, unban -> login
#           bisa lagi.
# Item 16 — secret per fungsi + refresh token end-user: tiap fungsi hanya
#           menerima secret yang ditetapkan untuknya (default: tidak ada);
#           refresh token menukar sesi/JWT baru (rotasi, sekali pakai),
#           bisa dicabut (revoke) dan kedaluwarsa.
#
# Spins up the backend against a LOCAL Postgres (DATABASE_URL below),
# runs everything over real HTTP. No production data is touched.
#
# Usage: ./test-p2-auth.sh   (from backend/, or anywhere)
#
# Env overrides: PORT (default 3001), DATABASE_URL, FORGE_JWT_SECRET.
set -u
REPO="${REPO:-$HOME/workspace/forgebase-p2-auth}"
BACKEND="$REPO/backend"
PORT="${PORT:-3001}"
BASE="http://127.0.0.1:$PORT"
export DATABASE_URL="${DATABASE_URL:-postgresql://root@/forgebase_p2_auth?host=/var/run/postgresql}"
export FORGE_JWT_SECRET="${FORGE_JWT_SECRET:-$(openssl rand -hex 32)}"
export PORT
LOG_DIR="$HOME/workspace/forgebase-p2-auth-tests"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/test-p2-auth.log"
: > "$LOG"
PASS=0; FAIL=0
FAILED_TESTS=()

say() { echo "### $*" | tee -a "$LOG"; }
note() { echo "$*" | tee -a "$LOG"; }

# check "<name>" "<expected http>" "<actual http>" ["<jq expr>" "<expected>" "<body>"]
check() {
  local name="$1" want="$2" got="$3"
  if [ "$got" != "$want" ]; then
    echo "FAIL: $name — want HTTP $want, got $got" | tee -a "$LOG"
    FAIL=$((FAIL+1)); FAILED_TESTS+=("$name (HTTP want $want got $got)"); return
  fi
  if [ "${4:-}" != "" ]; then
    local actual
    actual=$(echo "$6" | jq -r "$4" 2>/dev/null)
    if [ "$actual" != "$5" ]; then
      echo "FAIL: $name — want $4 == $5, got $actual" | tee -a "$LOG"
      FAIL=$((FAIL+1)); FAILED_TESTS+=("$name ($4 want $5 got $actual)"); return
    fi
  fi
  echo "PASS: $name (HTTP $got)" | tee -a "$LOG"
  PASS=$((PASS+1))
}

code_of() { echo "$1" | tail -1; }
body_of() { echo "$1" | sed '$d'; }

# --- start server -------------------------------------------------------
say "0. Migrate + start backend on :$PORT"
cd "$BACKEND"
npx tsx src/migrate.ts >> "$LOG" 2>&1 || { echo "migration failed; see $LOG"; exit 1; }
npx tsx src/index.ts > "$LOG_DIR/server.log" 2>&1 &
SERVER_PID=$!
trap 'kill $SERVER_PID 2>/dev/null || true' EXIT
for i in $(seq 1 30); do
  if curl -fsS "$BASE/health" >/dev/null 2>&1; then break; fi
  sleep 1
  if [ "$i" = 30 ]; then echo "server did not come up; see $LOG_DIR/server.log"; exit 1; fi
done
note "server up (pid $SERVER_PID)"

# --- console user + project ---------------------------------------------
say "1. Console signup + create project"
E2E_EMAIL="p2auth-$(date +%s)@forgebase.local"
SIGNUP=$(curl -s -X POST "$BASE/auth/signup" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$E2E_EMAIL\",\"password\":\"P2AuthPass12345\"}")
CONSOLE_TOKEN=$(echo "$SIGNUP" | jq -r '.token // empty')
[ -n "$CONSOLE_TOKEN" ] || { echo "signup failed: $SIGNUP"; exit 1; }
PROJ=$(curl -s -X POST "$BASE/projects" -H "Authorization: Bearer $CONSOLE_TOKEN" \
  -H 'Content-Type: application/json' -d '{"name":"P2 Auth Test"}')
REF=$(echo "$PROJ" | jq -r '.ref')
APIKEY=$(echo "$PROJ" | jq -r '.apiKey')
ANONKEY=$(echo "$PROJ" | jq -r '.anonKey')
note "ref=$REF"
[ "$REF" != "null" ] && [ -n "$APIKEY" ] && [ -n "$ANONKEY" ] || { echo "project create failed: $PROJ"; exit 1; }

# --- end-user signup ------------------------------------------------------
say "2. End-user signup (item 7 setup)"
USER_EMAIL="user-$(date +%s)@example.com"
USIGNUP=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/signup" \
  -H 'Content-Type: application/json' \
  -d "{\"email\":\"$USER_EMAIL\",\"password\":\"UserPass12345\"}")
check "end-user signup" 201 "$(code_of "$USIGNUP")" '.user.email' "$USER_EMAIL" "$(body_of "$USIGNUP")"
USER_ID=$(body_of "$USIGNUP" | jq -r '.user.id')
TOKEN1=$(body_of "$USIGNUP" | jq -r '.token')
REFRESH1=$(body_of "$USIGNUP" | jq -r '.refresh_token')
check "signup returns refresh_token" 201 "$(code_of "$USIGNUP")" '.refresh_token | length > 10' 'true' "$(body_of "$USIGNUP")"

OUT=$(curl -s -w '\n%{http_code}' "$BASE/auth/$REF/me" -H "Authorization: Bearer $TOKEN1")
check "me with fresh token" 200 "$(code_of "$OUT")" '.user.email' "$USER_EMAIL" "$(body_of "$OUT")"

# --- function for the requireProjectAccess path ---------------------------
say "3. Deploy probe function (item 7: banned token must fail invoke too)"
cat > "$LOG_DIR/fn-probe.js" <<'EOF'
return { ok: true };
EOF
OUT=$(jq -n --arg slug probe --rawfile code "$LOG_DIR/fn-probe.js" \
    '{slug: $slug, code: $code}' | \
  curl -s -w '\n%{http_code}' -X POST "$BASE/functions/v1/$REF" \
    -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d @-)
check "deploy probe fn" 201 "$(code_of "$OUT")"
OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/functions/v1/$REF/probe" \
  -H "Authorization: Bearer $TOKEN1" -H 'Content-Type: application/json' -d '{}')
check "invoke probe with user JWT (pre-ban)" 200 "$(code_of "$OUT")" '.ok' 'true' "$(body_of "$OUT")"

# --- ITEM 7: ban -----------------------------------------------------------
say "4. ITEM 7 — ban user"
OUT=$(curl -s -w '\n%{http_code}' -X PATCH "$BASE/auth/$REF/users/$USER_ID" \
  -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"banned":true}')
check "PATCH ban" 200 "$(code_of "$OUT")" '.banned' 'true' "$(body_of "$OUT")"

OUT=$(curl -s -w '\n%{http_code}' "$BASE/auth/$REF/me" -H "Authorization: Bearer $TOKEN1")
check "ITEM 7: old token -> 401 on /me after ban" 401 "$(code_of "$OUT")"
OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/functions/v1/$REF/probe" \
  -H "Authorization: Bearer $TOKEN1" -H 'Content-Type: application/json' -d '{}')
check "ITEM 7: old token -> 401 on function invoke after ban" 401 "$(code_of "$OUT")"
OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/login" \
  -H 'Content-Type: application/json' \
  -d "{\"email\":\"$USER_EMAIL\",\"password\":\"UserPass12345\"}")
check "ITEM 7: banned user cannot log in (no new session)" 401 "$(code_of "$OUT")"
OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/refresh" \
  -H 'Content-Type: application/json' -d "{\"refresh_token\":\"$REFRESH1\"}")
check "ITEM 7: banned user's refresh token -> 401" 401 "$(code_of "$OUT")"

OUT=$(curl -s -w '\n%{http_code}' -X PATCH "$BASE/auth/$REF/users/$USER_ID" \
  -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"banned":false}')
check "unban" 200 "$(code_of "$OUT")" '.banned' 'false' "$(body_of "$OUT")"
OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/login" \
  -H 'Content-Type: application/json' \
  -d "{\"email\":\"$USER_EMAIL\",\"password\":\"UserPass12345\"}")
check "login works again after unban" 200 "$(code_of "$OUT")"
TOKEN2=$(body_of "$OUT" | jq -r '.token')
RT2=$(body_of "$OUT" | jq -r '.refresh_token')
OUT=$(curl -s -w '\n%{http_code}' "$BASE/auth/$REF/me" -H "Authorization: Bearer $TOKEN2")
check "me with post-unban token" 200 "$(code_of "$OUT")"

# --- ITEM 16: secrets per function -----------------------------------------
say "5. ITEM 16 — secrets per function"
OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/secrets" \
  -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"key":"SECRET_A","value":"SECRET-A-VALUE-1234"}')
check "set SECRET_A" 201 "$(code_of "$OUT")"
OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/secrets" \
  -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"key":"SECRET_B","value":"SECRET-B-VALUE-5678"}')
check "set SECRET_B" 201 "$(code_of "$OUT")"

cat > "$LOG_DIR/fn-secrets.js" <<'EOF'
return { keys: Object.keys(ctx.secrets).sort(), a: ctx.secrets.SECRET_A || null, b: ctx.secrets.SECRET_B || null };
EOF
deploy() { # slug, extra-json
  local slug="$1" extra="$2"
  jq -n --arg slug "$slug" --rawfile code "$LOG_DIR/fn-secrets.js" --argjson extra "$extra" \
    '{slug: $slug, code: $code} + $extra' | \
  curl -s -w '\n%{http_code}' -X POST "$BASE/functions/v1/$REF" \
    -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d @-
}
invoke() { # slug
  curl -s -w '\n%{http_code}' -X POST "$BASE/functions/v1/$REF/$1" \
    -H "apikey: $ANONKEY" -H 'Content-Type: application/json' -d '{}'
}
OUT=$(deploy fn_a '{"secret_keys":["SECRET_A"]}')
check "deploy fn_a with SECRET_A" 201 "$(code_of "$OUT")" '.secret_keys | join(",")' 'SECRET_A' "$(body_of "$OUT")"
OUT=$(deploy fn_b '{"secret_keys":["SECRET_B"]}')
check "deploy fn_b with SECRET_B" 201 "$(code_of "$OUT")"
OUT=$(deploy fn_none '{}')
check "deploy fn_none (no secret_keys)" 201 "$(code_of "$OUT")" '.secret_keys | length' '0' "$(body_of "$OUT")"
OUT=$(deploy fn_bad '{"secret_keys":["NO_SUCH_SECRET"]}')
check "deploy with unknown secret key rejected" 400 "$(code_of "$OUT")"

OUT=$(invoke fn_a)
check "ITEM 16: fn_a sees ONLY SECRET_A" 200 "$(code_of "$OUT")" '.keys | join(",")' 'SECRET_A' "$(body_of "$OUT")"
check "ITEM 16: fn_a reads SECRET_A value" 200 "$(code_of "$OUT")" '.a' 'SECRET-A-VALUE-1234' "$(body_of "$OUT")"
check "ITEM 16: fn_a CANNOT read SECRET_B" 200 "$(code_of "$OUT")" '.b' 'null' "$(body_of "$OUT")"
OUT=$(invoke fn_b)
check "ITEM 16: fn_b sees ONLY SECRET_B" 200 "$(code_of "$OUT")" '.keys | join(",")' 'SECRET_B' "$(body_of "$OUT")"
check "ITEM 16: fn_b CANNOT read SECRET_A" 200 "$(code_of "$OUT")" '.a' 'null' "$(body_of "$OUT")"
check "ITEM 16: fn_b reads SECRET_B value" 200 "$(code_of "$OUT")" '.b' 'SECRET-B-VALUE-5678' "$(body_of "$OUT")"
OUT=$(invoke fn_none)
check "ITEM 16: fn_none (default) sees NO secrets" 200 "$(code_of "$OUT")" '.keys | length' '0' "$(body_of "$OUT")"

OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/functions/v1/$REF/fn_none/config" \
  -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"secret_keys":["SECRET_B"]}')
check "config fn_none secret_keys=[SECRET_B]" 200 "$(code_of "$OUT")" '.secret_keys | join(",")' 'SECRET_B' "$(body_of "$OUT")"
OUT=$(invoke fn_none)
check "ITEM 16: fn_none now sees ONLY SECRET_B" 200 "$(code_of "$OUT")" '.keys | join(",")' 'SECRET_B' "$(body_of "$OUT")"
OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/functions/v1/$REF/fn_none/config" \
  -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"secret_keys":["NO_SUCH_SECRET"]}')
check "config with unknown secret key rejected" 400 "$(code_of "$OUT")"
OUT=$(curl -s -w '\n%{http_code}' "$BASE/functions/v1/$REF" -H "Authorization: Bearer $CONSOLE_TOKEN")
check "list functions exposes secret_keys" 200 "$(code_of "$OUT")" \
  '.[] | select(.slug=="fn_a") | .secret_keys | join(",")' 'SECRET_A' "$(body_of "$OUT")"

# --- ITEM 16: refresh token -------------------------------------------------
say "6. ITEM 16 — end-user refresh token"
OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/refresh" \
  -H 'Content-Type: application/json' -d "{\"refresh_token\":\"$RT2\"}")
check "refresh with valid token -> new pair" 200 "$(code_of "$OUT")"
TOKEN3=$(body_of "$OUT" | jq -r '.token')
RT3=$(body_of "$OUT" | jq -r '.refresh_token')
check "refresh returns a different access token" 200 "$(code_of "$OUT")" \
  '.token != "'"$TOKEN2"'"' 'true' "$(body_of "$OUT")"
OUT=$(curl -s -w '\n%{http_code}' "$BASE/auth/$REF/me" -H "Authorization: Bearer $TOKEN3")
check "ITEM 16: new session token works on /me" 200 "$(code_of "$OUT")"
OUT=$(curl -s -w '\n%{http_code}' "$BASE/auth/$REF/me" -H "Authorization: Bearer $TOKEN2")
check "ITEM 16: old session revoked on rotation" 401 "$(code_of "$OUT")"
OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/refresh" \
  -H 'Content-Type: application/json' -d "{\"refresh_token\":\"$RT2\"}")
check "ITEM 16: old refresh token is single-use -> 401" 401 "$(code_of "$OUT")"
OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/refresh" \
  -H 'Content-Type: application/json' -d '{"refresh_token":"deadbeef-not-a-token"}')
check "ITEM 16: unknown refresh token -> 401" 401 "$(code_of "$OUT")"

OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/refresh/revoke" \
  -H 'Content-Type: application/json' -d "{\"refresh_token\":\"$RT3\"}")
check "ITEM 16: revoke refresh token" 200 "$(code_of "$OUT")" '.revoked' 'true' "$(body_of "$OUT")"
OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/refresh" \
  -H 'Content-Type: application/json' -d "{\"refresh_token\":\"$RT3\"}")
check "ITEM 16: revoked refresh token -> 401" 401 "$(code_of "$OUT")"
OUT=$(curl -s -w '\n%{http_code}' "$BASE/auth/$REF/me" -H "Authorization: Bearer $TOKEN3")
check "revoke only blocks refresh, live session still works" 200 "$(code_of "$OUT")"
OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/refresh/revoke" \
  -H 'Content-Type: application/json' -d '{"refresh_token":"deadbeef-not-a-token"}')
check "revoke unknown refresh token -> 401" 401 "$(code_of "$OUT")"

# Expired refresh token: insert one directly (hash of a known value,
# expires_at in the past) and prove the endpoint rejects it.
EXPIRED_RAW="expired-refresh-$(date +%s)"
EXPIRED_HASH=$(printf '%s' "$EXPIRED_RAW" | sha256sum | cut -d' ' -f1)
PSQL="psql -h /var/run/postgresql -U root -d forgebase_p2_auth -v ON_ERROR_STOP=1 -q -t -c"
$PSQL "INSERT INTO forge.user_refresh_tokens (project_ref, user_id, token_hash, expires_at)
       VALUES ('$REF', '$USER_ID', '$EXPIRED_HASH', now() - interval '1 hour')" \
  >/dev/null 2>&1 || { echo "FAIL: could not seed expired refresh token"; FAIL=$((FAIL+1)); }
OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/refresh" \
  -H 'Content-Type: application/json' -d "{\"refresh_token\":\"$EXPIRED_RAW\"}")
check "ITEM 16: expired refresh token -> 401" 401 "$(code_of "$OUT")"

# --- summary ---------------------------------------------------------------
say "SUMMARY: PASS=$PASS FAIL=$FAIL"
if [ "$FAIL" -gt 0 ]; then
  printf 'FAILED TESTS:\n'; printf ' - %s\n' "${FAILED_TESTS[@]}" | tee -a "$LOG"
  exit 1
fi
echo "ALL TESTS PASSED ($PASS checks)" | tee -a "$LOG"
exit 0
