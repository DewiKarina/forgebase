#!/usr/bin/env bash
# ForgeBase — Railway start script. Migration is idempotent, retry on boot.
set -euo pipefail

# Use the Node 22 installed by railway-build.sh into /opt/node22 when present
# (Railway's Nixpacks image only ships Node 18, too old for this backend).
if [ -x /opt/node22/bin/node ]; then
  export PATH="/opt/node22/bin:$PATH"
fi
echo "[railway-start] node $(node -v)"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/backend"
# Fail fast: bila migrasi gagal, script ini keluar non-zero (set -e)
# dan Railway menandai deploy GAGAL — deployment lama tetap hidup.
# JANGAN PERNAH menelan kegagalan migrasi lalu lanjut start server
# ("WARNING: migration failed, continuing to start"): server yang jalan
# dengan skema setengah jadi lebih berbahaya daripada deploy yang gagal.
# Retry untuk DB yang belum siap sudah ditangani di dalam migrate.ts
# (hanya error koneksi transien); error SQL deterministik langsung gagal.
node dist/migrate.js
echo "[railway-start] migrations OK"
# No seeding: the first console user signs up in the dashboard
# (or via Google sign-in) — there is no privileged account.
exec node dist/index.js
