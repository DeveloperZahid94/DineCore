-- =============================================================================
-- DineCore bootstrap — run ONCE per database server, as a superuser.
--
--   psql -U postgres -d dinecore \
--        -v owner_password='...' -v app_password='...' \
--        -f db/bootstrap/00_roles.sql
--
-- Roles
--   dinecore_owner  LOGIN    Runs migrations. Owns tables and the `sys` functions.
--   dinecore_exec   NOLOGIN  Owns the tenant-scoped `app` functions. Subject to RLS.
--   dinecore_sql    NOLOGIN  Runs statements typed in the platform SQL editor. Sees only the `data` views.
--   dinecore_app    LOGIN    The API's connection. May ONLY execute functions.
--
-- None of these roles is a superuser or has BYPASSRLS.
-- =============================================================================
\set ON_ERROR_STOP on

SELECT format('CREATE ROLE dinecore_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L', :'owner_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dinecore_owner') \gexec

SELECT 'CREATE ROLE dinecore_exec NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dinecore_exec') \gexec

SELECT 'CREATE ROLE dinecore_sql NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dinecore_sql') \gexec

SELECT format('CREATE ROLE dinecore_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L', :'app_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dinecore_app') \gexec

-- The owner may switch to these while creating the functions they own.
GRANT dinecore_exec, dinecore_sql TO dinecore_owner;

ALTER DATABASE :"DBNAME" OWNER TO dinecore_owner;
REVOKE ALL ON DATABASE :"DBNAME" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"DBNAME" TO dinecore_app;

-- Nobody but the owner creates anything in `public`.
REVOKE ALL ON SCHEMA public FROM PUBLIC;

-- Safety limits for the API connection.
ALTER ROLE dinecore_app SET statement_timeout = '15s';
ALTER ROLE dinecore_app SET idle_in_transaction_session_timeout = '30s';
