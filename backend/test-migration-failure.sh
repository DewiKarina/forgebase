#!/usr/bin/env bash
# ForgeBase — Item 6 (Tim ForgeBase Base Server): keamanan migrasi saat startup.
#
# Membuktikan, di DB throwaway lokal:
#   0. Happy path: migrasi bersih teraplikasi, jalan kedua semua di-skip.
#   1. Migrasi SQL rusak -> migrate.js keluar NON-ZERO, log menyebut nama
#      file + error database dengan jelas, file TIDAK tercatat.
#   2. Migrasi yang sudah teraplikasi lalu diedit -> checksum mismatch,
#      keluar NON-ZERO (regresi guard lama).
#   3. DB belum siap (port mati) -> retry singkat yang tercatat di log,
#      lalu keluar NON-ZERO (bukan menggantung / lanjut diam-diam).
#   4. railway-start.sh fail-fast end-to-end: migrasi gagal -> script
#      keluar NON-ZERO DAN server (dist/index.js) TIDAK PERNAH dijalankan.
#
# Usage: dari backend/ (butuh Postgres lokal + role fbtest_bs, dibuat
#   sekali dengan: su postgres -c "CREATE ROLE fbtest_bs LOGIN PASSWORD
#   'fbtest-bs-local-only'" ; DB throwaway dibuat ulang tiap jalan).
#   ./test-migration-failure.sh
# Keluar 0 bila semua cek lolos, 1 bila ada yang gagal.
# TIDAK memakai port server sama sekali (migrate.js + stub index.js saja),
# jadi aman berdampingan dengan server Tim ForgeBase Port di :3000.
set -u

ROOT="$(cd "$(dirname "$0")" && pwd)"
DB_URL="postgres://fbtest_bs:fbtest-bs-local-only@127.0.0.1:5432/forgebase_bs_migration"
DEAD_URL="postgres://fbtest_bs:fbtest-bs-local-only@127.0.0.1:59999/forgebase_bs_migration"
PASS=0; FAIL=0
TMP=""
check() { # check "<nama>" "<kondisi shell>"
  if eval "$2"; then echo "PASS: $1"; PASS=$((PASS+1)); else echo "FAIL: $1"; FAIL=$((FAIL+1)); fi
}
check_grep() { # check_grep "<nama>" "<file log>" "<pola>"
  if grep -q "$3" "$2"; then echo "PASS: $1"; PASS=$((PASS+1));
  else echo "FAIL: $1 (pola '$3' tidak ada di $2)"; FAIL=$((FAIL+1)); fi
}
sql() { su postgres -c "psql -d forgebase_bs_migration -tAc \"$1\"" 2>/dev/null; }

cleanup() {
  [ -n "$TMP" ] && rm -rf "$TMP"
  su postgres -c "psql -tAc \"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='forgebase_bs_migration' AND pid <> pg_backend_pid()\"" >/dev/null 2>&1
  su postgres -c "dropdb --if-exists forgebase_bs_migration" >/dev/null 2>&1
}
trap cleanup EXIT

reset_db() {
  su postgres -c "psql -tAc \"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='forgebase_bs_migration' AND pid <> pg_backend_pid()\"" >/dev/null 2>&1
  su postgres -c "dropdb --if-exists forgebase_bs_migration" >/dev/null 2>&1
  su postgres -c "createdb -O fbtest_bs forgebase_bs_migration" >/dev/null 2>&1
}

echo "== setup: build backend =="
cd "$ROOT" && npm run build >/tmp/fb-mig-build.log 2>&1
check "tsc build OK" "[ $? -eq 0 ]"

TMP="$(mktemp -d /tmp/fb-mig-test.XXXXXX)"
mkdir -p "$TMP/backend"
cp -r "$ROOT/dist" "$ROOT/migrations" "$ROOT/package.json" "$TMP/backend/"
ln -s "$ROOT/node_modules" "$TMP/backend/node_modules"
MIGRATE="$TMP/backend/dist/migrate.js"
run_migrate() { node "$MIGRATE" "$@"; }
export ALLOW_INSECURE_DEFAULTS=true
export DATABASE_URL="$DB_URL"

echo "== 0. Happy path (DB segar) =="
reset_db
run_migrate >"$TMP/case0a.log" 2>&1; RC0A=$?
check "migrasi bersih exit 0 (rc=$RC0A)" "[ $RC0A -eq 0 ]"
APPLIED=$(grep -c "migration .* applied$" "$TMP/case0a.log" || true)
check "semua migrasi teraplikasi ($APPLIED file)" "[ \"$APPLIED\" -ge 20 ]"
run_migrate >"$TMP/case0b.log" 2>&1; RC0B=$?
check "jalan kedua exit 0 (rc=$RC0B)" "[ $RC0B -eq 0 ]"
SKIPPED=$(grep -c "already applied, skipping" "$TMP/case0b.log" || true)
check "jalan kedua semua di-skip ($SKIPPED file)" "[ \"$SKIPPED\" -ge 20 ]"

echo "== 1. Migrasi SQL rusak =="
printf 'CREATE TABLE IF NOT EXISTS forge.bs_test_broken (id int);\nTHIS IS NOT VALID SQL;\n' \
  > "$TMP/backend/migrations/028_test_broken.sql"
