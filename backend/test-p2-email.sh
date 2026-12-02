#!/usr/bin/env bash
# ForgeBase Fase 2 item 8 — E2E test: verifikasi email signup.
# Usage: jalankan dari backend/ dengan server di :3002 dan DB test sudah
# dimigrasi (termasuk 019_email_verification.sql), tanpa SMTP (dev mode:
# email konfirmasi tercatat di forge.outbox).
#   PORT=3002 DATABASE_URL="postgresql://root@/forgebase_p2_email?host=/var/run/postgresql" \
#     ALLOW_INSECURE_DEFAULTS=true npx tsx src/index.ts
#   BASE=http://127.0.0.1:3002 ./test-p2-email.sh
# Keluar 0 bila semua cek lolos, 1 bila ada yang gagal.
# Keputusan yang diuji di sini: verifikasi bersifat MARK-ONLY — login
# tetap jalan sebelum verifikasi (perilaku Fase 1 dipertahankan), hanya
# flag email_verified yang menandai status (lihat authExtras.ts).
set -u
BASE=${BASE:-http://127.0.0.1:3002}
PASS=0; FAIL=0
check() { # check "<nama>" "<kondisi shell>"
  if eval "$2"; then echo "PASS: $1"; PASS=$((PASS+1)); else echo "FAIL: $1"; FAIL=$((FAIL+1)); fi
}
check_jq() { # check_jq "<nama>" "<json>" "<filter jq -e>"
  if echo "$2" | jq -e "$3" >/dev/null; then echo "PASS: $1"; PASS=$((PASS+1)); else echo "FAIL: $1 (json: $2)"; FAIL=$((FAIL+1)); fi
}
code_of() { echo "$1" | tail -1; }
body_of() { echo "$1" | sed '$d'; }

echo "== 0. Health =="
curl -s "$BASE/health" | grep -q '"ok":true' && echo "PASS: health" && PASS=$((PASS+1)) || { echo "FAIL: health"; FAIL=$((FAIL+1)); }

echo "== 1. Console signup + project =="
TS=$(date +%s)
CEMAIL="p2email-$TS@forgebase.local"
CSIGNUP=$(curl -s -X POST "$BASE/auth/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$CEMAIL\",\"password\":\"P2EmailPass12345\"}")
CTOKEN=$(echo "$CSIGNUP" | jq -r .token)
check "console signup memberi token" "[ -n \"$CTOKEN\" ] && [ \"$CTOKEN\" != null ]"
PROJ=$(curl -s -X POST "$BASE/projects" -H "Authorization: Bearer $CTOKEN" -H 'Content-Type: application/json' -d '{"name":"P2 Email"}')
REF=$(echo "$PROJ" | jq -r .ref)
check "project dibuat (ref=$REF)" "[ -n \"$REF\" ] && [ \"$REF\" != null ]"

outbox_confirm_count() { # jumlah entri confirm di outbox untuk $1
  curl -s "$BASE/api/v1/$REF/outbox?limit=100" -H "Authorization: Bearer $CTOKEN" \
    | jq -r --arg e "$1" '[.[] | select(.kind=="confirm" and .to_email==$e)] | length'
}
outbox_token_for() { # token confirm terbaru untuk $1 (diambil dari body email outbox)
  curl -s "$BASE/api/v1/$REF/outbox?limit=100" -H "Authorization: Bearer $CTOKEN" \
    | jq -r --arg e "$1" '[.[] | select(.kind=="confirm" and .to_email==$e)][0].body' \
    | grep -o 'token=[A-Za-z0-9_-]*' | head -1 | cut -d= -f2
}

echo "== 2. End-user signup -> email_verified=false, tanpa bocor token =="
EMAIL="user1-$TS@forgebase.local"
S=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"User1Pass12345\"}")
check "signup user1 201" "[ \"$(code_of "$S")\" = 201 ]"
check_jq "signup user1 email_verified=false" "$(body_of "$S")" '.user.email_verified == false'
check "respons signup TIDAK berisi link/token confirm" "! echo \"$(body_of "$S")\" | grep -q 'confirm?token='"
UTOKEN1=$(echo "$(body_of "$S")" | jq -r .token)
check "signup tetap memberi session JWT (mark-only)" "[ -n \"$UTOKEN1\" ] && [ \"$UTOKEN1\" != null ]"

echo "== 3. Email konfirmasi tercatat di outbox =="
sleep 1
check "outbox berisi 1 email confirm untuk user1" "[ \"$(outbox_confirm_count "$EMAIL")\" = 1 ]"
TOKEN1=$(outbox_token_for "$EMAIL")
check "token confirm bisa diambil dari body outbox" "[ -n \"$TOKEN1\" ]"
echo "   token1 prefix: ${TOKEN1:0:8}... (panjang ${#TOKEN1})"

