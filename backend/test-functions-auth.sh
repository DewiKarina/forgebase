#!/usr/bin/env bash
# E2E test for ForgeBase Fase 1 item 1 — Edge Functions: per-function
# auth (auth_role) + HTTP methods + custom status/headers (envelope).
#
# Spins up the backend against a LOCAL Postgres (DATABASE_URL below),
# deploys functions with different auth_role/methods, and asserts the
# invoke behaviour over real HTTP. No production data is touched.
#
# Usage: ./test-functions-auth.sh   (run from anywhere; needs the
#   forgebase-fix working copy at ~/workspace/forgebase-fix)
#
# Env overrides: PORT (default 3101), DATABASE_URL, FORGE_JWT_SECRET.
set -u
REPO="${REPO:-$HOME/workspace/forgebase-fix}"
BACKEND="$REPO/backend"
PORT="${PORT:-3101}"
BASE="http://127.0.0.1:$PORT"
export DATABASE_URL="${DATABASE_URL:-postgres://forgebase:forgebase123@localhost:5432/forgebase}"
export FORGE_JWT_SECRET="${FORGE_JWT_SECRET:-test-secret-that-is-long-enough-0123456789}"
export PORT
LOG_DIR="$HOME/workspace/forgebase-fix-tests"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/test-functions-auth.log"
: > "$LOG"
PASS=0; FAIL=0
FAILED_TESTS=()

say() { echo "### $*" | tee -a "$LOG"; }
note() { echo "$*" | tee -a "$LOG"; }

# check "<name>" "<expected http>" "<actual http>" ["<jq expr>" "<expected value>" "<body>"]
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

# check_header "<name>" "<header name>" "<expected>" "<curl -s -D - output file>"
check_header() {
  local name="$1" hname="$2" want="$3" file="$4"
  local got
  got=$(grep -i "^$hname:" "$file" | head -1 | tr -d '\r' | sed "s/^[^:]*: *//")
  if [ "$got" != "$want" ]; then
    echo "FAIL: $name — want header $hname=$want, got '$got'" | tee -a "$LOG"
    FAIL=$((FAIL+1)); FAILED_TESTS+=("$name (header $hname want $want got $got)"); return
  fi
  echo "PASS: $name (header $hname=$got)" | tee -a "$LOG"
  PASS=$((PASS+1))
}

# --- start server -------------------------------------------------------
say "0. Start backend on :$PORT"
cd "$BACKEND"
DATABASE_URL="$DATABASE_URL" FORGE_JWT_SECRET="$FORGE_JWT_SECRET" PORT="$PORT" \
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
E2E_EMAIL="fn-auth-$(date +%s)@forgebase.local"
SIGNUP=$(curl -s -X POST "$BASE/auth/signup" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$E2E_EMAIL\",\"password\":\"E2ePass12345\"}")
CONSOLE_TOKEN=$(echo "$SIGNUP" | jq -r '.token')
[ "$CONSOLE_TOKEN" != "null" ] && [ -n "$CONSOLE_TOKEN" ] || { echo "signup failed: $SIGNUP"; exit 1; }
PROJ=$(curl -s -X POST "$BASE/projects" -H "Authorization: Bearer $CONSOLE_TOKEN" \
  -H 'Content-Type: application/json' -d '{"name":"Fn Auth Test"}')
REF=$(echo "$PROJ" | jq -r '.ref')
APIKEY=$(echo "$PROJ" | jq -r '.apiKey')
ANONKEY=$(echo "$PROJ" | jq -r '.anonKey')
note "ref=$REF"
[ "$REF" != "null" ] && [ -n "$APIKEY" ] && [ -n "$ANONKEY" ] || { echo "project create failed: $PROJ"; exit 1; }

deploy() { # slug, code-file, extra-json
  local slug="$1" codefile="$2" extra="$3"
  jq -n --arg slug "$slug" --rawfile code "$codefile" --argjson extra "$extra" \
    '{slug: $slug, code: $code} + $extra' | \
  curl -s -w '\n%{http_code}' -X POST "$BASE/functions/v1/$REF" \
    -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d @-
}

# --- deploy functions ----------------------------------------------------
say "2. Deploy functions"
mkdir -p "$LOG_DIR/fn"
cat > "$LOG_DIR/fn/echo.js" <<'EOF'
return { status: 201, headers: { "x-fn-test": "echo" }, body: { method: ctx.method, query: ctx.query, input } };
EOF
cat > "$LOG_DIR/fn/open.js" <<'EOF'
return { ok: true, saw: input };
EOF
cat > "$LOG_DIR/fn/authd.js" <<'EOF'
return { ok: true, who: "authenticated" };
EOF
cat > "$LOG_DIR/fn/badstatus.js" <<'EOF'
return { status: 99, body: { nope: true } };
EOF

OUT=$(deploy echo "$LOG_DIR/fn/echo.js" '{"auth_role":"service","methods":["GET","POST","PUT"]}')
CODE=$(echo "$OUT" | tail -1); BODY=$(echo "$OUT" | head -n -1)
check "deploy echo (service, GET+POST+PUT)" 201 "$CODE" '.auth_role' 'service' "$BODY"
check "deploy echo returns methods" 201 "$CODE" '.methods | join(",")' 'GET,POST,PUT' "$BODY"

