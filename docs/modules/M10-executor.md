# M10: Executor
Package: `packages/gate` (`src/executor`: DBOS workflow, steps, sweeps, fault hooks; draft results in `gate_draft_status`), plus wiring in `createGate` and the M8 decide path.
Requirements: DUR-1 (at most once), DUR-3 (intent before dispatch), DUR-4 (explicit executing state; unknown is never retried blindly), DUR-6 (idempotency key per revision, injected), DUR-8 (lapse), DRAFT-2 (human-approved origin, same pipeline), DRAFT-5, TOOL-3 (executed_as recorded). Gate invariants 1 to 7, 13.
V-tests fed: **V3** (an approver edit 500 → 50 reaches the upstream as 50, exactly once), **V5** (kill the worker at a, b, c; restart), **V7** (a tool changed after approval blocks execution), **V8** (a draft not decided by `decide_by` expires, and `gate_draft_status` says so).

Branch `m10-executor`, cut from `m09-ui` (M6 to M9 not yet committed).

## Purpose
Run every approved draft exactly once, or say honestly that its outcome is unknown, even when the process dies at any point. Only an approved, unexpired draft whose tool is unchanged is ever dispatched, with the idempotency key of its approved revision.

## Decisions (mine, for later review)
| # | Decision | Reason |
|---|---|---|
| D1 | **DBOS 5.5.0** (released 10 Nov 2026, 15 days old; spike S2 used 5.4.0). System database: the gate database's name plus `_dbos` on the same server, created by DBOS. One workflow `exec` with id `exec:<tenant>:<draft_id>`; a queue `exec` with `partitionConcurrency: 1` and the partition key `<tenant>:<upstream>` (one write at a time per upstream), *(review)* the workflow id alone deduplicates (no `deduplicationID` is passed), and it carries the approval's `decided_at` so a re-approval gets a new workflow | HLD 5.7; S2 |
| D2 | **Roles**: `createExecutor` launches DBOS in the process (the `all` role). Approving a draft enqueues it after the decision commits; a **dispatch sweep** (with the other sweeps, every `sweepEveryMs`: 30 s in production, 2 s in the demo) enqueues any `approved` draft, so a crash between commit and enqueue only delays it. Enqueuing an id twice returns the existing workflow | No outbox table; the draft row is the outbox |
| D3 | **Step 1, reserve + intent** (one tenant transaction, committed before any call; invariant 3): lock the draft; it must be `approved` (else stop, no change); if `lapse_at` has passed (database clock), CAS to `approval_lapsed` plus `draft.lapsed` and stop; if the catalog tool is missing, unlisted, quarantined or its fingerprint differs from the draft's, CAS to `blocked_tool_changed` plus `draft.blocked_tool_changed` and stop (V7); else CAS `approved → executing`, insert attempt n (n = attempts + 1) with `idempotency_key = idempotencyKey(draft, approved_revision)` (invariant 6), `origin: human_approved`, `executed_as: service`, `execute_as_reason: "v0.1 runs with the upstream's configured service credential"`, `status: in_flight`, executor id; audit `exec.started` | HLD 5.7 steps 1 and 2; DRAFT-2, TOOL-3 |
| D4 | **Step 2, dispatch** (DBOS step, `retriesAllowed: false`): first a committed guard `UPDATE attempts SET dispatch_started_at = clock_timestamp() WHERE … AND dispatch_started_at IS NULL`; zero rows means an earlier run of this step started, so return `unknown` **without calling** (invariant 1; S2). Then decrypt the approved revision's args, inject the key, and call through M4's pool with the reviewed definition | Invariants 1, 4 |
| D5 | **Injection** from `upstreams[].tools.<name>.idempotency.mode`: `none` (default), `meta` (`_meta["ai.aatra.gate/idempotency_key"]`, M4 pool), `arg` (`idempotency.name` set to the key in the args). `header` is refused at startup as not supported yet (the pool takes no per-call headers, by design) | DUR-6; fail closed on an unknown mode |
| D6 | **Outcome mapping** (record step input): a result with `isError: false` → `succeeded`; `isError: true` or a JSON-RPC error response → `failed` (the upstream said no; kept as the error); `upstream_unavailable` (no connection was made, nothing sent) → `failed` with `error.reason: "not_sent"`; anything else (timeout, abort, broken stream, a crash detected by the guard) → `unknown` | HLD 5.7 step 4 |
| D7 | **Step 3, record** (one transaction): the attempt gets its status, `finished_at`, `response_enc` (the `CallToolResult`, encrypted with AAD `attempt:<draft>:<n>`) or `error` (*(review)* code and reason only: an upstream message may echo argument values); the draft CAS `executing → succeeded \| failed \| unknown`; audit `exec.succeeded \| exec.failed \| exec.unknown` with hashes only. Unknown drafts wait for M11's reconciler or a person; **nothing here retries them** (invariant 2) | DUR-4 |
| D8 | **Sweeps** (every 30 s, per configured tenant, guarded CAS plus audit in one transaction each): `pending`/`changes_requested` past `decide_by` → `expired` (`draft.expired`; V8); `approved` past `lapse_at` → `approval_lapsed` (`draft.lapsed`). A lapsed draft can be approved again (M8), which enqueues it again under a new workflow id suffix (`:<decided_at epoch ms>`) | DUR-8; HLD 9 |
| D9 | **Agent side**: `gate_draft_status` for a `succeeded` draft returns the upstream result verbatim in `structuredContent.result` (decrypted) and says it ran; `failed` says the upstream refused and gives the error; `executing` and `unknown` say it **may have run** and must not be retried (M7 carried note) | HLD 6.1 |
| D12 | *(review)* **No stuck drafts**: reserve is idempotent (a re-run after a crash between its commit and its DBOS checkpoint continues its own unstarted attempt); reserve and record retry with backoff (both are safe to repeat); dispatch never throws after claiming the guard (a failure before sending is `failed`, `not_sent`) and re-checks the tool (changed means `failed`, `not_sent`, never a call); every path takes the tenant audit lock before the draft row lock; the sweeps select expiry, lapse and dispatch separately, each with its own limit | Code and invariant reviews |
| D10 | **Fault hooks** `fault(point)` in `src/executor/fault.ts`: a no-op unless `NODE_ENV=test` and `GATE_FAULT=<point>`; then it prints `FAULT_REACHED <point>` and blocks. Points: `in_reserve_after_commit` *(review)*, `after_reserve`, `in_dispatch_after_send` (the fake upstream has received the call), `after_dispatch_before_record` | S2 crash harness |
| D11 | **Crash harness** `test/crash/`: a child worker process (same config, stable executor id) is killed with SIGKILL at each point, then restarted, and the test asserts the upstream call count, the final draft and attempt status and the audit events: (a) `after_reserve` → executes once after restart, `succeeded`; (b) `in_dispatch_after_send` → `unknown`, the upstream saw exactly one call, nothing re-sent; (c) `after_dispatch_before_record` → `succeeded` from the checkpoint, one call. 3 iterations per point in `test:int`; `CRASH_ITERATIONS` raises it (CI nightly 100) | Plan: "100 runs each" is the nightly setting |

