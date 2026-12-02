# Deploying ForgeBase on a VPS

This guide covers a production install on a public server
(Ubuntu, Node.js 20+, PostgreSQL 16). The repository also ships
one-click options: `railway.json` for Railway and `render.yaml` for
Render (see the root `README.md`).

## Prerequisites

- A server with a public IP address.
- A domain or subdomain pointing at that server, for example
  `forge.example.com`.

## DNS

In your domain registrar's DNS panel, create an `A` record for your
subdomain pointing at the server's public IP, then wait for
propagation and verify it resolves to that IP.

## Install on the server

```bash
git clone <repo-url>/forgebase.git
cd forgebase
sudo apt-get install -y postgresql postgresql-contrib caddy
sudo -u postgres psql -c "CREATE USER forgebase WITH PASSWORD 'change-this';"
sudo -u postgres psql -c "CREATE DATABASE forgebase OWNER forgebase;"
psql "postgresql://forgebase:change-this@localhost:5432/forgebase" \
  -f backend/migrations/001_init.sql
cd backend
cp .env.example .env   # set a long random FORGE_JWT_SECRET
npm install && npm run build
# Run as a service — see deploy/forgebase.service
sudo systemctl enable --now forgebase
cd ../dashboard && npm install && npm run build
```

## Reverse proxy and HTTPS (Caddy, free, automatic TLS)

Use `deploy/Caddyfile` in this repository:

```bash
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

Edit the domain in `deploy/Caddyfile` to match your subdomain first.
Caddy issues a Let's Encrypt certificate automatically once DNS points
at the server. Alternative without Caddy: `deploy/nginx.conf` (TLS
certificates must be provisioned separately, for example with certbot).

## Custom domain (6.2)

ForgeBase is a self-hosted single-server product, so the custom domain
is the instance's domain, not a per-project setting:

1. In your registrar's DNS panel, create an `A` record (and `AAAA` for
   IPv6) for your subdomain pointing at the server's public IP, and
   wait for propagation.
2. Set `DOMAIN=forge.example.com` in `backend/.env` (no scheme). The
   backend reports it in `GET /health` (`domain` field) and
   `GET /api/v1/instance`, and uses it to build public URLs (auth
   email links) when `PUBLIC_URL` / `FRONTEND_URL` are unset.
3. Use the same domain in the reverse proxy: `deploy/Caddyfile` reads
   it from the `DOMAIN` environment variable (set it on the Caddy
   service with `sudo systemctl edit caddy`), and `deploy/nginx.conf`
   has the domain as `server_name` — replace the placeholder there.
4. Caddy issues the TLS certificate automatically once DNS points at
   the server; with nginx, run certbot (see the comments in
   `deploy/nginx.conf`).

What is NOT proven by this repository: real DNS propagation and a real
public TLS certificate can only be verified on a live server with a
real domain — the E2E suite only proves locally that a
`DOMAIN`-configured instance answers on that host name and reflects
the domain in its responses.

## SSL enforcement (6.4)

Set `FORCE_HTTPS=true` in `backend/.env` to make the backend itself
redirect plain-HTTP requests to HTTPS (301, same host and path) and
send a `Strict-Transport-Security: max-age=31536000; includeSubDomains`
header on every response. It honours `X-Forwarded-Proto`, so behind
Caddy/nginx TLS termination (where the proxy sets
`X-Forwarded-Proto: https`) it does not redirect again. Default is
off — a bare backend on localhost must not redirect. The matching
proxy-side config (HSTS header in Caddy, 80 → 443 redirect + HSTS in
nginx) is in `deploy/Caddyfile` and `deploy/nginx.conf`; enable both
sides together.

## Persistent storage

ForgeBase stores file bytes with one of two drivers, selected by
`STORAGE_DRIVER` (`disk` or `s3`; when unset, `s3` is implied as soon
as `S3_BUCKET` is set). File metadata (`forge.files`) always lives in
Postgres, so listing/filtering works identically on both drivers.

### Disk driver (default)

Files live under `STORAGE_DIR` (default `data/storage/` under the
repo). That disk is **ephemeral on free hosted tiers**: Railway
redeploys and Render free web services wipe it, so uploaded files are
lost on redeploy. For permanent file storage, mount persistent disk
at the storage path and set `STORAGE_DIR` to that mount:

- **Railway** — in the service settings, add a Volume, mount it (for
  example at `/data/storage`), and set `STORAGE_DIR=/data/storage`
  **plus `STORAGE_PERSISTENT=true`**. Volumes are a paid feature on
  some plans; check the current Railway pricing before promising
  persistence. This is not verified on a live Railway volume by the
  project. (Volumes cannot be declared in `railway.json` — they are
  created in the Railway dashboard / CLI.)
- **Render** — attach a persistent disk to the web service (see the
  commented example in `render.yaml`: `mountPath: /data/storage`,
  `sizeGB: 1`) and set `STORAGE_DIR=/data/storage` plus
  `STORAGE_PERSISTENT=true`. Free services cannot attach disks.
- **VPS** — the disk is yours; `STORAGE_DIR` persists across restarts
  and is included in `scripts/backup.sh` (`pg_dump` + archive of
  `data/storage/`). Set `STORAGE_PERSISTENT=true` as well when
  `NODE_ENV=production`.

**Startup guard:** with `NODE_ENV=production` and the disk driver,
the server refuses to start unless the volume is declared persistent
(`STORAGE_PERSISTENT=true`), the S3 driver is used instead, or the
operator explicitly opts out with `ALLOW_EPHEMERAL_STORAGE=true`
(throwaway deploys only — files WILL be lost on redeploy). Local/dev
installs (`NODE_ENV` unset or anything else) are never blocked: a
plain local disk just works. The server also proves `STORAGE_DIR` is
writable at startup (write + delete a probe file) and fails with a
clear message when it is not.

### S3-compatible driver (recommended for hosted deploys)

Set these (never commit the secret — use Railway Variables or your
secret manager):

```bash
STORAGE_DRIVER=s3
S3_ENDPOINT=https://s3.amazonaws.com        # or MinIO / R2 endpoint
S3_BUCKET=forgebase-files
S3_ACCESS_KEY=<access key>
S3_SECRET_KEY=<secret key>
S3_REGION=us-east-1                        # default; e.g. auto for R2
# S3_FORCE_PATH_STYLE=true                 # default true, except on
                                           # *.amazonaws.com endpoints
