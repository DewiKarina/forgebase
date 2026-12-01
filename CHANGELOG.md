# Changelog

All notable changes to ForgeBase are documented here. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Security

- The backend now refuses to start with a missing, placeholder, or
  short `ADMIN_JWT_SECRET` (use `openssl rand -hex 32`); local
  development may opt in with `ALLOW_INSECURE_DEFAULTS=true`.
- Seeding an admin account now requires both `ADMIN_EMAIL` and
  `ADMIN_PASSWORD` (minimum 12 characters). There is no default admin
  account, so a live site never ships with a publicly known login.
- Fixed a config-ordering issue: `.env` is now loaded before the
  backend config is evaluated, so the secret check above actually
  sees the values from `.env`.

## [0.1.0] — Initial release

First public release of ForgeBase as a complete, self-hosted
Backend-as-a-Service.

### Added

- Projects: create, list, and delete projects. Each project is a
  PostgreSQL schema with its own API key, anon key, and JWT secret.
- Database engine: create tables through the API or dashboard, with
  automatic REST CRUD (filter, sort, pagination, column selection)
  and server-side type validation.
- Auth: admin signup/login with bcrypt and JWT access + rotating
  refresh tokens; per-project end-user signup/login with project-scoped
  JWTs.
- Storage: public and private buckets, multipart upload to local disk,
  metadata in PostgreSQL, key-gated private downloads, file listing
  and deletion.
- Realtime: WebSocket subscriptions with `INSERT`/`UPDATE`/`DELETE`
  change events, delivered via PostgreSQL `LISTEN`/`NOTIFY` with a
  write-path broadcast fallback.
- Edge Functions: deploy and invoke JavaScript function bodies in a
  Node `vm` sandbox (5-second timeout), with `fetch` access to the
  project's own database API.
- Dashboard: React + Vite + Tailwind admin console — login, projects,
  tables and rows, auth test harness, storage, edge functions, and API
  documentation with curl examples.
- Deployment: Railway configuration (`railway.json`), Render Blueprint
  (`render.yaml`), VPS deployment files (`deploy/` — Caddy, Nginx,
  systemd), and a backup script (`scripts/backup.sh`).
- Documentation: product specification (`SPEC.md`), architecture and
  testing guides (`docs/`), and ownership transfer terms
  (`TRANSFER.md`).
- End-to-end test suite: `backend/test-e2e.sh` (30 checks covering
  auth, projects, tables, CRUD, storage, functions, and realtime).
