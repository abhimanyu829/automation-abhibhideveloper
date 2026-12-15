#!/bin/sh
# ─────────────────────────────────────────────────────────────────────────────
# PostgreSQL initialization: least-privilege roles for the SaaS database.
#
# Runs once, on first creation of the data volume, as the bootstrap superuser.
# After this script the superuser is never used by the application or by CI.
#
# Two roles are created, because they have genuinely different jobs:
#   <migrator>  owns the schema and runs DDL (migration CLI only)
#   <app>       runtime role: DML only, no CREATE, no ownership, no superuser
#
# The runtime role is denied CREATE on `public` so a compromised application
# process cannot alter the schema, drop an index, or create an object to which it
# could then attach a malicious function.
#
# Credentials arrive as environment variables and are never written to a file.
# ─────────────────────────────────────────────────────────────────────────────
set -eu

: "${SAAS_APP_ROLE:?SAAS_APP_ROLE must be set}"
: "${SAAS_APP_PASSWORD:?SAAS_APP_PASSWORD must be set}"
: "${SAAS_MIGRATOR_ROLE:?SAAS_MIGRATOR_ROLE must be set}"
: "${SAAS_MIGRATOR_PASSWORD:?SAAS_MIGRATOR_PASSWORD must be set}"

echo "[init] creating least-privilege roles: ${SAAS_MIGRATOR_ROLE} (migrations), ${SAAS_APP_ROLE} (runtime)"

# \getenv reads the psql process environment, so no credential is ever passed on
# a command line or interpolated by the shell.
psql -v ON_ERROR_STOP=1 --username "${POSTGRES_USER}" --dbname "${POSTGRES_DB}" <<'SQL'
\getenv app_role SAAS_APP_ROLE
\getenv app_password SAAS_APP_PASSWORD
\getenv migrator_role SAAS_MIGRATOR_ROLE
\getenv migrator_password SAAS_MIGRATOR_PASSWORD

-- Create roles when absent (CREATE ROLE has no IF NOT EXISTS equivalent).
SELECT format('create role %I login', :'app_role')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_role') \gexec

SELECT format('create role %I login', :'migrator_role')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'migrator_role') \gexec

-- Always re-synchronise the password so rotating a local credential does not
-- require destroying the data volume.
SELECT format(
  'alter role %I login password %L nosuperuser nocreatedb nocreaterole noreplication nobypassrls',
  :'app_role', :'app_password'
) \gexec

SELECT format(
  'alter role %I login password %L nosuperuser nocreatedb nocreaterole noreplication nobypassrls',
  :'migrator_role', :'migrator_password'
) \gexec

-- The migrator owns the database; the runtime role only connects to it.
SELECT format('alter database %I owner to %I', current_database(), :'migrator_role') \gexec
SELECT format('revoke all on database %I from public', current_database()) \gexec
SELECT format('grant connect on database %I to %I', current_database(), :'migrator_role') \gexec
SELECT format('grant connect on database %I to %I', current_database(), :'app_role') \gexec

-- Schema ownership and the create-privilege split.
alter schema public owner to :"migrator_role";
revoke all on schema public from public;
grant usage, create on schema public to :"migrator_role";
grant usage on schema public to :"app_role";

-- Future objects created by the migrator are automatically usable by the runtime
-- role, so a new business table does not require a manual grant per phase.
alter default privileges for role :"migrator_role" in schema public
  grant select, insert, update, delete on tables to :"app_role";
alter default privileges for role :"migrator_role" in schema public
  grant usage, select on sequences to :"app_role";

-- Existing objects, if any were created before this script ran.
grant select, insert, update, delete on all tables in schema public to :"app_role";
grant usage, select on all sequences in schema public to :"app_role";
SQL

echo "[init] roles provisioned; superuser login is not used by the SaaS application"