```

Objects are stored at `s3://<S3_BUCKET>/<project-ref>/<bucket>/<path>`
via raw HTTPS + AWS Signature V4 (no extra dependency). Works with
AWS S3, MinIO, Cloudflare R2 and any S3-compatible endpoint. Startup
validates that all four settings are present; live connectivity is
checked with `backend/test-storage-s3-stub.sh` (local stub) or by
uploading a real file. The resumable-upload chunk staging and the
image-transform cache stay on local scratch disk even with the S3
driver — they are regenerable and never the source of truth.

### Overwrite uploads

By default an upload never clobbers: uploading `hello.txt` twice
stores `hello.txt` and `hello-2.txt`. Pass `?overwrite=true` on the
multipart upload endpoint to replace the same name instead:

```bash
curl -X POST "$BASE/storage/v1/$REF/buckets/files/upload?overwrite=true" \
  -H "apikey: $APIKEY" -F "file=@hello.txt"
```

The S3-compatibility `PUT /s3/v1/:ref/:bucket/*` endpoint always
overwrites, like real S3. Resumable-upload completion overwrites its
target path by default; pass `{"overwrite": false}` to
`POST .../resumable/init` to store the assembled file under a free name
(`hello.txt` → `hello-2.txt`) instead, like the multipart upload.

### Upload size limits

Every upload path enforces the bucket's effective size limit and
rejects oversized uploads with 413 (`upload of <n> bytes exceeds the
max upload size of <limit> bytes for this bucket`; S3 PutObject
answers 413 `EntityTooLarge` XML) before anything is stored. The
limit resolves bucket `max_upload_bytes` → project setting
`max_upload_bytes` → 50 MiB default. `null` means "inherit / default"
— never unlimited; only an explicit `0` is unlimited. Set a
per-bucket limit when creating the bucket
(`{"max_upload_bytes": 1048576}`) or later with
`PATCH /storage/v1/:ref/buckets/:bucket`
(`{"max_upload_bytes": null}` reverts to inherit).

## Backup

```bash
./scripts/backup.sh   # pg_dump + archive of data/storage/ -> backups/
```

## Before handover

Change `FORGE_JWT_SECRET` and the console user password, and remove any test
data. See `TRANSFER.md` for the handover checklist.
