#!/usr/bin/env bash
# ForgeBase — Railway start script. Migration is idempotent, retry on boot.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/backend"
node dist/migrate.js || echo "[railway-start] WARNING: migration failed, continuing to start."
if [ -n "${ADMIN_EMAIL:-}" ] && [ -n "${ADMIN_PASSWORD:-}" ]; then
  ADMIN_EMAIL="$ADMIN_EMAIL" ADMIN_PASSWORD="$ADMIN_PASSWORD" npm run seed || true
fi
exec node dist/index.js
