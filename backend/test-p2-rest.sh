#!/usr/bin/env bash
# ForgeBase Fase 2 item 9 + 10 — E2E test: REST lanjutan + realtime.
# Usage: jalankan dari backend/ dengan server di :3003 dan DB test sudah dimigrasi.
#   DATABASE_URL=postgres://forgebase:forgebase123@localhost:5432/forgebase_p2_rest \
#   BASE=http://127.0.0.1:3003 ./test-p2-rest.sh
# Keluar 0 bila semua cek lolos, 1 bila ada yang gagal.
set -u
BASE=${BASE:-http://127.0.0.1:3003}
DATABASE_URL=${DATABASE_URL:-postgres://forgebase:forgebase123@localhost:5432/forgebase_p2_rest}
PASS=0; FAIL=0
check() { # check "<nama>" "<kondisi shell>"
  if eval "$2"; then echo "PASS: $1"; PASS=$((PASS+1)); else echo "FAIL: $1"; FAIL=$((FAIL+1)); fi
}
get() { # get "<path>" [extra curl args...] -> body
  local path="$1"; shift
  curl -s "$@" "$BASE$path"
}
get_code() { # get_code "<path>" [extra curl args...] -> "body\nCODE"
  local path="$1"; shift
  curl -s -w '\n%{http_code}' "$@" "$BASE$path"
}
code_of() { echo "$1" | tail -1; }
body_of() { echo "$1" | sed '$d'; }
count_of() { echo "$1" | jq -r '.count // (.data | length)'; }
titles_of() { echo "$1" | jq -r '.data[].title' 2>/dev/null | sort | tr '\n' ','; }

echo "== 0. Health =="
curl -s "$BASE/health" | grep -q '"ok":true' && echo "PASS: health" && PASS=$((PASS+1)) || { echo "FAIL: health"; FAIL=$((FAIL+1)); }

echo "== 1. Console signup + project =="
EMAIL="p2rest-$(date +%s)@forgebase.local"
SIGNUP=$(curl -s -X POST "$BASE/auth/signup" -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"P2RestPass12345\"}")
TOKEN=$(echo "$SIGNUP" | jq -r .token)
PROJ=$(curl -s -X POST "$BASE/projects" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"name":"P2 REST"}')
REF=$(echo "$PROJ" | jq -r .ref)
APIKEY=$(echo "$PROJ" | jq -r .apiKey)
check "project dibuat (ref=$REF)" "[ -n \"$REF\" ] && [ \"$REF\" != null ]"

echo "== 2. Tabel authors + books (FK) + seed =="
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$BASE/api/v1/$REF/tables" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"authors","columns":[{"name":"name","type":"text","nullable":false},{"name":"country","type":"text"}]}' | grep -q 201 \
  && echo "PASS: tabel authors" && PASS=$((PASS+1)) || { echo "FAIL: tabel authors"; FAIL=$((FAIL+1)); }
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$BASE/api/v1/$REF/tables" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"books","columns":[{"name":"title","type":"text","nullable":false},{"name":"word_count","type":"integer","nullable":false},{"name":"rating","type":"real"},{"name":"published","type":"boolean"},{"name":"note","type":"text"},{"name":"author_id","type":"uuid","references":{"table":"authors","column":"id","onDelete":"cascade"}}]}' | grep -q 201 \
  && echo "PASS: tabel books (FK author_id)" && PASS=$((PASS+1)) || { echo "FAIL: tabel books"; FAIL=$((FAIL+1)); }
A1=$(curl -s -X POST "$BASE/api/v1/$REF/tables/authors" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"name":"Pramoedya","country":"Indonesia"}' | jq -r .id)
A2=$(curl -s -X POST "$BASE/api/v1/$REF/tables/authors" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"name":"Tolkien","country":"UK"}' | jq -r .id)
for row in \
  "{\"title\":\"Bab 1\",\"word_count\":1200,\"rating\":4.5,\"published\":true,\"author_id\":\"$A1\"}" \
  "{\"title\":\"Bab 2\",\"word_count\":800,\"rating\":3.5,\"published\":false,\"note\":\"draft\",\"author_id\":\"$A1\"}" \
  "{\"title\":\"bab 3\",\"word_count\":500,\"published\":true,\"author_id\":\"$A2\"}" \
  "{\"title\":\"Epilog\",\"word_count\":2000,\"rating\":5.0,\"published\":true,\"note\":\"akhir\",\"author_id\":\"$A2\"}" ; do
  curl -s -o /dev/null -X POST "$BASE/api/v1/$REF/tables/books" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d "$row"
done
R=$(get "/api/v1/$REF/tables/books" -H "apikey: $APIKEY")
check "seed 4 books" "[ \"$(count_of "$R")\" = 4 ]"

echo "== 3. Operator lama tetap jalan (regresi) =="
R=$(get "/api/v1/$REF/tables/books?title=eq.Bab%201" -H "apikey: $APIKEY")
check "eq" "[ \"$(count_of "$R")\" = 1 ]"
R=$(get "/api/v1/$REF/tables/books?word_count=ne.1200" -H "apikey: $APIKEY")
check "ne" "[ \"$(count_of "$R")\" = 3 ]"
R=$(get "/api/v1/$REF/tables/books?word_count=gt.1000" -H "apikey: $APIKEY")
check "gt" "[ \"$(count_of "$R")\" = 2 ]"
R=$(get "/api/v1/$REF/tables/books?word_count=lte.800" -H "apikey: $APIKEY")
check "gte/lte" "[ \"$(count_of "$R")\" = 2 ]"
R=$(get "/api/v1/$REF/tables/books?title=like.Bab%25" -H "apikey: $APIKEY")
check "like" "[ \"$(count_of "$R")\" = 2 ]"

echo "== 4. Operator baru: in / is / ilike =="
R=$(get "/api/v1/$REF/tables/books?word_count=in.(800,1200)" -H "apikey: $APIKEY")
check "in.(800,1200) -> 2" "[ \"$(count_of "$R")\" = 2 ]"
R=$(get "/api/v1/$REF/tables/books?word_count=in.500,2000" -H "apikey: $APIKEY")
check "in.500,2000 (tanpa kurung) -> 2" "[ \"$(count_of "$R")\" = 2 ]"
R=$(get "/api/v1/$REF/tables/books?note=is.null" -H "apikey: $APIKEY")
check "is.null -> 2" "[ \"$(count_of "$R")\" = 2 ]"
R=$(get "/api/v1/$REF/tables/books?note=is.not_null" -H "apikey: $APIKEY")
check "is.not_null -> 2" "[ \"$(count_of "$R")\" = 2 ]"
R=$(get "/api/v1/$REF/tables/books?published=is.true" -H "apikey: $APIKEY")
check "is.true -> 3" "[ \"$(count_of "$R")\" = 3 ]"
R=$(get "/api/v1/$REF/tables/books?published=is.false" -H "apikey: $APIKEY")
check "is.false -> 1" "[ \"$(count_of "$R")\" = 1 ]"
R=$(get "/api/v1/$REF/tables/books?title=ilike.bab%25" -H "apikey: $APIKEY")
check "ilike.bab% -> 3 (case-insensitive)" "[ \"$(count_of "$R")\" = 3 ]"
R=$(get_code "/api/v1/$REF/tables/books?rating=is.true" -H "apikey: $APIKEY")
check "is.true di kolom non-boolean -> 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(get_code "/api/v1/$REF/tables/books?word_count=in.(800,abc)" -H "apikey: $APIKEY")
check "in. dengan elemen invalid -> 400" "[ \"$(code_of "$R")\" = 400 ]"

echo "== 5. Operator logika: or / and / not (termasuk nested) =="
R=$(curl -s -G "$BASE/api/v1/$REF/tables/books" -H "apikey: $APIKEY" --data-urlencode 'or=(title.eq.Bab 1,word_count.gt.1500)')
check "or -> Bab 1 + Epilog" "[ \"$(titles_of "$R")\" = \"Bab 1,Epilog,\" ]"
R=$(curl -s -G "$BASE/api/v1/$REF/tables/books" -H "apikey: $APIKEY" --data-urlencode 'and=(word_count.gt.600,word_count.lt.1500)')
check "and -> Bab 1 + Bab 2" "[ \"$(titles_of "$R")\" = \"Bab 1,Bab 2,\" ]"
R=$(curl -s -G "$BASE/api/v1/$REF/tables/books" -H "apikey: $APIKEY" --data-urlencode 'not=(title.eq.Bab 1)')
check "not -> 3 baris" "[ \"$(count_of "$R")\" = 3 ]"
R=$(curl -s -G "$BASE/api/v1/$REF/tables/books" -H "apikey: $APIKEY" --data-urlencode 'or=(and(title.eq.Bab 1,word_count.eq.1200),title.eq.Epilog)')
check "nested or(and(),) -> Bab 1 + Epilog" "[ \"$(titles_of "$R")\" = \"Bab 1,Epilog,\" ]"
R=$(curl -s -G "$BASE/api/v1/$REF/tables/books" -H "apikey: $APIKEY" --data-urlencode 'or=(word_count.in.(500,800),title.eq.Epilog)')
check "in di dalam or -> 3 baris" "[ \"$(count_of "$R")\" = 3 ]"
R=$(curl -s -G "$BASE/api/v1/$REF/tables/books" -H "apikey: $APIKEY" --data-urlencode 'or=(title.eq.Bab 1)')
check "or 1 suku tetap jalan" "[ \"$(count_of "$R")\" = 1 ]"
R=$(curl -s -G "$BASE/api/v1/$REF/tables/books" -H "apikey: $APIKEY" --data-urlencode 'or=(title.eq.Bab 1,kolom_x.eq.1)' -w '\n%{http_code}')
check "or kolom tak dikenal -> 400" "[ \"$(code_of "$R")\" = 400 ]"

echo "== 5b. Prefix not. ala PostgREST (Fase 4 item 3) =="
R=$(get "/api/v1/$REF/tables/books?title=not.eq.Bab%201" -H "apikey: $APIKEY")
check "not.eq -> 3" "[ \"$(count_of "$R")\" = 3 ]"
R=$(get "/api/v1/$REF/tables/books?word_count=not.gt.1000" -H "apikey: $APIKEY")
check "not.gt -> 2 (800, 500)" "[ \"$(count_of "$R")\" = 2 ]"
R=$(get "/api/v1/$REF/tables/books?word_count=not.gte.1200" -H "apikey: $APIKEY")
check "not.gte -> 2 (800, 500)" "[ \"$(count_of "$R")\" = 2 ]"
R=$(get "/api/v1/$REF/tables/books?word_count=not.lt.800" -H "apikey: $APIKEY")
check "not.lt -> 3 (1200, 800, 2000)" "[ \"$(count_of "$R")\" = 3 ]"
R=$(get "/api/v1/$REF/tables/books?word_count=not.lte.800" -H "apikey: $APIKEY")
check "not.lte -> 2 (1200, 2000)" "[ \"$(count_of "$R")\" = 2 ]"
R=$(get "/api/v1/$REF/tables/books?word_count=not.ne.1200" -H "apikey: $APIKEY")
check "not.ne -> 1 (hanya 1200)" "[ \"$(count_of "$R")\" = 1 ]"
R=$(get "/api/v1/$REF/tables/books?word_count=not.in.(500,800)" -H "apikey: $APIKEY")
check "not.in.(500,800) -> 2 (1200, 2000)" "[ \"$(count_of "$R")\" = 2 ]"
R=$(get "/api/v1/$REF/tables/books?note=not.is.null" -H "apikey: $APIKEY")
check "not.is.null -> 2 (ada note)" "[ \"$(count_of "$R")\" = 2 ]"
R=$(get "/api/v1/$REF/tables/books?published=not.is.true" -H "apikey: $APIKEY")
check "not.is.true -> 1" "[ \"$(count_of "$R")\" = 1 ]"
R=$(get "/api/v1/$REF/tables/books?title=not.like.Bab%25" -H "apikey: $APIKEY")
check "not.like.Bab% -> 2 (bab 3, Epilog)" "[ \"$(count_of "$R")\" = 2 ]"
R=$(get "/api/v1/$REF/tables/books?title=not.ilike.bab%25" -H "apikey: $APIKEY")
check "not.ilike.bab% -> 1 (Epilog)" "[ \"$(count_of "$R")\" = 1 ]"
R=$(curl -s -G "$BASE/api/v1/$REF/tables/books" -H "apikey: $APIKEY" --data-urlencode 'or=(title.not.eq.Bab 1,word_count.eq.500)')
check "or(title.not.eq, wc.eq.500) -> Bab 2, Epilog, bab 3" "[ \"$(titles_of "$R")\" = \"Bab 2,Epilog,bab 3,\" ]"
R=$(curl -s -G "$BASE/api/v1/$REF/tables/books" -H "apikey: $APIKEY" --data-urlencode 'word_count=not.gt.1000' --data-urlencode 'not=(title.eq.Bab 2)')
check "not. + not(...) bersama -> 1 (bab 3)" "[ \"$(count_of "$R")\" = 1 ]"
R=$(get_code "/api/v1/$REF/tables/books?title=not.foo.1" -H "apikey: $APIKEY")
check "not.foo (op tak dikenal) -> 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(get_code "/api/v1/$REF/tables/books?title=not." -H "apikey: $APIKEY")
check "not. tanpa op -> 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(get_code "/api/v1/$REF/tables/books?title=not.not.eq.1" -H "apikey: $APIKEY")
check "not.not.eq (negasi ganda) -> 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(get_code "/api/v1/$REF/tables/books?word_count=not.gt.abc" -H "apikey: $APIKEY")
check "not.gt.abc (nilai invalid tetap divalidasi) -> 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(curl -s "$BASE/api/v1/$REF/tables/books?word_count=not.gt.1000" -H "apikey: $APIKEY" -X PATCH -H 'Content-Type: application/json' -d '{"note":"patched-not"}')
check "PATCH word_count=not.gt.1000 -> 2 baris" "[ \"$(echo "$R" | jq -r 'length')\" = 2 ]"
R=$(get "/api/v1/$REF/tables/books?note=eq.patched-not" -H "apikey: $APIKEY")
check "PATCH not. terverifikasi (note=patched-not -> 2)" "[ \"$(count_of "$R")\" = 2 ]"

echo "== 6. Embed relasi =="
R=$(get "/api/v1/$REF/tables/books?embed=authors&order=word_count.asc" -H "apikey: $APIKEY")
check "embed=authors: baris pertama nested Tolkien" "[ \"$(echo "$R" | jq -r '.data[0].authors.name')\" = Tolkien ]"
check "embed=authors: semua baris punya authors.name" "[ \"$(echo "$R" | jq -r '[.data[].authors.name] | length')\" = 4 ]"
R=$(get "/api/v1/$REF/tables/books?select=title&embed=authors&title=eq.Bab%201" -H "apikey: $APIKEY")
EMB=$(echo "$R" | jq -r '.data[0].title + "/" + .data[0].authors.name')
check "embed + select=title" "[ \"$EMB\" = \"Bab 1/Pramoedya\" ]"
R=$(get_code "/api/v1/$REF/tables/books?embed=tidak_ada" -H "apikey: $APIKEY")
check "embed tabel tak dikenal -> 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(get_code "/api/v1/$REF/tables/authors?embed=books" -H "apikey: $APIKEY")
check "embed tanpa FK -> 400" "[ \"$(code_of "$R")\" = 400 ]"

echo "== 7. Upsert =="
FIXED_ID="11111111-2222-3333-4444-555555555555"
R=$(get_code "/api/v1/$REF/tables/books?on_conflict=id" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -X POST -d "{\"id\":\"$FIXED_ID\",\"title\":\"Upsert Baru\",\"word_count\":10}")
check "upsert insert -> 201" "[ \"$(code_of "$R")\" = 201 ]"
R=$(get_code "/api/v1/$REF/tables/books?on_conflict=id" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -X POST -d "{\"id\":\"$FIXED_ID\",\"title\":\"Upsert Diubah\",\"word_count\":11}")
check "upsert update -> 200 + judul berubah" "[ \"$(code_of "$R")\" = 200 ] && [ \"$(body_of "$R" | jq -r .title)\" = \"Upsert Diubah\" ]"
R=$(get "/api/v1/$REF/tables/books" -H "apikey: $APIKEY")
check "upsert tidak menambah baris (tetap 5)" "[ \"$(count_of "$R")\" = 5 ]"
R=$(get_code "/api/v1/$REF/tables/books?on_conflict=title" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -X POST -d '{"title":"X","word_count":1}')
check "upsert kolom non-unique -> 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(get_code "/api/v1/$REF/tables/books?on_conflict=id" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -X POST -d "{\"id\":\"$FIXED_ID\"}")
check "upsert tanpa kolom update -> 400" "[ \"$(code_of "$R")\" = 400 ]"

echo "== 8. PATCH/DELETE dengan operator baru =="
R=$(curl -s "$BASE/api/v1/$REF/tables/books?word_count=in.(500,800)" -H "apikey: $APIKEY" -X PATCH -H 'Content-Type: application/json' -d '{"rating":1.0}')
check "PATCH in.(500,800) -> 2 baris" "[ \"$(echo "$R" | jq -r 'length')\" = 2 ]"
curl -s -o /dev/null -X POST "$BASE/api/v1/$REF/tables" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"scratch","columns":[{"name":"label","type":"text","nullable":false}]}'
for l in tmp_a tmp_b keep_c; do
  curl -s -o /dev/null -X POST "$BASE/api/v1/$REF/tables/scratch" -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d "{\"label\":\"$l\"}"
done
R=$(curl -s "$BASE/api/v1/$REF/tables/scratch?label=ilike.tmp%25" -H "apikey: $APIKEY" -X DELETE)
check "DELETE ilike.tmp% -> deleted 2" "[ \"$(echo "$R" | jq -r .deleted)\" = 2 ]"
R=$(get "/api/v1/$REF/tables/scratch" -H "apikey: $APIKEY")
check "scratch tersisa 1 (keep_c)" "[ \"$(count_of "$R")\" = 1 ]"

echo "== 9. Percobaan injection (harus gagal/aman) =="
R=$(get_code "/api/v1/$REF/tables/books?title=eq.x'%20OR%20'1'%3D'1" -H "apikey: $APIKEY")
check "inj eq quote -> 200 + 0 baris" "[ \"$(code_of "$R")\" = 200 ] && [ \"$(count_of "$(body_of "$R")")\" = 0 ]"
R=$(get "/api/v1/$REF/tables/books?title=ilike.%25'%20OR%201%3D1%20--" -H "apikey: $APIKEY")
check "inj ilike OR 1=1 -> 0 baris" "[ \"$(count_of "$R")\" = 0 ]"
R=$(curl -s -G "$BASE/api/v1/$REF/tables/books" -H "apikey: $APIKEY" --data-urlencode 'or=(title.eq.a); DROP TABLE books;--' -w '\n%{http_code}')
check "inj DROP di or() -> 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(get_code "/api/v1/$REF/tables/books?select=id%3B%20DROP%20TABLE%20books--" -H "apikey: $APIKEY")
check "inj DROP di select -> 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(get_code "/api/v1/$REF/tables/books?embed=authors%3B%20DROP%20TABLE%20books--" -H "apikey: $APIKEY")
check "inj DROP di embed -> 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(get_code "/api/v1/$REF/tables/books?word_count=in.(1%2C2)%3B%20DROP%20TABLE%20books--" -H "apikey: $APIKEY")
check "inj DROP di in -> 400" "[ \"$(code_of "$R")\" = 400 ]"
R=$(get_code "/api/v1/$REF/tables/books?title=eq.O%27Brien" -H "apikey: $APIKEY")
check "nilai kutip legit tetap dicari (0 baris, bukan error)" "[ \"$(code_of "$R")\" = 200 ]"
R=$(get "/api/v1/$REF/tables/books" -H "apikey: $APIKEY")
check "tabel books utuh setelah injeksi (5 baris)" "[ \"$(count_of "$R")\" = 5 ]"

echo "== 10. Realtime (node WS) =="
export REF APIKEY
export CONSOLE_TOKEN="$TOKEN"
export WS_URL="${BASE/#http/ws}/realtime/v1"
if NODE_PATH="$PWD/node_modules" node test-p2-rest-ws.mjs; then
  echo "PASS: realtime WS suite"; PASS=$((PASS+1))
else
  echo "FAIL: realtime WS suite"; FAIL=$((FAIL+1))
fi

echo
echo "REST+WS: PASS=$PASS FAIL=$FAIL"
[ "$FAIL" = 0 ]
