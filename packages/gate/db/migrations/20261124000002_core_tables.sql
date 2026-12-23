-- migrate:up
-- HLD section 10. Every tenant table has tenant_id; children reference parents with composite
-- (tenant_id, ...) keys so a row can never point at another tenant's row (M1 D5).

CREATE DOMAIN gate_tenant_id AS text CHECK (VALUE ~ '^[a-z0-9][a-z0-9_-]{0,62}$');
CREATE DOMAIN gate_sha256 AS text CHECK (VALUE ~ '^[0-9a-f]{64}$');

CREATE TABLE tenants (
  id gate_tenant_id PRIMARY KEY,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE agents (
  tenant_id gate_tenant_id NOT NULL REFERENCES tenants (id),
  id text NOT NULL CHECK (id <> ''),
  name text NOT NULL,
  auth_kind text NOT NULL CHECK (auth_kind IN ('bearer', 'jwt')),
  token_hash text,
  client_id text,
  default_policy_set text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE upstreams (
  tenant_id gate_tenant_id NOT NULL REFERENCES tenants (id),
  id text NOT NULL CHECK (id <> ''),
  transport text NOT NULL CHECK (transport IN ('http', 'stdio')),
  endpoint text NOT NULL,
  auth_mode text NOT NULL,
  trust text NOT NULL DEFAULT 'untrusted' CHECK (trust IN ('trusted', 'untrusted')),
  config jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE tools (
  tenant_id gate_tenant_id NOT NULL,
  upstream_id text NOT NULL,
  name text NOT NULL CHECK (name <> ''),
  fingerprint gate_sha256 NOT NULL,
  definition jsonb NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'quarantined')),
  first_seen timestamptz NOT NULL DEFAULT now(),
  last_changed timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, upstream_id, name),
  FOREIGN KEY (tenant_id, upstream_id) REFERENCES upstreams (tenant_id, id)
);

CREATE TABLE policy_versions (
  tenant_id gate_tenant_id NOT NULL REFERENCES tenants (id),
  id text NOT NULL CHECK (id <> ''),
  sha gate_sha256 NOT NULL,
  body text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE drafts (
  id text PRIMARY KEY CHECK (id ~ '^d_[0-9A-Za-z]{22}$'),
  tenant_id gate_tenant_id NOT NULL REFERENCES tenants (id),
  agent_id text NOT NULL,
  run_id text,
  user_id text,
  upstream_id text NOT NULL,
  tool text NOT NULL,
  side_effect_class text NOT NULL,
  tool_fingerprint gate_sha256 NOT NULL,
  -- The policy version that matched when the draft was created (never changes).
  policy_version text,
  rule_id text,
  -- The policy version an approval binds (gate invariant 7); set only by an approval (M1 review R5-1).
  approved_policy_version text,
  current_revision integer NOT NULL DEFAULT 1 CHECK (current_revision >= 1),
  approved_revision integer CHECK (approved_revision >= 1 AND approved_revision <= current_revision),
  status text NOT NULL CHECK (status IN (
    'pending', 'changes_requested', 'withdrawn', 'rejected', 'expired', 'approved', 'approval_lapsed',
    'blocked_tool_changed', 'executing', 'succeeded', 'failed', 'unknown', 'reconciled_succeeded',
    'reconciled_failed', 'abandoned')),
  tier text NOT NULL DEFAULT 'text' CHECK (tier IN ('text', 'tasks', 'elicitation')),
  decide_by timestamptz,
  execute_within interval,
  -- Set by the trigger on every edge into approved: decided_at + execute_within (M1 review R2-6).
  lapse_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  decided_by text,
  decision_reason text,
  dedupe_key text,
  callback_url text,
  UNIQUE (tenant_id, id),
  -- Dedupe is per agent: another agent's key never returns this draft.
  UNIQUE (tenant_id, agent_id, dedupe_key),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id),
  FOREIGN KEY (tenant_id, upstream_id) REFERENCES upstreams (tenant_id, id)
);
CREATE INDEX drafts_tenant_status_created ON drafts (tenant_id, status, created_at);
CREATE INDEX drafts_agent_run ON drafts (tenant_id, agent_id, run_id);
-- DUR-4: every wait has an index for its sweep. Expiry covers pending and changes_requested (M1 D8);
-- approval lapse uses lapse_at, which the trigger computes when a draft is approved.
-- Sweeps run per tenant (RLS adds tenant_id to every query), so the indexes lead with it.
CREATE INDEX drafts_waiting_decide_by ON drafts (tenant_id, decide_by) WHERE status IN ('pending', 'changes_requested');
CREATE INDEX drafts_approved_lapse_at ON drafts (tenant_id, lapse_at) WHERE status = 'approved';