OUT=$(deploy open "$LOG_DIR/fn/open.js" '{}')
CODE=$(echo "$OUT" | tail -1); BODY=$(echo "$OUT" | head -n -1)
check "deploy open (defaults)" 201 "$CODE" '.auth_role' 'anon' "$BODY"

OUT=$(deploy authd "$LOG_DIR/fn/authd.js" '{"auth_role":"authenticated"}')
CODE=$(echo "$OUT" | tail -1)
check "deploy authd (authenticated)" 201 "$CODE"

OUT=$(deploy badstatus "$LOG_DIR/fn/badstatus.js" '{}')
CODE=$(echo "$OUT" | tail -1)
check "deploy badstatus" 201 "$CODE"

OUT=$(deploy badrole "$LOG_DIR/fn/open.js" '{"auth_role":"admin"}')
CODE=$(echo "$OUT" | tail -1)
check "deploy with invalid auth_role rejected" 400 "$CODE"

OUT=$(deploy badmethod "$LOG_DIR/fn/open.js" '{"methods":["POST","FETCH"]}')
CODE=$(echo "$OUT" | tail -1)
check "deploy with invalid method rejected" 400 "$CODE"

# --- invoke: auth_role enforcement ---------------------------------------
say "3. auth_role enforcement (before execution)"
# anon -> service-only function
OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/functions/v1/$REF/echo" \
  -H "apikey: $ANONKEY" -H 'Content-Type: application/json' -d '{"a":1}')
CODE=$(echo "$OUT" | tail -1); BODY=$(echo "$OUT" | head -n -1)
check "anon POST service-only fn -> 403" 403 "$CODE" '.error' "function requires role 'service' (caller role: 'anon')" "$BODY"

# service key -> 201 + envelope status/headers/body
HDRS="$LOG_DIR/hdrs-service-post.txt"
OUT=$(curl -s -D "$HDRS" -w '\n%{http_code}' -X POST "$BASE/functions/v1/$REF/echo" \
  -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"a":1}')
CODE=$(echo "$OUT" | tail -1); BODY=$(echo "$OUT" | head -n -1)
check "service POST echo -> 201, method POST" 201 "$CODE" '.method' 'POST' "$BODY"
check "service POST echo body input passes through" 201 "$CODE" '.input.a' '1' "$BODY"
check_header "service POST echo custom header" "x-fn-test" "echo" "$HDRS"

# anon GET on service-only fn -> 403 (role beats method)
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/functions/v1/$REF/echo?x=1" -H "apikey: $ANONKEY")
check "anon GET service-only fn -> 403" 403 "$CODE"

# service GET with query string -> method + query forwarded
OUT=$(curl -s -w '\n%{http_code}' "$BASE/functions/v1/$REF/echo?foo=bar&n=7" -H "apikey: $APIKEY")
CODE=$(echo "$OUT" | tail -1); BODY=$(echo "$OUT" | head -n -1)
check "service GET echo -> 201, method GET" 201 "$CODE" '.method' 'GET' "$BODY"
check "service GET echo query forwarded" 201 "$CODE" '.query.foo' 'bar' "$BODY"
check "service GET echo input == query" 201 "$CODE" '.input.n' '7' "$BODY"

# service PUT -> method forwarded
OUT=$(curl -s -w '\n%{http_code}' -X PUT "$BASE/functions/v1/$REF/echo" \
  -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"b":2}')
CODE=$(echo "$OUT" | tail -1); BODY=$(echo "$OUT" | head -n -1)
check "service PUT echo -> 201, method PUT" 201 "$CODE" '.method' 'PUT' "$BODY"
check "service PUT echo body passes through" 201 "$CODE" '.input.b' '2' "$BODY"

# service DELETE -> 405 with Allow header
HDRS="$LOG_DIR/hdrs-405.txt"
CODE=$(curl -s -D "$HDRS" -o /dev/null -w '%{http_code}' -X DELETE "$BASE/functions/v1/$REF/echo" -H "apikey: $APIKEY")
check "service DELETE echo -> 405" 405 "$CODE"
check_header "DELETE 405 Allow header" "Allow" "GET, POST, PUT" "$HDRS"

# HEAD is not in echo's methods (GET,POST,PUT) -> 405
CODE=$(curl -s -I "$BASE/functions/v1/$REF/echo" -H "apikey: $APIKEY" -o /dev/null -w '%{http_code}')
check "service HEAD echo (HEAD not configured) -> 405" 405 "$CODE"

# --- invoke: default (anon) function --------------------------------------
say "4. Default function (anon, POST only)"
OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/functions/v1/$REF/open" \
  -H "apikey: $ANONKEY" -H 'Content-Type: application/json' -d '{"z":9}')
CODE=$(echo "$OUT" | tail -1); BODY=$(echo "$OUT" | head -n -1)
check "anon POST open -> 200 plain result" 200 "$CODE" '.saw.z' '9' "$BODY"

OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/functions/v1/$REF/open" \
  -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{}')
