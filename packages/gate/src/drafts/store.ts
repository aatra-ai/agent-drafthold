// Agent-side draft operations (M7 D6 to D9). Every function runs inside the caller's tenant transaction and
// scopes the draft to the principal: another agent's or user's draft reads as not found (no existence oracle).
import { type DraftId, GateError, isDraftId, type Json, type Keyring } from "@drafthold/core";
import type { Decision } from "@drafthold/policy";
import type { PoolClient } from "pg";
import { appendAudit, lockAuditChain } from "../audit/chain.ts";
import type { Principal } from "../auth/index.ts";
import type { CatalogTool } from "../catalog/types.ts";
import {
  addComment,
  addRevision,
  type DraftComment,
  type DraftRow,
  getDraft,
  listComments,
  listDraftsFor,
  transitionDraft,
} from "../db/repos.ts";
import { DRAFT_STATUSES, type DraftStatus } from "../state/machine.ts";
import { validateArgs } from "./keys.ts";

const MAX_TEXT = 500;
const MAX_REPLY = 4000;

/** A comment as the agent sees it. */
export type AgentComment = Pick<DraftComment, "authorType" | "body" | "createdAt"> & { readonly revision: number };

/** The draft if it belongs to this principal (same tenant, agent and user), else null (D6). */
export async function getMyDraft(
  c: PoolClient,
  p: Principal,
  id: unknown,
  opts: { readonly forUpdate?: boolean } = {},
): Promise<DraftRow | null> {
  if (!isDraftId(id)) return null;
  // A change locks the row first, so its CAS starts from the status it read (code review M7 nits).
  if (opts.forUpdate) {
    // One lock order everywhere: the tenant's audit lock, then the draft row (review M10; chain.ts R1-7).
    await lockAuditChain(c, p.tenantId);
    await c.query("SELECT 1 FROM drafts WHERE tenant_id = $1 AND id = $2 FOR UPDATE", [p.tenantId, id]);
  }
  const d = await getDraft(c, p.tenantId, id);
  return d && d.agentId === p.agentId && d.userId === p.userId ? d : null;
}

/** The caller's drafts, newest first (D7). An unknown status filter is `invalid_argument`. */
export async function listMyDrafts(
  c: PoolClient,
  p: Principal,
  o: { readonly status?: unknown; readonly limit: number },
): Promise<DraftRow[]> {
  if (o.status !== undefined && !(DRAFT_STATUSES as readonly unknown[]).includes(o.status)) {
    throw new GateError("invalid_argument", "status is not a draft status", { expose: true });
  }
  return listDraftsFor(c, {
    tenantId: p.tenantId,
    agentId: p.agentId,
    userId: p.userId,
    ...(o.status ? { status: o.status as DraftStatus } : {}),
    limit: o.limit,
  });
}

/** Reviewers' comments on one revision (COMM-2), oldest first. */
export async function reviewerComments(
  c: PoolClient,
  tenantId: string,
  id: DraftId,
  revision: number,
): Promise<AgentComment[]> {
  const rows = await listComments(c, { tenantId, draftId: id, revisionNo: revision, authorType: "approver" });
  return rows.map((r) => ({ revision: r.revisionNo, authorType: r.authorType, body: r.body, createdAt: r.createdAt }));
}

function actor(p: Principal, d: DraftRow) {
  return {
    tenantId: p.tenantId,
    actorType: "agent" as const,
    actorId: p.agentId,
    agentId: p.agentId,
    userId: p.userId,
    runId: d.runId,
    draftId: d.id,
  };
}

const text = (v: unknown, max: number): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, max) : undefined;

/** The result of `withdrawDraft`. */
export type WithdrawResult =
  | { readonly ok: true; readonly draft: DraftRow }
  | { readonly ok: false; readonly error: "not_found" }
  | { readonly ok: false; readonly error: "not_withdrawable"; readonly status: DraftStatus };

/** Withdraws a pending or changes-requested draft, audited in the same transaction (D8, invariant 5). */
export async function withdrawDraft(
  c: PoolClient,
  p: Principal,
  id: unknown,
  reason?: unknown,
): Promise<WithdrawResult> {
  const d = await getMyDraft(c, p, id, { forUpdate: true });
  if (!d) return { ok: false, error: "not_found" };
  if (d.status !== "pending" && d.status !== "changes_requested") {
    return { ok: false, error: "not_withdrawable", status: d.status };
  }
  const t = await transitionDraft(c, { tenantId: p.tenantId, draftId: d.id, from: d.status, to: "withdrawn" });
  if (!t.ok) return { ok: false, error: "not_withdrawable", status: t.current ?? d.status };
  const why = text(reason, MAX_TEXT);
  await appendAudit(c, {
    ...actor(p, d),
    event: "draft.withdrawn",
    payload: { draft_id: d.id, from: d.status, ...(why ? { reason: why } : {}) },
  });
  return { ok: true, draft: t.draft };
}