CREATE TABLE draft_revisions (
  tenant_id gate_tenant_id NOT NULL,
  draft_id text NOT NULL,
  revision_no integer NOT NULL CHECK (revision_no >= 1),
  author_type text NOT NULL CHECK (author_type IN ('agent', 'approver')),
  author_id text NOT NULL,
  -- Only the AES-256-GCM envelope from @drafthold/core, never plaintext.
  args_enc jsonb NOT NULL CHECK (jsonb_typeof(args_enc) = 'object' AND args_enc ?& ARRAY['v', 'kid', 'iv', 'tag', 'ct']),
  args_hash gate_sha256 NOT NULL,
  rationale text,
  citations jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, draft_id, revision_no),
  FOREIGN KEY (tenant_id, draft_id) REFERENCES drafts (tenant_id, id)
);

CREATE TABLE draft_comments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id gate_tenant_id NOT NULL,
  draft_id text NOT NULL,
  revision_no integer NOT NULL,
  json_pointer text,
  author_type text NOT NULL CHECK (author_type IN ('agent', 'approver')),
  author_id text NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, draft_id, revision_no) REFERENCES draft_revisions (tenant_id, draft_id, revision_no)
);

CREATE TABLE decisions (
  tenant_id gate_tenant_id NOT NULL,
  id text NOT NULL CHECK (id <> ''),
  draft_id text NOT NULL,
  revision_no integer NOT NULL,
  actor_id text NOT NULL,
  decision text NOT NULL CHECK (decision IN ('approve', 'reject', 'request_changes')),
  -- Gate invariant 7: a decision binds the args hash, the tool fingerprint and the policy version.
  args_hash gate_sha256 NOT NULL,
  tool_fingerprint gate_sha256 NOT NULL,
  policy_version text,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, draft_id, revision_no) REFERENCES draft_revisions (tenant_id, draft_id, revision_no)
);

CREATE TABLE attempts (
  tenant_id gate_tenant_id NOT NULL,
  draft_id text NOT NULL,
  n integer NOT NULL CHECK (n >= 1),
  revision_no integer NOT NULL,
  idempotency_key gate_sha256 NOT NULL,
  origin text NOT NULL CHECK (origin IN ('human_approved')),
  executed_as text,
  execute_as_reason text,
  status text NOT NULL CHECK (status IN ('in_flight', 'succeeded', 'failed', 'unknown')),
  executor_id text,
  started_at timestamptz NOT NULL DEFAULT now(),
  -- Spike S2: the dispatch guard sets this once (`where dispatch_started_at is null`).
  dispatch_started_at timestamptz,
  finished_at timestamptz,
  response_enc jsonb,
  error jsonb,
  downstream_ref text,
  PRIMARY KEY (tenant_id, draft_id, n),
  FOREIGN KEY (tenant_id, draft_id, revision_no) REFERENCES draft_revisions (tenant_id, draft_id, revision_no)
);

CREATE TABLE run_state (
  tenant_id gate_tenant_id NOT NULL,
  run_id text NOT NULL,
  agent_id text NOT NULL,
  tainted boolean NOT NULL DEFAULT false,
  first_seen timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, run_id),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id)
);

CREATE TABLE reconciliations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id gate_tenant_id NOT NULL,
  draft_id text NOT NULL,
  attempt_n integer NOT NULL,
  method text NOT NULL CHECK (method IN ('probe', 'human')),
  outcome text NOT NULL,
  evidence jsonb,
  actor_id text,
  reason text,
  at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, draft_id, attempt_n) REFERENCES attempts (tenant_id, draft_id, n)
);

-- Row-level security (SEC-6). An unset or empty gate.tenant_id matches nothing: zero rows, no error.
-- FORCE makes the policies apply to the table owner too (a single-DATABASE_URL deployment);
-- withTenantTx also switches to gate_app for every transaction.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants
  USING (id = current_setting('gate.tenant_id', true))
  WITH CHECK (id = current_setting('gate.tenant_id', true));

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['agents', 'upstreams', 'tools', 'policy_versions', 'drafts', 'draft_revisions',
                           'draft_comments', 'decisions', 'attempts', 'run_state', 'reconciliations'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_setting(''gate.tenant_id'', true)) '
      'WITH CHECK (tenant_id = current_setting(''gate.tenant_id'', true))', t);
  END LOOP;
END
$$;

-- Grants (M1 D7): no DELETE or TRUNCATE anywhere; append-only tables get INSERT and SELECT only.
GRANT SELECT, INSERT, UPDATE ON tenants, agents, upstreams, tools, drafts, attempts, run_state TO gate_app;
GRANT SELECT, INSERT ON policy_versions, draft_revisions, draft_comments, decisions, reconciliations TO gate_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO gate_app;

-- migrate:down
DROP TABLE reconciliations, run_state, attempts, decisions, draft_comments, draft_revisions, drafts,
  policy_versions, tools, upstreams, agents, tenants;
DROP DOMAIN gate_sha256;
DROP DOMAIN gate_tenant_id;