echo "== 4. Login SEBELUM verifikasi tetap jalan (mark-only) =="
L=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/login" -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"User1Pass12345\"}")
check "login sebelum verifikasi 200" "[ \"$(code_of "$L")\" = 200 ]"
check_jq "login sebelum verifikasi email_verified=false" "$(body_of "$L")" '.user.email_verified == false'

echo "== 5. Confirm token salah ditolak =="
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/confirm" -H 'Content-Type: application/json' -d '{"token":"token-salah-yang-tidak-ada"}')
check "confirm token salah 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(curl -s -w '\n%{http_code}' "$BASE/auth/$REF/confirm")
check "confirm tanpa token 400" "[ \"$(code_of "$R")\" = 400 ]"

echo "== 6. Confirm token benar (GET, jalur link email) =="
R=$(curl -s -w '\n%{http_code}' "$BASE/auth/$REF/confirm?token=$TOKEN1")
check "confirm GET token benar 200" "[ \"$(code_of "$R")\" = 200 ]"
check_jq "confirm menjawab email_verified=true" "$(body_of "$R")" '.email_verified == true'

echo "== 7. Token sekali pakai: dipakai ulang ditolak =="
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/confirm" -H 'Content-Type: application/json' -d "{\"token\":\"$TOKEN1\"}")
check "confirm token bekas 400" "[ \"$(code_of "$R")\" = 400 ]"

echo "== 8. /me + login sesudah verifikasi =="
M=$(curl -s "$BASE/auth/$REF/me" -H "Authorization: Bearer $UTOKEN1")
check_jq "/me email_verified=true" "$M" '.user.email_verified == true'
L=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/login" -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"User1Pass12345\"}")
check "login sesudah verifikasi 200" "[ \"$(code_of "$L")\" = 200 ]"
check_jq "login sesudah verifikasi email_verified=true" "$(body_of "$L")" '.user.email_verified == true'

echo "== 9. Resend untuk user terverifikasi: 200, tanpa email baru =="
BEFORE=$(outbox_confirm_count "$EMAIL")
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/resend-confirmation" -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\"}")
check "resend user terverifikasi 200" "[ \"$(code_of "$R")\" = 200 ]"
check "resend user terverifikasi tidak menambah outbox" "[ \"$(outbox_confirm_count "$EMAIL")\" = \"$BEFORE\" ]"

echo "== 10. Resend untuk user belum terverifikasi: token lama hangus =="
EMAIL2="user2-$TS@forgebase.local"
S=$(curl -s -X POST "$BASE/auth/$REF/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL2\",\"password\":\"User2Pass12345\"}")
check_jq "signup user2 201 + email_verified=false" "$S" '.user.email_verified == false'
OLD=$(outbox_token_for "$EMAIL2")
check "user2 punya token confirm awal" "[ -n \"$OLD\" ]"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/resend-confirmation" -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL2\"}")
check "resend user2 200" "[ \"$(code_of "$R")\" = 200 ]"
check "resend menambah 1 email confirm user2" "[ \"$(outbox_confirm_count "$EMAIL2")\" = 2 ]"
NEW=$(outbox_token_for "$EMAIL2")
check "token baru berbeda dari token lama" "[ -n \"$NEW\" ] && [ \"$NEW\" != \"$OLD\" ]"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/confirm" -H 'Content-Type: application/json' -d "{\"token\":\"$OLD\"}")
check "token lama sesudah resend 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/confirm" -H 'Content-Type: application/json' -d "{\"token\":\"$NEW\"}")
check "token baru (POST) 200" "[ \"$(code_of "$R")\" = 200 ]"
check_jq "token baru (POST) email_verified=true" "$(body_of "$R")" '.email_verified == true'

echo "== 11. Resend untuk email tak dikenal: 200, tanpa bocor info =="
BEFORE_ALL=$(curl -s "$BASE/api/v1/$REF/outbox?limit=100" -H "Authorization: Bearer $CTOKEN" | jq 'length')
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/auth/$REF/resend-confirmation" -H 'Content-Type: application/json' -d '{"email":"tidak-ada@forgebase.local"}')
AFTER_ALL=$(curl -s "$BASE/api/v1/$REF/outbox?limit=100" -H "Authorization: Bearer $CTOKEN" | jq 'length')
check "resend email tak dikenal 200 + outbox tidak bertambah" "[ \"$(code_of "$R")\" = 200 ] && [ \"$AFTER_ALL\" = \"$BEFORE_ALL\" ]"

echo "== 12. Daftar user konsol memuat email_verified =="
U=$(curl -s "$BASE/auth/$REF/users" -H "Authorization: Bearer $CTOKEN")
check_jq "GET /users memuat email_verified=true untuk user1+user2" "$U" '[.data[].email_verified] | all'

echo
echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" = 0 ]
