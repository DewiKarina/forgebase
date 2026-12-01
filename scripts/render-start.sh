#!/usr/bin/env bash
# ForgeBase — Render start script.
# 1. Apply the migration (idempotent). 2. Seed the first admin ONLY when
# ADMIN_EMAIL + ADMIN_PASSWORD are set in the Render dashboard. 3. Serve.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

cd "$ROOT/backend"
node dist/migrate.js

if [ -n "${ADMIN_EMAIL:-}" ] && [ -n "${ADMIN_PASSWORD:-}" ]; then
  ADMIN_EMAIL="$ADMIN_EMAIL" ADMIN_PASSWORD="$ADMIN_PASSWORD" node dist/seed.js \
    || echo "[render-start] WARNING: seed failed (admin may already exist)."
else
  echo "[render-start] ADMIN_EMAIL/ADMIN_PASSWORD not set — skipping seed. Create the first admin via the dashboard signup."
fi

exec node dist/index.js
