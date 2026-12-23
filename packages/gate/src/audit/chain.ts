import {
  checkLink,
  exportLines,
  GENESIS_HASH,
  hashAuditRow,
  type AuditRow as SharedAuditRow,
  type VerifyResult,
  verifyExport,
} from "@aatra/audit-format";
import { canonicalJson, compilePaths, type DraftId, GateError, isDraftId, type Json, redact } from "@drafthold/core";
import type { PoolClient } from "pg";
import { type DraftRow, type TransitionFields, transitionDraft } from "../db/repos.ts";
import { assertTenantId } from "../db/tx.ts";
import type { DraftStatus } from "../state/machine.ts";

export { GENESIS_HASH, hashAuditRow, type VerifyResult, verifyExport };

/** Audit event names (HLD 5.9 plus M2 D6). */
export const AUDIT_EVENTS = [
  "call.passed",
  "call.denied",
  "draft.created",
  "draft.replayed",
  "draft.edited",
  "draft.revised",
  "draft.changes_requested",
  "draft.approved",
  "draft.rejected",
  "draft.expired",
  "draft.withdrawn",
  "draft.lapsed",
  "draft.blocked_tool_changed",
  "exec.started",
  "exec.succeeded",
  "exec.failed",
  "exec.unknown",
  "reconcile.probe",
  "reconcile.resolved",
  "reconcile.abandoned",
  "tool.changed",
  "tool.confirmed",
  "policy.changed",
  "config.changed",
  "connection.started",
  "connection.connected",
  "connection.refreshed",
  "connection.reconnect_required",
  "connection.disconnected",
] as const;

/** An audit event name. */
export type AuditEventName = (typeof AUDIT_EVENTS)[number];

/** A stored audit event. */
export type AuditRow = SharedAuditRow<AuditEventName>;

/** What a caller supplies to `appendAudit`. */
export interface AuditInput {
  tenantId: string;
  event: AuditEventName;
  actorType: "agent" | "approver" | "system";
  actorId: string;
  agentId?: string | null;
  runId?: string | null;
  userId?: string | null;
  draftId?: DraftId | null;
  payload?: Json;
}

/** How bodies in the payload are stored (M2 D4). Default `{ mode: "redacted" }`. */
export interface BodiesPolicy {
  mode: "redacted" | "full" | "none";
  paths?: readonly string[];
}

/** Arguments of `transitionDraftAudited` (as `transitionDraft`). */
export interface TransitionArgs {
  tenantId: string;
  draftId: DraftId;
  from: DraftStatus;
  to: DraftStatus;
  set?: TransitionFields;
}

// Request and response bodies. `before`/`after` of policy, config and tool changes are not bodies: AUD-3
// needs them, and a tool schema may have a property named `args` (M4 D9).
const BODY_KEYS: readonly string[] = ["args", "args_final", "result", "response"];

/** Events whose top-level `before`/`after` are configuration, policy or tool definitions that must be kept. */
const CHANGE_EVENTS: ReadonlySet<string> = new Set(["policy.changed", "config.changed", "tool.changed"]);

/**
 * Removes body keys at any depth (mode `none`). For policy, config and tool change events, top-level
 * `before`/`after` are kept whole (AUD-3: policy text uses keys such as `args`). The payload has
 * already passed `canonicalJson`, so it holds only JSON values. Null-prototype copies keep
 * `__proto__` as data.
 */
function dropBodies(v: Json, keepChangeValues: boolean): Json {
  if (Array.isArray(v)) return v.map((x) => dropBodies(x, false));
  if (v === null || typeof v !== "object") return v;
  const out = Object.create(null) as { [k: string]: Json };
  for (const [k, child] of Object.entries(v)) {
    if (BODY_KEYS.includes(k)) continue;
    out[k] = keepChangeValues && (k === "before" || k === "after") ? child : dropBodies(child, false);
  }
  return out;
}

/** Applies the bodies policy to a payload (M2 D4). Redaction happens before hashing and writing. */
function applyBodies(payload: Json, bodies: BodiesPolicy, event: string): Json {
  const paths = compilePaths(bodies.paths ?? []);
  if (bodies.mode === "none") {
    // Without bodies, a payload that is not an object has nothing to keep.
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return {};
    return redact(dropBodies(payload, CHANGE_EVENTS.has(event)), paths);
  }
  return bodies.mode === "full" ? redact(payload, paths, { secretKeys: [] }) : redact(payload, paths);
}

function hasKey(payload: Json | undefined, key: string): boolean {
  return payload !== null && typeof payload === "object" && !Array.isArray(payload) && Object.hasOwn(payload, key);
}

