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
node dist/migrate.js || echo "[railway-start] WARNING: migration failed, continuing to start."
if [ -n "${ADMIN_EMAIL:-}" ] && [ -n "${ADMIN_PASSWORD:-}" ]; then
  ADMIN_EMAIL="$ADMIN_EMAIL" ADMIN_PASSWORD="$ADMIN_PASSWORD" npm run seed || true
fi
exec node dist/index.js

