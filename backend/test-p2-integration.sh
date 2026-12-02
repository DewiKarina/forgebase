#!/usr/bin/env bash
# ForgeBase Fase 2 — tes integrasi (bagian A–D): tambahan integrasi yang
# tidak dimiliki skrip worker mana pun:
#   A. console user yang di-ban ditolak requireConsoleProject (401),
#      lalu dipulihkan (200). (item 14 + wiring auth.ts)
#   B. magic-link verify mengembalikan refresh_token yang bisa dipakai
#      refresh — dan token sekali pakai. (item 16, authExtras.ts)
#   C. MFA challenge mengembalikan refresh_token yang bisa dipakai
#      refresh. (item 16, authExtras.ts)
#   D. CREATE TABLE lewat SQL Editor membuat trigger fb_notify_* juga
#      (ensureNotifyTriggers di jalur sql.ts, bukan cuma tables.ts).
#      (item 10)
# Melawan server terintegrasi yang sudah jalan (default :3100, BUKAN
# men-start server sendiri).
#
# Usage: BASE=http://127.0.0.1:3100 DATABASE_URL=... ./test-p2-integration.sh
# Keluar 0 bila semua cek lolos, 1 bila ada yang gagal.
set -u
BASE="${BASE:-http://127.0.0.1:3100}"
DATABASE_URL="${DATABASE_URL:-postgres://forgebase:forgebase123@localhost:5432/forgebase_p2_int}"
BACKEND="$(cd "$(dirname "$0")" && pwd)"
PSQL="psql \"$DATABASE_URL\" -tA -q"
PASS=0; FAIL=0; FAILED_TESTS=()

check() { # check "nama" "kondisi shell"
  if eval "$2"; then echo "PASS: $1"; PASS=$((PASS+1));
  else echo "FAIL: $1"; FAIL=$((FAIL+1)); FAILED_TESTS+=("$1"); fi
}
code_of() { echo "$1" | tail -1; }
body_of() { echo "$1" | sed '$d'; }
post() { # post <path> [token] <json> -> body + HTTP di baris akhir
  local path="$1"; local token="${2:-}"; local json="$3"
  if [ -n "$token" ]; then
    curl -s -w '\n%{http_code}' -X POST "$BASE$path" -H "Authorization: Bearer $token" -H 'Content-Type: application/json' -d "$json"
  else
    curl -s -w '\n%{http_code}' -X POST "$BASE$path" -H 'Content-Type: application/json' -d "$json"
  fi
}
get_code() { # get_code <path> [token]
  local path="$1"; local token="${2:-}"
  if [ -n "$token" ]; then
    curl -s -o /dev/null -w '%{http_code}' "$BASE$path" -H "Authorization: Bearer $token"
  else
    curl -s -o /dev/null -w '%{http_code}' "$BASE$path"
  fi
}

echo "== A. Console user di-ban -> requireConsoleProject 401, unban -> 200 =="
EMAIL="p2int-$(date +%s)@forgebase.local"
CSIGNUP=$(post "/auth/signup" "" "{\"email\":\"$EMAIL\",\"password\":\"P2IntConsole123456\"}")
CTOKEN=$(body_of "$CSIGNUP" | jq -r .token)
check "console signup" "[ -n \"$CTOKEN\" ] && [ \"$CTOKEN\" != null ]"
PROJ=$(curl -s -X POST "$BASE/projects" -H "Authorization: Bearer $CTOKEN" -H 'Content-Type: application/json' -d '{"name":"P2 Integration"}')
REF=$(echo "$PROJ" | jq -r .ref)
check "project dibuat" "[ -n \"$REF\" ] && [ \"$REF\" != null ]"
check "baseline: GET tables 200" "[ \"$(get_code "/api/v1/$REF/tables" "$CTOKEN")\" = 200 ]"
eval "$PSQL -c \"UPDATE forge.console_users SET banned = true WHERE email = '$EMAIL'\"" >/dev/null
check "banned: GET tables 401" "[ \"$(get_code "/api/v1/$REF/tables" "$CTOKEN")\" = 401 ]"
check "banned: POST tabel baru 401" "[ \"$(code_of "$(post "/api/v1/$REF/tables" "$CTOKEN" '{"name":"nope","columns":[]}')")\" = 401 ]"
check "banned: GET /projects 401 (requireConsoleUserLive cek banned)" "[ \"$(get_code "/projects" "$CTOKEN")\" = 401 ]"
# Diketahui: SEBAGIAN route platform di file lain (platformB/
# platformExtras) masih pakai requireConsoleUser sync tanpa cek banned —
# token lama di sana max 15 menit. Bukan cakupan tes ini.
eval "$PSQL -c \"UPDATE forge.console_users SET banned = false WHERE email = '$EMAIL'\"" >/dev/null
check "unban: GET tables 200 lagi" "[ \"$(get_code "/api/v1/$REF/tables" "$CTOKEN")\" = 200 ]"

echo "== B. Magic-link verify -> refresh_token (sekali pakai) =="
UEMAIL="p2int-ml-$(date +%s)@forgebase.local"
USIGNUP=$(post "/auth/$REF/signup" "" "{\"email\":\"$UEMAIL\",\"password\":\"P2IntUser123456\"}")
check "end-user signup 201" "[ \"$(code_of "$USIGNUP")\" = 201 ]"
R=$(post "/auth/$REF/magic-link" "" "{\"email\":\"$UEMAIL\"}")
check "magic-link request 200" "[ \"$(code_of "$R")\" = 200 ]"
MLTOKEN=$(curl -s "$BASE/api/v1/$REF/outbox?limit=100" -H "Authorization: Bearer $CTOKEN" \
  | jq -r --arg e "$UEMAIL" '[.[] | select(.kind=="magic" and .to_email==$e)][0].body' \
  | grep -o 'token=[A-Za-z0-9_-]*' | head -1 | cut -d= -f2)
