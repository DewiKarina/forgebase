#!/usr/bin/env bash
# ForgeBase Fase 1 item 5 — E2E test: RPC SETOF/TABLE + otorisasi + SECURITY DEFINER
# Usage: jalankan dari backend/ dengan server di :3000 dan DB test sudah dimigrasi.
#   DATABASE_URL=... ./test-rpc-item5.sh
# Keluar 0 bila semua cek lolos, 1 bila ada yang gagal.
set -u
BASE=${BASE:-http://127.0.0.1:3000}
PASS=0; FAIL=0
check() { # check "<nama>" "<kondisi shell>"
  if eval "$2"; then echo "PASS: $1"; PASS=$((PASS+1)); else echo "FAIL: $1"; FAIL=$((FAIL+1)); fi
}
code_of() { echo "$1" | tail -1; }
body_of() { echo "$1" | sed '$d'; }

echo "== 0. Health =="
curl -s "$BASE/health" | grep -q '"ok":true' && echo "PASS: health" && PASS=$((PASS+1)) || { echo "FAIL: health"; FAIL=$((FAIL+1)); }

echo "== 1. Console signup + project =="
EMAIL="rpc5-$(date +%s)@forgebase.local"
SIGNUP=$(curl -s -X POST "$BASE/auth/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"Rpc5Pass12345\"}")
TOKEN=$(echo "$SIGNUP" | jq -r .token)
PROJ=$(curl -s -X POST "$BASE/projects" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"name":"RPC Item5"}')
REF=$(echo "$PROJ" | jq -r .ref)
APIKEY=$(echo "$PROJ" | jq -r .apiKey)
ANONKEY=$(echo "$PROJ" | jq -r .anonKey)
check "project dibuat (ref=$REF)" "[ -n \"$REF\" ] && [ \"$REF\" != null ]"

echo "== 2. Tabel chapters + missions + isi =="
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$BASE/api/v1/$REF/tables" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"chapters","columns":[{"name":"title","type":"text","nullable":false},{"name":"word_count","type":"integer","nullable":false}]}' | grep -q 201 \
  && echo "PASS: tabel chapters" && PASS=$((PASS+1)) || { echo "FAIL: tabel chapters"; FAIL=$((FAIL+1)); }
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$BASE/api/v1/$REF/tables" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"missions","columns":[{"name":"name","type":"text","nullable":false},{"name":"claimed","type":"boolean","nullable":false},{"name":"reward","type":"integer","nullable":false}]}' | grep -q 201 \
  && echo "PASS: tabel missions" && PASS=$((PASS+1)) || { echo "FAIL: tabel missions"; FAIL=$((FAIL+1)); }
for row in '{"title":"Bab 1","word_count":1200}' '{"title":"Bab 2","word_count":800}' '{"title":"Bab 1","word_count":500}'; do
  curl -s -o /dev/null -X POST "$BASE/api/v1/$REF/tables/chapters" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d "$row"
done
curl -s -X POST "$BASE/api/v1/$REF/tables/missions" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"name":"read","claimed":false,"reward":2}' >/dev/null
curl -s -X POST "$BASE/api/v1/$REF/tables/missions" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"name":"checkin","claimed":true,"reward":1}' >/dev/null
echo "PASS: seed rows (3 chapters, 2 missions)"; PASS=$((PASS+1))

