#!/usr/bin/env bash
# E2E test Fase 1 item 2 — RLS default DENY + placeholder $auth.*
# Prasyarat: Postgres throwaway jalan di 127.0.0.1:5433 (db forgebase),
# migrasi 001-014 SUDAH diterapkan, 015 BELUM. Server jalan di :3101
# (lihat cara start di bawah skrip ini). TIDAK mengubah repo selain
# data runtime di DB tes.
# Usage: ./test-policies-015.sh
set -u
BASE=http://127.0.0.1:3115
export PGPASSWORD=forgebase123
PSQL="psql -h 127.0.0.1 -p 5433 -U forgebase -d forgebase -v ON_ERROR_STOP=1 -q -t -A"
PASS=0; FAIL=0
check() { # check <label> <expected-http> <actual-http> [extra]
  if [ "$2" = "$3" ]; then PASS=$((PASS+1)); echo "PASS: $1 (HTTP $3) ${4:-}";
  else FAIL=$((FAIL+1)); echo "FAIL: $1 — expected HTTP $2, got HTTP $3 ${4:-}"; fi
}
check_eq() { # check_eq <label> <expected> <actual>
  if [ "$2" = "$3" ]; then PASS=$((PASS+1)); echo "PASS: $1 (= $3)";
  else FAIL=$((FAIL+1)); echo "FAIL: $1 — expected [$2], got [$3]"; fi
}
code() { curl -s -o /tmp/fbtest/out.json -w "%{http_code}" "$@"; }
jget() { jq -r "$1" /tmp/fbtest/out.json; }

echo "### 0. Health"
curl -s $BASE/health | head -c 200; echo

echo "### 1. Console signup + project"
EMAIL="e2e-015-$(date +%s)@forgebase.local"
code -X POST $BASE/auth/signup -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"E2ePass12345\"}" >/dev/null
CTOKEN=$(jget .token)
check "console signup 201" 201 "$(code -X POST $BASE/auth/signup -H 'Content-Type: application/json' -d "{\"email\":\"e2e-015b-$(date +%s)@forgebase.local\",\"password\":\"E2ePass12345\"}")"
CTOKEN=$(curl -s -X POST $BASE/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"E2ePass12345\"}" | jq -r .token)
code -X POST $BASE/projects -H "Authorization: Bearer $CTOKEN" -H 'Content-Type: application/json' -d '{"name":"RLS Test"}' >/dev/null
REF=$(jget .ref); APIKEY=$(jget .apiKey); ANONKEY=$(jget .anonKey)
echo "ref=$REF"

echo "### 2. Tabel LEGACY (dibuat SEBELUM 015) — anon masih bisa baca (pre-015: open)"
code -X POST $BASE/api/v1/$REF/tables -H "Authorization: Bearer $CTOKEN" -H 'Content-Type: application/json' -d '{"name":"legacy","columns":[{"name":"title","type":"text","nullable":false}]}' >/dev/null
check "create legacy table 201" 201 "$(code -X POST $BASE/api/v1/$REF/tables -H "Authorization: Bearer $CTOKEN" -H 'Content-Type: application/json' -d '{"name":"legacy2","columns":[{"name":"title","type":"text","nullable":false}]}')"
# legacy2 dipakai untuk cek: hapus lagi supaya hanya 'legacy' yang di-seed
curl -s -X DELETE $BASE/api/v1/$REF/tables/legacy2/schema -H "Authorization: Bearer $CTOKEN" -o /dev/null -w "" >/dev/null
code -X POST $BASE/api/v1/$REF/tables/legacy -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d '{"title":"row lama"}' >/dev/null
HTTP=$(code "$BASE/api/v1/$REF/tables/legacy" -H "apikey: $ANONKEY")
check "anon GET legacy SEBELUM 015 = 403 (default deny berlaku langsung di kode baru)" 403 "$HTTP"
echo "### 3. Terapkan migrasi 015"
psql -h 127.0.0.1 -p 5433 -U forgebase -d forgebase -v ON_ERROR_STOP=1 -q -f migrations/015_policies_deny.sql
SEED=$($PSQL -c "SELECT count(*) FROM forge.table_policies WHERE project_ref='$REF' AND table_name='legacy'")
check_eq "policy hasil seed untuk tabel legacy" 8 "$SEED"
HTTP=$(code "$BASE/api/v1/$REF/tables/legacy" -H "apikey: $ANONKEY")
check "anon GET legacy SETELAH 015 = 200 (grandfathered)" 200 "$HTTP"