check "token magic-link ada di outbox" "[ -n \"$MLTOKEN\" ]"
R=$(post "/auth/$REF/magic-link/verify" "" "{\"token\":\"$MLTOKEN\"}")
check "magic-link verify 200" "[ \"$(code_of "$R")\" = 200 ]"
check "magic-link verify mengembalikan refresh_token" "[ \"$(body_of "$R" | jq -r '.refresh_token | length')\" -gt 10 ]"
MLREFRESH=$(body_of "$R" | jq -r .refresh_token)
R=$(post "/auth/$REF/magic-link/verify" "" "{\"token\":\"$MLTOKEN\"}")
check "token magic-link sekali pakai (ke-2 -> 400)" "[ \"$(code_of "$R")\" = 400 ]"
R=$(post "/auth/$REF/refresh" "" "{\"refresh_token\":\"$MLREFRESH\"}")
check "refresh_token dari magic-link bisa dipakai refresh" "[ \"$(code_of "$R")\" = 200 ]"

echo "== C. MFA challenge -> refresh_token =="
MEMAIL="p2int-mfa-$(date +%s)@forgebase.local"
MSIGNUP=$(post "/auth/$REF/signup" "" "{\"email\":\"$MEMAIL\",\"password\":\"P2IntUser123456\"}")
MTOKEN=$(body_of "$MSIGNUP" | jq -r .token)
check "end-user MFA signup 201" "[ \"$(code_of "$MSIGNUP")\" = 201 ]"
ENROLL=$(post "/auth/$REF/mfa/enroll" "$MTOKEN" '{}')
MSECRET=$(body_of "$ENROLL" | jq -r .secret)
check "MFA enroll memberi secret" "[ -n \"$MSECRET\" ] && [ \"$MSECRET\" != null ]"
CODE=$(node "$BACKEND/test-p2-integration-totp.mjs" "$MSECRET")
R=$(post "/auth/$REF/mfa/verify" "$MTOKEN" "{\"code\":\"$CODE\"}")
check "MFA verify 200 (mfa_enabled)" "[ \"$(code_of "$R")\" = 200 ] && [ \"$(body_of "$R" | jq -r .mfa_enabled)\" = true ]"
LOGIN=$(post "/auth/$REF/login" "" "{\"email\":\"$MEMAIL\",\"password\":\"P2IntUser123456\"}")
check "login saat MFA aktif -> mfa_required" "[ \"$(body_of "$LOGIN" | jq -r .mfa_required)\" = true ]"
MFATOKEN=$(body_of "$LOGIN" | jq -r .mfa_token)
CODE2=$(node "$BACKEND/test-p2-integration-totp.mjs" "$MSECRET")
R=$(post "/auth/$REF/mfa/challenge" "" "{\"mfa_token\":\"$MFATOKEN\",\"code\":\"$CODE2\"}")
check "MFA challenge 200" "[ \"$(code_of "$R")\" = 200 ]"
check "MFA challenge mengembalikan refresh_token" "[ \"$(body_of "$R" | jq -r '.refresh_token | length')\" -gt 10 ]"
MREFRESH=$(body_of "$R" | jq -r .refresh_token)
R=$(post "/auth/$REF/refresh" "" "{\"refresh_token\":\"$MREFRESH\"}")
check "refresh_token dari MFA challenge bisa dipakai refresh" "[ \"$(code_of "$R")\" = 200 ]"

echo "== D. SQL Editor CREATE TABLE -> trigger fb_notify_* ada =="
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/sql" -H "Authorization: Bearer $CTOKEN" -H 'Content-Type: application/json' \
  -d "{\"projectRef\":\"$REF\",\"allowWrite\":true,\"sql\":\"CREATE TABLE p2int_sql_editor (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title text NOT NULL)\"}")
check "SQL Editor CREATE TABLE 200" "[ \"$(code_of "$R")\" = 200 ]"
TRIG=$(eval "$PSQL -c \"SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE t.tgname = 'fb_notify_p2int_sql_editor' AND n.nspname = 'p_$REF'\"")
check "trigger fb_notify_p2int_sql_editor ada di skema proyek (1)" "[ \"$TRIG\" = 1 ]"
TRIG_CREATED=$(body_of "$R" | jq -r '.triggers_created | length')
check "respons SQL Editor melaporkan triggers_created" "[ \"$TRIG_CREATED\" -ge 1 ]"
# (Catatan: tabel dari SQL mentah TIDAK terdaftar di forge.tables, jadi
# tidak muncul di list tables console — yang dicek: tabelnya ada di DB.)
TBL=$(eval "$PSQL -c \"SELECT count(*) FROM pg_tables WHERE schemaname = 'p_$REF' AND tablename = 'p2int_sql_editor'\"")
check "tabel ada di skema proyek (pg_tables)" "[ \"$TBL\" = 1 ]"

echo
echo "INTEGRASI A-D: PASS=$PASS FAIL=$FAIL"
if [ "$FAIL" != 0 ]; then printf 'FAILED: %s\n' "${FAILED_TESTS[@]}"; fi
[ "$FAIL" = 0 ]
