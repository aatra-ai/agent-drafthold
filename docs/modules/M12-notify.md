# M12: Notify
Package: `packages/gate` (`src/notify`: the outbox from the audit chain, envelopes, signing, delivery with backoff, reminders, email), migration `20261126000010_notifications.sql`, a `notify` config section and per-agent `callback` in `packages/core`.
Requirements: DRAFT-9 (reminders at 50% and 90% of `decide_by`; expire is M10), DRAFT-10 (signed callback to the agent's harness), SESS-7 (versioned envelope, retries with backoff, delivery log), SEC-2 (separate signing credentials per target). Gate invariants 5, 12, 13.
V-tests fed: V13 webhook part (the callback fires once each for `changes_requested` and `succeeded`).

Branch `m12-notify`, cut from `main` after M11 (committed as 7715260).

## Purpose
Tell people and harnesses when something happens to a draft, exactly once per event, without slowing down or endangering the path that decides and executes it: approvers learn of new drafts (and get reminded), and the agent's harness learns of every decision and outcome so it can resume a run without polling.

## Decisions (mine, for later review)
| # | Decision | Reason |
|---|---|---|
| D1 | **Outbox from the audit chain**: a dispatcher reads each tenant's new audit events after a cursor (`notify_cursor`), and for each mapped event inserts one `notifications` row per target with a unique `(tenant, audit_seq, target)` key, then advances the cursor, in one transaction. *(Review:)* a tenant's cursor starts at the current end of its chain, so enabling notifications never replays history; the envelope's status and revision are those right after the event, not at collection. Every status change already writes its audit event in its own transaction (M2, M5 to M11), so no transition is missed or invented, and the deciding paths do not change | Exactly once per transition, with no second write path |
| D2 | **Targets** (all operator configuration, never agent input, so no SSRF from agents): `notify.approver_webhook: { url, secret }`, `notify.approver_email: { smtp_url, from, to: [...] }` (tenant-wide), and per agent `callback: { url, secret }`. URLs are https, or http on loopback. Secrets come from config (usually `${ENV}`), at least 32 characters, and differ per target (SEC-2) | HLD 5.6 |
| D3 | **What goes where**: approver webhook and email get `draft.created` and the reminders; the agent's callback gets `draft.changes_requested`, `draft.approved`, `draft.rejected`, `draft.expired`, `draft.lapsed`, `exec.succeeded`, `exec.failed`, `exec.unknown`, `reconcile.resolved` and `reconcile.abandoned` | HLD 5.6 list |
| D4 | **Envelope v1** (JSON, no args, results, comments or reasons): `{ version: "1", id, event, occurred_at, tenant_id, draft: { id, status, tool, revision, agent_id, run_id, url } }`. `id` is the delivery's stable id, so a receiver can drop duplicates. Email bodies carry the same fields as text with the draft link | Gate invariant 13; receivers dedupe |
| D5 | **Signature**: header `Drafthold-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`, plus `Drafthold-Event` and `Drafthold-Delivery`. A `verifySignature(secret, header, body, now, toleranceSeconds = 300)` helper is exported for receivers and tests | Replay-resistant, Stripe-style |
| D6 | **Delivery** *(review: its own loop with a 20 s budget per run, so a slow receiver never holds expiry or lapse; one row leased at a time for 120 s, longer than any send; the result written only if the row is still pending at the same attempt count; SMTP connect, greeting and socket time out; a target removed from config fails at once)*: due rows are sent by the worker, 10 s timeout, no redirects followed; a 2xx is `delivered`. Otherwise the next try waits 10 s, 30 s, 2 min, 10 min, 30 min, 2 h; after 7 tries the row is `failed`. Each try updates `attempts`, `last_status`, `last_error` (a code, never a response body) and `next_at`. Rows are claimed with `FOR UPDATE SKIP LOCKED`, so two workers never send one row at once | SESS-7 |
| D7 | **Reminders** (DRAFT-9): a `pending` draft past 50% and past 90% of its window (`created_at` to `decide_by`) gets one `reminder_50` and one `reminder_90` row (unique per draft and kind) to the approver targets; *(review)* a draft first seen past 90% gets only `reminder_90`, and drafts already reminded at 90% are not selected again | DRAFT-9 v0.1 |
| D8 | **Delivery log**: `GET /api/notifications?status&limit` (approver credential, own tenant) lists recent rows without secrets or bodies | SESS-7 |
| D9 | Email uses nodemailer 10.5.0 (released 10 Nov 2026, 15 days old) over the configured SMTP URL; *(review: it does ship types, which are used; an earlier local declaration was removed)*. Tests use smtp-server 3.21.4 (same age) as a real SMTP receiver | Real SMTP in tests |

## Public interface
```ts
// packages/gate/src/notify
export const ENVELOPE_VERSION = "1";
export function sign(secret: string, body: string, nowSeconds: number): string;          // header value
export function verifySignature(secret: string, header: string, body: string, nowSeconds: number, toleranceSeconds?: number): boolean;
export function backoffSeconds(attempt: number): number | null;                         // null: give up
export function reminderDue(createdAt: Date, decideBy: Date, now: Date): Array<"reminder_50" | "reminder_90">;
export function envelope(e: { id: string; event: string; occurredAt: Date; tenantId: string; draft: DraftRow; publicUrl: string }): Record<string, unknown>;
export async function collect(db: Pool, config: GateConfig, tenantId: string): Promise<number>;       // outbox rows created
export async function deliverDue(db: Pool, config: GateConfig, tenantId: string, deps?: { fetch?: typeof fetch; mailer?: Mailer; now?: () => Date }): Promise<number>;
```

## Invariants
1. One notification per (event, target); a re-run of the collector creates nothing new (D1).
2. A notification is created only from a committed audit event of that tenant (gate invariants 5, 12).
3. No envelope or log row carries args, results, comments, reasons or secrets (gate invariant 13).
4. Targets come only from operator config (no agent-supplied URL).
5. A failing receiver never blocks or changes a draft; delivery runs apart from the decide and execute paths.

## Acceptance cases
| # | Given | When | Then | Layer |
|---|---|---|---|---|
| 1 | A body and secret | `sign`, `verifySignature` | round trip; a changed body, wrong secret or old timestamp fails | unit |
| 2 | Attempts 1 to 8 | `backoffSeconds` | 10, 30, 120, 600, 1800, 7200, then null | unit |
| 3 | A window | `reminderDue` | none before 50%, `reminder_50` from 50%, both from 90% | unit |
| 4 | Config | parse | https or loopback http only; secret length; duplicate secrets refused | unit |
| 5 | **V13 webhook part**: an agent with a callback | request changes, revise, approve, execute | the receiver gets `changes_requested`, `approved`, `succeeded` once each, signed, envelope v1, no args | int |
| 6 | An approver webhook and email | a new draft | webhook and an email (real SMTP) once each | int |
| 7 | A receiver failing twice then accepting | deliveries | three tries on the backoff schedule (clock injected), then `delivered`; the log shows attempts | int |
| 8 | The collector run twice | collect | no duplicate rows | int |
| 9 | A pending draft at 55% and at 95% of its window | the sweep | one `reminder_50`, then one `reminder_90` | int |
| 10 | Two tenants, each with a target | collect and `GET /api/notifications` | each has rows and sees only its own | int |
| 11 | *(review)* Another worker finishes a row during this worker's send | the result write | not overwritten | int |
| 12 | *(review)* A tenant with audit history and no cursor | first collect | nothing from history; later events notified | int |
| 13 | *(review)* A target removed from config | delivery | `failed` at once (`target_removed`) | int |

## Out of scope
Slack and escalation (v0.2); a UI page for the delivery log; MCP resource notifications (M13); approver-specific routing.

## Review log
One combined round (code review at medium plus the invariant reviewer). Fixed findings got a test; one mutation (the cursor never advancing) survived because exactly-once rests on the unique keys, which M12-8 checks; the cursor only avoids rescanning.

- **R1 (both, important), fixed:** a batch lease could expire mid-batch, so a second worker re-sent rows, and the unguarded result write could turn a delivered row back to pending. One row at a time, a 120 s lease, and a guarded write (`status = 'pending' AND attempts = old`). Test M12-11.
- **R2 (both, important), fixed:** delivery ran inside the sweep, so one hung receiver held expiry, lapse and stuck detection for every tenant. Delivery has its own loop with a time budget.
- **R3 (both, important), fixed:** email had no timeout (nodemailer defaults are minutes). Connect, greeting and socket timeouts are set.
- **R4 (both, important), fixed:** envelopes showed the draft's state at collection, not at the event. Status and revision now come from the event. M12-5 asserts each.
- **R5 (code review, important), fixed:** first use replayed the whole audit history. The cursor is seeded at the end of the chain. Test M12-12.
- **R6 (code review, important), fixed:** reminders starved past 500 qualifying drafts. Drafts already reminded at 90% are excluded.
- **R7 (invariant review), fixed:** M12-10 passed trivially (the other tenant had no targets). Both tenants now have targets and rows, and each sees only its own.
- **Nits fixed:** a removed target fails at once (M12-13); a draft first seen past 90% gets one reminder, not two (**test change**: M12-3 now expects only `reminder_90` past 90%); M12-8 asserts the first collect made rows; nodemailer's own types replace a wrong local declaration.
- **Recorded (Low):** signing secrets are checked against each other, not against agent or approver tokens; the delivery log has no UI page yet.

## DoD
- [x] every case has a named test
- [x] pnpm check and pnpm test:int green
- [x] both reviews clean or reasoned
- [x] no skipped tests, no TODO without an issue
- [x] exported types have TSDoc
- [x] traceability updated, V-tests present
- [x] model-facing text passes the wording rule
- [x] changeset added
