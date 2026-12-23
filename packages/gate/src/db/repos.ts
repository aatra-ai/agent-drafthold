import {
  type DraftId,
  decryptJson,
  type Encrypted,
  encryptJson,
  GateError,
  hashJson,
  isDraftId,
  type Json,
  type Keyring,
} from "@drafthold/core";
import type { PoolClient } from "pg";
import { canTransition, type DraftStatus } from "../state/machine.ts";
import { assertTenantId } from "./tx.ts";

/** A row of `drafts` as the repositories return it. */
export interface DraftRow {
  id: DraftId;
  tenantId: string;
  agentId: string;
  runId: string | null;
  userId: string | null;
  upstreamId: string;
  tool: string;
  sideEffectClass: string;
  toolFingerprint: string;
  /** The policy version that matched at creation. */
  policyVersion: string | null;
  ruleId: string | null;
  /** The policy version the current approval binds (null until approved). */
  approvedPolicyVersion: string | null;
  currentRevision: number;
  approvedRevision: number | null;
  status: DraftStatus;
  tier: "text" | "tasks" | "elicitation";
  decideBy: Date | null;
  executeWithinSeconds: number | null;
  /** When an approval lapses: decided_at + execute_within, set by the database on approval. */
  lapseAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  decidedAt: Date | null;
  decidedBy: string | null;
  decisionReason: string | null;
  dedupeKey: string | null;
  callbackUrl: string | null;
  /** The W3C trace context of the call that created it (M14 D1), for span links. */
  traceContext: string | null;
}

/** Input to `createDraft`: the draft plus its first revision's args (stored encrypted). */
export interface NewDraft {
  id: DraftId;
  tenantId: string;
  agentId: string;
  runId?: string | null;
  userId?: string | null;
  upstreamId: string;
  tool: string;
  sideEffectClass: string;
  toolFingerprint: string;
  policyVersion?: string | null;
  ruleId?: string | null;
  tier?: "text" | "tasks" | "elicitation";
  decideBy?: Date | null;
  executeWithinSeconds?: number | null;
  dedupeKey?: string | null;
  callbackUrl?: string | null;
  args: Json;
  rationale?: string | null;
  /** The creating call's span context as a W3C traceparent (M14 D1). */
  traceContext?: string | null;
}

/**
 * Columns a transition may set along with the status. The database trigger decides which edges may
 * change which fields (approval-bound fields only into `approved`, decision fields only on a decision).
 */
export interface TransitionFields {
  currentRevision?: number;
  approvedRevision?: number | null;
  toolFingerprint?: string;
  policyVersion?: string;
  /** Required on decision edges (into approved, rejected, changes_requested). The database stamps decided_at. */
  decidedBy?: string | null;
  decisionReason?: string | null;
}

/**
 * Input to `recordDecision`. `id` is the client's `decision_id`. A decision binds the revision, its
 * args hash, the tool fingerprint and the policy version (gate invariant 7).
 */
export interface NewDecision {
  id: string;
  tenantId: string;
  draftId: DraftId;
  revisionNo: number;
  actorId: string;
  decision: "approve" | "reject" | "request_changes";
  argsHash: string;
  toolFingerprint: string;
  policyVersion: string | null;
}

/** AAD for a revision's args: binds the ciphertext to its row (M1 invariant 5). */
export function revisionAad(draftId: DraftId, revisionNo: number): string {
  return `draft_revisions:${draftId}:${revisionNo}`;
}

const DRAFT_COLUMNS = `id, tenant_id, agent_id, run_id, user_id, upstream_id, tool, side_effect_class, tool_fingerprint,
  policy_version, rule_id, approved_policy_version, current_revision, approved_revision, status, tier, decide_by,
  extract(epoch from execute_within)::float8 as execute_within_s, lapse_at, created_at, updated_at, decided_at, decided_by,
  decision_reason, dedupe_key, callback_url, trace_context`;

interface DraftDbRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  run_id: string | null;
  user_id: string | null;
  upstream_id: string;
  tool: string;
  side_effect_class: string;
  tool_fingerprint: string;
  policy_version: string | null;
  rule_id: string | null;
  approved_policy_version: string | null;
  current_revision: number;
  approved_revision: number | null;
  status: DraftStatus;
  tier: DraftRow["tier"];
  decide_by: Date | null;
  execute_within_s: number | null;
  lapse_at: Date | null;
  created_at: Date;
  updated_at: Date;
  decided_at: Date | null;
  decided_by: string | null;
  decision_reason: string | null;
  dedupe_key: string | null;
  callback_url: string | null;
  trace_context: string | null;
}

