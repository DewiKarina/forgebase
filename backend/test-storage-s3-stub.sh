#!/usr/bin/env bash
# S3 driver test against a local S3-compatible stub (Fase 1 item 4).
# Run from backend/:  ./test-storage-s3-stub.sh
# The stub does NOT verify SigV4 — it records the Authorization header so
# the driver test can assert the client signed the request. A live test
# against real AWS S3 / MinIO / R2 still needs real credentials; see
# deploy/README.md "Persistent storage" for the manual steps.
set -u
cd "$(dirname "$0")"
rm -f /tmp/forgebase-s3-stub-seen.json
node test-s3-stub.mjs > /tmp/forgebase-s3-stub.log 2>&1 &
STUB_PID=$!
trap 'kill $STUB_PID 2>/dev/null' EXIT
for _ in $(seq 1 20); do
  if curl -s http://127.0.0.1:9199/test-bucket/ -o /dev/null; then break; fi
  sleep 0.25
done
STORAGE_DRIVER=s3 \
S3_ENDPOINT=http://127.0.0.1:9199 \
S3_BUCKET=test-bucket \
S3_ACCESS_KEY=testkey \
S3_SECRET_KEY=testsecret123 \
S3_REGION=us-east-1 \
FORGE_JWT_SECRET=test-secret-that-is-long-enough-0123456789abcdef \
DATABASE_URL=postgres://forgebase:forgebase123@localhost:5432/forgebase \
./node_modules/.bin/tsx test-s3-driver.ts
