# M2: Audit chain
Package: `packages/gate` (`src/audit`), plus `packages/core` (`redact.ts`, used later by logs and spans too).
Requirements: AUD-1 (hash chain per tenant, no UPDATE or DELETE grants, verify), AUD-2 (downstream record id in `exec.succeeded`), AUD-3 (`policy.changed` and `config.changed` store before and after), AUD-5 (JSONL export with the chain proof), SEC-12 (field-path redaction on write). Gate invariants 5 (state change and its audit event in one transaction), 12, 13.
V-tests fed: V1 audit part (a `call.passed` row carries agent, run, user and tenant).

Status: done 24 Nov 2026. Four review rounds; 14 cases plus V1 green. Decisions D1 to D8 are mine, for the user's later review.

## Purpose
Every security-relevant event is appended to a per-tenant, hash-chained, append-only log in the same transaction as the change it records. Bodies are redacted by field path before they are written, and the chain can be verified in place or from an exported JSONL file.

## Decisions (mine, for later review)
| # | Decision | Reason |
|---|---|---|
| D1 | `hash = sha256Hex(prev_hash + canonicalJson(row))`, where `row` is every stored field except `hash` (including `tenant_id`, `chain_seq` and `prev_hash`). The first event's `prev_hash` is 64 zeros | HLD 5.9; including tenant and position means an event cannot be moved within or between chains |
| D2 | Appends for one tenant are serialized with `pg_advisory_xact_lock` on the tenant; `chain_seq` is contiguous from 1 per tenant, with `UNIQUE (tenant_id, chain_seq)` as a backstop | One chain per tenant under concurrency, no head table the app could update |
| D3 | `at` is set by the gate (millisecond precision, never earlier than the previous event) and hashed as its ISO string, so the hash survives the database round trip. Callers cannot supply it | Postgres keeps microseconds; JS dates have milliseconds |
| D4 | Bodies policy per append: `redacted` (default: built-in secret-key rules plus the operator's field paths), `full` (operator paths only) or `none` (bodies dropped). Built-in rules match keys case-insensitively at any depth: password, passwd, secret, token, access_token, refresh_token, api_key, apikey, authorization, cookie, private_key, client_secret | HLD 5.9 and 13 ("field-path redaction by default"); SEC-12 |
| D5 | Path syntax: `$` root, `.key`, `[n]`, `*` (any key or index at one level), `**` (any depth). Redacted values become `"[REDACTED]"` | Small, testable, enough for args and results |
| D6 | Event names are a closed TypeScript union (HLD 5.9 plus `config.changed`, `draft.changes_requested`, `draft.revised`, `draft.lapsed`, `draft.blocked_tool_changed`, `reconcile.abandoned`). `policy.changed` and `config.changed` payloads must have `before` and `after`; `exec.succeeded` must have `downstream_ref` (may be null) | AUD-2, AUD-3 enforced at the write |
| D7 | `transitionDraftAudited(c, transition, event)` does the CAS and the append in the caller's transaction; a lost race appends nothing | Invariant 5 in one function |
| D8 | Truncating the newest events cannot be detected from the table alone; the export ends with a chain proof (`count`, `head_hash`) that can be kept elsewhere. Signed checkpoints stay an `ee/` feature (HLD 13) | Honest limit, documented |

## Public interface
```ts
// packages/core/src/redact.ts
export const REDACTED = "[REDACTED]";
export const DEFAULT_SECRET_KEYS: readonly string[];
export function compilePaths(paths: readonly string[]): CompiledPaths;   // throws invalid_argument on bad syntax
export function redact(value: Json, paths: CompiledPaths, opts?: { secretKeys?: readonly string[] }): Json; // pure

// packages/gate/src/audit/chain.ts
export const AUDIT_EVENTS: readonly [...];  export type AuditEventName;
export const GENESIS_HASH: string;          // 64 zeros
export interface AuditInput { tenantId; event; actorType: "agent" | "approver" | "system"; actorId; agentId?; runId?; userId?; draftId?; payload?: Json }
export interface AuditRow { tenantId; chainSeq; at: string; agentId; runId; userId; actorType; actorId; event; draftId; payload: Json; prevHash; hash }
export interface BodiesPolicy { mode: "redacted" | "full" | "none"; paths?: readonly string[] }
export function hashAuditRow(row: Omit<AuditRow, "hash">): string;
export function appendAudit(c: PoolClient, ev: AuditInput, bodies?: BodiesPolicy): Promise<AuditRow>;
export function verifyChain(c: PoolClient, tenantId: string): Promise<{ ok: true; count: number; headHash: string } | { ok: false; brokenAt: number; reason: string }>;
export function exportAudit(c: PoolClient, tenantId: string): Promise<string[]>;  // JSONL lines, last line is the chain proof
export function verifyExport(lines: readonly string[]): { ok: true; count: number; headHash: string } | { ok: false; brokenAt: number; reason: string };
export function transitionDraftAudited(c, t: TransitionArgs, ev: Omit<AuditInput, "tenantId" | "draftId">, bodies?): Promise<TransitionResult>;
```

## Invariants
1. `audit_events` is append-only for `gate_app` (INSERT, SELECT; RLS forced). (AUD-1)
2. Within a tenant, `chain_seq` runs 1..n without gaps, each `prev_hash` is the previous `hash`, and each `hash` recomputes. `verifyChain` and `verifyExport` report the first event where any of this fails.
3. Bodies are redacted before the hash is computed and before anything is written; the plaintext never reaches the table. (SEC-12, rule 13)
4. A state change and its audit event commit together or not at all. (rule 5)

## Acceptance cases
| # | Given | When | Then | Layer |
|---|---|---|---|---|
| 1 | Values and paths (`$.a.b`, `$.items[*].ssn`, `$.**.card`, `$.list[1]`) | `redact` | Exactly the matched values become `[REDACTED]`; input not mutated | unit |
| 2 | Keys `Password`, `API_KEY`, `x.token` at any depth | `redact` with defaults | Redacted case-insensitively; similar keys (`tokens_used`) untouched | unit |
| 3 | Bad paths (`a.b`, `$.`, `$[x]`, `$..a`) | `compilePaths` | `invalid_argument` | unit |
| 4 | A fixed row | `hashAuditRow` | Equals a SHA-256 computed independently | unit |
| 5 | Exported lines | `verifyExport` | OK; one changed byte, a removed line, two swapped lines, a changed proof each fail at the right event | unit |
| 6 | Bad input (unknown event, `policy.changed` without `before`/`after`, `exec.succeeded` without `downstream_ref`, bad tenant) | `appendAudit` | `invalid_argument` before SQL | unit |
| 7 | Three appends | read back, `verifyChain` | `chain_seq` 1..3, genesis `prev_hash`, links hold, verify OK | int |
| 8 | A verified chain | owner changes one byte of event 2's payload; separately deletes event 2 | `verifyChain` fails at 2 both times | int |
| 9 | 20 concurrent appends for one tenant plus 10 for another | after | Each tenant has a contiguous chain that verifies | int |
| 10 | `gate_app`, including through an owner login | UPDATE, DELETE, TRUNCATE `audit_events` | Refused (`42501`) | int |
| 11 | Tenant A's events | read as tenant B | Zero rows; B's chain unaffected | int |
| 12 | Payload with `args.password`, `args.card.number` and an operator path | append (default policy), read raw as owner | Stored redacted; plaintext absent; mode `none` drops bodies | int |
| 13 | A pending draft | `transitionDraftAudited` succeeds; loses a race; audit append fails | Event written with the change; no event on lost race; failed append rolls back the change | int |
| 14 | A chain | `exportAudit` then `verifyExport` | OK, proof equals `verifyChain` head | int |
| V1 | `call.passed` append | read back | Row has agent, run, user and tenant | int (release gate) |

## Out of scope
The verify HTTP endpoint (M8 API), the `audit export` CLI (M15), log and span redaction (M14 uses `redact`), result-ref extraction (M10).

## Review log
Round 1 (24 Nov 2026): `invariant-reviewer` and `code-review` (high) on the M2 commit `6988a90`. Tests named `M2-<case> (review 1): ...`. All accepted, none rejected.

| # | Finding | Source | Outcome |
|---|---|---|---|
| R1-1 | Default secret keys matched exact names only: `accessToken`, `x-api-key`, `github_token`, `set-cookie`, header lists passed through | both | Fixed: keys normalised (lower case, `-` and `_` removed) and matched by suffix; `{name, value}` pairs with a secret name have the value redacted. `max_tokens`, `token_type` kept (M2-2 review 1) |
| R1-2 | `$` and a trailing `**` compiled but redacted nothing | both | Fixed: both rejected by `compilePaths` (M2-3) |
| R1-3 | A `__proto__` key broke the append or was silently dropped; a Date became `{}` | both | Fixed: null-prototype copies; only arrays and plain objects are walked, anything else is left for `canonicalJson` to reject (M2-1, M2-13 review 1) |
| R1-4 | Mode `none` dropped AUD-3's before/after; missed nested and non-object bodies | both | Fixed: before/after kept, body keys dropped at any depth, non-object payload stored as `{}` (M2-12 review 1) |
| R1-5 | `verifyChain`/`exportAudit` for a tenant other than the transaction's reported an empty valid chain | code-review | Fixed: refused unless `gate.tenant_id` matches (M2-11 review 1) |
| R1-6 | `transitionDraftAudited` validated after the UPDATE for some inputs | code-review | Fixed: the whole event is prepared (validated, redacted, canonical) before the change (M2-13 review 1) |
| R1-7 | Lock order could deadlock; non-READ COMMITTED isolation read a stale head | code-review | Fixed: audited transitions take the audit lock before the row; appends refuse other isolation levels (M2-9 review 1) |
| R1-8 | Several `**` segments multiplied path states (out of memory) | code-review | Fixed: states de-duplicated (M2-1 review 1 performance test, which crashed before the fix) |
| R1-9 | Callers could back-date `at` | code-review | Fixed: `at` removed from the input; the gate's clock, never earlier than the previous event (M2-6, M2-7 review 1) |

Round 2 (24 Nov 2026): both reviewers on `5e33e93`.

| # | Finding | Source | Outcome |
|---|---|---|---|
| R2-1 | Secret words were matched only at the end of a key: `aws_secret_access_key`, `secretAccessKey`, `password_confirmation`, `passphrase` stored in plain text; plural containers (`tokens`) missed | both | Fixed: strong words match anywhere; entries containing "token" by suffix; `session_id` and `tokens` exactly (M2-2 review 2) |
| R2-2 | Header tuples, capitalised `Name`/`Value` and `key`-named pairs missed | both | Fixed (M2-2 review 2) |
| R2-3 | Mode `none` flattened Dates and Buffers, and stripped `args` inside `before`/`after` policy text | both | Fixed: only plain objects walked; `before`/`after` kept whole (M2-12 review 2) |
| R2-4 | Suffix matching would redact downstream ids (`checkout_session_id`) | code-review | Fixed: `session_id` exact only, and `downstream_ref` is never redacted (AUD-2 evidence) |
| R2-5 | The audit lock was not exported, so other writers could not follow the lock order | code-review | Fixed: `lockAuditChain` exported with the lock-order rule documented |

Round 3 (24 Nov 2026): both reviewers on `838ed0c`. Principle adopted for redaction: in an append-only audit log a missed secret cannot be removed, while an extra redaction only hides a value, so the default rules lean to redacting.

| # | Finding | Source | Outcome |
|---|---|---|---|
| R3-1 | `downstream_ref` skipped all redaction (operator paths and secret keys), so a ref object with `client_secret` was stored in clear | both | Fixed: no exemption; `downstream_ref` is redacted like the rest (point `result_ref_path` at the id itself) (M2-12 review 3) |
| R3-2 | A root payload that is a Date or Buffer was flattened by the object spread | code-review | Fixed: the whole payload must pass `canonicalJson` before any walking (M2-6 review 3) |
| R3-3 | Mode `none` kept `before`/`after` whole for every event | both | Fixed: only for `policy.changed` and `config.changed` (M2-12 review 3) |
| R3-4 | `x-session-id`, `access_tokens`, `api_tokens`, `token_value`, flat `rawHeaders` lists passed through | both | Fixed: every entry matches anywhere in the normalised key; numeric values are kept (token counts); flat name/value string lists are header lists (M2-2 review 3). Two earlier expectations changed on purpose: `token_type` and `tokenizer` are now redacted |
| R3-5 | Over-redaction of `api_key_name`, `cookie_consent`, tag lists | code-review | Rejected with reason: the fail-closed principle above. Operators keep such fields with bodies mode `full` and explicit paths |
| R3-6 | `lockAuditChain` did not validate the tenant or the transaction's tenant | code-review | Fixed (M2-9 review 3) |

Round 4 (24 Nov 2026): final blocker/major check on `076567c`.

| # | Finding | Source | Outcome |
|---|---|---|---|
| R4-1 | The number exemption applied to every secret word, so `password: 482913` or `secret: 4242` was stored in clear | invariant | Fixed: numbers are kept only when "token" is the sole matching word (`max_tokens`); a numeric `otp_token` is the accepted residual risk, covered by an operator path if needed (M2-2 review 4) |

Final state: the last check found no other blockers or majors; remaining minors were rejected with reasons above (R3-5 over-redaction).

## DoD
- [x] every case has a named test
- [x] pnpm check and pnpm test:int green
- [x] both reviews clean or reasoned
- [x] no skipped tests, no TODO without an issue
- [x] exported types have TSDoc
- [x] traceability updated, V-tests present
- [x] model-facing text passes the wording rule (none in M2)
- [x] changeset added
