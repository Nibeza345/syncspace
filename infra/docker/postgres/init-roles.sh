#!/bin/sh
# Creates the two SyncSpace roles and the database (docs/database/SCHEMA.md §1).
#
#   syncspace_owner  owns the database, runs migrations.
#   syncspace_app    application processes: DML only, granted by migrations.
#
# Runs in two places with the same content:
#   - as a docker-entrypoint-initdb.d script in infra/docker/compose.yaml;
#   - in CI against a service container (psql connection taken from PG* env).
# Idempotent. Passwords come from the environment, never from this file.
set -eu

: "${SYNCSPACE_OWNER_PASSWORD:?SYNCSPACE_OWNER_PASSWORD is required}"
: "${SYNCSPACE_APP_PASSWORD:?SYNCSPACE_APP_PASSWORD is required}"
SYNCSPACE_DB="${SYNCSPACE_DB:-syncspace}"
# CREATEDB lets the owner create per-test databases. Local and CI only.
SYNCSPACE_OWNER_CREATEDB="${SYNCSPACE_OWNER_CREATEDB:-false}"

psql -v ON_ERROR_STOP=1 --username "${POSTGRES_USER:-postgres}" --dbname postgres \
  -v owner_password="$SYNCSPACE_OWNER_PASSWORD" \
  -v app_password="$SYNCSPACE_APP_PASSWORD" \
  -v db="$SYNCSPACE_DB" \
  -v createdb="$SYNCSPACE_OWNER_CREATEDB" <<'SQL'
SELECT format('CREATE ROLE syncspace_owner LOGIN PASSWORD %L', :'owner_password')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'syncspace_owner') \gexec
SELECT format('CREATE ROLE syncspace_app LOGIN PASSWORD %L', :'app_password')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'syncspace_app') \gexec

ALTER ROLE syncspace_owner NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE syncspace_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
SELECT CASE WHEN :'createdb' = 'true'
  THEN 'ALTER ROLE syncspace_owner CREATEDB'
  ELSE 'ALTER ROLE syncspace_owner NOCREATEDB' END \gexec

SELECT format('CREATE DATABASE %I OWNER syncspace_owner', :'db')
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = :'db') \gexec
SQL
