// The decide service (M8 D3 to D10): approve, reject or request changes on a draft, exactly once per
// decision id, binding (draft, revision, args hash, tool fingerprint, policy version) (gate invariant 7).
import {
  type DraftId,
  type GateConfig,
  GateError,
  hashJson,
  isDraftId,
  type Json,
  type Keyring,
} from "@drafthold/core";
import type { CompiledPolicy, Decision } from "@drafthold/policy";
import { INVALID_SPAN_CONTEXT, type Span, SpanKind, SpanStatusCode, type Tracer, trace } from "@opentelemetry/api";
import type { PoolClient } from "pg";
import { z } from "zod";
import { appendAudit, lockAuditChain } from "../audit/chain.ts";
import { listCatalog } from "../catalog/store.ts";
import type { CatalogTool } from "../catalog/types.ts";
import {
  addComment,
  addRevision,
  type DraftRow,
  getDraft,
  getRevisionArgs,
  recordDecision,
  transitionDraft,
} from "../db/repos.ts";
import { validateArgs } from "../drafts/index.ts";
import { policyToolInput } from "../policy/input.ts";
import { runTaint } from "../policy/store.ts";
import type { DraftStatus } from "../state/machine.ts";
import { linkTo } from "../telemetry/links.ts";
import type { GateMetrics } from "../telemetry/metrics.ts";
import { SEMCONV, SPANS, TRACER_NAME } from "../telemetry/semconv.ts";
import { safely } from "../telemetry/spans.ts";
import type { Approver } from "./auth.ts";

/** What `decide` needs. */
export interface DecideDeps {
  readonly config: GateConfig;
  readonly keyring: Keyring;
  readonly policy: CompiledPolicy;
  /** M14 D2: decision spans go here; defaults to the global tracer. */
  readonly tracer?: Tracer;
  /** M14 D6: the gate's metrics (no-op by default). */
  readonly metrics?: GateMetrics;
}

/**
 * Runs one person's decision on a draft under a `draft.decide` span (M14 D2): a new trace, linked to the span
 * of the call that created the draft, with the approver, the decision and the status after. A fresh decision
 * is counted, with the time from creation (M14 D6). Used by `decide` and by the human reconcile routes.
 */
export async function tracedDecision<R extends { status: number; body: Record<string, unknown> }>(
  c: PoolClient,
  deps: Pick<DecideDeps, "tracer" | "metrics">,
  a: Approver,
  draftId: string,
  decision: string,
  run: () => Promise<R>,
): Promise<R> {
  const tracer = deps.tracer ?? trace.getTracer(TRACER_NAME);
  // A tracer that cannot start a span never blocks a decision (review M14): fall back to a non-recording span.
  let span: Span = trace.wrapSpanContext(INVALID_SPAN_CONTEXT);
  try {
    span = tracer.startSpan(SPANS.DECIDE, {
      kind: SpanKind.INTERNAL,
      root: true,
      attributes: {
        [SEMCONV.GATE_TENANT]: a.tenantId,
        [SEMCONV.GATE_APPROVER]: a.approverId,
        [SEMCONV.GATE_DRAFT_ID]: draftId.slice(0, 64),
        [SEMCONV.GATE_DECISION]: decision.slice(0, 32),
      },
    });
  } catch {
    // Keep the non-recording span.
  }
  try {
    const r = await run();
    // Span attributes and the metric come from a read in a savepoint, guarded: a failing read must not abort
    // the decision's transaction, and telemetry never changes a decision (review M14).
    let d: DraftRow | null = null;
    if (isDraftId(draftId)) {
      try {
        await c.query("SAVEPOINT drafthold_telemetry");
        d = await getDraft(c, a.tenantId, draftId as DraftId);
        await c.query("RELEASE SAVEPOINT drafthold_telemetry");
      } catch {
        d = null;
        await c.query("ROLLBACK TO SAVEPOINT drafthold_telemetry").catch(() => {});
      }
    }
    safely(() => {
      if (d) {
        span.addLinks(linkTo(d.traceContext));
        span.setAttribute(SEMCONV.GATE_DRAFT_STATUS, d.status);
        span.setAttribute(SEMCONV.GATE_TOOL_FINGERPRINT, d.toolFingerprint);
        const pv = d.approvedPolicyVersion ?? d.policyVersion;
        if (pv) span.setAttribute(SEMCONV.GATE_POLICY_VERSION, pv);
      }
      if (r.status !== 200) span.setAttribute(SEMCONV.ERROR_TYPE, String(r.body.error ?? r.status));
      // Reconcile actions are not approval decisions: they stay out of the decision metrics (review M14).
      else if (r.body.replay !== true && d && !decision.startsWith("reconcile:")) {
        deps.metrics?.decision({
          decision,
          upstream: d.upstreamId,
          tool: d.tool,
          seconds: (Date.now() - d.createdAt.getTime()) / 1000,
        });
      }
    });
    return r;
  } catch (e) {
    safely(() => span.setStatus({ code: SpanStatusCode.ERROR }));
    throw e;
  } finally {
    safely(() => span.end());
  }
}