echo "### 4. Tabel BARU 'notes' (dibuat SETELAH 015) — default DENY"
code -X POST $BASE/api/v1/$REF/tables -H "Authorization: Bearer $CTOKEN" -H 'Content-Type: application/json' -d '{"name":"notes","columns":[{"name":"owner_id","type":"text","nullable":false},{"name":"title","type":"text","nullable":false}]}' >/dev/null
HTTP=$(code "$BASE/api/v1/$REF/tables/notes" -H "apikey: $ANONKEY")
check "anon GET notes tanpa policy = 403" 403 "$HTTP"
HTTP=$(code -X POST $BASE/api/v1/$REF/tables/notes -H "apikey: $ANONKEY" -H 'Content-Type: application/json' -d '{"owner_id":"x","title":"t"}')
check "anon POST notes tanpa policy = 403" 403 "$HTTP"
HTTP=$(code "$BASE/api/v1/$REF/tables/notes" -H "apikey: $APIKEY")
check "service GET notes = 200 (bypass)" 200 "$HTTP"

echo "### 5. End-user A dan B + baris milik masing-masing (via service key)"
code -X POST $BASE/auth/$REF/signup -H 'Content-Type: application/json' -d '{"email":"a@tes.local","password":"Password123"}' >/dev/null
ATOKEN=$(jget .token); AID=$(jget .user.id)
code -X POST $BASE/auth/$REF/signup -H 'Content-Type: application/json' -d '{"email":"b@tes.local","password":"Password123"}' >/dev/null
BTOKEN=$(jget .token); BID=$(jget .user.id)
echo "A=$AID B=$BID"
code -X POST $BASE/api/v1/$REF/tables/notes -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d "{\"owner_id\":\"$AID\",\"title\":\"catatan A\"}" >/dev/null
AROW=$(jget .id)
code -X POST $BASE/api/v1/$REF/tables/notes -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d "{\"owner_id\":\"$BID\",\"title\":\"catatan B\"}" >/dev/null
BROW=$(jget .id)
# judul injeksi: baris dengan owner A tapi title berisi payload SQL
code -X POST $BASE/api/v1/$REF/tables/notes -H "apikey: $APIKEY" -H 'Content-Type: application/json' -d "{\"owner_id\":\"$AID\",\"title\":\"' OR '1'='1\"}" >/dev/null
HTTP=$(code "$BASE/api/v1/$REF/tables/notes" -H "Authorization: Bearer $ATOKEN")
check "authenticated GET notes tanpa policy = 403" 403 "$HTTP"

echo "### 6. Policy authenticated + filter owner_id=\$auth.uid (semua operasi)"
for OP in select insert update delete; do
  code -X POST $BASE/api/v1/$REF/tables/notes/policies -H "Authorization: Bearer $CTOKEN" -H 'Content-Type: application/json' -d "{\"role\":\"authenticated\",\"operation\":\"$OP\",\"allowed\":true,\"filter_column\":\"owner_id\",\"filter_value\":\"\$auth.uid\"}" >/dev/null
