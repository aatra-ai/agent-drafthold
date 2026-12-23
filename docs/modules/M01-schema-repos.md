# M1: Schema and repositories
Package: `packages/gate` (private, `@drafthold/gate`), folders `db/migrations`, `src/db`, `src/state`.
Requirements: SEC-6 (RLS on every tenant table, app filter as second layer), DUR-4 (every wait persisted: `decide_by`, `execute_within`, partial index). Gate invariants 5 (guarded CAS), 6 (idempotency key only from core), 12 (tenant isolation twice), 13 (args encrypted at rest).
V-tests fed: V15 (cross-tenant read denied by the app check and by RLS).

Status: done 24 Nov 2026. Five review rounds; 19 cases plus V15 (SQL part) green. Decisions D1 to D11 are mine, for the user's later review.

## Purpose
Create the Postgres schema from HLD section 10 with dbmate, a non-owner `gate_app` role, and row-level security keyed on `gate.tenant_id`. Provide the draft state machine (HLD section 9) as one transition table, enforced in TypeScript and by a database trigger, and typed repositories whose status changes are guarded compare-and-set updates.

## Decisions (mine, for later review)
| # | Decision | Reason |
|---|---|---|
| D1 | Code lives in `packages/gate` (`src/db`, `src/state`), as HLD section 14 and the plan's `gate/db` name it. Migrations in `packages/gate/db/migrations` | One server package; M2+ add `src/audit`, `src/drafts` and so on |
| D2 | Driver `pg` 8.23.1 (node-postgres), plain SQL, no ORM | DBOS also uses `pg`; SQL stays reviewable |
| D3 | dbmate via its npm package (2.38.1, ships the binary per platform) | No separate install; pinned in the lockfile |
| D4 | Role `gate_app` is `NOLOGIN`, created idempotently by a migration. Deployments grant it to their login user, and `withTenantTx` switches to it with `SET LOCAL ROLE` (review R1-1). The down migration revokes grants but does not drop the role (roles are cluster-wide and may be shared) | Migrations never hold passwords |
| D5 | Tenant ids are text `^[a-z0-9][a-z0-9_-]{0,62}$` (config ids like `acme`). Child tables reference parents with composite keys `(tenant_id, id)`, so a row cannot point at another tenant's row | Isolation enforced by keys as well as RLS |
| D6 | RLS policy on every tenant table: `tenant_id = current_setting('gate.tenant_id', true)` for `USING` and `WITH CHECK`. Unset or empty setting gives zero rows, not an error. `draft_status_transitions` (global reference data) has no tenant and no RLS; the app can only read it | SEC-6 |
| D7 | Grants: no `DELETE` or `TRUNCATE` for `gate_app` anywhere in v0.1 (retention jobs are v0.2). Append-only tables (`draft_revisions`, `draft_comments`, `decisions`, `reconciliations`) get `INSERT, SELECT` only | Invariant 5 and audit integrity |
| D8 | Statuses and edges are HLD section 9, plus three edges the recovery matrix implies: `changes_requested -> withdrawn`, `changes_requested -> expired` (the agent can still withdraw, the deadline still applies), `approval_lapsed -> approved` and `blocked_tool_changed -> approved` (re-approval and re-confirmation), and `approval_lapsed -> rejected`, `blocked_tool_changed -> rejected` (the approver can refuse instead). `created` is not persisted: drafts are inserted as `pending` | Each needed by a 9.1 row |
| D9 | `attempts.dispatch_started_at` column added (spike S2: the dispatch guard sets it once with `where dispatch_started_at is null`) | Needed by M10, schema owned here |
| D10 | `withTenantTx(pool, tenantId, fn)` is the only way repositories get a connection: it opens a transaction and sets `gate.tenant_id` locally. Every repository query also filters on `tenant_id` | Invariant 12, twice |
| D11 | `audit_events` is created by M2, with its own migration | M2 owns the chain |

