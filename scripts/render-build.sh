#!/usr/bin/env bash
# ForgeBase — Render build script (free tier). No paid service involved.
# Builds the backend, runs the migration (DATABASE_URL is available at
# build time on Render), then builds the dashboard the backend serves.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

cd "$ROOT/backend"
npm ci --include=dev
npm run build

cd "$ROOT/dashboard"
npm ci --include=dev
npm run build

# Migration at build time is best-effort: the start script retries it
# before serving, so a build-time DB hiccup must not block the deploy.
cd "$ROOT/backend"
node dist/migrate.js || echo "[render-build] WARNING: migration failed at build time; start script will retry."
