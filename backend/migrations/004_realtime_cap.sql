-- ForgeBase migration 004 — realtime payload cap (fix for 001's trigger)
-- pg_notify payloads are capped at 8000 bytes. The original
-- forge.notify_change() sent the full row, so inserting a row with a long
-- text/jsonb value failed the whole write with a 500. This redefines the
-- function: payloads over 7000 bytes are replaced by a compact event
-- carrying only the row id plus "truncated": true.
-- Run after 003_secrets_audit.sql. Idempotent: CREATE OR REPLACE.

CREATE OR REPLACE FUNCTION forge.notify_change()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  payload jsonb;
  payload_text text;
BEGIN
  payload := jsonb_build_object(
    'project', TG_TABLE_SCHEMA,
    'table',   TG_TABLE_NAME,
    'event',   TG_OP,
    'row',     CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END,
    'old_row', CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END
  );
  payload_text := payload::text;
  IF octet_length(payload_text) > 7000 THEN
    payload_text := jsonb_build_object(
      'project', TG_TABLE_SCHEMA,
      'table',   TG_TABLE_NAME,
      'event',   TG_OP,
      'row',     CASE WHEN TG_OP = 'DELETE' THEN NULL
                      ELSE jsonb_build_object('id', to_jsonb(NEW) ->> 'id') END,
      'old_row', CASE WHEN TG_OP = 'INSERT' THEN NULL
                      ELSE jsonb_build_object('id', to_jsonb(OLD) ->> 'id') END,
      'truncated', true
    )::text;
  END IF;
  PERFORM pg_notify('forge_changes', payload_text);
  RETURN COALESCE(NEW, OLD);
END;
$$;
