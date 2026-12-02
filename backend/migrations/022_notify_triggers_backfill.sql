-- ForgeBase migration 022 — backfill fb_notify_* realtime triggers
-- Tables created via schema/apply or the SQL editor never got the
-- fb_notify_<table> trigger that POST /tables creates, so their writes
-- produced no realtime events. Create the missing triggers for every
-- table in every project schema (p_<ref>). Idempotent: existing
-- triggers are left alone, so re-running is a no-op. Tables whose
-- trigger name would exceed Postgres' 63-byte identifier limit are
-- skipped (same limit already applies to POST /tables).
DO $$
DECLARE
  sch text;
  tbl text;
  trig text;
BEGIN
  FOR sch IN
    SELECT nspname FROM pg_namespace WHERE nspname LIKE 'p\_%' ESCAPE '\'
  LOOP
    FOR tbl IN
      SELECT c.relname FROM pg_class c
       WHERE c.relnamespace = sch::regnamespace
         AND c.relkind = 'r'
         AND length('fb_notify_' || c.relname) <= 63
    LOOP
      trig := 'fb_notify_' || tbl;
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger t
         WHERE t.tgrelid = (
           SELECT oid FROM pg_class
            WHERE relname = tbl AND relnamespace = sch::regnamespace
         )
           AND t.tgname = trig
      ) THEN
        EXECUTE format(
          'CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I.%I ' ||
          'FOR EACH ROW EXECUTE FUNCTION forge.notify_change()',
          trig, sch, tbl
        );
      END IF;
    END LOOP;
  END LOOP;
END $$;