mk_rpc() { # mk_rpc <name> <returns-json> <body> [extra-json-fields]
  curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/rpc" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d "{\"name\":\"$1\",\"args\":[],\"returns\":$2,\"language\":\"sql\",\"body\":\"$3\"${4:+,$4}}"
}

echo "== 3. Buat RPC chapter_word_counts (RETURNS TABLE, terbuka untuk anon) =="
R=$(mk_rpc chapter_word_counts '{"table":[{"name":"chapter_title","type":"text"},{"name":"total_words","type":"bigint"}]}' 'SELECT title, sum(word_count)::bigint FROM chapters GROUP BY title ORDER BY title')
check "create chapter_word_counts 201" "[ \"$(code_of "$R")\" = 201 ]"
echo "$R" | head -3

echo "== 4. Buat RPC get_mission_status (RETURNS TABLE, hanya authenticated) =="
R=$(mk_rpc get_mission_status '{"table":[{"name":"mission","type":"text"},{"name":"done","type":"boolean"},{"name":"reward","type":"integer"}]}' 'SELECT name, claimed, reward FROM missions ORDER BY name' '"allowed_roles":["authenticated"]')
check "create get_mission_status 201" "[ \"$(code_of "$R")\" = 201 ]"

echo "== 5. Buat RPC diamond_per_koin (skalar, hanya authenticated+service) =="
R=$(mk_rpc diamond_per_koin '"integer"' 'SELECT 3' '"allowed_roles":["authenticated","service"]')
check "create diamond_per_koin 201" "[ \"$(code_of "$R")\" = 201 ]"

echo "== 6. Buat RPC secret_total (SECURITY DEFINER) =="
R=$(mk_rpc secret_total '"integer"' 'SELECT sum(word_count)::integer FROM chapters' '"security_definer":true')
check "create secret_total 201" "[ \"$(code_of "$R")\" = 201 ]"

echo "== 7. Validasi penolakan definisi berbahaya =="
R=$(mk_rpc bad_col '{"table":[{"name":"bad-name!","type":"text"}]}' 'SELECT 1')
check "nama kolom buruk ditolak 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(mk_rpc bad_type '{"table":[{"name":"x","type":"eviltype"}]}' 'SELECT 1')
check "tipe kolom buruk ditolak 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(mk_rpc bad_setof '{"setof":"void"}' 'SELECT 1')
check "setof void ditolak 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(mk_rpc bad_role '"integer"' 'SELECT 1' '"allowed_roles":["superuser"]')
check "role buruk ditolak 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(mk_rpc bad_dup '{"table":[{"name":"x","type":"text"},{"name":"x","type":"text"}]}' 'SELECT 1')
check "kolom duplikat ditolak 400" "[ \"$(code_of "$R")\" = 400 ]"

echo "== 8. Panggil chapter_word_counts sebagai anon (terbuka) =="
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/rpc/chapter_word_counts" -H "apikey: $ANONKEY" -H 'Content-Type: application/json' -d '{"args":{}}')
check "anon chapter_word_counts 200" "[ \"$(code_of "$R")\" = 200 ]"
echo "$(body_of "$R")" | jq -e '.data | length == 2 and .[0].chapter_title == "Bab 1" and .[0].total_words == "1700" and .[1].total_words == "800"' >/dev/null \
  && echo "PASS: chapter_word_counts mengembalikan 2 baris (Bab 1=1700, Bab 2=800; bigint pg dikirim sebagai string)" && PASS=$((PASS+1)) || { echo "FAIL: isi chapter_word_counts: $(body_of "$R")"; FAIL=$((FAIL+1)); }

echo "== 9. Panggil get_mission_status sebagai anon (harus 403) =="
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/rpc/get_mission_status" -H "apikey: $ANONKEY" -H 'Content-Type: application/json' -d '{"args":{}}')
check "anon get_mission_status 403" "[ \"$(code_of "$R")\" = 403 ]"

echo "== 10. Panggil get_mission_status sebagai service key (bypass) =="
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/rpc/get_mission_status" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"args":{}}')
check "service get_mission_status 200" "[ \"$(code_of "$R")\" = 200 ]"
echo "$(body_of "$R")" | jq -e '.data | length == 2 and .[0].mission == "checkin" and .[0].done == true and .[1].mission == "read"' >/dev/null \
  && echo "PASS: get_mission_status mengembalikan 2 baris" && PASS=$((PASS+1)) || { echo "FAIL: isi get_mission_status: $(body_of "$R")"; FAIL=$((FAIL+1)); }

echo "== 11. Panggil diamond_per_koin sebagai anon (harus 403) + service (200) =="
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/rpc/diamond_per_koin" -H "apikey: $ANONKEY" -H 'Content-Type: application/json' -d '{"args":{}}')
check "anon diamond_per_koin 403" "[ \"$(code_of "$R")\" = 403 ]"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/rpc/diamond_per_koin" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"args":{}}')
if [ "$(code_of "$R")" = 200 ] && echo "$(body_of "$R")" | jq -e '.data[0].diamond_per_koin == 3' >/dev/null; then
  echo "PASS: service diamond_per_koin 200 + nilai 3"; PASS=$((PASS+1))
else echo "FAIL: service diamond_per_koin: $R"; FAIL=$((FAIL+1)); fi

echo "== 12. SECURITY DEFINER: flag di list + fungsi jalan =="
LIST=$(curl -s "$BASE/api/v1/$REF/rpc" -H "Authorization: Bearer $TOKEN")
echo "$LIST" | jq -e '.[] | select(.name=="secret_total") | .security_definer == true' >/dev/null \
  && echo "PASS: secret_total security_definer=true di GET /rpc" && PASS=$((PASS+1)) || { echo "FAIL: flag security_definer: $LIST"; FAIL=$((FAIL+1)); }
echo "$LIST" | jq -e '.[] | select(.name=="chapter_word_counts") | .security_definer == false' >/dev/null \
  && echo "PASS: chapter_word_counts security_definer=false" && PASS=$((PASS+1)) || { echo "FAIL: flag invoker"; FAIL=$((FAIL+1)); }
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/rpc/secret_total" -H "apikey: $ANONKEY" -H 'Content-Type: application/json' -d '{"args":{}}')
if [ "$(code_of "$R")" = 200 ] && echo "$(body_of "$R")" | jq -e '.data[0].secret_total == 2500' >/dev/null; then
  echo "PASS: anon secret_total 200 + nilai 2500"; PASS=$((PASS+1))
else echo "FAIL: anon secret_total: $R"; FAIL=$((FAIL+1)); fi

echo "== 13. GET/PUT roles: kunci lalu buka lagi chapter_word_counts =="
R=$(curl -s "$BASE/api/v1/$REF/rpc/chapter_word_counts/roles" -H "Authorization: Bearer $TOKEN")
echo "$R" | jq -e '.open == true and .allowed_roles == null' >/dev/null \
  && echo "PASS: roles awal open (null)" && PASS=$((PASS+1)) || { echo "FAIL: roles awal: $R"; FAIL=$((FAIL+1)); }
curl -s -X PUT "$BASE/api/v1/$REF/rpc/chapter_word_counts/roles" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"roles":["service"]}' | jq -e '.allowed_roles == ["service"]' >/dev/null \
  && echo "PASS: PUT roles -> [service]" && PASS=$((PASS+1)) || { echo "FAIL: PUT roles"; FAIL=$((FAIL+1)); }
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/rpc/chapter_word_counts" -H "apikey: $ANONKEY" -H 'Content-Type: application/json' -d '{"args":{}}')
check "anon chapter_word_counts 403 setelah dikunci" "[ \"$(code_of "$R")\" = 403 ]"
curl -s -X PUT "$BASE/api/v1/$REF/rpc/chapter_word_counts/roles" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"roles":[]}' | jq -e '.open == true' >/dev/null \
  && echo "PASS: PUT roles [] membuka lagi" && PASS=$((PASS+1)) || { echo "FAIL: PUT roles []"; FAIL=$((FAIL+1)); }
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/rpc/chapter_word_counts" -H "apikey: $ANONKEY" -H 'Content-Type: application/json' -d '{"args":{}}')
check "anon chapter_word_counts 200 setelah dibuka lagi" "[ \"$(code_of "$R")\" = 200 ]"

echo "== 14. SETOF skalar juga jalan =="
R=$(mk_rpc word_counts_setof '{"setof":"integer"}' 'SELECT word_count FROM chapters ORDER BY word_count')
check "create word_counts_setof 201" "[ \"$(code_of "$R")\" = 201 ]"
R=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/v1/$REF/rpc/word_counts_setof" -H "apikey: $ANONKEY" -H 'Content-Type: application/json' -d '{"args":{}}')
if [ "$(code_of "$R")" = 200 ] && echo "$(body_of "$R")" | jq -e '.data | length == 3' >/dev/null; then
  echo "PASS: anon word_counts_setof 200 + 3 baris"; PASS=$((PASS+1))
else echo "FAIL: anon word_counts_setof: $R"; FAIL=$((FAIL+1)); fi

echo
echo "HASIL: PASS=$PASS FAIL=$FAIL"
[ "$FAIL" = 0 ]
