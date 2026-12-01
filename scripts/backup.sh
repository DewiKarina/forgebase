#!/usr/bin/env bash
# Backup ForgeBase: database + storage files. Gratis, tanpa layanan luar.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/backups/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$OUT"
: "${DATABASE_URL:=postgresql://forgebase@localhost:5432/forgebase}"
pg_dump "$DATABASE_URL" > "$OUT/forgebase.sql"
tar -czf "$OUT/storage.tar.gz" -C "$ROOT" data/storage 2>/dev/null || true
echo "Backup written to $OUT"
