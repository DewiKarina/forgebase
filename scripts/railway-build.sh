#!/usr/bin/env bash
# ForgeBase — Railway build script. No paid service involved.
# Railway runs this from the repo root. Build backend, then dashboard.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/backend"
npm ci --include=dev
npm run build
cd "$ROOT/dashboard"
npm ci --include=dev
npm run build
echo "[railway-build] OK"