## Public interface
```ts
// packages/gate/src/executor
export interface ExecutorDeps { db: Pool; config: GateConfig; keyring: Keyring; catalog: Catalog; systemDatabaseUrl: string; executorId: string; sweepEveryMs?: number }
export interface Executor { enqueue(tenantId: string, draftId: DraftId): Promise<void>; sweep(): Promise<void>; close(): Promise<void> }
export async function createExecutor(deps: ExecutorDeps): Promise<Executor>;
export function classifyOutcome(r: { result?: CallToolResult; error?: unknown }): { status: "succeeded" | "failed" | "unknown"; error?: { code: string; message: string; reason?: string } };
export function injectIdempotency(mode: InjectionConfig, args: Record<string, unknown>, key: string): { args: Record<string, unknown>; metaKey?: string };
// GateDeps gains `executor?: Executor` (approvals enqueue through it)
```

## Invariants
1. No upstream call for an attempt whose dispatch guard was already set; recovery returns `unknown` (gate invariant 1).
2. `unknown` is never retried by this module (gate invariant 2).
3. The `in_flight` attempt commits before the call (gate invariant 3).
4. Dispatch has no retries (gate invariant 4).
5. Every status change is a guarded CAS plus its audit event in one transaction (gate invariant 5).
6. The key is `idempotencyKey(draft_id, approved_revision)` from M0 only (gate invariant 6).
7. Only `approved`, unlapsed drafts with an unchanged, active tool are dispatched (gate invariant 7).
8. Results are stored encrypted; audit holds hashes (gate invariant 13).