const DecisionBody = z.strictObject({
  decision: z.enum(["approve", "reject", "request_changes"]),
  revision: z.int().min(1),
  /** The upstream sign-in the approver saw (M20 D9); an approval for another one is refused. */
  connection: z.int().min(0).optional(),
  decision_id: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
  args_final: z.record(z.string(), z.unknown()).optional(),
  comment: z.string().trim().min(1).max(4000).optional(),
  reason: z.string().trim().min(1).max(1000).optional(),
});

/** HTTP-shaped outcome: `status` is the response code, `body` the JSON. Errors carry fixed messages (D11). */
export type DecideResult = { readonly status: number; readonly body: Record<string, unknown> };

const err = (status: number, error: string, message: string, extra: Record<string, unknown> = {}): DecideResult => ({
  status,
  body: { error, message, ...extra },
});

const DECIDABLE: Record<"approve" | "reject" | "request_changes", readonly DraftStatus[]> = {
  approve: ["pending", "approval_lapsed", "blocked_tool_changed"],
  reject: ["pending", "approval_lapsed", "blocked_tool_changed"],
  request_changes: ["pending"],
};

/** The number of the upstream's sign-in that a draft page shows its approver (M20 D9); 0 when there is none. */
export async function connectionShown(c: PoolClient, tenantId: string, upstreamId: string): Promise<number> {
  const r = await c.query<{ generation: number }>(
    "SELECT generation FROM upstream_connections WHERE tenant_id = $1 AND upstream_id = $2",
    [tenantId, upstreamId],
  );
  return r.rows[0]?.generation ?? 0;
}

/** Approval requirement keys v0.1 understands (D8); any other key blocks approval (fail closed). */
const KNOWN_APPROVAL_KEYS = new Set(["require_approver_not_requester", "decide_by"]);

async function revisionHash(c: PoolClient, d: DraftRow, n: number): Promise<string> {
  const r = await c.query<{ args_hash: string }>(
    "SELECT args_hash FROM draft_revisions WHERE tenant_id = $1 AND draft_id = $2 AND revision_no = $3",
    [d.tenantId, d.id, n],
  );
  const h = r.rows[0]?.args_hash;
  if (!h) throw new Error("revision row missing");
  return h;
}

/** Checks the re-evaluated decision's approval requirements against this approver (D8). */
function checkApprovals(decision: Decision, a: Approver, d: DraftRow): DecideResult | null {
  const all = [...(decision.approval ? [decision.approval] : []), ...(decision.approvals ?? [])];
  for (const req of all) {
    for (const key of Object.keys(req)) {
      if (!KNOWN_APPROVAL_KEYS.has(key)) {
        return err(409, "unsupported_approval", "This draft needs an approval this gate cannot apply yet.", { key });
      }
    }
    if (req.require_approver_not_requester === true) {
      // Fail closed: without the approver's user id the gate cannot show they are not the requester. A draft
      // with no user was made by an agent for itself; no agent can approve, so there is no requester to exclude.
      if (a.userId === null) {
        return err(403, "separation_of_duties", "This approval needs an approver whose user id is configured.");
      }
      if (a.userId === d.userId) {
        return err(403, "separation_of_duties", "The person who asked for this action cannot approve it.");
      }
    }
  }
  return null;
}

