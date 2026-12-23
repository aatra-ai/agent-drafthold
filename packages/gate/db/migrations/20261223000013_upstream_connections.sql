-- migrate:up
-- M20: OAuth connections to upstream MCP servers. One per upstream, shared by the tenant's agents (D2). The grant
-- (tokens, client registration, sign-in server) is encrypted by the gate; nothing readable here is a secret (D5).
CREATE TABLE upstream_connections (
  tenant_id gate_tenant_id NOT NULL REFERENCES tenants (id),
  upstream_id text NOT NULL CHECK (upstream_id <> ''),
  status text NOT NULL CHECK (status IN ('not_connected', 'connected', 'reconnect_required')),
  -- Raised by every new sign-in and by disconnecting, never by a refresh (D9).
  generation integer NOT NULL DEFAULT 0 CHECK (generation >= 0),
  grant_enc jsonb,
  -- The registered client is kept when a sign-in ends, so connecting again does not register again.
  client_enc jsonb,
  issuer text,
  scopes text[] NOT NULL DEFAULT '{}',
  issued_at timestamptz,
  expires_at timestamptz,
  -- The refresh lease (D7).
  lease_id text,
  lease_until timestamptz,
  connected_by text,
  connected_at timestamptz,
  PRIMARY KEY (tenant_id, upstream_id),
  CHECK ((status = 'connected') = (grant_enc IS NOT NULL))
);

CREATE TABLE upstream_auth_flows (
  state_hash gate_sha256 PRIMARY KEY,
  tenant_id gate_tenant_id NOT NULL REFERENCES tenants (id),
  upstream_id text NOT NULL,
  approver_id text NOT NULL,
  flow_enc jsonb NOT NULL,
  expires_at timestamptz NOT NULL
);

-- The connection an attempt was approved for; null for upstreams without OAuth (D9).
ALTER TABLE attempts ADD COLUMN connection_generation integer;

-- A notice about a connection belongs to no draft (D8).
ALTER TABLE notifications ALTER COLUMN draft_id DROP NOT NULL;

ALTER TABLE upstream_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE upstream_connections FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON upstream_connections
  USING (tenant_id = current_setting('gate.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('gate.tenant_id', true));
ALTER TABLE upstream_auth_flows ENABLE ROW LEVEL SECURITY;
ALTER TABLE upstream_auth_flows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON upstream_auth_flows
  USING (tenant_id = current_setting('gate.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('gate.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON upstream_connections TO gate_app;
GRANT SELECT, INSERT, DELETE ON upstream_auth_flows TO gate_app;

-- migrate:down
-- FORCE would hide other tenants' rows from the owner (as in migration 7).
ALTER TABLE notifications NO FORCE ROW LEVEL SECURITY;
DELETE FROM notifications WHERE draft_id IS NULL;
ALTER TABLE notifications FORCE ROW LEVEL SECURITY;
ALTER TABLE notifications ALTER COLUMN draft_id SET NOT NULL;
ALTER TABLE attempts DROP COLUMN connection_generation;
DROP TABLE upstream_auth_flows;
DROP TABLE upstream_connections;