## Acceptance cases
| # | Given | When | Then | Layer |
|---|---|---|---|---|
| 1 | Results and errors | `classifyOutcome` | succeeded; isError → failed; JSON-RPC error → failed; not sent → failed `not_sent`; timeout or other → unknown | unit |
| 2 | Modes | `injectIdempotency` | none unchanged; meta returns the key for `_meta`; arg sets the named field; a missing `name` for arg throws | unit |
| 3 | Config with `idempotency: { mode: header }` | `createExecutor` | `config_invalid` | int |
| 4 | **V3**: transfer drafted with 500, approver edits to 50 and approves | executor runs | upstream receives `amount: 50` exactly once, with `_meta` idempotency key = `idempotencyKey(draft, 2)`; attempt `succeeded`; draft `succeeded`; `exec.started` and `exec.succeeded` | int |
| 5 | A succeeded draft | the agent's `gate_draft_status` | result verbatim; text says it ran | int |
| 6 | An upstream returning `isError: true` | execution | draft and attempt `failed`; error kept; status text says the upstream refused | int |
| 7 | An attempt whose dispatch guard is already set | dispatch | `unknown`, upstream not called | int |
| 8 | **V7**: approved draft, then the tool changes (re-listed, then confirmed with a new fingerprint) | execution | `blocked_tool_changed` with audit; upstream not called; M8 re-confirm then runs it | int |
| 9 | Approved, `lapse_at` passed | execution or sweep | `approval_lapsed`, `draft.lapsed`; not called | int |
| 10 | **V8**: pending past `decide_by` | sweep | `expired`, `draft.expired`; `gate_draft_status` says expired, not executed | int |
| 11 | An approval whose enqueue was lost | dispatch sweep | executed once | int |
| 12 | The same draft enqueued twice | both | one workflow, one call | int |
| 13 | **V5 (a)** kill at `after_reserve` | restart | executes once; `succeeded` | int (crash) |
| 14 | **V5 (b)** kill at `in_dispatch_after_send` | restart | `unknown`; upstream saw one call; no second call | int (crash) |
| 15 | **V5 (c)** kill at `after_dispatch_before_record` | restart | `succeeded` from the checkpoint; one call | int (crash) |
| 12a | *(review)* **V5 (a0)** kill at `in_reserve_after_commit` (committed, not checkpointed) | restart | executes once; `succeeded` | int (crash) |
| 17 | `result_ref_path` | `downstreamRef` | reads `structuredContent` by path; malformed paths refused | unit |
| 18 to 28 | *(review)* the steps called directly | reserve, dispatch, record, latestResult, sweepTenant | every branch, including the crash and not-sent paths, in-process (100% branch coverage for `executor/`) | int |
| 16 | The `idempotency: { mode: arg, name: request_id }` setting | execution | the upstream sees `request_id` equal to the key | int |

## Out of scope
The reconciler, probes and the human reconcile actions (M11); webhooks (M12); Tasks status mapping (M13); the separate `worker` and `serve` CLI roles (M15); `execute_as: requester | approver` (v0.2); header injection; per-upstream rate limits (later).

## Review log
One combined round (code review at medium plus the invariant reviewer). Fixed findings got a failing test first; the new crash point was shown to fail against the old reserve before the fix.

- **R1 (both, important), fixed:** a crash after reserve committed but before DBOS checkpointed it left the draft `executing` forever (the re-run saw `executing` and stopped). Reserve now continues its own unstarted attempt; the crash harness gained the point `in_reserve_after_commit` (V5 a0), which fails without the fix. **Test change:** M10-18 had asserted that a second reserve stops; it now asserts the re-run returns the same attempt, and stops only once dispatch has started.
- **R2 (both, important), fixed:** any throw in a step left the workflow in DBOS ERROR under a fixed id (never re-run), and a throw in dispatch after the guard stranded the draft. Now reserve and record retry with backoff (both are idempotent), and dispatch never throws after the guard: a failure before sending is `failed`/`not_sent`. Tests M10-25, M10-28.
- **R3 (both, important), fixed:** dispatch did not re-check the tool, so after a crash at `after_reserve` a tool changed meanwhile would be called. Dispatch now checks status, listed and the approved fingerprint (`Reserved` carries it); a mismatch is `failed`/`not_sent`. Test M10-26.
- **R4 (code review, important), fixed:** one sweep query mixed approved drafts with expiry candidates under one limit, so a backlog starved expiry (V8 under load). Separate queries, each limited. Test M10-27.
- **R5 (invariant review), fixed:** reserve (and M8 decide, M7 withdraw/revise) took the draft row lock before the audit lock, the reverse of everything else, risking deadlock with the sweeps. Every path now takes the audit lock first.
- **R6 (invariant review), fixed:** upstream error messages were stored in plaintext (attempt row and DBOS checkpoint) and may echo arguments. Only the error code and reason are kept. M10-28 checks a host name is not stored.
- **Found while fixing:** M10-6's "upstream down" scenario is `unknown`, not `failed` (an HTTP 503 on an open connection may follow a processed call); the case now covers `isError` and JSON-RPC errors as `failed` and the 503 as `unknown`. Results were stored with the upstream's `_meta` server info; it is now stripped (and an empty `_meta` dropped) as M6 does for pass-through.
- **Nits fixed:** status says "NOT executed" when nothing was sent; the status view carries `retry_allowed: false`; a failed DBOS launch can be retried; one failing tenant or draft does not stop a sweep; D1/D2 brought in line with the code (no `deduplicationID`; one sweep interval).
- **Recorded (Low):** `executed_as` is always `service` (requester and approver identities are v0.2); the reconcile of `unknown` drafts is M11; DBOS's system database is not dropped by test cleanup (the test container is).

## DoD
- [x] every case has a named test
- [x] pnpm check and pnpm test:int green
- [x] both reviews clean or reasoned
- [x] no skipped tests, no TODO without an issue
- [x] exported types have TSDoc
- [x] traceability updated, V-tests present
- [x] model-facing text passes the wording rule
- [x] changeset added