/** The result of `reviseDraft`. */
export type ReviseResult =
  | { readonly ok: true; readonly draft: DraftRow }
  | { readonly ok: false; readonly error: "not_found" | "tool_unavailable" | "tool_changed" }
  | { readonly ok: false; readonly error: "not_allowed"; readonly ruleId: string; readonly reason?: string }
  | { readonly ok: false; readonly error: "not_revisable"; readonly status: DraftStatus }
  | { readonly ok: false; readonly error: "invalid_arguments" | "invalid_schema"; readonly message: string };

/**
 * Answers a `changes_requested` review with revision n+1 (D9, COMM-2): validated against the tool's current
 * definition, stored encrypted, the draft moved back to `pending` at n+1, the reply kept as an agent comment
 * and `draft.revised` audited, all in the caller's transaction. A lost race throws `conflict`, so the caller's
 * transaction rolls back and no revision is left behind.
 */
export async function reviseDraft(
  c: PoolClient,
  ring: Keyring,
  p: Principal,
  r: {
    readonly id: unknown;
    readonly args: unknown;
    readonly reply?: unknown;
    readonly tool: CatalogTool | null;
    /** Runs policy on the revised args (gate invariant 8): a revision is decided like a new call. */
    readonly decide: (draft: DraftRow, args: unknown) => Promise<Decision>;
  },
): Promise<ReviseResult> {
  const d = await getMyDraft(c, p, r.id, { forUpdate: true });
  if (!d) return { ok: false, error: "not_found" };
  if (d.status !== "changes_requested") return { ok: false, error: "not_revisable", status: d.status };
  if (r.tool?.status !== "active" || !r.tool.listed) return { ok: false, error: "tool_unavailable" };
  // The draft is bound to the definition it was made with; a changed tool needs a new draft (fail closed).
  if (r.tool.fingerprint !== d.toolFingerprint) return { ok: false, error: "tool_changed" };
  if (r.args === null || typeof r.args !== "object" || Array.isArray(r.args)) {
    return { ok: false, error: "invalid_arguments", message: "args must be an object" };
  }
  const v = validateArgs(r.tool.definition.inputSchema, r.args);
  if (!v.ok) return { ok: false, error: v.code, message: v.message };
  const decision = await r.decide(d, r.args);
  if (decision.action === "deny") {
    return {
      ok: false,
      error: "not_allowed",
      ruleId: decision.ruleId,
      ...(decision.reason ? { reason: decision.reason } : {}),
    };
  }

  const next = d.currentRevision + 1;
  const { argsHash } = await addRevision(c, ring, {
    tenantId: p.tenantId,
    draftId: d.id,
    revisionNo: next,
    authorType: "agent",
    authorId: p.agentId,
    args: r.args as Json,
  });
  const t = await transitionDraft(c, {
    tenantId: p.tenantId,
    draftId: d.id,
    from: "changes_requested",
    to: "pending",
    set: { currentRevision: next },
  });
  if (!t.ok) throw new GateError("conflict", "The draft changed while it was being revised");
  const reply = text(r.reply, MAX_REPLY);
  if (reply) {
    await addComment(c, {
      tenantId: p.tenantId,
      draftId: d.id,
      revisionNo: next,
      authorType: "agent",
      authorId: p.agentId,
      body: reply,
    });
  }
  await appendAudit(c, {
    ...actor(p, d),
    event: "draft.revised",
    payload: {
      draft_id: d.id,
      revision: next,
      args_hash: argsHash,
      tool_fingerprint: r.tool.fingerprint,
      // The revision's own decision: M8 must require these approvals, not revision 1's (M5 IR32).
      decision: {
        action: decision.action,
        rule_id: decision.ruleId,
        policy_version: decision.policyVersion,
        ...(decision.approval ? { approval: decision.approval as Json } : {}),
        ...(decision.approvals ? { approvals: decision.approvals as Json } : {}),
      },
    },
  });
  return { ok: true, draft: t.draft };
}
