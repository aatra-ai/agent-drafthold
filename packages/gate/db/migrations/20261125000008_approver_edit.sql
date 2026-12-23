-- migrate:up
-- M8: let an approver's edit become the approved revision in one guarded step (see M8 D7).
-- The rest of drafts_guard() is unchanged from migration 3.
CREATE OR REPLACE FUNCTION drafts_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  entering_approved boolean;
  decision_edge boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' THEN
      RAISE EXCEPTION 'drafts are created as pending, not %', NEW.status USING ERRCODE = 'check_violation';
    END IF;
    NEW.lapse_at := NULL;
    NEW.approved_revision := NULL;
    NEW.approved_policy_version := NULL;
    NEW.decided_at := NULL;
    NEW.decided_by := NULL;
    NEW.decision_reason := NULL;
    RETURN NEW;
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT EXISTS (
    SELECT 1 FROM public.draft_status_transitions
    WHERE from_status = OLD.status AND to_status = NEW.status
  ) THEN
    RAISE EXCEPTION 'draft status change % -> % is not allowed', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  entering_approved := NEW.status = 'approved' AND OLD.status <> 'approved';
  decision_edge := NEW.status IS DISTINCT FROM OLD.status
    AND NEW.status IN ('approved', 'rejected', 'changes_requested');

  IF (NEW.id, NEW.tenant_id, NEW.agent_id, NEW.run_id, NEW.user_id, NEW.upstream_id, NEW.tool,
      NEW.side_effect_class, NEW.tier, NEW.dedupe_key, NEW.callback_url, NEW.created_at,
      NEW.decide_by, NEW.execute_within, NEW.policy_version, NEW.rule_id)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.agent_id, OLD.run_id, OLD.user_id, OLD.upstream_id, OLD.tool,
      OLD.side_effect_class, OLD.tier, OLD.dedupe_key, OLD.callback_url, OLD.created_at,
      OLD.decide_by, OLD.execute_within, OLD.policy_version, OLD.rule_id) THEN
    RAISE EXCEPTION 'draft identity, request and wait fields cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.approved_revision, NEW.tool_fingerprint, NEW.approved_policy_version)
     IS DISTINCT FROM (OLD.approved_revision, OLD.tool_fingerprint, OLD.approved_policy_version)
     AND NOT entering_approved THEN
    RAISE EXCEPTION 'approval-bound draft fields change only on an edge into approved'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.decided_at, NEW.decided_by, NEW.decision_reason)
     IS DISTINCT FROM (OLD.decided_at, OLD.decided_by, OLD.decision_reason)
     AND NOT decision_edge THEN
    RAISE EXCEPTION 'decision fields change only on a decision edge' USING ERRCODE = 'check_violation';
  END IF;
  -- M8 D7: an approver may edit and approve in one step (pending -> approved at n+1), but only when revision
  -- n+1 exists and an approver wrote it; the agent's revise edge is unchanged.
  IF NEW.current_revision IS DISTINCT FROM OLD.current_revision
     AND NOT (NEW.current_revision = OLD.current_revision + 1
              AND ((OLD.status = 'changes_requested' AND NEW.status = 'pending')
                   OR (OLD.status = 'pending' AND NEW.status = 'approved'
                       AND EXISTS (SELECT 1 FROM public.draft_revisions r
                                   WHERE r.tenant_id = NEW.tenant_id AND r.draft_id = NEW.id
                                     AND r.revision_no = NEW.current_revision AND r.author_type = 'approver')))) THEN
    RAISE EXCEPTION 'current_revision changes only on revise or an approver edit, by one' USING ERRCODE = 'check_violation';
  END IF;
  IF decision_edge THEN
    IF NEW.decided_by IS NULL OR NEW.decided_by = '' THEN
      RAISE EXCEPTION 'a decision must name who decided' USING ERRCODE = 'check_violation';
    END IF;
    -- The database clock at this statement (not the transaction start, which may be long before after
    -- waiting on locks), never a caller's value: approvals cannot be back- or forward-dated.
    NEW.decided_at := clock_timestamp();
  END IF;
  IF NEW.tool_fingerprint IS DISTINCT FROM OLD.tool_fingerprint
     AND NOT (OLD.status = 'blocked_tool_changed' AND NEW.status = 'approved') THEN
    RAISE EXCEPTION 'the tool fingerprint changes only on re-confirmation' USING ERRCODE = 'check_violation';
  END IF;
  IF entering_approved THEN
    IF NEW.approved_revision IS DISTINCT FROM NEW.current_revision THEN
      RAISE EXCEPTION 'an approval must bind the current revision' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.approved_policy_version IS NULL OR NEW.approved_policy_version = '' THEN
      RAISE EXCEPTION 'an approval must bind a policy version' USING ERRCODE = 'check_violation';
    END IF;
    NEW.lapse_at := CASE WHEN NEW.execute_within IS NULL THEN NULL ELSE NEW.decided_at + NEW.execute_within END;
  ELSIF NEW.lapse_at IS DISTINCT FROM OLD.lapse_at THEN
    RAISE EXCEPTION 'lapse_at is set only when a draft is approved' USING ERRCODE = 'check_violation';
  END IF;
  -- Leaving a decided state (an approval lapses or its tool changed; a revision answers a change request)
  -- clears the decision, so the next decision must name its own approver, reason and policy version
  -- rather than inherit the previous one (an UPDATE that omits a column keeps its old value) (review R4-1).
  IF (OLD.status = 'approved' AND NEW.status IN ('approval_lapsed', 'blocked_tool_changed'))
     OR (OLD.status = 'changes_requested' AND NEW.status = 'pending') THEN
    NEW.decided_by := NULL;
    NEW.decided_at := NULL;
    NEW.decision_reason := NULL;
    NEW.approved_policy_version := NULL;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

