# M13: Response tiers
Package: `packages/gate` (`src/tiers`: tier selection, the Tasks view of a draft, `tasks/get` and `tasks/cancel`), plus the shipped Agent Skill `packages/gate/skills/agent-drafthold/SKILL.md`.
Requirements: TASK-5 / DRAFT-10 (the run learns of the decision and result through Tasks status), COMM-2 (a change request is visible in the task's status), HLD 6.3 (tiers). Gate invariants 9, 10, 14.
V-tests fed: **V9** part (the client matrix: a Tasks client, a text client and a legacy client each get the right reply). Recorded client cassettes are M16.

Branch `m13-tiers`, cut from `main` after M12 (committed as 1221a36).

## Purpose
Let a client that speaks MCP Tasks see a held call as a running task it can poll and cancel, ending with the real upstream result, while every other client keeps the text reply. Ship a short skill that teaches any agent what to do with a draft.

## Decisions (mine, for later review)
| # | Decision | Reason |
|---|---|---|
| D1 | **Tier per request**: the Tasks tier when that request's `_meta` client capabilities include `extensions["io.modelcontextprotocol/tasks"]` (read on every request, never cached; spike S1), else the text tier. Legacy-era requests carry no per-request capabilities and get the text tier. The draft's `tier` column records the tier it was created with | HLD 4, 6.3; S1 |
| D2 | **Tasks reply** for a new or replayed draft: `{ resultType: "task", taskId: <draft id>, status, statusMessage, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs: 5000, _meta: { "ai.aatra.gate/draft": { draft_id, approval_url, retry_allowed: false } } }`. *(Review:)* `ttlMs` is how long the task is kept, from creation (the decision window plus 7 days of result retention), so it never reads 0 while the task is live; every working message says how to check and "Do not retry"; a replayed call returns the same task with its comment or result, from one loader shared with `tasks/get`. The server declares the extension in its capabilities | HLD 6.3; S1 shape |
| D3 | **Status mapping** (never `input_required`: Claude Code cancels those in headless runs, and the approver is often not the agent's user): `pending`, `approved`, `executing`, `approval_lapsed`, `blocked_tool_changed` → `working` with a message (awaiting approval with the link; approved and running; needs re-approval); `changes_requested` → `working`, message "changes requested" plus the reviewer's comment and "use gate_revise_draft"; `unknown` → `working` ("outcome unknown; a person will reconcile; do not retry"); `succeeded`, `reconciled_succeeded` → `completed` with `result` = the upstream `CallToolResult` (or a text result saying it ran when no result is stored); `failed`, `rejected`, `expired`, `withdrawn`, `abandoned`, `reconciled_failed` → `completed` with an `isError: true` result that says it did not run (or, for failed, that the upstream refused). `failed` (the task status) is never used: it is reserved for JSON-RPC errors | HLD 6.3 |
| D4 | **`tasks/get { taskId }`** reads the draft through the principal's scope (M7 D6): another agent's or user's id reads as not found (JSON-RPC `-32602`), like a missing one | Gate invariant 10 |
| D5 | **`tasks/cancel { taskId }`** withdraws a `pending` or `changes_requested` draft (M7 `withdrawDraft`, audited); in any other state it changes nothing and returns the current task (a logged no-op, as HLD 6.3 says) | HLD 6.3 |
| D6 | **URL elicitation is deferred.** It needs proof that the browser user is the agent's user (`same_user_approval`), which needs the OIDC approver login deferred in M9. Recorded in the traceability as not built | Fail safe: no tier that relies on an identity the gate cannot check |
| D7 | **Agent Skill** `skills/agent-drafthold/SKILL.md` (and a system-prompt snippet in it): a draft reply means NOT executed; report the id and link; never retry the call; check with `gate_draft_status` or `gate_draft_wait`; on changes requested, revise with `gate_revise_draft`; `unknown` means a person will reconcile. Checked by the wording test | HLD 6.3 |

## Public interface
```ts
// packages/gate/src/tiers
export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
export function wantsTasks(envelope: unknown): boolean;
export interface TaskView { taskId: string; status: "working" | "completed"; statusMessage: string; createdAt: string; lastUpdatedAt: string; ttlMs: number; pollIntervalMs: number; result?: CallToolResult }
export function taskView(d: DraftRow, extra: { url: string; comment?: string; result?: unknown; now: Date }): TaskView;
```

## Invariants
1. No reply in any tier says or implies a draft ran before it did; no task is ever `input_required` (gate invariant 14).
2. A task is visible and cancellable only by the principal that owns the draft (gate invariant 10).
3. Cancel can only withdraw an undecided draft; no tier can approve (gate invariant 9).

## Acceptance cases
| # | Given | When | Then | Layer |
|---|---|---|---|---|
| 1 | Envelopes | `wantsTasks` | true only with the extension in client capabilities | unit |
| 2 | Every draft status | `taskView` | the mapping in D3; never `input_required`; texts pass the wording rule | unit |
| 3 | **V9 Tasks client**: a modern request declaring Tasks | a held call | `resultType: "task"`, `status: "working"`, `taskId` = draft id, `ttlMs` > 0; the draft's tier is `tasks` | int |
| 4 | **V9 text client**: the SDK client without Tasks; **legacy client** | a held call | the text tier reply (M7) | int |
| 5 | A Tasks draft | approve, execute, `tasks/get` | `working` while pending; `completed` with the upstream result after | int |
| 6 | A Tasks draft with changes requested | `tasks/get` | `working`, the reviewer comment and "gate_revise_draft" in the message | int |
| 7 | Rejected | `tasks/get` | `completed` with an `isError` result saying it did not run | int |
| 8 | Pending; then approved | `tasks/cancel` | withdrawn and audited; then a no-op returning the current task | int |
| 9 | Another agent's task id | `tasks/get`, `tasks/cancel` | not found; nothing changes | int |
| 11 | *(review)* An approved draft | `tasks/cancel` | not withdrawn; it still runs | int |
| 12 | *(review)* A held call replayed after changes were requested | `tools/call` again | the same task, with the reviewer comment | int |
| 13 | *(review)* A database failure | `tasks/get` | a fixed error, no database text | int |
| 10 | The shipped skill | wording check | says NOT executed, do not retry, names the gate tools; no banned words | unit |

## Out of scope
URL elicitation (D6); recorded client cassettes and the full client matrix (M16); `tasks/list`; Tasks status notifications pushed to the client.

## Review log
One combined round (code review at medium plus the invariant reviewer). Fixed findings got a test.

- **R1 (invariant review, medium), fixed:** several task messages lacked "Do not retry" and how to check, and the Tasks reply had no `retry_allowed: false`. Every working message now says both, and every task carries `_meta["ai.aatra.gate/draft"]` with the id, link and `retry_allowed: false`. The M13-2 table asserts the required phrases, not only the banned words.
- **R2 (invariant review, medium), fixed:** no test cancelled an approved draft. M13-11: it stays approved and runs.
- **R3 (code review, important), fixed:** a replayed held call from a Tasks client lost the stored result and the reviewer comment. One loader (`taskExtras`) serves `tools/call` and `tasks/get`. Test M13-12.
- **R4 (code review, important), fixed:** a database failure in `tasks/get` or `tasks/cancel` could reach the agent as SQL text. Now a fixed error. Test M13-13.
- **R5 (code review, important), fixed:** `ttlMs` reached 0 once `decide_by` passed, even for a live task, so a client could stop polling. Now the task's lifetime from creation. **Test change:** M13-2 now expects the lifetime (window plus 7 days) instead of the time left to decide.
- **Nits fixed:** `failed` no longer claims the call was sent (it covers not-sent failures too); stored results are shown for `reconciled_succeeded` and `failed`; `succeeded` without a stored result no longer says "confirmed afterwards"; the draft URL is built in one place; the skill lists every status (and `approved` no longer reads as running) and its `gate_draft_wait` line is consistent.
- **Recorded (Low):** a `tasks/cancel` on a decided draft is a no-op but is not logged (D5 says logged); URL elicitation deferred (D6).

## DoD
- [x] every case has a named test
- [x] pnpm check and pnpm test:int green
- [x] both reviews clean or reasoned
- [x] no skipped tests, no TODO without an issue
- [x] exported types have TSDoc
- [x] traceability updated, V-tests present
- [x] model-facing text passes the wording rule
- [x] changeset added