## Public interface
```ts
// src/state/machine.ts
export const DRAFT_STATUSES: readonly [ "pending", "changes_requested", "withdrawn", "rejected", "expired",
  "approved", "approval_lapsed", "blocked_tool_changed", "executing", "succeeded", "failed", "unknown",
  "reconciled_succeeded", "reconciled_failed", "abandoned" ];
export type DraftStatus = (typeof DRAFT_STATUSES)[number];
export const TRANSITIONS: Readonly<Record<DraftStatus, readonly DraftStatus[]>>;
export const TERMINAL_STATUSES: readonly DraftStatus[];
export function canTransition(from: DraftStatus, to: DraftStatus): boolean;

// src/db/tx.ts
export function isTenantId(s: unknown): s is string;
export function withTenantTx<T>(pool: Pool, tenantId: string, fn: (c: PoolClient) => Promise<T>): Promise<T>;

// src/db/repos.ts (all take a client from withTenantTx and the same tenantId)
export function insertTenant(c, t: { id: string; name: string }): Promise<void>;
export function insertAgent(c, a: { tenantId; id; name; authKind: "bearer" | "jwt" }): Promise<void>;
export function insertUpstream(c, u: { tenantId; id; transport: "http" | "stdio"; endpoint; authMode; trust: "trusted" | "untrusted" }): Promise<void>;
export function createDraft(c, ring: Keyring, d: NewDraft): Promise<{ created: true; draft: DraftRow } | { created: false; draft: DraftRow }>;
export function getDraft(c, tenantId: string, id: DraftId): Promise<DraftRow | null>;
export function getRevisionArgs(c, ring: Keyring, tenantId: string, draftId: DraftId, revisionNo: number): Promise<Json | null>;
export function transitionDraft(c, t: { tenantId; draftId; from: DraftStatus; to: DraftStatus; set?: TransitionFields }):
  Promise<{ ok: true; draft: DraftRow } | { ok: false; current: DraftStatus | null }>;
export function recordDecision(c, d: NewDecision): Promise<{ recorded: boolean }>;
```

## Invariants
1. A status changes only through `transitionDraft`: `UPDATE ... WHERE id AND tenant_id AND status = from`. Zero rows means lost race; the caller gets the current status. (rule 5)
2. An edge not in `TRANSITIONS` is refused twice: by `transitionDraft` before any SQL, and by a trigger for any direct `UPDATE`. A draft can only be inserted as `pending`.
3. The database transition table equals `TRANSITIONS` exactly.
4. As `gate_app`, a tenant sees and writes only its own rows; with no tenant set it sees nothing and gets no error. (rule 12)
5. `draft_revisions.args_enc` holds only the AES-GCM envelope; AAD is `draft_revisions:<draft_id>:<revision_no>`. `args_hash = hashJson(args)`. (rule 13)
6. `gate_app` cannot delete, truncate or change schema; append-only tables refuse `UPDATE`.

## Acceptance cases
| # | Given | When | Then | Layer |
|---|---|---|---|---|
| 1 | `TRANSITIONS` | compared with the edge list written out from HLD section 9 plus D8 | Equal, edge for edge | unit |
| 2 | Every ordered pair of the 15 statuses | `canTransition` | True exactly for the listed edges | unit |
| 3 | The graph | walk from `pending` | Every status reachable; terminal statuses have no outgoing edges | unit |
| 4 | Bad tenant ids (`""`, `"A"`, `"a b"`, 64 chars, non-string) | `isTenantId` / `withTenantTx` | Rejected with `invalid_argument` before any connection is used | unit |
| 5 | An illegal edge | `transitionDraft` | Throws `invalid_argument`, no SQL sent | unit |
| 6 | Fresh database | dbmate up, down, up | All succeed; after down no gate tables remain | int |
| 7 | Migrated database | read `draft_status_transitions` | Same set as `TRANSITIONS` | int |
| 8 | A pending draft | direct `UPDATE drafts SET status='succeeded'` as `gate_app` | Refused by the trigger (`23514`) | int |
| 9 | A draft | `INSERT` with status other than `pending` | Refused | int |
| 10 | A pending draft and 20 connections | 20 concurrent `pending -> approved` | Exactly 1 `ok`, 19 `{ok:false, current:"approved"}` | int |
| 11 | A pending draft | `transitionDraft` with `from: "approved"` | `{ok:false, current:"pending"}`, row unchanged | int |
| 12 | Tenant A's draft | read as tenant B, and with no tenant set, through repos and raw SQL as `gate_app` | Zero rows, no error (V15) | int |
| 13 | Tenant A context | insert a row with `tenant_id = B` | Refused by RLS `WITH CHECK` (`42501`) | int |
| 14 | Tenant A context | a draft referencing tenant B's agent (same agent id) | Refused by the composite foreign key | int |
| 15 | `createDraft` with args holding a secret | read the raw row as owner | No plaintext; `args_hash = hashJson(args)`; `getRevisionArgs` returns the args; wrong AAD (revision) fails | int |
| 16 | Two `createDraft` with the same agent and `dedupe_key` | second call | Same call: `{created:false}` with the first draft, one row. Different agent: a new draft. Same agent, different args, user or fingerprint: `conflict` | int |
| 17 | Same `decision_id` twice | `recordDecision` | First `recorded:true`, exact repeat `recorded:false`, different content `conflict`; one row | int |
| 18 | `gate_app` | `DELETE`, `TRUNCATE`, `CREATE TABLE`, `UPDATE decisions` | Each refused (`42501`) | int |
| 19 | 3,000 drafts, a few due | `EXPLAIN` each sweep (pending and changes_requested expiry, approval lapse) as `gate_app` | Uses `drafts_waiting_decide_by` or `drafts_approved_lapse_at` | int |

