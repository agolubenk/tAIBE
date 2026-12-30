-- t-boards database roles (TB-150).
-- Run as the bootstrap superuser before the migrator: the first run moves the
-- schema to t_boards_owner and lets t_boards_app use it without DDL. Safe to
-- re-run. Both passwords come from the mounted secret files, never argv.
\set ON_ERROR_STOP on
\set owner_password `cat /run/tb-secrets/postgres_owner_password`
\set app_password `cat /run/tb-secrets/postgres_app_password`

SELECT 'CREATE ROLE t_boards_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 't_boards_owner')
\gexec
SELECT 'CREATE ROLE t_boards_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 't_boards_app')
\gexec

ALTER ROLE t_boards_owner WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'owner_password';
ALTER ROLE t_boards_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'app_password';

-- Migration 0085 creates the owner-queue roles if missing and needs membership
-- to make oq_owner own the new schema and tables; it runs as t_boards_owner.
SELECT 'CREATE ROLE oq_owner NOLOGIN'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'oq_owner')
\gexec
SELECT 'CREATE ROLE oq_console NOLOGIN'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'oq_console')
\gexec
GRANT oq_owner TO t_boards_owner;

-- Objects created before this step belong to the bootstrap role; migrations
-- run as t_boards_owner and own everything they create. Not REASSIGN OWNED:
-- the bootstrap superuser also owns system catalogs and template databases.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.relkind, n.nspname, c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'drizzle')
      AND c.relowner = 't_boards'::regrole
      -- A sequence owned by a table column follows its table: Postgres refuses
      -- ALTER SEQUENCE OWNER on it, and the table branch below moves both.
      AND NOT (c.relkind = 'S' AND EXISTS (
        SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype IN ('a', 'i')))
  LOOP
    CASE r.relkind
      WHEN 'S' THEN EXECUTE format('ALTER SEQUENCE %I.%I OWNER TO t_boards_owner', r.nspname, r.relname);
      WHEN 'v' THEN EXECUTE format('ALTER VIEW %I.%I OWNER TO t_boards_owner', r.nspname, r.relname);
      WHEN 'm' THEN EXECUTE format('ALTER MATERIALIZED VIEW %I.%I OWNER TO t_boards_owner', r.nspname, r.relname);
      WHEN 'i' THEN NULL;
      WHEN 't' THEN NULL;
      ELSE EXECUTE format('ALTER TABLE %I.%I OWNER TO t_boards_owner', r.nspname, r.relname);
    END CASE;
  END LOOP;
  FOR r IN
    SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS args
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname IN ('public', 'drizzle')
      AND p.proowner = 't_boards'::regrole
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%I(%s) OWNER TO t_boards_owner', r.nspname, r.proname, r.args);
  END LOOP;
END
$$;

ALTER DATABASE t_boards OWNER TO t_boards_owner;
SELECT 'ALTER SCHEMA drizzle OWNER TO t_boards_owner'
WHERE EXISTS (SELECT FROM pg_namespace WHERE nspname = 'drizzle' AND nspowner = 't_boards'::regrole)
\gexec

GRANT CONNECT ON DATABASE t_boards TO t_boards_owner, t_boards_app;

GRANT USAGE ON SCHEMA public TO t_boards_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM t_boards_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO t_boards_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO t_boards_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO t_boards_app;

ALTER DEFAULT PRIVILEGES FOR ROLE t_boards_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO t_boards_app;
ALTER DEFAULT PRIVILEGES FOR ROLE t_boards_owner IN SCHEMA public
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO t_boards_app;
ALTER DEFAULT PRIVILEGES FOR ROLE t_boards_owner IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO t_boards_app;

-- The migrator keeps its journal in schema drizzle; the app only reads it for
-- the startup drift check. A fresh database does not have the schema yet.
SELECT 'GRANT USAGE ON SCHEMA drizzle TO t_boards_app'
WHERE EXISTS (SELECT FROM pg_namespace WHERE nspname = 'drizzle')
\gexec
SELECT 'GRANT SELECT ON ALL TABLES IN SCHEMA drizzle TO t_boards_app'
WHERE EXISTS (SELECT FROM pg_namespace WHERE nspname = 'drizzle')
\gexec
SELECT 'ALTER DEFAULT PRIVILEGES FOR ROLE t_boards_owner IN SCHEMA drizzle GRANT SELECT ON TABLES TO t_boards_app'
WHERE EXISTS (SELECT FROM pg_namespace WHERE nspname = 'drizzle')
\gexec
