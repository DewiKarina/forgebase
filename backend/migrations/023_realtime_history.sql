-- ForgeBase migration 023 — realtime history (Fase 3 item 17)
-- Replay buffer for realtime: the last messages per project+scope,
-- so a client that reconnects can fetch what it missed (WS `replay`,
-- SDK `lastSeq`), and so a broadcast too big for pg_notify's 8 KiB
-- cap can still be delivered cross-instance (the bus NOTIFY carries
-- only the history id; receivers load the payload from this table).
--
-- One row per delivered message:
--   kind='change'    scope=<table>    payload={event,row,old_row,truncated}
--   kind='broadcast' scope=<channel>  payload={event,payload,from}
-- `id` (BIGSERIAL) is the global message sequence: strictly increasing
-- in commit order, so `id > <last seen>` is exactly "what I missed".
-- `dedup_key` is the canonical dedup hash of a table change (see
-- realtime.ts dedupKey()): every instance receives the same change via
-- LISTEN and via the REST write path, so the insert is
-- ON CONFLICT DO NOTHING and only one history row exists per change.
-- Two byte-identical updates to the same row collapse into one row —
-- the same trade-off the live dedup already makes (the client already
-- holds that exact row state), and it can never hide a different state.
-- Broadcasts are recorded once, by the instance that received them
-- from the sending client (dedup_key NULL there).
--
-- Retention: rows older than 24 h, and anything beyond the newest
-- 1000 rows per (project, kind, scope), are pruned by the periodic
-- pruneHistory() job in realtimeBus.ts. Replay is for reconnect gaps,
-- not an audit log (audit lives in forge.audit_log).
-- Idempotent: IF NOT EXISTS everywhere, so re-running is a no-op.
CREATE TABLE IF NOT EXISTS forge.realtime_history (
  id BIGSERIAL PRIMARY KEY,
  project TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('change', 'broadcast')),
  scope TEXT NOT NULL,
  event TEXT NOT NULL,
  payload JSONB NOT NULL,
  dedup_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS realtime_history_dedup_key_uidx
  ON forge.realtime_history (dedup_key) WHERE dedup_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS realtime_history_scope_idx
  ON forge.realtime_history (project, kind, scope, id);
CREATE INDEX IF NOT EXISTS realtime_history_created_idx
  ON forge.realtime_history (created_at);