done
code -X POST $BASE/api/v1/$REF/tables/notes/policies -H "Authorization: Bearer $CTOKEN" -H 'Content-Type: application/json' -d '{"role":"anon","operation":"select","allowed":false}' >/dev/null
HTTP=$(code "$BASE/api/v1/$REF/tables/notes" -H "Authorization: Bearer $ATOKEN")
check "A GET notes = 200" 200 "$HTTP"
N_A=$(jget '.data | length')
TITLES_A=$(jget '[.data[].title] | sort | join(",")')
check_eq "A hanya melihat 2 baris miliknya" 2 "$N_A"
check_eq "judul baris A (payload injeksi tidak membocorkan baris B)" "' OR '1'='1,catatan A" "$TITLES_A"
HTTP=$(code "$BASE/api/v1/$REF/tables/notes" -H "Authorization: Bearer $BTOKEN")
check "B GET notes = 200" 200 "$HTTP"
check_eq "B hanya melihat 1 baris miliknya" 1 "$(jget '.data | length')"
HTTP=$(code "$BASE/api/v1/$REF/tables/notes" -H "apikey: $ANONKEY")
check "anon GET notes (deny policy) = 403" 403 "$HTTP"
HTTP=$(code "$BASE/api/v1/$REF/tables/notes" -H "apikey: $APIKEY")
check "service GET notes = 200, lihat semua" 200 "$HTTP"
check_eq "service melihat 3 baris" 3 "$(jget '.data | length')"

echo "### 7. Insert dengan \$auth.uid: milik sendiri lolos, milik orang lain 403"
HTTP=$(code -X POST $BASE/api/v1/$REF/tables/notes -H "Authorization: Bearer $ATOKEN" -H 'Content-Type: application/json' -d "{\"owner_id\":\"$AID\",\"title\":\"baru A\"}")
check "A insert owner_id=A = 201" 201 "$HTTP"
HTTP=$(code -X POST $BASE/api/v1/$REF/tables/notes -H "Authorization: Bearer $ATOKEN" -H 'Content-Type: application/json' -d "{\"owner_id\":\"$BID\",\"title\":\"palsu\"}")
check "A insert owner_id=B = 403" 403 "$HTTP"

echo "### 8. Update/delete: hanya baris sendiri"
HTTP=$(code -X PATCH "$BASE/api/v1/$REF/tables/notes?id=eq.$AROW" -H "Authorization: Bearer $ATOKEN" -H 'Content-Type: application/json' -d '{"title":"A diubah"}')
check "A PATCH baris sendiri = 200" 200 "$HTTP"
HTTP=$(code -X PATCH "$BASE/api/v1/$REF/tables/notes?id=eq.$BROW" -H "Authorization: Bearer $ATOKEN" -H 'Content-Type: application/json' -d '{"title":"dicuri"}')
check "A PATCH baris B = 403" 403 "$HTTP"
HTTP=$(code -X DELETE "$BASE/api/v1/$REF/tables/notes?id=eq.$BROW" -H "Authorization: Bearer $ATOKEN")
check "A DELETE baris B = 403" 403 "$HTTP"
HTTP=$(code -X DELETE "$BASE/api/v1/$REF/tables/notes?id=eq.$AROW" -H "Authorization: Bearer $ATOKEN")
check "A DELETE baris sendiri = 200" 200 "$HTTP"

echo "### 9. Validasi placeholder: \$auth.foo ditolak 400"
HTTP=$(code -X POST $BASE/api/v1/$REF/tables/notes/policies -H "Authorization: Bearer $CTOKEN" -H 'Content-Type: application/json' -d '{"role":"authenticated","operation":"select","allowed":true,"filter_column":"owner_id","filter_value":"$auth.foo"}')
check "policy filter_value \$auth.foo = 400" 400 "$HTTP"

echo "### 10. Migrasi 015 idempotent (jalankan ulang)"
psql -h 127.0.0.1 -p 5433 -U forgebase -d forgebase -v ON_ERROR_STOP=1 -q -f migrations/015_policies_deny.sql
SEED2=$($PSQL -c "SELECT count(*) FROM forge.table_policies WHERE project_ref='$REF' AND table_name='legacy'")
check_eq "seed legacy tetap 8 setelah re-run 015" 8 "$SEED2"
N_UID=$($PSQL -c "SELECT count(*) FROM forge.table_policies WHERE project_ref='$REF' AND table_name='notes' AND filter_value='\$auth.uid'")
check_eq "policy \$auth.uid notes tetap 4 (tidak tertimpa seed)" 4 "$N_UID"

echo
echo "HASIL: PASS=$PASS FAIL=$FAIL"
[ "$FAIL" = 0 ]
