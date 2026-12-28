# M11: Reconciler
Package: `packages/gate` (`src/reconcile`: markers, probes, resolve, human actions, stuck sweep; wired into the M10 executor workflow; `/api/drafts/:id/reconcile` and the UI's reconcile forms).
Requirements: DUR-11 (stuck drafts detected and resolved), DUR-4 (unknown never retried blindly), AUD (every resolution audited with actor and reason). Gate invariants 1, 2, 5, 6, 13.
V-tests fed: **V5 b** (killed mid-dispatch, then reconciled by a GitHub-style marker probe to `reconciled_succeeded`), **V6** (same on a tool with no probe: lands in the human queue; "mark succeeded" is audited with a reason), **V16** (a worker killed while `executing` and never restarted: the sweep flags it).

Branch `m11-reconcile`, cut from `m10-executor` (M6 to M10 not yet committed).

## Purpose
Turn every `unknown` draft into a known outcome without ever sending it twice blindly: ask the upstream whether the call happened (a probe, made reliable by a marker the gate embedded), allow one retry only when the upstream says authoritatively that it did not, and otherwise hand it to a person with a clear queue and audited actions.

## Decisions (mine, for later review)
| # | Decision | Reason |
|---|---|---|
| D1 | **Marker** per tool: `marker: { path: <top-level arg>, format: "...{draft_id}..." }`. At dispatch the rendered marker is appended to that string argument. A missing argument or a non-string value is left alone *(#11: a missing one used to be set to the marker, which on an edit replaced the stored text)*; *(review)* the attempt records `marker_embedded` (migration 9), and an authoritative probe requires a marker at startup. The approved args hash is unchanged; the marker is a known, recorded transform | HLD 5.8; makes probes authoritative |
| D2 | **Probe** per tool: `probe: { tool, args, match, authoritative }`. `{draft_id}` in any string of `args` is replaced. The probe tool must be in the catalog, active and listed (its reviewed definition is used); it is a read, so it may retry. `match` is `$.a.b` or `$.a[0]` over `structuredContent`, else over the JSON of the first text block. *(Review:)* `delay_seconds` (default 30) waits durably before probing, for eventually consistent search; a reply that cannot be read, or lacks a container on the path, is `inconclusive`, never "not found"; 0 and false are not a match; a failing probe call is retried by its step and only then counts as `inconclusive` | HLD 5.8 |
| D3 | **Outcomes**: a non-empty match is `found` → `unknown → reconciled_succeeded` with the evidence (the matched value, at most 2 KiB, encrypted). No match: with `authoritative: true` → `not_found`; otherwise `inconclusive`. A probe error, `isError`, a missing probe tool or no probe configured → `inconclusive`. Each probe writes a `reconciliations` row (`method: probe`) and `reconcile.probe`, in one transaction with any status change | HLD 5.8 outcome table |
| D4 | **One retry** *(review: only when the call carried the marker, or the stuck sweep flagged it before dispatch started; a re-run of the resolve step after a crash continues the retry it reserved)*: `not_found` on attempt 1 moves `unknown → executing` and inserts attempt 2 with the **same idempotency key**, then dispatch and record run for it in the same workflow (guarded as in M10). `not_found` on a later attempt, or a second `unknown`, goes to the queue. Never a third automatic attempt (invariant 2) | HLD 9 |
| D5 | **Where it runs**: inline in the M10 exec workflow right after a record that ended `unknown` (durable, same id); and from a `reconcile:<tenant>:<draft>:<n>` workflow started by the stuck sweep (D7) for unknown drafts whose latest attempt has no reconciliation row | One code path |
| D6 | **Human actions**: `POST /api/drafts/:id/reconcile` (approver credential, M8) with `{ action: mark_succeeded \| mark_failed \| retry \| abandon, reason (required), evidence_url?, decision_id }` *(review: the draft's approval rules, including separation of duties, are re-checked for the person)*, and the same as forms on the UI's draft page while `unknown`. CAS `unknown → reconciled_succeeded \| reconciled_failed \| executing \| abandoned`, a `reconciliations` row (`method: human`, actor, reason, evidence) and `reconcile.resolved` or `reconcile.abandoned`, in one transaction; `decision_id` makes it exactly once. `retry` inserts attempt n+1 with the same key and starts `retry:<tenant>:<draft>:<n+1>` (dispatch then record; an `unknown` result returns to the queue) | HLD 5.8 human actions |
| D7 | **Stuck sweep** (with the M10 sweeps): *(review)* an `executing` draft whose `in_flight` attempt was never dispatched and was reserved more than `reconcile.stuck_after_seconds` ago (default 900) is recorded `unknown` with `error.code: stuck` (nothing was sent, so the one retry is allowed); one that was dispatched is flagged only after the pool's total call cap (1 h) plus the threshold, as `stuck_dispatched`, and is never retried automatically. Both are then reconciled on the upstream's queue partition. Safe if the old worker comes back: its dispatch guard only claims an `in_flight` attempt and its record only updates one, so a late worker changes nothing (invariant 1). A real call still running past the threshold is resolved by the probe | DUR-11, V16 |
| D8 | The UI reconcile page lists `unknown` drafts with the last probe outcome; the agent's `gate_draft_status` says `reconciled_succeeded` ran and `reconciled_failed`/`abandoned` did not finish | HLD 5.6 views |

## Public interface
```ts
// packages/gate/src/reconcile
export function renderTemplate(v: unknown, draftId: string): unknown;
export function embedMarker(args: Record<string, unknown>, marker: MarkerConfig | null, draftId: string): { args: Record<string, unknown>; embedded: boolean };
export function matchPath(path: string, result: CallToolResult): unknown;
export function probeOutcome(cfg: ProbeConfig | null, r: { result?: CallToolResult; error?: unknown }): { outcome: "found" | "not_found" | "inconclusive"; evidence?: unknown };
export function markerFor(raw: unknown): MarkerConfig | null; export function probeFor(raw: unknown): ProbeConfig | null;
export async function humanReconcile(c: PoolClient, deps, approver: Approver, draftId: string, body: unknown): Promise<DecideResult>;
```

## Invariants
1. No automatic second dispatch except one after an authoritative `not_found`, with the same key (gate invariants 2, 6).
2. A late worker cannot change an attempt the sweep already marked `unknown` (gate invariant 1).
3. Every resolution is a guarded CAS plus a `reconciliations` row plus audit, in one transaction (gate invariant 5).
4. Human actions need an approver credential and a reason, and are exactly once per decision id (gate invariant 9).
5. Probe evidence is stored encrypted; audit holds outcome and hashes (gate invariant 13).

## Acceptance cases
| # | Given | When | Then | Layer |
|---|---|---|---|---|
| 1 | Templates, markers | `renderTemplate`, `embedMarker` | `{draft_id}` replaced deep; appended to a string, set when absent, untouched when not a string | unit |
| 2 | Results | `matchPath`, `probeOutcome` | `$.items[0]` on structured or text JSON; found; empty array not found; authoritative vs not; errors inconclusive | unit |
| 3 | Bad marker or probe config | executor start | `config_invalid` | int |
| 4 | **V5 b**: GitHub-style fake (search finds the marker); worker killed mid-dispatch | restart | `reconciled_succeeded`; one create call; the create call's body has the marker; `reconcile.probe` found | int (crash) |
| 5 | Authoritative probe that finds nothing; the first send never reached the upstream | reconcile | attempt 2 with the same key runs once; `succeeded`; never a third | int |
| 6 | **V6**: no probe | an `unknown` result | stays `unknown` with an `inconclusive` reconciliation; appears in the UI queue; "mark succeeded" with a reason → `reconciled_succeeded`, audited with actor and reason | int |
| 7 | Human actions | mark failed, abandon, retry; no reason; agent token; same decision id twice | each status and audit; 400; 401; one action | int |
| 8 | **V16**: an `executing` draft with an old `in_flight` attempt and no worker | sweep | `unknown` (`stuck`), then reconciled; a late `record` for that attempt changes nothing | int |
| 9 | A reconciled draft | `gate_draft_status` | says it ran (`reconciled_succeeded`, with no result stored) or may have run (`abandoned`); `retry_allowed: false` | int |
| 10 | *(review)* A retry for an attempt no longer reserved | the retry workflow | stops, no call | int |
| 11 | *(review)* A marker that could not be embedded | an authoritative not found | no retry; queued | int |
| 12 | *(review)* SoD rule, approver with no user id | reconcile action | 403 | int |
| 13 | *(review)* A dispatched call older than the threshold but within the call cap | sweep | not flagged; after the cap `stuck_dispatched`, never retried | int |
| 14 | *(review)* The resolve step re-run after a crash | resolve | the same reserved retry | int |

## Out of scope
Probe recipes for real providers beyond the GitHub shape (configuration examples only); a probe for `failed` drafts; webhooks on reconcile (M12).

## Review log
One combined round (code review at medium plus the invariant reviewer). Fixed findings got a test; the inline reconcile was mutation-checked (switching it off fails M11-4 and M11-5).

- **R1 (both, important), fixed:** an authoritative "not found" could trigger a resend when the call never carried the marker (a non-string field, or no marker configured). Attempts now record `marker_embedded`; the retry needs it, and an authoritative probe needs a marker at startup. Tests M11-11, M11-3.
- **R2 (both, important), fixed:** the stuck sweep measured from reservation and could flag a live slow call, then resend it. Now: never-dispatched attempts after the threshold (`stuck`, nothing sent, retry allowed); dispatched ones only after the 1 h call cap plus the threshold (`stuck_dispatched`, never retried). Tests M11-8, M11-13.
- **R3 (code review, important), fixed:** an unreadable probe reply (a rate-limit text, an error object) read as "not found", and 0 or false read as found. Unreadable is `inconclusive`; 0 and false are empty. Unit tests.
- **R4 (code review, important), fixed:** a crash after resolve committed attempt 2 but before its checkpoint left the retry never sent. The re-run now continues it. Test M11-14.
- **R5 (code review, important), fixed:** sweep-started reconciles ran outside the per-upstream queue although they can send a retry. Now partitioned.
- **R6 (code review, important), fixed:** human reconcile actions skipped separation of duties. The approval rules are re-checked (`approvalRefusal`). Test M11-12.
- **R7 (code review, important), fixed:** a transient probe failure went straight to the human queue (the probe swallowed errors, so its retries never ran). Probe errors now throw; the step retries; only then is it `inconclusive`.
- **R8 (invariant review, medium), fixed:** the inline probe ran at once, before an eventually consistent search could see the call. `probe.delay_seconds` (default 30) waits durably first.
- **Nits fixed:** `reconciled_succeeded` and `abandoned` wording (no "result in structuredContent" when none is stored); `retry_allowed: false` on status; the invalid-form message names the reason and URL rules. **Test fixes found while running:** several tests waited for `unknown`, which passes on the way to `reconciled_succeeded`; they now wait for the final status or for the probe row.
- **Recorded (Low):** the UI reconcile page does not yet show the last probe outcome (D8); `reconcile.probe` carries the outcome but no evidence hash; with no executor configured a human retry is accepted but not run until one starts; a late dispatch from an old worker is covered by the M10 guard tests, not a new M11 test.

## DoD
- [x] every case has a named test
- [x] pnpm check and pnpm test:int green
- [x] both reviews clean or reasoned
- [x] no skipped tests, no TODO without an issue
- [x] exported types have TSDoc
- [x] traceability updated, V-tests present
- [x] model-facing text passes the wording rule
- [x] changeset added
