-- 01_provision_roles_and_db.sql
-- Run as loopback postgres@127.0.0.1 via ops/Invoke-DbOwnerRelease.ps1 (Tier 2 on DB01)
-- or SPL.Dev01Release.Submit (Tier 1 on DEV01).
-- IMPORTANT: Inject SCRAM-SHA-256 passwords from Azure Key Vault (myspl-finance-kv) / DPAPI
-- via psql -v flags or post-provision ALTER ROLE; never commit passwords to Git.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'procureflow_anon') THEN
    CREATE ROLE procureflow_anon NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'procureflow_authenticated') THEN
    CREATE ROLE procureflow_authenticated NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'procureflow_service_role') THEN
    CREATE ROLE procureflow_service_role NOLOGIN NOINHERIT BYPASSRLS;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'procureflow_owner') THEN
    CREATE ROLE procureflow_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'procureflow_authenticator') THEN
    CREATE ROLE procureflow_authenticator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'procureflow_etl_worker') THEN
    CREATE ROLE procureflow_etl_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'procureflow_ro') THEN
    CREATE ROLE procureflow_ro LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END $$;

GRANT procureflow_anon          TO procureflow_authenticator;
GRANT procureflow_authenticated TO procureflow_authenticator;
GRANT procureflow_service_role  TO procureflow_authenticator;
GRANT procureflow_service_role  TO procureflow_etl_worker;

ALTER ROLE procureflow_ro            SET default_transaction_read_only = on;
ALTER ROLE procureflow_ro            SET statement_timeout = '15s';
ALTER ROLE procureflow_authenticator SET statement_timeout = '30s';
ALTER ROLE procureflow_etl_worker    SET statement_timeout = '120s';

-- Note: CREATE DATABASE cannot run inside a transaction block.
-- Execute separately if database does not yet exist:
--   CREATE DATABASE procureflow OWNER procureflow_owner ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0;
--   REVOKE ALL ON DATABASE procureflow FROM PUBLIC;
--   GRANT CONNECT ON DATABASE procureflow TO procureflow_owner, procureflow_authenticator, procureflow_etl_worker, procureflow_ro;
