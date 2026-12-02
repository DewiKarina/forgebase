#!/usr/bin/env bash
# ForgeBase Fase 3 item 17 — realtime multi-instance + reconnect/history.
#
# Menyiapkan DB + migrasi + build SDK, lalu menjalankan
# test-p3-realtime.mjs yang me-spawn DUA instance backend (port 3117
# dan 3118, DB yang sama) dan menguji: broadcast lintas instance,
# Postgres Changes lintas instance, instance mati, SDK reconnect +
# replay history tanpa duplikat, presence lintas instance, endpoint
# `replay`, dan regresi realtime Fase 2.
#
# Usage: ./test-p3-realtime.sh   (dari backend/, atau dari mana saja)
#
# Env overrides: PORT_A (default 3117), PORT_B (default 3118),
# DATABASE_URL, FORGE_JWT_SECRET. DB default forgebase_p3_17 (DIBUAT
# ULANG tiap jalan — jangan arahkan ke DB berisi data penting).
# Keluar 0 bila semua cek lolos, 1 bila ada yang gagal.
set -u
BACKEND="$(cd "$(dirname "$0")" && pwd)"
PORT_A="${PORT_A:-3117}"
PORT_B="${PORT_B:-3118}"
export DATABASE_URL="${DATABASE_URL:-postgres://forgebase:forgebase123@localhost:5432/forgebase_p3_17}"
export FORGE_JWT_SECRET="${FORGE_JWT_SECRET:-p3-17-test-secret-0123456789abcdef}"
export PORT_A PORT_B
SDK_DIST="/tmp/forgebase-p3-17-sdk"
export SDK_DIST
LOG_DIR="/tmp/forgebase-p3-17"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/test-p3-realtime.log"
: > "$LOG"

say() { echo "### $*" | tee -a "$LOG"; }

say "0. DB forgebase_p3_17 dibuat ulang + migrasi"
# User forgebase tidak bisa CREATE DATABASE (pola skrip Fase 2:
# buat DB sebagai postgres, OWNER forgebase).
sudo -u postgres psql -c "DROP DATABASE IF EXISTS forgebase_p3_17" >> "$LOG" 2>&1 || { echo "drop DB gagal; lihat $LOG"; exit 1; }
sudo -u postgres psql -c "CREATE DATABASE forgebase_p3_17 OWNER forgebase" >> "$LOG" 2>&1 || { echo "create DB gagal; lihat $LOG"; exit 1; }
cd "$BACKEND"
npx tsx src/migrate.ts >> "$LOG" 2>&1 || { echo "migrasi gagal; lihat $LOG"; exit 1; }
grep -q "023_realtime_history" "$LOG" && echo "PASS: migrasi 023_realtime_history teraplikasi" || echo "NOTE: 023 tidak tampil di log migrasi (mungkin sudah tercatat sebelumnya)"
psql "$DATABASE_URL" -tA -c "SELECT count(*) FROM forge.schema_migrations WHERE name='023_realtime_history.sql'" | grep -q "^1$" \
  && echo "PASS: 023 tercatat di forge.schema_migrations" \
  || { echo "FAIL: 023 tidak tercatat di forge.schema_migrations"; exit 1; }

say "1. tsc --noEmit backend + SDK JS (TS 5.7.2, versi yang dipin di package.json)"
npx tsc --noEmit -p tsconfig.json >> "$LOG" 2>&1 || { echo "FAIL: tsc backend; lihat $LOG"; tail -20 "$LOG"; exit 1; }
echo "PASS: tsc backend"
(cd "$BACKEND/../clients/forgebase-js" && npx -y -p typescript@5.7.2 tsc --noEmit -p tsconfig.json) >> "$LOG" 2>&1 \
  || { echo "FAIL: tsc SDK JS; lihat $LOG"; tail -20 "$LOG"; exit 1; }
echo "PASS: tsc SDK JS"

say "2. Build SDK JS ke $SDK_DIST (tidak menyentuh clients/forgebase-js/dist)"
rm -rf "$SDK_DIST"
(cd "$BACKEND/../clients/forgebase-js" && npx -y -p typescript@5.7.2 tsc -p tsconfig.json --outDir "$SDK_DIST") >> "$LOG" 2>&1 \
  || { echo "FAIL: build SDK; lihat $LOG"; tail -20 "$LOG"; exit 1; }
[ -f "$SDK_DIST/index.js" ] || { echo "FAIL: $SDK_DIST/index.js tidak ada"; exit 1; }
echo "PASS: SDK ter-build di $SDK_DIST"

say "3. Tes 2 instance (A :$PORT_A, B :$PORT_B)"
node test-p3-realtime.mjs 2>&1 | tee -a "$LOG"
STATUS=${PIPESTATUS[0]}
echo
if [ "$STATUS" = 0 ]; then echo "P3-REALTIME: SEMUA LOLOS"; else echo "P3-REALTIME: GAGAL (lihat $LOG)"; fi
exit "$STATUS"
