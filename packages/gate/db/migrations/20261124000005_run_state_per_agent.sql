-- migrate:up
-- M3 (code review 2): run ids are chosen by the caller (_meta or a header) and are attribution only.
-- Keying run state by agent stops two agents in one tenant from sharing, or resetting, one run row.
ALTER TABLE run_state DROP CONSTRAINT run_state_pkey;
ALTER TABLE run_state ADD PRIMARY KEY (tenant_id, agent_id, run_id);

-- migrate:down
-- Fails with a unique violation if two agents in a tenant already share a run id. That is deliberate:
-- rolling back must not silently delete run rows. Resolve the duplicates by hand first.
ALTER TABLE run_state DROP CONSTRAINT run_state_pkey;
ALTER TABLE run_state ADD PRIMARY KEY (tenant_id, run_id);
