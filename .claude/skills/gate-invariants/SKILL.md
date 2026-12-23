---
name: gate-invariants
description: The non-negotiable safety rules of agent-drafthold. Use when writing or reviewing code in drafts, decisions, executor, reconciler, policy, audit, auth or any model-facing text.
---

# Gate invariants

A change that breaks one of these is a bug, whatever the tests say. Source: `docs/plan/02-high-level-design.md` (sections 5 to 9).

1. **At most once.** The executor never calls an upstream for an attempt whose row is already `in_flight`. On recovery it returns `unknown`.
2. **Unknown is never retried blindly.** Only an authoritative `not_found` probe or a human with a reason can start attempt n+1, and it reuses the same idempotency key.
3. **Intent before dispatch.** The `in_flight` attempt row is committed before the upstream call starts.
4. **Dispatch steps do not retry** (`retriesAllowed: false`) unless the tool is policy-marked idempotent or a provider idempotency key is injected.
5. **Every state change is a guarded CAS plus its audit event in the same transaction.** No status update without `WHERE status = <expected>`; zero rows updated means someone else won, and the code must handle it.
6. **The idempotency key is `sha256(draft_id || revision_no)`** and is computed in one place.
7. **Approval binds** `(draft_id, revision, args_final_hash, tool_fingerprint, policy_version)`. The executor checks the fingerprint at reserve time and blocks on change.
8. **Default is `draft`.** An unknown side-effect class is never `auto`. Annotations relax policy only on upstreams the operator marked `trusted`. Operator rules win.
9. **No approve path over MCP.** No `gate_*` tool can approve, reject or edit on the approver's behalf. Approvers use a separate credential.
10. **Identity comes from verified credentials.** `tenant_id`, `agent_id`, `user_id` come from the token or config. `run_id` and anything in `_meta` are attribution only, never authorization.
11. **The agent's token is never forwarded upstream.**
12. **Tenant isolation twice:** an app-level tenant filter and Postgres RLS. Every query runs with `gate.tenant_id` set.
13. **Secrets and bodies:** args and results are stored encrypted; audit, logs and spans get field-path redacted values. Never log raw args.
14. **Wording rule:** model-facing text for a draft says "NOT executed", gives the draft id and link, says how to check, says "do not retry", and sets `retry_allowed: false`. Never use "guaranteed", "secure" or "prevents" unqualified in user-facing copy.

## Reviewer checklist
For each changed function that touches a draft, attempt, decision or audit row, answer: which invariant applies, and where in the diff is it upheld? If you cannot point to the line, report it.