## Out of scope
Audit events (M2), draft service logic and revisions flow (M7), decision API and SoD (M8), executor attempts logic (M10), reconciliation logic (M11). Retention and deletes (v0.2).

## Review log
Round 1 (24 Nov 2026): `invariant-reviewer` and `code-review` (high) on `19c8e8e..b63edd0`. Tests named `M1-<case> (review 1): ...`. All accepted, none rejected.

| # | Finding | Source | Outcome |
|---|---|---|---|
| R1-1 | RLS (not FORCEd) and gate_app's grants were skipped when the app connected as the table owner (single `DATABASE_URL`) | both | Fixed: `FORCE ROW LEVEL SECURITY` on every tenant table, and `withTenantTx` runs `SET LOCAL ROLE gate_app` (the login user must be a member). Test as the owner login: cross-tenant read 0 rows, DELETE refused (M1-12) |
| R1-2 | Approval-bound columns (`approved_revision`, `tool_fingerprint`, `policy_version`) could change without a status change; identity fields too | invariant | Fixed in the trigger: identity and request fields never change; approval-bound fields only on an edge into `approved`; `current_revision` only on revise, by one (M1-8) |
| R1-3 | `decisions` did not store the tool fingerprint or policy version (invariant 7) | invariant | Fixed: columns added, part of `NewDecision` |
| R1-4 | `createDraft` hashed before encrypting, so invalid args produced an error naming their keys | code-review | Fixed: encrypt first (generic error), then hash (M1-15) |
| R1-5 | Dedupe was per tenant and returned any draft with the key, whatever agent or content | code-review | Fixed: unique per `(tenant, agent, key)`; a reuse with a different upstream, tool or args hash throws `conflict` (M1-16) |
| R1-6 | A reused `decision_id` with different content returned `recorded:false` | code-review | Fixed: exact repeat is `recorded:false`, anything else throws `conflict` (M1-17) |
| R1-7 | A failed ROLLBACK returned the connection to the pool mid-transaction | code-review | Fixed: `release(err)` destroys it (M1-4) |
| R1-8 | `canTransition("constructor")` threw; inherited names passed the transition-column map | both | Fixed: `Object.hasOwn` (M1-2, M1-5) |
| R1-9 | `set` values unchecked: undefined cleared columns, bad revisions reached SQL | both | Fixed: refused with `invalid_argument` (M1-5) |
| R1-10 | `createDraft` accepted negative or NaN windows and invalid dates | code-review | Fixed (M1-5) |
| R1-11 | Expiry index missed `changes_requested`; no index for approval lapse; M1-19 ran as superuser | both | Fixed: `drafts_waiting_decide_by (tenant_id, decide_by)` for pending and changes_requested, `drafts_approved_decided_at (tenant_id, decided_at)`; test runs as gate_app after ANALYZE |
| R1-12 | M1-14 failed on the upstream key too, so it did not isolate the agent key | invariant | Fixed: tenant seeded with the upstream |
| R1-13 | Test container left running if setup failed | code-review | Fixed: stopped before rethrowing |

Round 2 (24 Nov 2026): both reviewers on `b63edd0..f78285a`. Tests named `M1-<case> (review 2): ...` or added to the round 1 tables. All accepted.

| # | Finding | Source | Outcome |
|---|---|---|---|
| R2-1 | `decided_at`, `decided_by`, `decision_reason`, `decide_by`, `execute_within` changeable without a status change (approval stretched or reattributed) | both | Fixed in the trigger: wait fields never change; decision fields only on a decision edge (into approved, rejected, changes_requested) (M1-8) |
| R2-2 | `COMMIT` of an aborted transaction answers `ROLLBACK` with no error; `withTenantTx` reported success | invariant | Fixed: checks the command tag, throws `transaction_aborted` (M1-10 review 2) |
| R2-3 | Re-confirmation could not set the new tool fingerprint or policy version through `transitionDraft` | both | Fixed: `toolFingerprint`, `policyVersion` in `TransitionFields`, validated (M1-11 review 2) |
| R2-4 | A draft could be approved with no revision bound, or an older one | both | Fixed: every edge into `approved` requires `approved_revision = current_revision` (M1-8) |
| R2-5 | Dedupe replay ignored the end user and tool fingerprint | both | Fixed: user, fingerprint and callback compared too; mismatch is `conflict` (M1-16) |
| R2-6 | Lapse index could not serve `decided_at + execute_within < now()` | code-review | Fixed: `lapse_at` column computed by the trigger on approval, index `drafts_approved_lapse_at`; M1-19 now uses 3,000 drafts, ANALYZE and a normal plan |
| R2-7 | FORCE RLS was not tested on its own (the test owner is a superuser) | invariant | Fixed: catalog test that every tenant table has RLS enabled and forced (M1-12 review 2) |
| R2-8 | `decidedAt` in `set` unchecked | code-review | Fixed (M1-5) |
| R2-9 | JSDoc and brief cases 16, 17, 19 described the old behaviour | code-review | Fixed |

