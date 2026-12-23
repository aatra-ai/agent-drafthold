-- migrate:up
-- M12: the notification outbox, filled from the audit chain (D1), and its delivery log (D6, SESS-7).
CREATE TABLE notify_cursor (
  tenant_id gate_tenant_id PRIMARY KEY REFERENCES tenants (id),
  last_seq bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0)
);

CREATE TABLE notifications (
  id text PRIMARY KEY CHECK (id ~ '^n_[0-9A-Za-z_-]{16,64}$'),
  tenant_id gate_tenant_id NOT NULL REFERENCES tenants (id),
  draft_id text NOT NULL,
  -- The audit event it came from; null for reminders (D7).
  audit_seq bigint,
  kind text NOT NULL CHECK (kind ~ '^[a-z_.0-9]{1,64}$'),
  target text NOT NULL CHECK (target IN ('approver_webhook', 'approver_email', 'callback')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_at timestamptz NOT NULL DEFAULT now(),
  last_status integer,
  last_error text CHECK (last_error IS NULL OR length(last_error) <= 200),
  envelope jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  FOREIGN KEY (tenant_id, draft_id) REFERENCES drafts (tenant_id, id)
);
-- Exactly once per event and target (D1), and once per reminder kind and target (D7).
CREATE UNIQUE INDEX notifications_event_once ON notifications (tenant_id, audit_seq, target) WHERE audit_seq IS NOT NULL;
CREATE UNIQUE INDEX notifications_reminder_once ON notifications (tenant_id, draft_id, kind, target) WHERE audit_seq IS NULL;
CREATE INDEX notifications_due ON notifications (tenant_id, next_at) WHERE status = 'pending';

ALTER TABLE notify_cursor ENABLE ROW LEVEL SECURITY;
ALTER TABLE notify_cursor FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON notify_cursor
  USING (tenant_id = current_setting('gate.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('gate.tenant_id', true));
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON notifications
  USING (tenant_id = current_setting('gate.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('gate.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON notify_cursor, notifications TO gate_app;

-- migrate:down
DROP TABLE notifications;
DROP TABLE notify_cursor;
