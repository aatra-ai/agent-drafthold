-- migrate:up
-- HLD 5.9 / M2: one hash chain per tenant. hash = sha256(prev_hash || canonical row) is computed in
-- TypeScript (packages/gate/src/audit/chain.ts); the database keeps the chain append-only for gate_app.
CREATE TABLE audit_events (
  tenant_id gate_tenant_id NOT NULL REFERENCES tenants (id),
  chain_seq bigint NOT NULL CHECK (chain_seq >= 1),
  at timestamptz NOT NULL,
  agent_id text,
  run_id text,
  user_id text,
  actor_type text NOT NULL CHECK (actor_type IN ('agent', 'approver', 'system')),
  actor_id text NOT NULL CHECK (actor_id <> ''),
  event text NOT NULL CHECK (event ~ '^[a-z]+\.[a-z_]+$'),
  draft_id text,
  payload jsonb NOT NULL,
  prev_hash gate_sha256 NOT NULL,
  hash gate_sha256 NOT NULL,
  PRIMARY KEY (tenant_id, chain_seq)
);
CREATE INDEX audit_events_draft ON audit_events (tenant_id, draft_id) WHERE draft_id IS NOT NULL;
CREATE INDEX audit_events_event_at ON audit_events (tenant_id, event, at);

ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_events
  USING (tenant_id = current_setting('gate.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('gate.tenant_id', true));

-- AUD-1: append-only for the runtime role.
GRANT SELECT, INSERT ON audit_events TO gate_app;

-- migrate:down
DROP TABLE audit_events;