Round 3 (24 Nov 2026): both reviewers on `6988a90..163b908`.

| # | Finding | Source | Outcome |
|---|---|---|---|
| R3-1 | Re-approval kept the old `decided_at`/`decided_by`, so `lapse_at` was already past and credit went to the earlier approver; a caller's `decided_at` could stretch `lapse_at`; decision fields could be pre-filled at insert | both | Fixed: every decision edge requires `decided_by` and stamps `decided_at = now()` (caller values ignored); `lapse_at = now() + execute_within`; INSERT clears decision, approval and lapse fields; `decidedAt` removed from `TransitionFields` (M1-8, M1-9 review 3) |
| R3-2 | `tool_fingerprint` could change on any approval; `policy_version` could be null or empty | code-review | Fixed: fingerprint only on `blocked_tool_changed -> approved`; every approval needs a non-empty policy version (trigger and `transitionDraft`) |
| R3-3 | A retry after re-confirmation was refused because dedupe compared the re-confirmed fingerprint | code-review | Fixed: fingerprint removed from the dedupe comparison; drift is caught at reserve time (M1-16 review 3) |
| R3-4 | Dedupe ignored side-effect class, windows, run, policy version | code-review | Rejected with reason: these are derived by policy on each call, and `decide_by` differs on every retry. Dedupe identity is (agent, key) plus upstream, tool, user, callback and args; derived fields come from the first call. Documented on `createDraft` |

Round 4 (24 Nov 2026): both reviewers on `770cc7f`.

| # | Finding | Source | Outcome |
|---|---|---|---|
| R4-1 | "Approver required" passed on the previous decider's name: an UPDATE that omits `decided_by` keeps the old value, so a re-approval or an approval after a revise was credited to the earlier person; the same for `policy_version` and `decision_reason` | both | Fixed: leaving a decided state (approved -> approval_lapsed or blocked_tool_changed; changes_requested -> pending) clears the decision fields and the policy version, so the next decision must supply its own; `transitionDraft` requires `decidedBy` on every decision edge (M1-8 review 4, M1-5 review 4) |
| R4-2 | `decided_at` and `lapse_at` used `now()` (transaction start), back-dated after lock waits | code-review | Fixed: `clock_timestamp()` |
| R4-3 | `recordDecision` accepted an approve decision with no policy version | code-review | Fixed: `invalid_argument` (M1-17) |
| R4-4 | Test label "an invalid decidedAt" no longer matched what it tested | code-review | Fixed: renamed |

Round 5 (24 Nov 2026): both reviewers on `2bd1bd1`.

| # | Finding | Source | Outcome |
|---|---|---|---|
| R5-1 | A first approval inherited the creation-time `policy_version`; a revise cleared the creation record | both | Fixed: new column `approved_policy_version`, set only by an approval and cleared when a draft leaves a decided state; `policy_version` and `rule_id` (creation) never change. `transitionDraft` maps `policyVersion` to it and requires it on every approval (M1-11 review 5, M1-5 review 5) |
| R5-2 | The revise test could pass on the policy-version check alone | both | Fixed: it supplies the policy version; mutation check (removing the clearing on revise) makes it fail |
| R5-3 | No test showed the app-level tenant filter on its own | invariant | Fixed: V15 calls `getDraft` on a superuser connection (RLS bypassed) and gets null for another tenant |

Final state: the last check (on `076567c`) found no blockers or majors in M1. Rejected: R3-4 (reason above).

Migrations were edited in place: M1 has not been released or deployed anywhere.

## DoD
- [x] every case has a named test
- [x] pnpm check and pnpm test:int green
- [x] both reviews clean or reasoned
- [x] no skipped tests, no TODO without an issue
- [x] exported types have TSDoc
- [x] traceability updated, V-tests present
- [x] model-facing text passes the wording rule (none in M1)
- [x] changeset added
