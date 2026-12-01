-- ForgeBase migration 012 — console account roles (public signup)
-- forge.admins.role: 'owner' | 'user' (default 'user').
-- The instance owner (the seeded admin, or the earliest account on
-- existing installs) can see and manage every project; regular accounts
-- created via public signup (POST /auth/signup) only see and manage
-- their own projects (plus org projects they belong to). Idempotent:
-- guarded DO blocks, safe to re-run on every startup.
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'forge' AND table_name = 'admins' AND column_name = 'role'
  ) THEN
    ALTER TABLE forge.admins ADD COLUMN role text NOT NULL DEFAULT 'user';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'admins_role_check') THEN
    ALTER TABLE forge.admins ADD CONSTRAINT admins_role_check CHECK (role IN ('owner', 'user'));
  END IF;
END $$;
-- Promote the earliest account to owner when no owner exists yet (covers
-- the live admin@forgebase.local and any pre-012 single-admin install).
UPDATE forge.admins SET role = 'owner'
 WHERE id = (SELECT id FROM forge.admins ORDER BY created_at ASC LIMIT 1)
   AND NOT EXISTS (SELECT 1 FROM forge.admins WHERE role = 'owner');
