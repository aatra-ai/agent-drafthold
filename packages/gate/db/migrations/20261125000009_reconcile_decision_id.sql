-- migrate:up
-- M11 D6: a human reconcile action is exactly once per decision id (double clicks, retried requests).
ALTER TABLE reconciliations ADD COLUMN decision_id text CHECK (decision_id IS NULL OR decision_id ~ '^[A-Za-z0-9._:-]{1,128}$');
CREATE UNIQUE INDEX reconciliations_decision_id ON reconciliations (tenant_id, decision_id) WHERE decision_id IS NOT NULL;

-- M11 review: whether the marker was embedded in this attempt's call; only then can a probe's
-- "not found" be authoritative.
ALTER TABLE attempts ADD COLUMN marker_embedded boolean;

-- migrate:down
ALTER TABLE attempts DROP COLUMN marker_embedded;
DROP INDEX reconciliations_decision_id;
ALTER TABLE reconciliations DROP COLUMN decision_id;