CODE=$(echo "$OUT" | tail -1)
check "service POST open -> 200" 200 "$CODE"

CODE=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/functions/v1/$REF/open" -H "apikey: $APIKEY")
check "service GET open (POST-only) -> 405" 405 "$CODE"

CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/functions/v1/$REF/open" \
  -H 'Content-Type: application/json' -d '{}')
check "no key POST open -> 401" 401 "$CODE"

# --- invoke: authenticated role -------------------------------------------
say "5. authenticated role via real end-user JWT"
ENDUSER=$(curl -s -X POST "$BASE/auth/$REF/signup" -H 'Content-Type: application/json' \
  -d '{"email":"enduser@forgebase.local","password":"EndUser12345"}')
USER_TOKEN=$(echo "$ENDUSER" | jq -r '.token')
[ "$USER_TOKEN" != "null" ] && [ -n "$USER_TOKEN" ] || { echo "end-user signup failed: $ENDUSER"; exit 1; }

CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/functions/v1/$REF/authd" \
  -H "apikey: $ANONKEY" -H 'Content-Type: application/json' -d '{}')
check "anon POST authenticated-only fn -> 403" 403 "$CODE"

OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/functions/v1/$REF/authd" \
  -H "Authorization: Bearer $USER_TOKEN" -H 'Content-Type: application/json' -d '{}')
CODE=$(echo "$OUT" | tail -1); BODY=$(echo "$OUT" | head -n -1)
check "end-user JWT POST authd -> 200" 200 "$CODE" '.who' 'authenticated' "$BODY"

CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/functions/v1/$REF/echo" \
  -H "Authorization: Bearer $USER_TOKEN" -H 'Content-Type: application/json' -d '{}')
check "end-user JWT POST service-only fn -> 403" 403 "$CODE"

CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/functions/v1/$REF/authd" \
  -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{}')
check "service key POST authenticated-only fn -> 200" 200 "$CODE"

# --- envelope validation ---------------------------------------------------
say "6. Envelope validation"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/functions/v1/$REF/badstatus" \
  -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{}')
check "invalid envelope status -> 500" 500 "$CODE"

# --- config route -----------------------------------------------------------
say "7. Config route (change auth without redeploy)"
OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/functions/v1/$REF/echo/config" \
  -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"auth_role":"anon"}')
CODE=$(echo "$OUT" | tail -1); BODY=$(echo "$OUT" | head -n -1)
check "config echo -> anon" 200 "$CODE" '.auth_role' 'anon' "$BODY"

OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/functions/v1/$REF/echo" \
  -H "apikey: $ANONKEY" -H 'Content-Type: application/json' -d '{}')
CODE=$(echo "$OUT" | tail -1)
check "anon POST echo after config change -> 201" 201 "$CODE"

# add HEAD to the methods via config, then HEAD must succeed with empty body
OUT=$(curl -s -w '\n%{http_code}' -X POST "$BASE/functions/v1/$REF/echo/config" \
  -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"methods":["GET","POST","PUT","HEAD"]}')
CODE=$(echo "$OUT" | tail -1); BODY=$(echo "$OUT" | head -n -1)
check "config echo methods += HEAD" 200 "$CODE" '.methods | join(",")' 'GET,POST,PUT,HEAD' "$BODY"
CODE=$(curl -s -I "$BASE/functions/v1/$REF/echo" -H "apikey: $ANONKEY" -o /dev/null -w '%{http_code}')
check "anon HEAD echo after config change -> 201 (envelope status kept, no body)" 201 "$CODE"

CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/functions/v1/$REF/echo/config" \
  -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"auth_role":"superuser"}')
check "config invalid auth_role -> 400" 400 "$CODE"

CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/functions/v1/$REF/echo/config" \
  -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' -d '{}')
check "config empty body -> 400" 400 "$CODE"

CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/functions/v1/$REF/nonexistent/config" \
  -H "Authorization: Bearer $CONSOLE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"auth_role":"anon"}')
check "config unknown function -> 404" 404 "$CODE"

# --- list route shows config ------------------------------------------------
say "8. List route exposes auth_role + methods"
LIST=$(curl -s "$BASE/functions/v1/$REF" -H "Authorization: Bearer $CONSOLE_TOKEN")
ECHO_AUTH=$(echo "$LIST" | jq -r '.[] | select(.slug=="echo") | .auth_role')
ECHO_METHODS=$(echo "$LIST" | jq -r '.[] | select(.slug=="echo") | .methods | join(",")')
if [ "$ECHO_AUTH" = "anon" ] && [ "$ECHO_METHODS" = "GET,POST,PUT,HEAD" ]; then
  echo "PASS: list shows echo auth_role=anon methods=GET,POST,PUT,HEAD" | tee -a "$LOG"; PASS=$((PASS+1))
else
  echo "FAIL: list echo auth_role=$ECHO_AUTH methods=$ECHO_METHODS" | tee -a "$LOG"
  FAIL=$((FAIL+1)); FAILED_TESTS+=("list echo config")
fi

say "RESULT: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  printf 'failed: %s\n' "${FAILED_TESTS[@]}" | tee -a "$LOG"
  exit 1
fi
