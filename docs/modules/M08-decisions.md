# M8: Decision API
Package: `packages/gate` (`src/api`: approver auth, `/api/drafts` routes, the decide service), migration `20261125000008_approver_edit.sql`, plus an `approvers` config section in `packages/core`.
Requirements: DRAFT-2 (approved origin recorded on the decision, executed through the pipeline in M10), DRAFT-8 (argument thresholds via policy, the SoD rule), COMM-2 (reviewer side of request changes), and SEC (approver credentials separate from agent credentials). Gate invariants 5, 7, 9, 10, 12, 13.
V-tests fed: **V4** (the same decision POSTed 3 times gives one decision; the other two return it), V15 part (tenant A's approver cannot see or decide tenant B's drafts), V3 decision part (an approver edit is a new revision and the approval binds its hash).

Branch `m08-decisions`, cut from `m07-drafts` (M6 and M7 not yet committed).

## Purpose
Let a person, with a credential no agent holds, approve, reject or ask for changes to a draft, exactly once per decision id, and bind every approval to the exact revision, arguments, tool definition and policy version they saw. Execution of the approved draft is M10.

## Decisions (mine, for later review)
| # | Decision | Reason |
|---|---|---|
| D1 | **Approver credentials**: new config `approvers: [{ id, tenant, user_id?, auth: { kind: bearer, token_hash } }]`. Tokens are `dha_` + 32 random bytes (base64url), stored as sha256. Verified like agent tokens (hash lookup plus constant-time compare). A hash that equals any agent's is a config error, and the two authenticators never share a table: agent tokens never work on `/api`, approver tokens never on `/mcp`. OIDC login and sessions for the UI are M9 | Gate invariant 9 (no agent can approve itself); HLD 5.2 "a different credential type" |
| D2 | **Routes** (Hono, under the same app): `GET /api/drafts?status&limit` (the approver's tenant, newest first), `GET /api/drafts/:id` (draft, every revision with decrypted args and hash, comments, the current catalog definition and whether its fingerprint differs), `POST /api/drafts/:id/decision`. Every route needs an approver token (401 otherwise); a draft of another tenant is 404 (RLS plus the app filter, invariant 12). POST needs `content-type: application/json` | HLD 5.6; M9 builds on these |
| D3 | **Decision body**: `{ decision: approve \| reject \| request_changes, revision, decision_id, args_final?, comment?, reason? }`, strict. `decision_id` is 1 to 128 chars of `[A-Za-z0-9._:-]`. `comment` is required for `request_changes`; `args_final` is allowed only for `approve` from `pending` | HLD 5.6 |
| D4 | **Exactly once (V4)**: in one tenant transaction the draft row is locked first, then the decision id is looked up. The same id for the same draft, decision, approver and revision (or, for an edited approval, the same final args hash) returns the stored decision (`200`, `replay: true`) and changes nothing; the same id for anything else is `409 decision_id_conflict` | Double-clicks and retried webhooks |
| D5 | **Allowed states**: `approve` and `reject` from `pending`, `approval_lapsed` and `blocked_tool_changed`; `request_changes` from `pending`. Other states are `409 not_decidable` with the status. `revision` must equal `current_revision` (else `409 stale_revision`), so a person decides on what they saw. *(Review:)* a pending draft past `decide_by` (database clock) is `409 expired`, since the expiry sweep is M10 | State machine (M1); invariant 7 |
| D6 | **Approve** binds `(draft, revision, args_hash, tool_fingerprint, policy_version)` (gate invariant 7): the tool must be active and listed (`409 tool_unavailable`); its fingerprint must equal the draft's, except from `blocked_tool_changed`, where approving is the re-confirmation and binds the current fingerprint (`409 tool_changed` otherwise); **policy runs again on the final args** with the run's taint: `deny` is `409 not_allowed`, and the approval binds that decision's policy version | Operator rules win at decision time too (invariant 8) |
| D7 | **Approver edit (V3 part)**: `args_final` that differ from the current revision are validated against the tool's schema (`422 invalid_arguments`), stored as revision n+1 authored by the approver, and approved at n+1 in the same transaction; `draft.edited` is audited with the original and final hashes. Migration 8 lets `current_revision` grow by one on `pending → approved` only when revision n+1 exists and was written by an approver | HLD 5.6 revisions |
| D8 | **Approval requirements** come from the re-evaluated decision (`approval` and every entry of `approvals`, M5 IR32). Known key: `require_approver_not_requester` (boolean): when true, an approver whose `user_id` equals the draft's `user_id` is `403 separation_of_duties`, and *(review)* so is an approver with no `user_id` (fail closed: the gate cannot show they are not the requester). A draft with no user was made by an agent for itself and has no human requester to exclude. `decide_by` is accepted (per-rule windows are later). **Any other key is `409 unsupported_approval`** (fail closed: a v0.2 `quorum` is never silently ignored) | DRAFT-8 v0.1 |
| D9 | **Reject** and **request changes**: CAS plus `recordDecision` plus audit (`draft.rejected`, `draft.changes_requested`) in one transaction. Request changes appends the approver's comment to the current revision (COMM-6). Reject binds the current revision's hash and the draft's fingerprint (no policy version) | Invariant 5 |
| D10 | **Audit**: actor type `approver`, actor id the approver id, draft id set. Payloads: `{ draft_id, decision_id, revision, args_hash, tool_fingerprint, policy_version?, reason?, edited?, original_args_hash? }`. No args or comment bodies in audit (the comment is in `draft_comments`) | Invariant 13 |
| D11 | **Responses** are JSON `{ error, message }` with fixed messages for errors; `200 { decision_id, draft_id, decision, status, revision, replay }` on success. Internal errors are `500 { error: "internal" }` with no detail | M6 D13 |

## Public interface
```ts
// packages/core/src/config.ts
approvers: Array<{ id: string; tenant: string; user_id?: string; name?: string; auth: { kind: "bearer"; token_hash: string } }>;
// packages/gate/src/api
export interface Approver { readonly tenantId: string; readonly approverId: string; readonly userId: string | null }
export function generateApproverToken(): string;
export function createApproverAuthenticator(config: GateConfig): { authenticate(headers: Headers): Approver };
export function mountApi(app: Hono, deps: ApiDeps): void;     // called by createGate
export async function decide(c: PoolClient, deps: DecideDeps, a: Approver, draftId: string, body: unknown): Promise<DecideResult>;
```

## Invariants
1. Only an approver credential can reach `/api`; no agent credential or MCP tool can decide (gate invariant 9).
2. One decision id is one decision; a replay changes nothing (V4).
3. An approval binds draft, revision, args hash, tool fingerprint and policy version, and every one is checked at decision time (gate invariant 7).
4. Every decision is a guarded CAS plus `decisions` row plus audit event in one transaction (gate invariant 5).
5. An approver sees and decides only its own tenant's drafts (gate invariant 12).
6. An approval requirement the gate does not understand blocks approval (fail closed).
7. Decrypted args leave only through `GET /api/drafts/:id` to an approver; audit holds hashes (gate invariant 13).

## Acceptance cases
| # | Given | When | Then | Layer |
|---|---|---|---|---|
| 1 | No token, an agent token, a bad token | any `/api` route | 401; an agent token is never accepted | int |
| 2 | Config with an approver hash equal to an agent's | parse | `config_invalid` naming the path | unit |
| 3 | Approver tokens | `generateApproverToken`, authenticate | `dha_` format; known hash resolves; unknown is 401 | unit |
| 4 | Two tenants | approver A lists and fetches B's draft, decides it | B's drafts absent from the list; 404 on fetch and on decide; B's draft unchanged (V15 part) | int |
| 5 | A pending draft | `GET /api/drafts/:id` | revisions with decrypted args and hashes, comments, tool definition | int |
| 6 | **V4** | the same approve POSTed 3 times | one `decisions` row, one `draft.approved`; all three 200, two with `replay: true` | int |
| 7 | A decision id already used | a different decision or draft with it | `409 decision_id_conflict` | int |
| 8 | A pending draft | approve at the current revision | `approved`, approved revision, policy version and fingerprint bound; `lapse_at` set; decision row and audit | int |
| 9 | **V3 part** | approve with edited `args_final` | revision 2 by the approver, approved at 2; `draft.edited` with both hashes; the decision binds rev 2's hash | int |
| 10 | Edited args that fail the schema | approve | 422, nothing stored | int |
| 11 | A revision that is not current | any decision | `409 stale_revision` | int |
| 12 | A rule that denies the final args | approve | `409 not_allowed`, nothing changed | int |
| 13 | A rule with `require_approver_not_requester: true`; approver `user_id` equal to the draft's user | approve | 403; another approver succeeds | int |
| 14 | A rule `approval: { quorum: 2 }` | approve | `409 unsupported_approval` | int |
| 15 | The tool changed since the draft | approve | `409 tool_changed` | int |
| 16 | A pending draft | reject; request changes with a comment; request changes without | `rejected`; `changes_requested` with the comment visible to the agent's `gate_draft_status`; 400 | int |
| 17 | A rejected draft | approve | `409 not_decidable` | int |
| 19 | *(review)* An edited approval | its decision id replayed with the same args, then different args | 200 replay; 409 conflict | int |
| 20 | *(review)* SoD rule, approver with no `user_id` | approve | 403 | int |
| 21 | *(review)* A database error under `/api` | the request | fixed JSON 500, no database text | int |
| 22 | *(review)* A pending draft past `decide_by` | approve | `409 expired` | int |
| 23 | *(review)* Another approver | reuses a decision id | 409 conflict | int |
| 18 | Migration 8 | a direct UPDATE raising `current_revision` on approve without an approver revision | refused by the trigger | int |

## Out of scope
Execution, lapse and blocked-tool transitions (M10); the UI, OIDC login, sessions and CSRF for cookies (M9); webhooks (M12); quorum and approver groups (v0.2); per-rule `decide_by`.

## Review log
One combined round (code review at medium plus the invariant reviewer). Fixed findings got a failing test first. Process note: `decide` was written before its tests in this module; the tests were then run against a stubbed `decide` to confirm 13 decision cases fail (the 5 that passed exercise auth, the read routes and the migration, which were real).

- **R1 (both, important), fixed:** a replay with `args_final` skipped the revision and args comparison, and the approver was not compared; any edited args returned `replay: true`. Now the stored args hash, revision and actor must match. Tests M8-19, M8-23.
- **R2 (both, important), fixed:** SoD failed open for an approver without `user_id`. Now 403. Test M8-20. Test change: approver `carol` in the M8 fixture gets `user_id: carol`, because the new rule (correctly) refuses her otherwise; M8-13 still proves a different person can approve.
- **R3 (both, important), fixed:** the `/api` catch around `next()` never ran (Hono sends handler errors to `onError`), so errors were plain text and the default handler logged them raw. Now `app.onError` returns the fixed JSON body and logs nothing of the error. Test M8-21.
- **R4 (code review, important), fixed:** a pending draft could be approved after `decide_by`. Now `409 expired` by the database clock. Test M8-22.
- **R5 (code review, important; invariant Low), fixed:** re-confirming from `blocked_tool_changed` did not check the args against the new schema. Now validated. No test yet: `blocked_tool_changed` is entered only by M10.
- **Nits fixed:** a failed CAS throws (so a written revision and `draft.edited` roll back); the approver authenticator rejects duplicate or agent-equal hashes even for configs not built by `parseConfig`; `args_final` is refused outside `pending`; `/api` bodies are limited to 1 MiB.
- **Recorded (Low):** the approver lookup is a hash map, not a constant-time compare (the hash of a secret token leaks nothing useful); the 422 message carries the validator's text (approver-facing, paths); approving from `approval_lapsed`/`blocked_tool_changed` has no test until M10 creates those states; V4 checks one decision row, not one `draft.approved` event (M8-6 does).

## DoD
- [x] every case has a named test
- [x] pnpm check and pnpm test:int green
- [x] both reviews clean or reasoned
- [x] no skipped tests, no TODO without an issue
- [x] exported types have TSDoc
- [x] traceability updated, V-tests present
- [x] model-facing text passes the wording rule
- [x] changeset added
