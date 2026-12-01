-- ForgeBase migration 013 — remove the global admin/owner role
-- (Supabase parity: the console is for public users only, like
-- Supabase — users and per-org members, no global admin.)
--
-- What changed: forge.admins -> forge.console_users (no role column),
-- owner_admin_id -> owner_id, admin_id -> console_user_id,
-- forge.admin_api_tokens -> forge.management_tokens,
-- forge.audit_log.admin_email -> console_email.
--
-- migrate.ts re-runs ALL files on every deploy, so this file must be
-- safe in both cases:
--   * Fresh install: the rewritten 001-012 already created the new
--     names, so every block below is a no-op.
--   * Upgrade from a pre-013 install: the old tables/columns exist.
--     The rewritten 001-012 have already created the EMPTY new tables
--     on this run, so rows are moved from the old tables into the new
--     ones before the old tables are dropped. Foreign keys that pointed
--     at the old table are dropped first (they are re-added below).
-- Idempotent: every statement is guarded; safe to re-run.
--
-- 1. Console users table.
DO $$ DECLARE r record; BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'forge' AND table_name = 'admins') THEN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'forge' AND table_name = 'console_users') THEN
      -- Both exist: the rewritten 001 created an empty console_users.
      -- Drop FKs that point at the old table, move the rows, drop it.
      FOR r IN SELECT conname, conrelid::regclass::text AS tbl
               FROM pg_constraint WHERE confrelid = 'forge.admins'::regclass LOOP
        EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname);
      END LOOP;
      INSERT INTO forge.console_users (id, email, password_hash, created_at)
        SELECT id, email, password_hash, created_at FROM forge.admins
        ON CONFLICT (id) DO NOTHING;
      DROP TABLE forge.admins;
    ELSE
      ALTER TABLE forge.admins RENAME TO console_users;
    END IF;
  END IF;
END $$;

-- 2. Rename the FK columns (guarded; a no-op when already renamed).
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'forge' AND table_name = 'projects' AND column_name = 'owner_admin_id') THEN
    ALTER TABLE forge.projects RENAME COLUMN owner_admin_id TO owner_id;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'forge' AND table_name = 'organizations' AND column_name = 'owner_admin_id') THEN
    ALTER TABLE forge.organizations RENAME COLUMN owner_admin_id TO owner_id;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'forge' AND table_name = 'saved_queries' AND column_name = 'owner_admin_id') THEN
    ALTER TABLE forge.saved_queries RENAME COLUMN owner_admin_id TO owner_id;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'forge' AND table_name = 'refresh_tokens' AND column_name = 'admin_id') THEN
    ALTER TABLE forge.refresh_tokens RENAME COLUMN admin_id TO console_user_id;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'forge' AND table_name = 'org_members' AND column_name = 'admin_id') THEN
    ALTER TABLE forge.org_members RENAME COLUMN admin_id TO console_user_id;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'forge' AND table_name = 'audit_log' AND column_name = 'admin_email') THEN
    ALTER TABLE forge.audit_log RENAME COLUMN admin_email TO console_email;
  END IF;
END $$;

-- 3. Management tokens table: same move-or-rename as the users table.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'forge' AND table_name = 'admin_api_tokens') THEN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'forge' AND table_name = 'management_tokens') THEN
      INSERT INTO forge.management_tokens
        (id, console_user_id, name, token_hash, token_prefix, created_at, last_used_at, revoked_at)
        SELECT id, admin_id, name, token_hash, token_prefix, created_at, last_used_at, revoked_at
          FROM forge.admin_api_tokens
        ON CONFLICT (id) DO NOTHING;
      DROP TABLE forge.admin_api_tokens;
    ELSE
      ALTER TABLE forge.admin_api_tokens RENAME TO management_tokens;
      -- The column was renamed by step 2 only when the table already
      -- had the new name; rename it here when it still has the old one.
      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'forge' AND table_name = 'management_tokens' AND column_name = 'admin_id') THEN
        ALTER TABLE forge.management_tokens RENAME COLUMN admin_id TO console_user_id;
      END IF;
    END IF;
  END IF;
END $$;

-- 4. Drop the old role column + check constraint from console users.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'admins_role_check') THEN
    ALTER TABLE forge.console_users DROP CONSTRAINT admins_role_check;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'forge' AND table_name = 'console_users' AND column_name = 'role') THEN
    ALTER TABLE forge.console_users DROP COLUMN role;
  END IF;
END $$;

-- 5. Re-add the FKs dropped in step 1 (guarded by "any FK already
--    exists on this column", so the plain-RENAME path — where the FK
--    survived under its old name — does not get a duplicate).
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
     WHERE c.contype = 'f' AND c.conrelid = 'forge.refresh_tokens'::regclass AND a.attname = 'console_user_id'
  ) THEN
    ALTER TABLE forge.refresh_tokens
      ADD CONSTRAINT refresh_tokens_console_user_id_fkey
      FOREIGN KEY (console_user_id) REFERENCES forge.console_users(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
     WHERE c.contype = 'f' AND c.conrelid = 'forge.projects'::regclass AND a.attname = 'owner_id'
  ) THEN
    ALTER TABLE forge.projects
      ADD CONSTRAINT projects_owner_id_fkey
      FOREIGN KEY (owner_id) REFERENCES forge.console_users(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
     WHERE c.contype = 'f' AND c.conrelid = 'forge.organizations'::regclass AND a.attname = 'owner_id'
  ) THEN
    ALTER TABLE forge.organizations
      ADD CONSTRAINT organizations_owner_id_fkey
      FOREIGN KEY (owner_id) REFERENCES forge.console_users(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
     WHERE c.contype = 'f' AND c.conrelid = 'forge.saved_queries'::regclass AND a.attname = 'owner_id'
  ) THEN
    ALTER TABLE forge.saved_queries
      ADD CONSTRAINT saved_queries_owner_id_fkey
      FOREIGN KEY (owner_id) REFERENCES forge.console_users(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
     WHERE c.contype = 'f' AND c.conrelid = 'forge.org_members'::regclass AND a.attname = 'console_user_id'
  ) THEN
    ALTER TABLE forge.org_members
      ADD CONSTRAINT org_members_console_user_id_fkey
      FOREIGN KEY (console_user_id) REFERENCES forge.console_users(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
     WHERE c.contype = 'f' AND c.conrelid = 'forge.management_tokens'::regclass AND a.attname = 'console_user_id'
  ) THEN
    ALTER TABLE forge.management_tokens
      ADD CONSTRAINT management_tokens_console_user_id_fkey
      FOREIGN KEY (console_user_id) REFERENCES forge.console_users(id) ON DELETE CASCADE;
  END IF;
END $$;

-- 6. Indexes on the renamed columns (were removed from 001/006/009/010
--    because they fail on upgrades before the rename runs).
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_console_user
  ON forge.refresh_tokens(console_user_id);
CREATE INDEX IF NOT EXISTS idx_saved_queries_console_user
  ON forge.saved_queries(owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_management_tokens_console_user
  ON forge.management_tokens(console_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_organizations_owner
  ON forge.organizations(owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_org_members_console_user
  ON forge.org_members(console_user_id, created_at DESC);