/** Checks an append before any SQL (M2 D6). Throws `invalid_argument`. */
function validate(ev: AuditInput): void {
  assertTenantId(ev.tenantId);
  if (!(AUDIT_EVENTS as readonly string[]).includes(ev.event)) {
    throw new GateError("invalid_argument", "Unknown audit event");
  }
  if (!["agent", "approver", "system"].includes(ev.actorType))
    throw new GateError("invalid_argument", "Bad actor type");
  if (typeof ev.actorId !== "string" || ev.actorId === "")
    throw new GateError("invalid_argument", "actorId is required");
  if (ev.draftId != null && !isDraftId(ev.draftId)) throw new GateError("invalid_argument", "Bad draft id");
  if (
    (ev.event === "policy.changed" || ev.event === "config.changed") &&
    !(hasKey(ev.payload, "before") && hasKey(ev.payload, "after"))
  ) {
    throw new GateError("invalid_argument", `${ev.event} needs before and after values (AUD-3)`);
  }
  if (ev.event === "exec.succeeded" && !hasKey(ev.payload, "downstream_ref")) {
    throw new GateError("invalid_argument", "exec.succeeded needs downstream_ref (AUD-2)");
  }
  // The time is always the gate's own clock (review R1-9): callers cannot back-date events.
  if (Object.hasOwn(ev, "at")) throw new GateError("invalid_argument", "Audit event time is set by the gate");
}

/** Validated event with its payload already redacted and proven canonical: safe to write. */
interface PreparedAudit {
  ev: AuditInput;
  payload: Json;
}

/** Validates and redacts an event without touching the database. Throws before any change is made. */
function prepareAudit(ev: AuditInput, bodies: BodiesPolicy): PreparedAudit {
  validate(ev);
  // The whole input must be JSON before anything walks it: a Date, Buffer or Map anywhere (including
  // the root) is rejected here rather than flattened into an object by redaction (review R3-2).
  try {
    canonicalJson(ev.payload ?? {});
  } catch {
    throw new GateError("invalid_json_value", "Audit payload is not valid JSON");
  }
  const payload = applyBodies(ev.payload ?? {}, bodies, ev.event);
  return { ev, payload };
}

/**
 * Takes the tenant's audit lock (held to the end of the transaction) and checks the isolation level.
 * Lock order rule: a transaction that writes drafts (or other rows) and also appends audit events must
 * call this before its first write, so every such transaction locks in the same order and cannot
 * deadlock (review R1-7). `transitionDraftAudited` does this itself; `appendAudit` takes it if not held.
 */
export async function lockAuditChain(c: PoolClient, tenantId: string): Promise<void> {
  assertTenantId(tenantId);
  await assertTxTenant(c, tenantId);
  const iso = await c.query<{ iso: string }>("SELECT current_setting('transaction_isolation') AS iso");
  // Under REPEATABLE READ or SERIALIZABLE the head read would use a stale snapshot.
  if (iso.rows[0]?.iso !== "read committed") {
    throw new GateError("invalid_argument", "Audit appends need READ COMMITTED isolation");
  }
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended('gate.audit:' || $1, 0))", [tenantId]);
}

/** Throws `invalid_argument` unless the transaction is set to `tenantId` (`gate.tenant_id`). */
export async function assertTxTenant(c: PoolClient, tenantId: string): Promise<void> {
  const r = await c.query<{ t: string | null }>("SELECT current_setting('gate.tenant_id', true) AS t");
  if (r.rows[0]?.t !== tenantId) throw new GateError("invalid_argument", "The transaction is not set to this tenant");
}

interface AuditDbRow {
  tenant_id: string;
  chain_seq: string;
  at: Date;
  agent_id: string | null;
  run_id: string | null;
  user_id: string | null;
  actor_type: AuditRow["actorType"];
  actor_id: string;
  event: AuditEventName;
  draft_id: string | null;
  payload: Json;
  prev_hash: string;
  hash: string;
}

function toAuditRow(r: AuditDbRow): AuditRow {
  return {
    tenantId: r.tenant_id,
    chainSeq: Number(r.chain_seq),
    at: r.at.toISOString(),
    agentId: r.agent_id,
    runId: r.run_id,
    userId: r.user_id,
    actorType: r.actor_type,
    actorId: r.actor_id,
    event: r.event,
    draftId: r.draft_id,
    payload: r.payload,
    prevHash: r.prev_hash,
    hash: r.hash,
  };
}

/**
 * Appends one event to the tenant's chain in the caller's transaction (use `withTenantTx`). Appends for
 * a tenant are serialized by a transaction-level advisory lock, so `chain_seq` stays contiguous under
 * concurrency (M2 D2). Bodies are redacted per `bodies` (default `redacted`) before hashing and writing.
 */
