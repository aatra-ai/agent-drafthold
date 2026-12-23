# M7: Draft service and text tier
Package: `packages/gate` (`src/drafts`: create, dedupe, revise, withdraw, read; `src/server`: the draft path in `tools/call` and the working `gate_*` tools), plus a `drafts` config section in `packages/core`.
Requirements: DRAFT-1 (validate at creation and on every revision), DRAFT-5 (idempotency key per revision; stored by M1, used by M10), DRAFT-6 (tool-call id dedupe), COMM-2 (agent side of request changes: see comments, revise), COMM-6 (comments append-only). Gate invariants 5, 6, 9, 10, 12, 13, 14.
V-tests fed: **V2** (a write call returns a draft in under 200 ms with `retry_allowed: false`; the upstream receives nothing), V13 agent part (revise after request changes creates revision 2).

Branch `m07-drafts`, cut from `m06-server` (M6 not yet committed by the user; the M7 diff is everything after M6's files).

## Purpose
Turn every `draft` and `confirm` decision into a durable draft that a person can review, and tell the agent clearly that nothing ran. Give the agent the `gate_*` tools to check, wait for, list, withdraw and revise its own drafts, and never a way to approve them.

## Decisions (mine, for later review)
| # | Decision | Reason |
|---|---|---|
| D1 | A `draft` or `confirm` decision creates a draft inside the decision transaction (READ COMMITTED), with `draft.created` audited in the same transaction (invariant 5). `confirm`'s inline wait (HLD 5.4) is not built here: a confirm decision drafts like `draft`, and the rule's `wait` is recorded in the audit payload for M8/M13 | Fail closed; inline confirm needs the decision API |
| D2 | **Validation (DRAFT-1)** with the SDK's `AjvJsonSchemaValidator` against the catalog definition's `inputSchema`, before anything is stored. *(Changed in review:)* args are checked **before policy** for every call to a known tool, so an argument predicate that cannot be evaluated on a malformed value never turns a correctable error into a deny; validators are cached by schema content (bounded, 500) and compiled with `$id` keywords removed, because the SDK engine is process-wide and caches by `$id`. Invalid args return `isError: true` with the validator's message (field paths, never values beyond what Ajv prints for enums) and `structuredContent: { error: "invalid_arguments", retry_allowed: true }`, and audit `call.denied` with `reason: "invalid_arguments"`. Arguments over 256 KiB of canonical JSON are refused the same way. A schema the validator cannot compile is a refusal too (`invalid_schema`), never a pass | "Invalid args store nothing"; a correctable error lets the model fix its call |
| D3 | **Dedupe (DRAFT-6)**: key `tc:` + sha256 of `_meta["ai.aatra.gate/tool_call_id"]` when it is a non-empty string of at most 256 characters; else `fp:` + sha256(canonical `{ tenant, agent, user, upstream, tool, args_hash, bucket }`) with a 10-minute bucket. M1's `createDraft` returns the existing draft on a key match; the reply is the same text with `draft: "existing"` (was `result: "replay"` until M15), audited `draft.replayed`. The same tool-call id with different args is a correctable error (`dedupe_conflict`) | HLD 5.5; per-agent uniqueness is M1's |
| D4 | **Clocks**: new config `drafts: { decide_by_seconds (default 259200, 72 h), execute_within_seconds (default 900) }`. Per-rule values are later | HLD 5.5 two clocks |
| D5 | **Text tier reply** (HLD 6.3, wording rule 6.2): `isError: false`, text "Draft <id> created. This action has NOT been executed. A human must approve it: <url> . Check with gate_draft_status {"draft_id":"<id>"}. Do not retry this call.", `structuredContent: { message (the same text, M15), draft_id, status: "pending_approval", executed: false, retry_allowed: false, approval_url, decide_by, tool, draft: "new" \| "existing" }` (M15 renamed `result: created|replay`: Claude Code shows only structuredContent, and "result: created" read as the tool's result). The URL is `<public_url>/ui/d/<id>` (the page is M9) | V2; the model must not read a draft as success |
| D6 | **Visibility**: a draft is visible to a principal only when tenant, agent and user (null equals null) all match; any other id reads as "not found", the same as a missing one (no existence oracle). Ids must pass `isDraftId` | Invariant 10; draft ids are state handles |
| D7 | **`gate_draft_status`**: `{ draft_id, status, revision, tool, decide_by, created_at, comments }`, where `comments` are the reviewers' comments on the current revision (COMM-2). Text always says whether it has run; until M10 nothing has. **`gate_draft_wait`** (`max_seconds` 1 to 50, default 30): polls every second and returns as soon as the status differs from the one at the start, or at the deadline, honouring cancellation. **`gate_list_my_drafts`** (`status?`, `limit` 1 to 100, default 20): newest first. All three are read-only | HLD 6.1 |
| D8 | **`gate_withdraw_draft(draft_id, reason?)`**: guarded CAS `pending` or `changes_requested` → `withdrawn` plus `draft.withdrawn` (reason at most 500 chars) in one transaction. Other states: `not_withdrawable` with the current status | State machine; invariant 5 |
| D9 | **`gate_revise_draft(draft_id, args, reply?)`**: only from `changes_requested`, with the row locked. Validates `args` against the tool's catalog definition (a tool no longer active is `tool_unavailable`; *(review)* a tool whose fingerprint differs from the draft's is `tool_changed`, fail closed), *(review)* runs policy on the new args (a `deny` is `not_allowed`; the decision and its approvals go into `draft.revised`), inserts revision n+1 (encrypted, AAD per revision), CAS `changes_requested` → `pending` with `current_revision = n+1`, appends the reply as an agent comment on n+1, audits `draft.revised`, all in one transaction. The idempotency key for n+1 differs by construction (`sha256(draft_id ‖ n+1)`, M0) | COMM-2, DRAFT-5 |
| D10 | **Agent rows**: `createGate` inserts any configured agent with no `agents` row (`ON CONFLICT DO NOTHING`), because drafts reference agents. Agents removed from config are left (M15 decides) | M5 carried note; drafts need the foreign key |
| D11 | Meta-tool schemas follow HLD 6.1 (`max_seconds`, `reason`, `args`, `reply`), replacing M6's placeholders | One contract |
| D12 | No meta-tool can approve, reject, edit another's draft or change `decide_by`; an agent comment can only be added through revise (invariant 9, COMM-6 append-only) | Invariant 9 |

Carried into M8: approval requirements (`decision.approval`/`approvals`) are kept in the audit payload of `draft.created` and of each `draft.revised`, not a column. M8 must use the decision of the revision being approved (or re-evaluate) and require all of its approvals (M5 IR32).
Carried into M10: `statusLine` and replay text must say an `executing` or `unknown` draft may have run before those states can occur.

## Public interface
```ts
// packages/gate/src/drafts
export const TOOL_CALL_ID_META_KEY = "ai.aatra.gate/tool_call_id";
export function dedupeKey(input: { principal: Principal; upstreamId: string; tool: string; argsHash: string;
  toolCallId?: unknown; now: Date }): string;
export function validateArgs(schema: unknown, args: unknown): { ok: true } | { ok: false; message: string; code: "invalid_arguments" | "invalid_schema" };
export async function listMyDrafts(c: PoolClient, p: Principal, o: { status?: string; limit: number }): Promise<DraftRow[]>;
export async function getMyDraft(c: PoolClient, p: Principal, id: string): Promise<DraftRow | null>;
export async function reviewerComments(c: PoolClient, tenantId: string, id: DraftId, revision: number): Promise<Comment[]>;
export async function withdrawDraft(c: PoolClient, p: Principal, id: string, reason?: string): Promise<WithdrawResult>;
export async function reviseDraft(c: PoolClient, ring: Keyring, p: Principal, r: { id: string; args: unknown; reply?: string;
  tool: CatalogTool | null }): Promise<ReviseResult>;
// packages/gate/src/server/text.ts
export function draftCreatedResult(d: { id: DraftId; tool: string; decideBy: Date; url: string; replay: boolean }): CallToolResult;
```

## Invariants
1. A `draft`/`confirm` call never reaches an upstream; the draft and `draft.created` commit together before the reply (gate invariants 3 in spirit, 5, 8).
2. Invalid arguments store nothing (no draft, no revision) (DRAFT-1).
3. A retry with the same key returns the same draft, never a second one (DRAFT-6).
4. An agent sees, withdraws and revises only its own drafts (same tenant, agent, user) (gate invariants 10, 12).
5. No `gate_*` tool approves, rejects or edits on a reviewer's behalf (gate invariant 9).
6. Args are stored encrypted; audit rows hold hashes, never args (gate invariant 13).
7. Every draft reply says "NOT been executed", gives the id and link, says how to check, says "Do not retry", and sets `retry_allowed: false` (gate invariant 14).

## Acceptance cases
| # | Given | When | Then | Layer |
|---|---|---|---|---|
| 1 | A `draft` rule | a call with valid args | a `pending` draft row with an encrypted revision 1; `draft.created` audited; reply per D5; upstream call log empty | int |
| 2 | **V2** | the same, timed | reply in under 200 ms after warm-up; `retry_allowed: false`; upstream receives nothing | int |
| 3 | Args that fail the schema; args over 256 KiB | the call | `invalid_arguments`, no draft or revision rows; `call.denied` with the reason | int |
| 4 | A tool-call id | the same call twice | one draft; the second reply has `draft: "existing"`; `draft.replayed` audited | int |
| 5 | The same tool-call id, different args | the second call | `dedupe_conflict`, still one draft | int |
| 6 | No tool-call id | the same call twice within 10 minutes; then with different args | one draft for the pair; a second draft for the different args | int |
| 7 | A `confirm` rule | the call | drafted as in case 1; payload records the action and `wait` | int |
| 8 | A draft of agent A | agent B (or A for another user) asks its status, withdraws or revises it | "not found" for each; nothing changes | int |
| 9 | A pending draft | `gate_withdraw_draft` | `withdrawn`, `draft.withdrawn` with the reason; a second withdraw is `not_withdrawable` | int |
| 10 | **V13 part**: a draft moved to `changes_requested` with a reviewer comment | `gate_draft_status`, then `gate_revise_draft` with valid args and a reply | status shows the comment; revision 2 stored; status `pending`, `current_revision` 2; agent comment on rev 2; `draft.revised` | int |
| 11 | A pending draft; invalid revise args | `gate_revise_draft` | `not_revisable` from `pending`; `invalid_arguments` from `changes_requested` with no new revision | int |
| 12 | A pending draft | `gate_draft_wait` with `max_seconds: 2`, the status changing after 1 s | returns the new status before the deadline; unchanged returns at the deadline | int |
| 13 | Three drafts in two statuses | `gate_list_my_drafts` with and without `status` | own drafts only, newest first, filtered | int |
| 14 | Configured agents without rows | `createGate` | rows exist; a draft can be created | int |
| 15 | Dedupe keys | `dedupeKey` | `tc:` beats `fp:`; bucket boundaries; user and agent change the key; long or empty ids fall back | unit |
| 16 | Schemas | `validateArgs` | valid, invalid (path in the message), uncompilable schema, `$schema` draft-07 | unit |
| 17 | Draft and meta-tool texts | wording check | "NOT been executed", id, link, "Do not retry", `retry_allowed: false`, no banned words; a replay of a withdrawn, rejected or expired draft says it will not run | unit |
| 18 | *(review)* A draft in `changes_requested` | revise with args a `deny` rule matches | `not_allowed`, no revision; a later allowed revise records its own decision in `draft.revised` | int |
| 19 | *(review)* The tool changed and was re-confirmed | revise | `tool_changed`, no revision | int |
| 20 | *(review)* Meta-tool args outside their declared schema | the call | `invalid_arguments` (not silently replaced) | int |

## Out of scope
Approve, reject and request changes, and approver auth (M8); the UI behind the approval link (M9); execution and results (M10); expiry and lapse sweeps (M10); the Tasks and elicitation tiers, and confirm's inline wait (M13); webhooks (M12).

## Review log
One combined round (code review at medium plus the invariant reviewer). Fixed findings got a failing test first.

- **R1 (both reviews, important), fixed:** one process-wide Ajv engine caches by `$id`, so one tool's args could be checked against another tenant's schema with the same `$id`, and every call compiled again (unbounded memory). Now a content-keyed bounded cache, with `$id` keywords removed before compiling. Test M7-16 (same `$id`, different schemas; a property named `$id` is kept). Low, recorded: Ajv's own cache still holds one entry per distinct schema content seen, bounded by catalog churn.
- **R2 (both, important), fixed:** revise skipped policy, so revised args could step around a `deny` and the stored approvals were revision 1's. Revise now runs policy (refuses `deny`) and records the revision's decision and approvals in `draft.revised`. Test M7-18.
- **R3 (code review, important), fixed:** a revision validated against a changed tool kept the old fingerprint. Revise now refuses when the fingerprints differ (`tool_changed`). Test M7-19.
- **R4 (invariant review), fixed:** the M7-17 wording test was missing (my own edit removed it while deleting an M6 test). Restored, plus replay-by-status cases.
- **Found in fixing, D2 changed:** a `deny` rule on an argument made invalid args come back as a deny (uncertain match picks the strictest). Args are now validated before policy. M7-3 covers it.
- **Nits fixed:** replay text follows the draft's status; `invalid_schema` has its own message with no "fix and retry"; withdraw and revise lock the row (both races); a configured tenant with no row is `config_invalid`; meta-tool args are checked against their schemas (M7-20).
- **Recorded (Low):** status/wait/list replies carry no `retry_allowed` or link (they are not call results); M7-2 is named `V2` in the release gate; M7-8 checks the status only, not the absence of audit rows; the withdraw `reason` is free agent text in the audit payload (bounded to 500 chars, not args); `statusLine` for `executing`/`unknown` (carried to M10).

## Test changes (M6 tests changed by M7 behaviour)
M6-7, M6-9, M6-12 and M6-16 asserted the pre-M7 refusal of `draft` decisions and the "not available" meta-tools. They now assert the M7 behaviour with the same strictness (no upstream call; the decided action audited in `draft.created`). `metaToolUnavailableResult` and its unit test were removed with the behaviour.

## DoD
- [x] every case has a named test
- [x] pnpm check and pnpm test:int green
- [x] both reviews clean or reasoned
- [x] no skipped tests, no TODO without an issue
- [x] exported types have TSDoc
- [x] traceability updated, V-tests present
- [x] model-facing text passes the wording rule
- [x] changeset added
