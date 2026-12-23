-- migrate:up
-- M14 D1: the W3C trace context of the call that created the draft, so approval, execution and reconcile spans
-- can link to it. Set at insert, never changed; ids only, no values from the call.
ALTER TABLE drafts ADD COLUMN trace_context text
  CHECK (trace_context IS NULL OR trace_context ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$');

CREATE FUNCTION drafts_trace_context_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.trace_context IS DISTINCT FROM OLD.trace_context THEN
    RAISE EXCEPTION 'a draft''s trace context cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER drafts_trace_context_fixed BEFORE UPDATE ON drafts
  FOR EACH ROW EXECUTE FUNCTION drafts_trace_context_fixed();

-- migrate:down
DROP TRIGGER drafts_trace_context_fixed ON drafts;
DROP FUNCTION drafts_trace_context_fixed();
ALTER TABLE drafts DROP COLUMN trace_context;