export async function appendAudit(
  c: PoolClient,
  ev: AuditInput,
  bodies: BodiesPolicy = { mode: "redacted" },
): Promise<AuditRow> {
  const prepared = prepareAudit(ev, bodies);
  await lockAuditChain(c, ev.tenantId);
  return writeAudit(c, prepared);
}

/** Writes a prepared event after the head; the caller holds the tenant's audit lock. */
async function writeAudit(c: PoolClient, { ev, payload }: PreparedAudit): Promise<AuditRow> {
  const head = await c.query<{ chain_seq: string; hash: string; at: Date }>(
    "SELECT chain_seq, hash, at FROM audit_events WHERE tenant_id = $1 ORDER BY chain_seq DESC LIMIT 1",
    [ev.tenantId],
  );
  const last = head.rows[0];
  // Millisecond precision, so the hashed ISO string survives the database round trip (M2 D3), and never
  // earlier than the previous event, so times are ordered within a chain even across gate instances.
  const at = new Date(Math.max(Date.now(), last ? last.at.getTime() : 0)).toISOString();
  const row: Omit<AuditRow, "hash"> = {
    tenantId: ev.tenantId,
    chainSeq: last ? Number(last.chain_seq) + 1 : 1,
    at,
    agentId: ev.agentId ?? null,
    runId: ev.runId ?? null,
    userId: ev.userId ?? null,
    actorType: ev.actorType,
    actorId: ev.actorId,
    event: ev.event,
    draftId: ev.draftId ?? null,
    payload,
    prevHash: last ? last.hash : GENESIS_HASH,
  };
  const hash = hashAuditRow(row);
  await c.query(
    `INSERT INTO audit_events (tenant_id, chain_seq, at, agent_id, run_id, user_id, actor_type, actor_id, event,
       draft_id, payload, prev_hash, hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      row.tenantId,
      row.chainSeq,
      row.at,
      row.agentId,
      row.runId,
      row.userId,
      row.actorType,
      row.actorId,
      row.event,
      row.draftId,
      JSON.stringify(row.payload),
      row.prevHash,
      hash,
    ],
  );
  return { ...row, hash };
}

/**
 * Walks the tenant's chain in order and recomputes every hash. Reports the first event where the
 * sequence, link or hash is wrong (a changed byte, a deleted or inserted event).
 */
export async function verifyChain(c: PoolClient, tenantId: string): Promise<VerifyResult> {
  assertTenantId(tenantId);
  await assertTxTenant(c, tenantId);
  const r = await c.query<AuditDbRow>("SELECT * FROM audit_events WHERE tenant_id = $1 ORDER BY chain_seq", [tenantId]);
  let prev = GENESIS_HASH;
  let n = 0;
  for (const db of r.rows) {
    n++;
    const row = toAuditRow(db);
    const reason = checkLink(row, n, prev, tenantId);
    if (reason) return { ok: false, brokenAt: n, reason };
    prev = row.hash;
  }
  return { ok: true, count: n, headHash: prev };
}

/**
 * The tenant's chain as JSONL lines (AUD-5): one canonical JSON event per line, then a final
 * `{"chainProof":{"tenantId","count","headHash"}}` line to keep elsewhere (M2 D8).
 */
export async function exportAudit(c: PoolClient, tenantId: string): Promise<string[]> {
  assertTenantId(tenantId);
  await assertTxTenant(c, tenantId);
  const r = await c.query<AuditDbRow>("SELECT * FROM audit_events WHERE tenant_id = $1 ORDER BY chain_seq", [tenantId]);
  return exportLines(tenantId, r.rows.map(toAuditRow));
}

/**
 * Guarded status change plus its audit event, both in the caller's transaction (gate invariant 5).
 * A lost race appends nothing. If the append throws, the caller's transaction rolls back the change too.
 */
export async function transitionDraftAudited(
  c: PoolClient,
  t: TransitionArgs,
  ev: Omit<AuditInput, "tenantId" | "draftId">,
  bodies?: BodiesPolicy,
): Promise<{ ok: true; draft: DraftRow; audit: AuditRow } | { ok: false; current: DraftStatus | null }> {
  // Prepare the whole event first (validation, redaction, canonical form), so nothing the append could
  // reject is found after the UPDATE. Then take the audit lock before the row lock (review R1-7).
  const prepared = prepareAudit({ ...ev, tenantId: t.tenantId, draftId: t.draftId }, bodies ?? { mode: "redacted" });
  await lockAuditChain(c, t.tenantId);
  const r = await transitionDraft(c, t);
  if (!r.ok) return r;
  const audit = await writeAudit(c, prepared);
  return { ok: true, draft: r.draft, audit };
}
