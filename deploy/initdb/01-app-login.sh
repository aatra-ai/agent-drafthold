#!/bin/sh
# Runs once, when the Postgres volume is first created (docker-entrypoint-initdb.d). The gate connects as
# drafthold_app, an ordinary login that is a member of gate_app: not a superuser, so row-level security
# (tenant isolation) applies to it. Only `drafthold migrate` uses the owner (postgres).
set -eu
case "${APP_DB_PASSWORD:-}" in
  "" | *[!A-Za-z0-9]*) echo "APP_DB_PASSWORD must be set to letters and digits (deploy/quickstart.sh makes one)" >&2; exit 1 ;;
esac
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'gate_app') THEN
    CREATE ROLE gate_app NOLOGIN;
  END IF;
END
\$\$;
CREATE ROLE drafthold_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD '${APP_DB_PASSWORD}' IN ROLE gate_app;
-- DBOS (the executor's durable workflows) keeps its state in its own database, owned by the app login.
CREATE DATABASE drafthold_dbos OWNER drafthold_app;
SQL
