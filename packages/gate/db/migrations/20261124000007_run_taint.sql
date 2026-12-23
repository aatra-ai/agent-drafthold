-- migrate:up
-- M5 D8/D9: taint is answered per principal as well as per run, so a caller cannot clear it by sending a
-- new run_id, nor dodge it by reusing a run id another user created (invariant review 1): the principal's
-- own taint is kept in principal_taint, keyed by the user who did the tainting read.
ALTER TABLE run_state ADD COLUMN tainted_at timestamptz;
-- Rows tainted before this migration get a time, so the constraint below holds (code review 1). The table
-- forces RLS and no tenant is set during a migration, so a non-superuser owner would see no rows; RLS is
-- lifted for the backfill only (code review 2).
ALTER TABLE run_state NO FORCE ROW LEVEL SECURITY;
UPDATE run_state SET tainted_at = last_seen WHERE tainted;
ALTER TABLE run_state FORCE ROW LEVEL SECURITY;
ALTER TABLE run_state ADD CONSTRAINT run_state_taint_time CHECK (tainted = (tainted_at IS NOT NULL));

CREATE TABLE principal_taint (
  tenant_id gate_tenant_id NOT NULL REFERENCES tenants (id),
  agent_id text NOT NULL,
  -- 'u:' followed by the sha-256 of the user id, or '' for a principal without a user (code reviews 18
  -- and 30), so lookups are plain equality on a key of bounded length.
  user_key text NOT NULL,
  tainted_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, agent_id, user_key)
);
ALTER TABLE principal_taint ENABLE ROW LEVEL SECURITY;
ALTER TABLE principal_taint FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON principal_taint
  USING (tenant_id = current_setting('gate.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('gate.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON principal_taint TO gate_app;

-- A run's own taint, with no foreign key to agents: run_state needs an agents row, which config-defined
-- agents do not have until M15, and a run's taint must not end with the principal window (invariant review 10).
CREATE TABLE run_taint (
  tenant_id gate_tenant_id NOT NULL REFERENCES tenants (id),
  agent_id text NOT NULL,
  run_id text NOT NULL,
  tainted_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, agent_id, run_id)
);
ALTER TABLE run_taint ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_taint FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON run_taint
  USING (tenant_id = current_setting('gate.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('gate.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON run_taint TO gate_app;

-- migrate:down
DROP TABLE run_taint;
DROP TABLE principal_taint;
ALTER TABLE run_state DROP CONSTRAINT run_state_taint_time;
ALTER TABLE run_state DROP COLUMN tainted_at;
