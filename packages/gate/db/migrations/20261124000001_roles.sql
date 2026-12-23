-- migrate:up
-- The runtime role. NOLOGIN: deployments grant it to their own login user (no passwords in migrations).
-- Roles are cluster-wide, so this is idempotent and the down step does not drop it.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gate_app') THEN
    CREATE ROLE gate_app NOLOGIN;
  END IF;
END
$$;
GRANT USAGE ON SCHEMA public TO gate_app;

-- migrate:down
REVOKE USAGE ON SCHEMA public FROM gate_app;