function toDraft(r: DraftDbRow): DraftRow {
  return {
    id: r.id as DraftId,
    tenantId: r.tenant_id,
    agentId: r.agent_id,
    runId: r.run_id,
    userId: r.user_id,
    upstreamId: r.upstream_id,
    tool: r.tool,
    sideEffectClass: r.side_effect_class,
    toolFingerprint: r.tool_fingerprint,
    policyVersion: r.policy_version,
    ruleId: r.rule_id,
    approvedPolicyVersion: r.approved_policy_version,
    currentRevision: r.current_revision,
    approvedRevision: r.approved_revision,
    status: r.status,
    tier: r.tier,
    decideBy: r.decide_by,
    executeWithinSeconds: r.execute_within_s,
    lapseAt: r.lapse_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    decidedAt: r.decided_at,
    decidedBy: r.decided_by,
    decisionReason: r.decision_reason,
    dedupeKey: r.dedupe_key,
    callbackUrl: r.callback_url,
    traceContext: r.trace_context ?? null,
  };
}

function assertDraftId(id: unknown): asserts id is DraftId {
  if (!isDraftId(id)) throw new GateError("invalid_argument", "A valid draft id is required");
}

function assertDraftWindows(d: NewDraft): void {
  const w = d.executeWithinSeconds;
  if (w !== undefined && w !== null && !(Number.isFinite(w) && w > 0)) {
    throw new GateError("invalid_argument", "executeWithinSeconds must be a positive number of seconds");
  }
  const by = d.decideBy;
  if (by !== undefined && by !== null && !(by instanceof Date && Number.isFinite(by.getTime()))) {
    throw new GateError("invalid_argument", "decideBy must be a valid date");
  }
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const DECISION_STATUSES: ReadonlySet<DraftStatus> = new Set(["approved", "rejected", "changes_requested"]);

function isPositiveInt(n: unknown): n is number {
  return Number.isSafeInteger(n) && (n as number) >= 1;
}

function assertRevision(n: unknown): asserts n is number {
  if (!isPositiveInt(n)) {
    throw new GateError("invalid_argument", "A positive integer revision is required");
  }
}

/** Inserts a tenant. Run inside `withTenantTx(pool, t.id, ...)`. */
export async function insertTenant(c: PoolClient, t: { id: string; name: string }): Promise<void> {
  assertTenantId(t.id);
  await c.query("INSERT INTO tenants (id, name) VALUES ($1, $2)", [t.id, t.name]);
}

/** Inserts an agent. */
export async function insertAgent(
  c: PoolClient,
  a: { tenantId: string; id: string; name: string; authKind: "bearer" | "jwt" },
): Promise<void> {
  assertTenantId(a.tenantId);
  await c.query("INSERT INTO agents (tenant_id, id, name, auth_kind) VALUES ($1, $2, $3, $4)", [
    a.tenantId,
    a.id,
    a.name,
    a.authKind,
  ]);
}

/** Inserts an upstream. */
export async function insertUpstream(
  c: PoolClient,
  u: {
    tenantId: string;
    id: string;
    transport: "http" | "stdio";
    endpoint: string;
    authMode: string;
    trust: "trusted" | "untrusted";
  },
): Promise<void> {
  assertTenantId(u.tenantId);
  await c.query(
    "INSERT INTO upstreams (tenant_id, id, transport, endpoint, auth_mode, trust) VALUES ($1, $2, $3, $4, $5, $6)",
    [u.tenantId, u.id, u.transport, u.endpoint, u.authMode, u.trust],
  );
}

/**
 * Creates a `pending` draft and its revision 1, with the args encrypted (AAD bound to the revision) and
 * hashed canonically. Dedupe keys are per agent: if this agent already used `dedupeKey` for the same
 * call (upstream, tool, end user, callback and args), stores nothing and returns that draft with
 * `created: false`; if it used the key for anything different, throws `conflict`. Fields the policy
 * derives on each call (side-effect class, windows, policy version, run) come from the first call, and
 * tool fingerprint drift is caught at reserve time (M1 review R3-3, R3-4).
 */
export async function createDraft(
  c: PoolClient,
  ring: Keyring,
  d: NewDraft,
): Promise<{ created: boolean; draft: DraftRow }> {
  assertTenantId(d.tenantId);
  assertDraftId(d.id);
  assertDraftWindows(d);
  // Encrypt first: it validates the args and its error names no keys (they may be protected data).
  // Only then hash, which cannot fail for args that encrypted. Nothing is written before both succeed.
  const argsEnc = encryptJson(ring, d.args, revisionAad(d.id, 1));
  const argsHash = hashJson(d.args);
  const inserted = await c.query<DraftDbRow>(
    `INSERT INTO drafts (id, tenant_id, agent_id, run_id, user_id, upstream_id, tool, side_effect_class,
       tool_fingerprint, policy_version, rule_id, status, tier, decide_by, execute_within, dedupe_key, callback_url,
       trace_context)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending', $12, $13, make_interval(secs => $14), $15, $16, $17)
     ON CONFLICT (tenant_id, agent_id, dedupe_key) DO NOTHING
     RETURNING ${DRAFT_COLUMNS}`,
    [
      d.id,
      d.tenantId,
      d.agentId,
      d.runId ?? null,
      d.userId ?? null,
      d.upstreamId,
      d.tool,
      d.sideEffectClass,
      d.toolFingerprint,
      d.policyVersion ?? null,
      d.ruleId ?? null,
      d.tier ?? "text",
      d.decideBy ?? null,
      d.executeWithinSeconds ?? null,
      d.dedupeKey ?? null,
      d.callbackUrl ?? null,
      d.traceContext ?? null,
    ],
  );
  const row = inserted.rows[0];
  if (!row) {
    // Same agent, same dedupe key: a replay only if it asks for the same thing.
    const existing = await c.query<DraftDbRow & { args_hash: string }>(
      `SELECT ${DRAFT_COLUMNS},
         (SELECT r.args_hash FROM draft_revisions r
           WHERE r.tenant_id = drafts.tenant_id AND r.draft_id = drafts.id AND r.revision_no = 1) AS args_hash
       FROM drafts WHERE tenant_id = $1 AND agent_id = $2 AND dedupe_key = $3`,
      [d.tenantId, d.agentId, d.dedupeKey],
    );
    const first = existing.rows[0];
    if (!first) throw new GateError("conflict", "Dedupe key is in use but its draft is not visible");
    if (
      first.upstream_id !== d.upstreamId ||
      first.tool !== d.tool ||
      first.user_id !== (d.userId ?? null) ||
      first.callback_url !== (d.callbackUrl ?? null) ||
      first.args_hash !== argsHash
    ) {
      throw new GateError("conflict", "Dedupe key was already used for a different call");
    }
    return { created: false, draft: toDraft(first) };
  }
  await c.query(
    `INSERT INTO draft_revisions (tenant_id, draft_id, revision_no, author_type, author_id, args_enc, args_hash, rationale)
     VALUES ($1, $2, 1, 'agent', $3, $4, $5, $6)`,
    [d.tenantId, d.id, d.agentId, JSON.stringify(argsEnc), argsHash, d.rationale ?? null],
  );
  return { created: true, draft: toDraft(row) };
}

/** Reads one draft of `tenantId` (the app filter; RLS is the second layer). */
export async function getDraft(c: PoolClient, tenantId: string, id: DraftId): Promise<DraftRow | null> {
  assertTenantId(tenantId);
  assertDraftId(id);
  const r = await c.query<DraftDbRow>(`SELECT ${DRAFT_COLUMNS} FROM drafts WHERE tenant_id = $1 AND id = $2`, [
    tenantId,
    id,
  ]);
  const row = r.rows[0];
  return row ? toDraft(row) : null;
}

/** Decrypts one revision's args, or null if there is no such revision. Fails closed on tampering. */
export async function getRevisionArgs(
  c: PoolClient,
  ring: Keyring,
  tenantId: string,
  draftId: DraftId,
  revisionNo: number,
): Promise<Json | null> {
  assertTenantId(tenantId);
  assertDraftId(draftId);
  assertRevision(revisionNo);
  const r = await c.query<{ args_enc: Encrypted }>(
    "SELECT args_enc FROM draft_revisions WHERE tenant_id = $1 AND draft_id = $2 AND revision_no = $3",
    [tenantId, draftId, revisionNo],
  );
  const row = r.rows[0];
  return row ? decryptJson(ring, row.args_enc, revisionAad(draftId, revisionNo)) : null;
}

const TRANSITION_COLUMNS: Record<keyof TransitionFields, string> = {
  currentRevision: "current_revision",
  approvedRevision: "approved_revision",
  toolFingerprint: "tool_fingerprint",
  policyVersion: "approved_policy_version",
  decidedBy: "decided_by",
  decisionReason: "decision_reason",
};

/**
 * Guarded compare-and-set status change (gate invariant 5): updates only if the draft is still in
 * `from`. On a lost race returns `{ ok: false, current }` with the status the row has now (null if it
 * does not exist for this tenant). An edge not in `TRANSITIONS` throws `invalid_argument` before any SQL.
 */
export async function transitionDraft(
  c: PoolClient,
  t: { tenantId: string; draftId: DraftId; from: DraftStatus; to: DraftStatus; set?: TransitionFields },
): Promise<{ ok: true; draft: DraftRow } | { ok: false; current: DraftStatus | null }> {
  if (!canTransition(t.from, t.to)) {
    throw new GateError("invalid_argument", `Draft status change ${t.from} -> ${t.to} is not allowed`);
  }
  // Every decision names who made it, and every approval binds a policy version (the database refuses
  // both too; checking here gives callers invalid_argument instead of a raw 23514).
  if (DECISION_STATUSES.has(t.to) && !(typeof t.set?.decidedBy === "string" && t.set.decidedBy !== "")) {
    throw new GateError("invalid_argument", `A change to ${t.to} needs decidedBy`);
  }
  if (t.to === "approved" && t.set?.policyVersion === undefined) {
    throw new GateError("invalid_argument", "An approval needs policyVersion");
  }
  assertTenantId(t.tenantId);
  assertDraftId(t.draftId);
  const params: unknown[] = [t.to, t.draftId, t.tenantId, t.from];
  const sets = ["status = $1"];
  for (const [k, v] of Object.entries(t.set ?? {})) {
    if (!Object.hasOwn(TRANSITION_COLUMNS, k)) throw new GateError("invalid_argument", "Unknown transition field");
    // undefined would be sent as NULL and silently clear the column; use null to clear on purpose.
    if (v === undefined) throw new GateError("invalid_argument", `Transition field ${k} is undefined`);
    if ((k === "currentRevision" || (k === "approvedRevision" && v !== null)) && !isPositiveInt(v)) {
      throw new GateError("invalid_argument", `Transition field ${k} must be a positive integer`);
    }
    if (k === "toolFingerprint" && !(typeof v === "string" && SHA256_RE.test(v))) {
      throw new GateError("invalid_argument", "Transition field toolFingerprint must be a SHA-256 hex digest");
    }
    if (k === "policyVersion" && !(typeof v === "string" && v !== "")) {
      throw new GateError("invalid_argument", "Transition field policyVersion must be a non-empty string");
    }
    params.push(v);
    sets.push(`${TRANSITION_COLUMNS[k as keyof TransitionFields]} = $${params.length}`);
  }
  const r = await c.query<DraftDbRow>(
    `UPDATE drafts SET ${sets.join(", ")} WHERE id = $2 AND tenant_id = $3 AND status = $4 RETURNING ${DRAFT_COLUMNS}`,
    params,
  );
  const row = r.rows[0];
  if (row) return { ok: true, draft: toDraft(row) };
  const now = await c.query<{ status: DraftStatus }>("SELECT status FROM drafts WHERE id = $1 AND tenant_id = $2", [
    t.draftId,
    t.tenantId,
  ]);
  return { ok: false, current: now.rows[0]?.status ?? null };
}

/**
 * Records a decision once per `(tenant, decision_id)`. An exact repeat stores nothing and returns
 * `recorded: false`; the same id with any different content throws `conflict` (never a silent replay).
 */
export async function recordDecision(c: PoolClient, d: NewDecision): Promise<{ recorded: boolean }> {
  assertTenantId(d.tenantId);
  assertDraftId(d.draftId);
  assertRevision(d.revisionNo);
  // Gate invariant 7: an approval binds a policy version.
  if (d.decision === "approve" && !(typeof d.policyVersion === "string" && d.policyVersion !== "")) {
    throw new GateError("invalid_argument", "An approve decision needs a policy version");
  }
  const values = [
    d.tenantId,
    d.id,
    d.draftId,
    d.revisionNo,
    d.actorId,
    d.decision,
    d.argsHash,
    d.toolFingerprint,
    d.policyVersion,
  ];
  const r = await c.query(
    `INSERT INTO decisions (tenant_id, id, draft_id, revision_no, actor_id, decision, args_hash, tool_fingerprint, policy_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (tenant_id, id) DO NOTHING`,
    values,
  );
  if (r.rowCount === 1) return { recorded: true };
  const same = await c.query(
    `SELECT 1 FROM decisions WHERE tenant_id = $1 AND id = $2 AND draft_id = $3 AND revision_no = $4
       AND actor_id = $5 AND decision = $6 AND args_hash = $7 AND tool_fingerprint = $8
       AND policy_version IS NOT DISTINCT FROM $9`,
    values,
  );
  if (same.rowCount !== 1) throw new GateError("conflict", "Decision id was already used for a different decision");
  return { recorded: false };
}

/** Drafts of one agent and user (null equals null), newest first (M7 D6, D7). */
export async function listDraftsFor(
  c: PoolClient,
  f: { tenantId: string; agentId: string; userId: string | null; status?: DraftStatus; limit: number },
): Promise<DraftRow[]> {
  assertTenantId(f.tenantId);
  const r = await c.query<DraftDbRow>(
    `SELECT ${DRAFT_COLUMNS} FROM drafts
      WHERE tenant_id = $1 AND agent_id = $2 AND user_id IS NOT DISTINCT FROM $3 AND ($4::text IS NULL OR status = $4)
      ORDER BY created_at DESC, id DESC LIMIT $5`,
    [f.tenantId, f.agentId, f.userId, f.status ?? null, f.limit],
  );
  return r.rows.map(toDraft);
}

/**
 * Stores a new revision's args, encrypted with the revision's own AAD (M7 D9). The caller moves the draft
 * to that revision in the same transaction. Returns the args hash.
 */
export async function addRevision(
  c: PoolClient,
  ring: Keyring,
  r: {
    tenantId: string;
    draftId: DraftId;
    revisionNo: number;
    authorType: "agent" | "approver";
    authorId: string;
    args: Json;
  },
): Promise<{ argsHash: string }> {
  assertTenantId(r.tenantId);
  assertDraftId(r.draftId);
  assertRevision(r.revisionNo);
  const argsEnc = encryptJson(ring, r.args, revisionAad(r.draftId, r.revisionNo));
  const argsHash = hashJson(r.args);
  await c.query(
    `INSERT INTO draft_revisions (tenant_id, draft_id, revision_no, author_type, author_id, args_enc, args_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [r.tenantId, r.draftId, r.revisionNo, r.authorType, r.authorId, JSON.stringify(argsEnc), argsHash],
  );
  return { argsHash };
}

/** One draft comment. */
export interface DraftComment {
  revisionNo: number;
  authorType: "agent" | "approver";
  authorId: string;
  body: string;
  createdAt: Date;
}

/** Appends a comment to a revision (COMM-6: comments are append-only; there is no update or delete). */
export async function addComment(
  c: PoolClient,
  m: {
    tenantId: string;
    draftId: DraftId;
    revisionNo: number;
    authorType: "agent" | "approver";
    authorId: string;
    body: string;
  },
): Promise<void> {
  assertTenantId(m.tenantId);
  assertDraftId(m.draftId);
  await c.query(
    `INSERT INTO draft_comments (tenant_id, draft_id, revision_no, author_type, author_id, body)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [m.tenantId, m.draftId, m.revisionNo, m.authorType, m.authorId, m.body],
  );
}

/** Comments on one revision, oldest first, optionally of one author type. */
export async function listComments(
  c: PoolClient,
  q: { tenantId: string; draftId: DraftId; revisionNo: number; authorType?: "agent" | "approver" },
): Promise<DraftComment[]> {
  assertTenantId(q.tenantId);
  assertDraftId(q.draftId);
  const r = await c.query<{
    revision_no: number;
    author_type: "agent" | "approver";
    author_id: string;
    body: string;
    created_at: Date;
  }>(
    `SELECT revision_no, author_type, author_id, body, created_at FROM draft_comments
      WHERE tenant_id = $1 AND draft_id = $2 AND revision_no = $3 AND ($4::text IS NULL OR author_type = $4)
      ORDER BY id`,
    [q.tenantId, q.draftId, q.revisionNo, q.authorType ?? null],
  );
  return r.rows.map((x) => ({
    revisionNo: x.revision_no,
    authorType: x.author_type,
    authorId: x.author_id,
    body: x.body,
    createdAt: x.created_at,
  }));
}
