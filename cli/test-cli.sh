#!/usr/bin/env bash
# CLI test: exercise `forgebase` against a live backend.
# Usage: FORGEBASE_URL=http://localhost:3000 ./test-cli.sh
set -u
BASE="${FORGEBASE_URL:-http://localhost:3000}"
CLI="node $(dirname "$0")/bin/forgebase.mjs"
export HOME_TMP="$(mktemp -d)"
# Keep the test login out of the user's real home.
export HOME="$HOME_TMP"
FAIL=0
check() { # check <name> <command...>
  local name="$1"; shift
  if "$@" > /tmp/cli-test-out.txt 2>&1; then
    echo "PASS $name"
  else
    echo "FAIL $name"
    cat /tmp/cli-test-out.txt
    FAIL=1
  fi
}
expect() { # expect <name> <needle> <command...>
  local name="$1" needle="$2"; shift 2
  if "$@" > /tmp/cli-test-out.txt 2>&1 && grep -q "$needle" /tmp/cli-test-out.txt; then
    echo "PASS $name"
  else
    echo "FAIL $name (expected '$needle')"
    cat /tmp/cli-test-out.txt
    FAIL=1
  fi
}

EMAIL="cli-test-$(date +%s)@forgebase.local"
# The auth rate-limit window may still be hot if test-e2e.sh ran just
# before this (its step 43 burns the 100/min auth budget) — wait it out
# the same way test-e2e.sh step 0b does, or login gets a 429.
for ATTEMPT in 1 2 3; do
  PROBE=$(curl -s -X POST "$BASE/auth/admin/login" -H 'Content-Type: application/json' -d '{"email":"probe@forgebase.local","password":"wrongpass"}')
  if ! echo "$PROBE" | grep -q "rate limit"; then break; fi
  echo "auth window still hot (attempt $ATTEMPT/3), waiting 61s"
  sleep 61
done
# Admin signup via raw HTTP (one-time setup, not a CLI command).
curl -s -X POST "$BASE/auth/admin/signup" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"CliTest123\"}" > /dev/null

check "login" $CLI login --url "$BASE" --email "$EMAIL" --password CliTest123
check "projects list" $CLI projects list
# Create the project and capture its real ref — a previous failed run may
# have left an orphaned `cli-test`, so create can return `cli-test-2`.
CREATE_OUT=$($CLI projects create "CLI Test" 2>&1)
REF=$(echo "$CREATE_OUT" | grep '"ref":' | sed 's/.*"ref": "\(.*\)".*/\1/')
if [ -z "$REF" ]; then echo "FAIL projects create (no ref)"; echo "$CREATE_OUT"; FAIL=1; else echo "PASS projects create (ref=$REF)"; fi
check "sql SELECT" $CLI sql --project "$REF" --query "SELECT 1 AS one"
expect "tables list (empty)" '\[\]' $CLI tables list --project "$REF"
printf 'return { hello: "world", got: input };' > /tmp/cli-hello.js
expect "functions deploy" '"slug": "hello"' $CLI functions deploy --project "$REF" --slug hello --file /tmp/cli-hello.js
expect "functions list" 'hello' $CLI functions list --project "$REF"
expect "functions invoke" '"hello": "world"' $CLI functions invoke --project "$REF" --slug hello --input '{"name":"cli"}'
expect "users list (empty)" '"count": 0' $CLI users list --project "$REF"
check "projects delete" $CLI projects delete "$REF" <<< "$REF"
check "logout" $CLI logout
# After logout, commands must fail honestly (not logged in).
if $CLI projects list > /tmp/cli-test-out.txt 2>&1; then
  echo "FAIL post-logout must fail"; FAIL=1
else
  grep -q "not logged in" /tmp/cli-test-out.txt && echo "PASS post-logout fails honestly" || { echo "FAIL post-logout message"; cat /tmp/cli-test-out.txt; FAIL=1; }
fi

rm -rf "$HOME_TMP"
[ "$FAIL" -eq 0 ] && echo "CLI TEST: ALL PASS" || echo "CLI TEST: FAILURES"
exit "$FAIL"