run_migrate >"$TMP/case1.log" 2>&1; RC1=$?
check "migrasi rusak exit NON-ZERO (rc=$RC1)" "[ $RC1 -ne 0 ]"
check_grep "log menyebut nama file migrasi" "$TMP/case1.log" "028_test_broken.sql"
check_grep "log menyebut FAILED" "$TMP/case1.log" "FAILED"
check_grep "log menyebut error database" "$TMP/case1.log" "syntax error"
check_grep "log menyebut menolak start" "$TMP/case1.log" "Refusing to start"
check_grep "log FATAL terlihat" "$TMP/case1.log" "FATAL: migration failed"
RECORDED=$(sql "SELECT count(*) FROM forge.schema_migrations WHERE name='028_test_broken.sql';")
check "file rusak TIDAK tercatat sebagai applied" "[ \"$RECORDED\" = \"0\" ]"
BS_COUNT=$(sql "SELECT count(*) FROM pg_tables WHERE schemaname='forge' AND tablename='bs_test_broken';")
# Postgres menjalankan seluruh string multi-statement dalam satu transaksi
# implisit (simple query protocol): statement sebelum error ikut di-rollback,
# jadi TIDAK ada tabel setengah jadi. (Pengecualian: file yang mengandung
# BEGIN/COMMIT sendiri seperti 004/010 — karena itu pesan error tetap
# memakai kata "may be left partially migrated".)
check "statement sebelum error ikut di-rollback (tidak ada tabel setengah jadi)" "[ \"$BS_COUNT\" = \"0\" ]"
rm "$TMP/backend/migrations/028_test_broken.sql"

echo "== 2. Checksum mismatch (regresi guard lama) =="
echo "-- edited after apply" >> "$TMP/backend/migrations/027_audit_trail_rpc_action.sql"
run_migrate >"$TMP/case2.log" 2>&1; RC2=$?
check "checksum mismatch exit NON-ZERO (rc=$RC2)" "[ $RC2 -ne 0 ]"
check_grep "log menyebut checksum mismatch" "$TMP/case2.log" "checksum mismatch"
check_grep "log menyebut nama file" "$TMP/case2.log" "027_audit_trail_rpc_action.sql"

echo "== 3. DB belum siap (port mati) =="
START=$(date +%s)
FORGEBASE_MIGRATION_CONNECT_RETRIES=3 FORGEBASE_MIGRATION_CONNECT_RETRY_DELAY_MS=500 \
  DATABASE_URL="$DEAD_URL" run_migrate >"$TMP/case3.log" 2>&1; RC3=$?
ELAPSED=$(( $(date +%s) - START ))
check "DB mati exit NON-ZERO (rc=$RC3)" "[ $RC3 -ne 0 ]"
check_grep "log mencatat retry (attempt 1/3)" "$TMP/case3.log" "attempt 1/3"
check_grep "log mencatat retry (attempt 2/3)" "$TMP/case3.log" "attempt 2/3"
check_grep "log menyebut jumlah percobaan" "$TMP/case3.log" "after 3 attempt"
check_grep "log menyebut menolak start" "$TMP/case3.log" "Refusing to start"
check "selesai cepat, tidak menggantung (${ELAPSED} dtk)" "[ \"$ELAPSED\" -le 15 ]"

echo "== 4. railway-start.sh fail-fast end-to-end =="
rm -rf "$TMP/railway" && mkdir -p "$TMP/railway/scripts" "$TMP/railway/backend"
cp -r "$TMP/backend/dist" "$TMP/backend/migrations" "$TMP/railway/backend/"
ln -s "$ROOT/node_modules" "$TMP/railway/backend/node_modules"
cp "$ROOT/../scripts/railway-start.sh" "$TMP/railway/scripts/"
printf 'CREATE TABLE IF NOT EXISTS forge.bs_test_broken2 (id int);\nTHIS IS NOT VALID SQL;\n' \
  > "$TMP/railway/backend/migrations/028_test_broken.sql"
# Stub server: kalau sampai dijalankan, ia menandai file marker.
cat > "$TMP/railway/backend/dist/index.js" <<'EOF'
require("fs").writeFileSync(process.env.START_MARKER, "server started");
EOF
reset_db
START_MARKER="$TMP/server-started.marker" DATABASE_URL="$DB_URL" \
  ALLOW_INSECURE_DEFAULTS=true \
  bash "$TMP/railway/scripts/railway-start.sh" >"$TMP/case4.log" 2>&1; RC4=$?
check "railway-start.sh exit NON-ZERO saat migrasi gagal (rc=$RC4)" "[ $RC4 -ne 0 ]"
check "server TIDAK PERNAH dijalankan (tidak ada marker)" "[ ! -f \"$TMP/server-started.marker\" ]"
# Cek negatif secara eksplisit: pesan lama "continuing to start" harus hilang,
# dan "migrations OK" (yang dicetak SETELAH migrate sukses) juga tidak boleh ada.
if grep -q "continuing to start" "$TMP/case4.log"; then
  echo "FAIL: log masih mengandung 'continuing to start'"; FAIL=$((FAIL+1))
else
  echo "PASS: log tidak mengandung 'continuing to start'"; PASS=$((PASS+1))
fi
if grep -q "migrations OK" "$TMP/case4.log"; then
  echo "FAIL: log mengandung 'migrations OK' padahal migrasi gagal"; FAIL=$((FAIL+1))
else
  echo "PASS: log tidak mengandung 'migrations OK' palsu"; PASS=$((PASS+1))
fi

echo
echo "== RINGKASAN: PASS=$PASS FAIL=$FAIL =="
[ "$FAIL" -eq 0 ]
