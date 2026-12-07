-- Baseline: privileges only. No tables yet (identity tables arrive in M1b).
--
-- Run by the owner role (syncspace_owner). The application role
-- (syncspace_app) must already exist: it is created by
-- infra/docker/postgres/init-roles.sh, never by a migration, because a
-- migration must not contain a password.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'syncspace_app') THEN
    RAISE EXCEPTION 'role syncspace_app does not exist; run the role bootstrap first';
  END IF;
END
$$;
--> statement-breakpoint
-- Nobody but the owner may create objects in the public schema.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO syncspace_app;
--> statement-breakpoint
-- The application role may not create temporary tables either.
DO $$
BEGIN
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
END
$$;
--> statement-breakpoint
-- Every table and sequence the owner creates from now on is usable by the
-- application role for DML, with no per-table GRANT in later migrations.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO syncspace_app;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO syncspace_app;