/**
 * Decides one draft for an approver, inside the caller's transaction for the approver's tenant (READ
 * COMMITTED). The draft row is locked first, so a decision and its replay or a competing decision run one
 * after the other. Every change is a guarded CAS plus a `decisions` row plus an audit event (invariant 5).
 */
export async function decide(
  c: PoolClient,
  deps: DecideDeps,
  a: Approver,
  draftId: string,
  input: unknown,
): Promise<DecideResult> {
  const label = (input as { decision?: unknown } | null)?.decision;
  return tracedDecision(c, deps, a, draftId, typeof label === "string" ? label : "invalid", () =>
    decideUntraced(c, deps, a, draftId, input),
  );
}

async function decideUntraced(
  c: PoolClient,
  deps: DecideDeps,
  a: Approver,
  draftId: string,
  input: unknown,
): Promise<DecideResult> {
  const parsed = DecisionBody.safeParse(input);
  if (!parsed.success) return err(400, "invalid_request", "The decision body is not valid.");
  const b = parsed.data;
  if (b.decision === "request_changes" && !b.comment) {
    return err(400, "invalid_request", "A change request needs a comment.");
  }
  if (b.args_final && b.decision !== "approve") return err(400, "invalid_request", "Only an approval can edit args.");
  if (!isDraftId(draftId)) return err(404, "not_found", "No such draft.");
  const id = draftId as DraftId;

  // One lock order everywhere: the tenant's audit lock, then the draft row (review M10; chain.ts R1-7).
  await lockAuditChain(c, a.tenantId);
  await c.query("SELECT 1 FROM drafts WHERE tenant_id = $1 AND id = $2 FOR UPDATE", [a.tenantId, id]);
  const d = await getDraft(c, a.tenantId, id);
  if (!d) return err(404, "not_found", "No such draft.");

  // Exactly once (D4): a known decision id returns the stored decision and changes nothing.
  const prior = await c.query<{
    draft_id: string;
    decision: string;
    revision_no: number;
    args_hash: string;
    actor_id: string;
  }>("SELECT draft_id, decision, revision_no, args_hash, actor_id FROM decisions WHERE tenant_id = $1 AND id = $2", [
    a.tenantId,
    b.decision_id,
  ]);
  const p = prior.rows[0];
  if (p) {
    // A replay must be the same request: same draft and decision, and either the same revision, or (for an
    // edited approval, stored at revision n+1) the same final args (invariant review M8-1).
    const sameRequest = b.args_final
      ? hashJson(b.args_final) === p.args_hash && (b.revision === p.revision_no || b.revision === p.revision_no - 1)
      : b.revision === p.revision_no;
    if (p.draft_id !== id || p.decision !== b.decision || p.actor_id !== a.approverId || !sameRequest) {
      return err(409, "decision_id_conflict", "That decision id was already used for a different decision.");
    }
    return {
      status: 200,
      body: {
        decision_id: b.decision_id,
        draft_id: id,
        decision: b.decision,
        status: d.status,
        revision: p.revision_no,
        replay: true,
      },
    };
  }

  if (!DECIDABLE[b.decision].includes(d.status)) {
    return err(409, "not_decidable", `The draft is ${d.status} and cannot take this decision.`, { status: d.status });
  }
  // The decision window, by the database clock (no expiry sweep runs before M10) (code review M8).
  const late = await c.query<{ late: boolean }>("SELECT $1::timestamptz < clock_timestamp() AS late", [d.decideBy]);
  if (d.decideBy && late.rows[0]?.late && d.status === "pending") {
    return err(409, "expired", "The draft's decision window has closed.");
  }
  if (b.args_final && d.status !== "pending") {
    return err(409, "edit_not_allowed", "Arguments can be edited only while the draft is pending.");
  }
  if (b.revision !== d.currentRevision) {
    return err(409, "stale_revision", "The draft has a newer revision; reload it.", { revision: d.currentRevision });
  }
  if (b.decision === "approve" && b.connection !== undefined) {
    if (b.connection !== (await connectionShown(c, a.tenantId, d.upstreamId))) {
      return err(409, "connection_changed", "The tool's server was connected again since; review the draft again.");
    }
  }
  const actor = {
    tenantId: a.tenantId,
    actorType: "approver" as const,
    actorId: a.approverId,
    agentId: d.agentId,
    userId: d.userId,
    runId: d.runId,
    draftId: id,
  };
  const currentHash = await revisionHash(c, d, d.currentRevision);

  if (b.decision === "reject" || b.decision === "request_changes") {
    const to = b.decision === "reject" ? "rejected" : "changes_requested";
    const t = await transitionDraft(c, {
      tenantId: a.tenantId,
      draftId: id,
      from: d.status,
      to,
      set: { decidedBy: a.approverId, decisionReason: b.reason ?? b.comment ?? null },
    });
    // The row is locked, so this cannot lose; if it ever did, throw so nothing written above commits.
    if (!t.ok) throw new GateError("conflict", "The draft changed during the decision");
    if (b.comment) {
      await addComment(c, {
        tenantId: a.tenantId,
        draftId: id,
        revisionNo: d.currentRevision,
        authorType: "approver",
        authorId: a.approverId,
        body: b.comment,
      });
    }
    await recordDecision(c, {
      id: b.decision_id,
      tenantId: a.tenantId,
      draftId: id,
      revisionNo: d.currentRevision,
      actorId: a.approverId,
      decision: b.decision,
      argsHash: currentHash,
      toolFingerprint: d.toolFingerprint,
      policyVersion: null,
    });
    await appendAudit(c, {
      ...actor,
      event: b.decision === "reject" ? "draft.rejected" : "draft.changes_requested",
      payload: {
        draft_id: id,
        decision_id: b.decision_id,
        revision: d.currentRevision,
        args_hash: currentHash,
        tool_fingerprint: d.toolFingerprint,
        ...(b.reason ? { reason: b.reason } : {}),
      },
    });
    return {
      status: 200,
      body: {
        decision_id: b.decision_id,
        draft_id: id,
        decision: b.decision,
        status: to,
        revision: d.currentRevision,
        replay: false,
      },
    };
  }

  // Approve (D6 to D8).
  const tools = await listCatalog(c, a.tenantId, deps.config);
  const tool: CatalogTool | null = tools.find((t) => t.upstreamId === d.upstreamId && t.toolName === d.tool) ?? null;
  if (tool?.status !== "active" || !tool.listed) {
    return err(409, "tool_unavailable", "The draft's tool is not available now, so it cannot be approved.");
  }
  const reconfirm = d.status === "blocked_tool_changed";
  if (tool.fingerprint !== d.toolFingerprint && !reconfirm) {
    return err(409, "tool_changed", "The tool changed since this draft was made; it cannot be approved as is.");
  }
  const current = await getRevisionArgs(c, deps.keyring, a.tenantId, id, d.currentRevision);
  const edited = b.args_final !== undefined && hashJson(b.args_final) !== currentHash;
  if (edited && d.status !== "pending") {
    return err(409, "edit_not_allowed", "Arguments can be edited only while the draft is pending.");
  }
  const finalArgs = (edited ? b.args_final : current) as Json;
  // Re-confirming a changed tool checks the args against its new schema too (invariant review Low).
  if (edited || reconfirm) {
    const v = validateArgs(tool.definition.inputSchema, finalArgs);
    if (!v.ok) return err(422, "invalid_arguments", `The edited arguments are not valid: ${v.message}`);
  }
  const { tainted } = await runTaint(
    c,
    { tenantId: a.tenantId, agentId: d.agentId, userId: d.userId, authKind: "bearer" },
    d.runId ?? "",
    deps.config.policy.taint_window_seconds,
  );
  const decision = deps.policy.evaluate({
    principal: { tenantId: a.tenantId, agentId: d.agentId, userId: d.userId },
    tool: policyToolInput(tool),
    args: finalArgs,
    run: { tainted },
  });
  if (decision.action === "deny") {
    return err(409, "not_allowed", "The gate's policy does not allow these arguments.", { rule_id: decision.ruleId });
  }
  const blocked = checkApprovals(decision, a, d);
  if (blocked) return blocked;

  let revision = d.currentRevision;
  let argsHash = currentHash;
  if (edited) {
    revision = d.currentRevision + 1;
    ({ argsHash } = await addRevision(c, deps.keyring, {
      tenantId: a.tenantId,
      draftId: id,
      revisionNo: revision,
      authorType: "approver",
      authorId: a.approverId,
      args: finalArgs,
    }));
    await appendAudit(c, {
      ...actor,
      event: "draft.edited",
      payload: { draft_id: id, revision, original_args_hash: currentHash, args_hash: argsHash },
    });
  }
  const t = await transitionDraft(c, {
    tenantId: a.tenantId,
    draftId: id,
    from: d.status,
    to: "approved",
    set: {
      ...(edited ? { currentRevision: revision } : {}),
      approvedRevision: revision,
      policyVersion: decision.policyVersion,
      decidedBy: a.approverId,
      decisionReason: b.reason ?? null,
      ...(reconfirm ? { toolFingerprint: tool.fingerprint } : {}),
    },
  });
  // The row is locked, so this cannot lose; if it ever did, throw so nothing written above commits.
  if (!t.ok) throw new GateError("conflict", "The draft changed during the decision");
  await recordDecision(c, {
    id: b.decision_id,
    tenantId: a.tenantId,
    draftId: id,
    revisionNo: revision,
    actorId: a.approverId,
    decision: "approve",
    argsHash,
    toolFingerprint: tool.fingerprint,
    policyVersion: decision.policyVersion,
  });
  await appendAudit(c, {
    ...actor,
    event: "draft.approved",
    payload: {
      draft_id: id,
      decision_id: b.decision_id,
      revision,
      args_hash: argsHash,
      tool_fingerprint: tool.fingerprint,
      policy_version: decision.policyVersion,
      rule_id: decision.ruleId,
      edited,
      ...(edited ? { original_args_hash: currentHash } : {}),
      ...(reconfirm ? { reconfirmed: true } : {}),
      ...(b.reason ? { reason: b.reason } : {}),
    },
  });
  return {
    status: 200,
    body: {
      decision_id: b.decision_id,
      draft_id: id,
      decision: "approve",
      status: "approved",
      revision,
      replay: false,
    },
  };
}

/**
 * The approval rules for a draft's approved revision, re-checked for this approver (M11 review: a person who
 * may not approve a draft may not resolve or resend it either). Null when allowed.
 */
export async function approvalRefusal(
  c: PoolClient,
  deps: DecideDeps,
  a: Approver,
  d: DraftRow,
): Promise<DecideResult | null> {
  const revision = d.approvedRevision ?? d.currentRevision;
  const args = await getRevisionArgs(c, deps.keyring, a.tenantId, d.id, revision);
  const tool =
    (await listCatalog(c, a.tenantId, deps.config)).find(
      (t) => t.upstreamId === d.upstreamId && t.toolName === d.tool,
    ) ?? null;
  const { tainted } = await runTaint(
    c,
    { tenantId: a.tenantId, agentId: d.agentId, userId: d.userId, authKind: "bearer" },
    d.runId ?? "",
    deps.config.policy.taint_window_seconds,
  );
  const decision = deps.policy.evaluate({
    principal: { tenantId: a.tenantId, agentId: d.agentId, userId: d.userId },
    tool: policyToolInput(tool),
    args,
    run: { tainted },
  });
  return checkApprovals(decision, a, d);
}
