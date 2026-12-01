-- ForgeBase migration 010 — Platform access + orgs (part B)
-- (Supabase parity priority 7, part B: 6.12 organizations, 6.11 team
-- management, 6.3 network restrictions / IP allowlist)
-- Run:  npm run migrate   (or: psql "$DATABASE_URL" -f migrations/010_platform_b.sql)
-- Idempotent: only CREATE ... IF NOT EXISTS / DO blocks guarded by
-- information_schema checks.
--
-- 6.12 forge.organizations: a group of projects. Created by a console
-- user, who becomes its owner. forge.org_members links console users
-- to an org with a role (owner | admin | viewer). A project points at
-- an org through forge.projects.org_id (nullable: a project with no
-- org behaves exactly as before — owned by one user only).
-- 6.11 Roles: owner = everything incl. member management; admin =
-- full project access, no member management; viewer = read-only
-- (GETs allowed, any write is 403). Enforced in auth.ts
-- (requireProjectAccess) and by a preHandler hook for the console-JWT
-- routes that only call requireConsoleUser (see routes/platformB.ts).
-- Non-members get 404 for org projects, same as for a project owned
-- by another console user.
-- 6.3 forge.project_ip_allowlist: per-project list of allowed client
-- IPs / CIDRs. Empty list = no restriction. Enforced by a Fastify
-- preHandler hook on project-scoped routes (see routes/platformB.ts).

-- 6.12 Organizations
CREATE TABLE IF NOT EXISTS forge.organizations (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name           text NOT NULL,
  slug           text NOT NULL UNIQUE,
  owner_id uuid NOT NULL REFERENCES forge.console_users(id) ON DELETE CASCADE,
  created_at     timestamptz NOT NULL DEFAULT now()
);
-- (index idx_organizations_owner is created by migration 013,
-- after the console-user rename, so upgrades do not fail on the
-- not-yet-renamed column)

-- 6.11 Org membership + role
CREATE TABLE IF NOT EXISTS forge.org_members (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL REFERENCES forge.organizations(id) ON DELETE CASCADE,
  console_user_id uuid NOT NULL REFERENCES forge.console_users(id) ON DELETE CASCADE,
  role       text NOT NULL CHECK (role IN ('owner', 'admin', 'viewer')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, console_user_id)
);
-- (index idx_org_members_console_user is created by migration 013,
-- after the console-user rename, so upgrades do not fail on the
-- not-yet-renamed column)
CREATE INDEX IF NOT EXISTS idx_org_members_org
  ON forge.org_members(org_id, created_at DESC);

-- 6.12 Project -> org link (nullable: no org = single-owner project, as before)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'forge' AND table_name = 'projects' AND column_name = 'org_id'
  ) THEN
    ALTER TABLE forge.projects
      ADD COLUMN org_id uuid REFERENCES forge.organizations(id) ON DELETE SET NULL;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_projects_org
  ON forge.projects(org_id, created_at DESC);

-- 6.3 Per-project IP allowlist (empty = no restriction)
CREATE TABLE IF NOT EXISTS forge.project_ip_allowlist (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  cidr        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_ref, cidr)
);
CREATE INDEX IF NOT EXISTS idx_ip_allowlist_project
  ON forge.project_ip_allowlist(project_ref, created_at DESC);
