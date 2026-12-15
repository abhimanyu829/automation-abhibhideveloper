#!/bin/sh
# ─────────────────────────────────────────────────────────────────────────────
# PostgreSQL initialization for the Activepieces database.
#
# Runs once, on first creation of the data volume, as the bootstrap superuser.
# After this script the superuser is used only for restores — Activepieces
# connects with an unprivileged role.
#
# Three things happen here, in order of why they matter:
#
# 1. A dedicated LOGIN role is created for Activepieces. It is NOT a superuser
#    and cannot create databases, roles, or replication slots. It owns the
#    database and the `public` schema because Activepieces runs its own schema
#    migrations at startup (vendor behaviour, documented in its self-hosting
#    guide); a DML-only role cannot start the application. The compensating
#    controls are a private network, a dedicated instance, and credentials that
#    are not shared with anything else — see ADR-003.
#
# 2. The `public` schema is taken away from PUBLIC, so no other role in this
#    cluster can create objects in the Activepieces schema.
#
# 3. The pgvector extension is created up front. Activepieces 0.95.0 depends on
#    the `vector` type; creating the extension as the bootstrap superuser keeps
#    the application role unprivileged even if the extension is not marked
#    trusted in a future SQL build.
#
# Credentials arrive as environment variables and are never written to a file
# or passed on a command line.
# ─────────────────────────────────────────────────────────────────────────────
set -eu

: "${AP_APP_ROLE:?AP_APP_ROLE must be set}"
: "${AP_APP_PASSWORD:?AP_APP_PASSWORD must be set}"

echo "[init] provisioning Activepieces role ${AP_APP_ROLE} in database ${POSTGRES_DB}"

# The SQL body is a quoted heredoc, so the shell never interpolates into it. The
# two credentials reach psql as \set values captured by psql's own command
# substitution, which reads them from the process environment: the secret is
# never a command-line argument (visible in `ps`) and never written to a file.
# (\getenv would be the obvious tool, but it does not exist in psql 14, which is
# what the vendor's pgvector image ships — this script originally failed on it.)
psql -v ON_ERROR_STOP=1 --username "${POSTGRES_USER}" --dbname "${POSTGRES_DB}" <<'SQL'
\set app_role `printf '%s' "$AP_APP_ROLE"`
\set app_password `printf '%s' "$AP_APP_PASSWORD"`

-- Create the role when absent (CREATE ROLE has no IF NOT EXISTS form).
SELECT format('create role %I login', :'app_role')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_role') \gexec

-- Always re-synchronise the password and strip privileges, so rotating a local
-- credential does not require destroying the data volume.
SELECT format(
  'alter role %I login password %L nosuperuser nocreatedb nocreaterole noreplication nobypassrls',
  :'app_role', :'app_password'
) \gexec

-- Activepieces runs its own migrations at startup, so it must own its schema.
SELECT format('alter database %I owner to %I', current_database(), :'app_role') \gexec
SELECT format('revoke all on database %I from public', current_database()) \gexec
SELECT format('grant connect, temporary on database %I to %I', current_database(), :'app_role') \gexec

alter schema public owner to :"app_role";
revoke all on schema public from public;
grant usage, create on schema public to :"app_role";

-- Activepieces 0.95.0 uses pgvector. Creating it here keeps the runtime role
-- unprivileged regardless of whether the extension is marked trusted.
create extension if not exists vector;
SQL

echo "[init] role provisioned and pgvector extension present; superuser is for restores only"
