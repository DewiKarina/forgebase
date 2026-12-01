#!/usr/bin/env bash
# ForgeBase — Render start script.
# 1. Apply the migration (idempotent). 2. Serve. The first console user
# signs up in the dashboard (or via Google sign-in) — there is no
# privileged account and no seeding step.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

cd "$ROOT/backend"
node dist/migrate.js

exec node dist/index.js
