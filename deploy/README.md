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
cp .env.example .env   # set a long random ADMIN_JWT_SECRET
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

## Persistent storage

Storage files live on local disk (`STORAGE_DIR`, default
`data/storage/` under the repo). That disk is **ephemeral on free
hosted tiers**: Railway redeploys and Render free web services wipe
it, so uploaded files are lost on redeploy. For permanent file
storage, mount persistent disk at the storage path and set
`STORAGE_DIR` to that mount:

- **Railway** — in the service settings, add a Volume, mount it (for
  example at `/data/storage`), and set `STORAGE_DIR=/data/storage`.
  Volumes are a paid feature on some plans; check the current Railway
  pricing before promising persistence. This is not verified on a
  live Railway volume by the project.
- **Render** — attach a persistent disk to the web service (see the
  commented example in `render.yaml`: `mountPath: /data/storage`,
  `sizeGB: 1`) and set `STORAGE_DIR=/data/storage`. Free services
  cannot attach disks.
- **VPS** — the disk is yours; `STORAGE_DIR` persists across restarts
  and is included in `scripts/backup.sh` (`pg_dump` + archive of
  `data/storage/`).

## Backup

```bash
./scripts/backup.sh   # pg_dump + archive of data/storage/ -> backups/
```

## Before handover

Change `ADMIN_JWT_SECRET` and the admin password, and remove any test
data. See `TRANSFER.md` for the handover checklist.