-- migrate:down
CREATE OR REPLACE FUNCTION drafts_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  entering_approved boolean;
  decision_edge boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' THEN
      RAISE EXCEPTION 'drafts are created as pending, not %', NEW.status USING ERRCODE = 'check_violation';
    END IF;
    NEW.lapse_at := NULL;
    NEW.approved_revision := NULL;
    NEW.approved_policy_version := NULL;
    NEW.decided_at := NULL;
    NEW.decided_by := NULL;
    NEW.decision_reason := NULL;
    RETURN NEW;
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT EXISTS (
    SELECT 1 FROM public.draft_status_transitions
    WHERE from_status = OLD.status AND to_status = NEW.status
  ) THEN
    RAISE EXCEPTION 'draft status change % -> % is not allowed', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  entering_approved := NEW.status = 'approved' AND OLD.status <> 'approved';
  decision_edge := NEW.status IS DISTINCT FROM OLD.status
    AND NEW.status IN ('approved', 'rejected', 'changes_requested');

  IF (NEW.id, NEW.tenant_id, NEW.agent_id, NEW.run_id, NEW.user_id, NEW.upstream_id, NEW.tool,
      NEW.side_effect_class, NEW.tier, NEW.dedupe_key, NEW.callback_url, NEW.created_at,
      NEW.decide_by, NEW.execute_within, NEW.policy_version, NEW.rule_id)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.agent_id, OLD.run_id, OLD.user_id, OLD.upstream_id, OLD.tool,
      OLD.side_effect_class, OLD.tier, OLD.dedupe_key, OLD.callback_url, OLD.created_at,
      OLD.decide_by, OLD.execute_within, OLD.policy_version, OLD.rule_id) THEN
    RAISE EXCEPTION 'draft identity, request and wait fields cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.approved_revision, NEW.tool_fingerprint, NEW.approved_policy_version)
     IS DISTINCT FROM (OLD.approved_revision, OLD.tool_fingerprint, OLD.approved_policy_version)
     AND NOT entering_approved THEN
    RAISE EXCEPTION 'approval-bound draft fields change only on an edge into approved'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.decided_at, NEW.decided_by, NEW.decision_reason)
     IS DISTINCT FROM (OLD.decided_at, OLD.decided_by, OLD.decision_reason)
     AND NOT decision_edge THEN
    RAISE EXCEPTION 'decision fields change only on a decision edge' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.current_revision IS DISTINCT FROM OLD.current_revision
     AND NOT (OLD.status = 'changes_requested' AND NEW.status = 'pending'
              AND NEW.current_revision = OLD.current_revision + 1) THEN
    RAISE EXCEPTION 'current_revision changes only on revise, by one' USING ERRCODE = 'check_violation';
  END IF;
  IF decision_edge THEN
    IF NEW.decided_by IS NULL OR NEW.decided_by = '' THEN
      RAISE EXCEPTION 'a decision must name who decided' USING ERRCODE = 'check_violation';
    END IF;
    -- The database clock at this statement (not the transaction start, which may be long before after
    -- waiting on locks), never a caller's value: approvals cannot be back- or forward-dated.
    NEW.decided_at := clock_timestamp();
  END IF;
  IF NEW.tool_fingerprint IS DISTINCT FROM OLD.tool_fingerprint
     AND NOT (OLD.status = 'blocked_tool_changed' AND NEW.status = 'approved') THEN
    RAISE EXCEPTION 'the tool fingerprint changes only on re-confirmation' USING ERRCODE = 'check_violation';
  END IF;
  IF entering_approved THEN
    IF NEW.approved_revision IS DISTINCT FROM NEW.current_revision THEN
      RAISE EXCEPTION 'an approval must bind the current revision' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.approved_policy_version IS NULL OR NEW.approved_policy_version = '' THEN
      RAISE EXCEPTION 'an approval must bind a policy version' USING ERRCODE = 'check_violation';
    END IF;
    NEW.lapse_at := CASE WHEN NEW.execute_within IS NULL THEN NULL ELSE NEW.decided_at + NEW.execute_within END;
  ELSIF NEW.lapse_at IS DISTINCT FROM OLD.lapse_at THEN
    RAISE EXCEPTION 'lapse_at is set only when a draft is approved' USING ERRCODE = 'check_violation';
  END IF;
  -- Leaving a decided state (an approval lapses or its tool changed; a revision answers a change request)
  -- clears the decision, so the next decision must name its own approver, reason and policy version
  -- rather than inherit the previous one (an UPDATE that omits a column keeps its old value) (review R4-1).
  IF (OLD.status = 'approved' AND NEW.status IN ('approval_lapsed', 'blocked_tool_changed'))
     OR (OLD.status = 'changes_requested' AND NEW.status = 'pending') THEN
    NEW.decided_by := NULL;
    NEW.decided_at := NULL;
    NEW.decision_reason := NULL;
    NEW.approved_policy_version := NULL;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
