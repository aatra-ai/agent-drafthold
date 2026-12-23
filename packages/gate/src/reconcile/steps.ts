// Reconciler steps (M11 D3 to D7). Each status change is a guarded CAS plus a `reconciliations` row plus audit,
// in one transaction that takes the tenant audit lock before the draft row (gate invariant 5; M10 lock order).

import {
  type DraftId,
  encryptJson,
  type GateConfig,
  GateError,
  isDraftId,
  type Json,
  type Keyring,
} from "@drafthold/core";
import type { Tracer } from "@opentelemetry/api";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { Approver } from "../api/auth.ts";
import type { DecideResult } from "../api/decide.ts";
import { appendAudit, lockAuditChain, transitionDraftAudited } from "../audit/chain.ts";
import type { UpstreamPool } from "../catalog/pool.ts";
import { listCatalog } from "../catalog/store.ts";
import { type DraftRow, getDraft } from "../db/repos.ts";
import { withTenantTx } from "../db/tx.ts";
import type { Reserved } from "../executor/steps.ts";
import { SEMCONV, SPANS } from "../telemetry/semconv.ts";
import { tracedUpstreamCall, tracerOr } from "../telemetry/spans.ts";
import { type ProbeVerdict, probeFor, probeOutcome, renderTemplate } from "./probe.ts";

type Attempt = { n: number; revision_no: number; idempotency_key: string; connection_generation: number | null };
type ReservedOk = Extract<Reserved, { kind: "reserved" }>;

/** What a probe step returns (DBOS checkpoints it, so evidence is already encrypted). */
export interface ProbeResult {
  readonly outcome: ProbeVerdict["outcome"];
  readonly sealedEvidence: Json | null;
}

const MAX_EVIDENCE = 2048;

/** The tool's probe config for a draft's tool, or null. */
function probeConfig(config: GateConfig, tenantId: string, upstreamId: string, toolName: string) {
  const t = config.upstreams.find((u) => u.tenant === tenantId && u.id === upstreamId)?.tools[toolName] as
    | { probe?: unknown }
    | undefined;
  return probeFor(t?.probe);
}

/** The sign-in attempt n was made with; undefined for an upstream without OAuth (M20 D9). */
async function attemptGeneration(
  c: PoolClient,
  config: GateConfig,
  d: DraftRow,
  n: number,
): Promise<number | undefined> {
  const up = config.upstreams.find((u) => u.tenant === d.tenantId && u.id === d.upstreamId);
  if (up?.auth.mode !== "oauth") return undefined;
  const r = await c.query<{ connection_generation: number | null }>(
    "SELECT connection_generation FROM attempts WHERE tenant_id = $1 AND draft_id = $2 AND n = $3",
    [d.tenantId, d.id, n],
  );
  return r.rows[0]?.connection_generation ?? 0;
}

/**
 * Asks the upstream whether attempt n happened (M11 D2, D3). A read, so the step retries it: a failed call
 * throws (review M11), and the workflow treats a probe that still fails as `inconclusive`. A missing probe or
 * probe tool is `inconclusive` at once. Evidence is encrypted before it leaves the step (gate invariant 13).
 */
export async function probe(
  deps: {
    readonly db: Pool;
    readonly config: GateConfig;
    readonly keyring: Keyring;
    readonly pool: UpstreamPool;
    /** M14 D3: the reconcile spans (default: the global tracer). */
    readonly tracer?: Tracer;
  },
  tenantId: string,
  draftId: DraftId,
  n: number,
): Promise<ProbeResult> {
  const d = await withTenantTx(deps.db, tenantId, (c) => getDraft(c, tenantId, draftId));
  if (!d) return { outcome: "inconclusive", sealedEvidence: null };
  const cfg = probeConfig(deps.config, tenantId, d.upstreamId, d.tool);
  if (!cfg) return { outcome: "inconclusive", sealedEvidence: null };
  const tool = await withTenantTx(deps.db, tenantId, async (c) =>
    (await listCatalog(c, tenantId, deps.config)).find((t) => t.upstreamId === d.upstreamId && t.toolName === cfg.tool),
  );
  if (tool?.status !== "active" || !tool.listed) return { outcome: "inconclusive", sealedEvidence: null };
  const probeArgs = renderTemplate(cfg.args, draftId) as Record<string, unknown>;
  // The account the call was sent as: another one would truthfully answer "not found" (review M20).
  const generation = await withTenantTx(deps.db, tenantId, (c) => attemptGeneration(c, deps.config, d, n));
  const result = await tracedUpstreamCall(
    {
      tracer: tracerOr(deps.tracer),
      name: SPANS.RECONCILE,
      tenantId,
      draftId,
      upstreamId: d.upstreamId,
      tool: cfg.tool,
      creation: d.traceContext,
      attributes: { [SEMCONV.GATE_ATTEMPT]: n },
    },
    (tc) =>
      deps.pool.callTool(tenantId, d.upstreamId, {
        tool: tool.definition,
        arguments: probeArgs,
        readOnly: tool.sideEffectClass === "read-only",
        ...(generation !== undefined ? { generation } : {}),
        ...tc,
      }),
    (x) => (x.result ? probeOutcome(cfg, { result: x.result }).outcome : "inconclusive"),
  ).catch((e: unknown) => {
    // That account can no longer be asked, and trying again will not change it: a person decides.
    if (e instanceof GateError && (e.code === "connection_changed" || e.code === "connection_required")) return null;
    throw e;
  });
  if (result === null) return { outcome: "inconclusive", sealedEvidence: null };
  const v = probeOutcome(cfg, { result });
  const evidence = v.evidence === undefined ? null : JSON.stringify(v.evidence).slice(0, MAX_EVIDENCE);
  return {
    outcome: v.outcome,
    sealedEvidence:
      evidence === null ? null : (encryptJson(deps.keyring, evidence, `reconcile:${draftId}:${n}`) as unknown as Json),
  };
}

const actorOf = (d: DraftRow, actorType: "system" | "approver", actorId: string) => ({
  actorType,
  actorId,
  agentId: d.agentId,
  userId: d.userId,
  runId: d.runId,
});

async function lockDraft(c: PoolClient, tenantId: string, draftId: DraftId): Promise<DraftRow | null> {
  await lockAuditChain(c, tenantId);
  await c.query("SELECT 1 FROM drafts WHERE tenant_id = $1 AND id = $2 FOR UPDATE", [tenantId, draftId]);
  return getDraft(c, tenantId, draftId);
}

async function latestAttempt(c: PoolClient, tenantId: string, draftId: DraftId): Promise<Attempt | undefined> {
  return (
    await c.query<Attempt>(
      "SELECT n, revision_no, idempotency_key, connection_generation FROM attempts WHERE tenant_id = $1 AND draft_id = $2 ORDER BY n DESC LIMIT 1",
      [tenantId, draftId],
    )
  ).rows[0];
}

/** Attempt n+1 with the same key and revision (M11 D4, D6; gate invariant 6), returned ready to dispatch. */
async function nextAttempt(c: PoolClient, d: DraftRow, prev: Attempt, executorId: string): Promise<ReservedOk> {
  const n = prev.n + 1;
  const made = await c.query<{ connection_generation: number | null }>(
    `INSERT INTO attempts (tenant_id, draft_id, n, revision_no, idempotency_key, origin, executed_as, execute_as_reason, status, executor_id, connection_generation)
     VALUES ($1::text, $2::text, $3, $4, $5, 'human_approved', 'service', $6, 'in_flight', $7,
             (SELECT connection_generation FROM attempts WHERE tenant_id = $1::text AND draft_id = $2::text AND n = $8))
     RETURNING connection_generation`,
    [
      d.tenantId,
      d.id,
      n,
      prev.revision_no,
      prev.idempotency_key,
      "v0.1 runs with the upstream's configured service credential",
      executorId,
      // The same account as before: sent again to another one, it would be a second action (M20 D9).
      prev.n,
    ],
  );
  return {
    kind: "reserved",
    attempt: n,
    revision: prev.revision_no,
    idempotencyKey: prev.idempotency_key,
    upstreamId: d.upstreamId,
    toolName: d.tool,
    fingerprint: d.toolFingerprint,
    generation: made.rows[0]?.connection_generation ?? null,
  };
}

/** What resolving a probe decided. */
export type Resolved =
  | { readonly kind: "done" | "queued" | "skip" }
  | { readonly kind: "retry"; readonly reserved: ReservedOk };

/**
 * Applies a probe's verdict to attempt n (M11 D3, D4): `found` → reconciled_succeeded; an authoritative
 * `not_found` on attempt 1 → one retry as attempt 2 with the same key; anything else stays `unknown` for a
 * person. A draft that moved on, or an attempt that is no longer the latest, is skipped. Safe to repeat.
 */
export async function resolveProbe(
  db: Pool,
  executorId: string,
  tenantId: string,
  draftId: DraftId,
  n: number,
  p: ProbeResult,
): Promise<Resolved> {
  return withTenantTx(db, tenantId, async (c) => {
    const d = await lockDraft(c, tenantId, draftId);
    const a = await latestAttempt(c, tenantId, draftId);
    // A re-run after a crash between this step's commit and its checkpoint finds the retry it reserved
    // (review M11): continue with it rather than leave attempt n+1 reserved and never sent.
    if (d?.status === "executing" && a?.n === n + 1) {
      const again = await c.query(
        `SELECT 1 FROM attempts a JOIN reconciliations r ON r.tenant_id = a.tenant_id AND r.draft_id = a.draft_id
          WHERE a.tenant_id = $1 AND a.draft_id = $2 AND a.n = $3 AND a.status = 'in_flight' AND a.dispatch_started_at IS NULL
            AND r.attempt_n = $4 AND r.method = 'probe' AND r.outcome = 'not_found'`,
        [tenantId, draftId, n + 1, n],
      );
      if (again.rowCount) {
        return {
          kind: "retry",
          reserved: {
            kind: "reserved",
            attempt: a.n,
            revision: a.revision_no,
            idempotencyKey: a.idempotency_key,
            upstreamId: d.upstreamId,
            toolName: d.tool,
            fingerprint: d.toolFingerprint,
            generation: a.connection_generation,
          },
        };
      }
    }
    if (d?.status !== "unknown" || a?.n !== n) return { kind: "skip" };
    const seen = await c.query(
      "SELECT 1 FROM reconciliations WHERE tenant_id = $1 AND draft_id = $2 AND attempt_n = $3 AND method = 'probe'",
      [tenantId, draftId, n],
    );
    if (seen.rowCount) return { kind: "skip" };
    await c.query(
      `INSERT INTO reconciliations (tenant_id, draft_id, attempt_n, method, outcome, evidence, actor_id)
       VALUES ($1, $2, $3, 'probe', $4, $5, $6)`,
      [tenantId, draftId, n, p.outcome, p.sealedEvidence ? JSON.stringify(p.sealedEvidence) : null, executorId],
    );
    const actor = actorOf(d, "system", executorId);
    await appendAudit(c, {
      ...actor,
      tenantId,
      draftId,
      event: "reconcile.probe",
      payload: { draft_id: draftId, attempt: n, outcome: p.outcome },
    });
    if (p.outcome === "found") {
      const t = await transitionDraftAudited(
        c,
        { tenantId, draftId, from: "unknown", to: "reconciled_succeeded" },
        {
          ...actor,
          event: "reconcile.resolved",
          payload: { draft_id: draftId, attempt: n, method: "probe", to: "reconciled_succeeded" },
        },
      );
      if (!t.ok) throw new Error("draft changed under its row lock");
      return { kind: "done" };
    }
    // "Not found" allows the one retry only when the call carried the marker the probe searched for, and was
    // not flagged stuck after it was sent (review M11: a live slow call must never be sent twice).
    const flags = (
      await c.query<{ marker_embedded: boolean | null; code: string | null }>(
        "SELECT marker_embedded, error->>'code' AS code FROM attempts WHERE tenant_id = $1 AND draft_id = $2 AND n = $3",
        [tenantId, draftId, n],
      )
    ).rows[0];
    // Flagged `stuck` before dispatch started: nothing was sent, so the retry is safe whatever the probe saw.
    const retryable = flags?.code === "stuck" || (flags?.marker_embedded === true && flags.code !== "stuck_dispatched");
    if (p.outcome === "not_found" && n === 1 && retryable) {
      const t = await transitionDraftAudited(
        c,
        { tenantId, draftId, from: "unknown", to: "executing" },
        {
          ...actor,
          event: "reconcile.resolved",
          payload: { draft_id: draftId, attempt: n, method: "probe", to: "executing", retry: n + 1 },
        },
      );
      if (!t.ok) throw new Error("draft changed under its row lock");
      return { kind: "retry", reserved: await nextAttempt(c, d, a, executorId) };
    }
    return { kind: "queued" };
  });
}

const HumanBody = z.strictObject({
  action: z.enum(["mark_succeeded", "mark_failed", "retry", "abandon"]),
  reason: z.string().trim().min(1).max(1000),
  evidence_url: z
    .url({ protocol: /^https?$/ })
    .max(2000)
    .optional(),
  decision_id: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
});

const TO = {
  mark_succeeded: "reconciled_succeeded",
  mark_failed: "reconciled_failed",
  retry: "executing",
  abandon: "abandoned",
} as const;

/** What a human action decided; `retry` carries attempt n+1 for the caller to start after commit. */
export type HumanResult = DecideResult & { readonly retry?: ReservedOk };

/**
 * A person resolves an `unknown` draft (M11 D6): mark succeeded (optionally with an evidence link), mark
 * failed, retry (attempt n+1, same key) or abandon; a reason is required, and the decision id makes it
 * exactly once. Run inside the caller's tenant transaction for the approver's tenant.
 */
export async function humanReconcile(
  c: PoolClient,
  executorId: string,
  a: Approver,
  draftId: string,
  input: unknown,
  /** The approval rules re-checked for this approver (separation of duties, review M11); null when allowed. */
  refuse?: (c: PoolClient, d: DraftRow) => Promise<DecideResult | null>,
): Promise<HumanResult> {
  const parsed = HumanBody.safeParse(input);
  if (!parsed.success)
    return {
      status: 400,
      body: { error: "invalid_request", message: "The action, a reason and a decision id are required." },
    };
  const b = parsed.data;
  if (!isDraftId(draftId)) return { status: 404, body: { error: "not_found", message: "No such draft." } };
  const d = await lockDraft(c, a.tenantId, draftId);
  if (!d) return { status: 404, body: { error: "not_found", message: "No such draft." } };
  const prior = await c.query<{ draft_id: string; outcome: string; actor_id: string }>(
    "SELECT draft_id, outcome, actor_id FROM reconciliations WHERE tenant_id = $1 AND decision_id = $2",
    [a.tenantId, b.decision_id],
  );
  const p = prior.rows[0];
  if (p) {
    return p.draft_id === draftId && p.outcome === b.action && p.actor_id === a.approverId
      ? { status: 200, body: { draft_id: draftId, action: b.action, status: d.status, replay: true } }
      : { status: 409, body: { error: "decision_id_conflict", message: "That decision id was already used." } };
  }
  if (d.status !== "unknown") {
    return { status: 409, body: { error: "not_reconcilable", message: `The draft is ${d.status}.`, status: d.status } };
  }
  const refused = refuse ? await refuse(c, d) : null;
  if (refused) return refused;
  const att = (await latestAttempt(c, a.tenantId, draftId)) as Attempt;
  if (b.action === "retry" && att.connection_generation !== null) {
    // Attempt n+1 goes to the account of attempt n or nowhere, so without that sign-in it could never be sent.
    const same = await c.query(
      `SELECT 1 FROM upstream_connections WHERE tenant_id = $1 AND upstream_id = $2 AND generation = $3 AND status = 'connected'`,
      [a.tenantId, d.upstreamId, att.connection_generation],
    );
    if (same.rowCount !== 1) {
      return {
        status: 409,
        body: {
          error: "connection_changed",
          message: "The tool's server was connected again or disconnected since, so this call cannot be sent again.",
        },
      };
    }
  }
  await c.query(
    `INSERT INTO reconciliations (tenant_id, draft_id, attempt_n, method, outcome, evidence, actor_id, reason, decision_id)
     VALUES ($1, $2, $3, 'human', $4, $5, $6, $7, $8)`,
    [
      a.tenantId,
      draftId,
      att.n,
      b.action,
      b.evidence_url ? JSON.stringify({ url: b.evidence_url }) : null,
      a.approverId,
      b.reason,
      b.decision_id,
    ],
  );
  const to = TO[b.action];
  const t = await transitionDraftAudited(
    c,
    { tenantId: a.tenantId, draftId, from: "unknown", to },
    {
      ...actorOf(d, "approver", a.approverId),
      event: b.action === "abandon" ? "reconcile.abandoned" : "reconcile.resolved",
      payload: {
        draft_id: draftId,
        attempt: att.n,
        method: "human",
        action: b.action,
        to,
        reason: b.reason,
        ...(b.evidence_url ? { evidence_url: b.evidence_url } : {}),
      },
    },
  );
  if (!t.ok) throw new Error("draft changed under its row lock");
  const retry = b.action === "retry" ? await nextAttempt(c, d, att, executorId) : undefined;
  return {
    status: 200,
    body: { draft_id: draftId, action: b.action, status: to, replay: false },
    ...(retry ? { retry } : {}),
  };
}

/**
 * The stuck sweep (M11 D7, V16): attempts still `in_flight` past `stuck_after_seconds` are returned for the
 * executor to record as `unknown`; unknown drafts whose latest attempt was never probed are returned to
 * reconcile. Selection only; the changes go through the record and resolve steps.
 */
export async function stuckWork(
  db: Pool,
  config: GateConfig,
  tenantId: string,
): Promise<{
  stuck: Array<{ id: DraftId; n: number; code: "stuck" | "stuck_dispatched" }>;
  unprobed: Array<{ id: DraftId; n: number }>;
}> {
  return withTenantTx(db, tenantId, async (c) => {
    // Never dispatched and past the threshold: nothing was sent. Dispatched: only once the call itself must have
    // ended (the pool's total call cap, 1 h) plus the threshold, so a live slow call is never flagged (review M11).
    const stuck = await c.query<{ id: DraftId; n: number; code: "stuck" | "stuck_dispatched" }>(
      `SELECT d.id, a.n, CASE WHEN a.dispatch_started_at IS NULL THEN 'stuck' ELSE 'stuck_dispatched' END AS code
         FROM drafts d JOIN attempts a ON a.tenant_id = d.tenant_id AND a.draft_id = d.id
        WHERE d.tenant_id = $1 AND d.status = 'executing' AND a.status = 'in_flight'
          AND ((a.dispatch_started_at IS NULL AND a.started_at < clock_timestamp() - make_interval(secs => $2))
            OR a.dispatch_started_at < clock_timestamp() - make_interval(secs => $2 + 3600))
        LIMIT 200`,
      [tenantId, config.reconcile.stuck_after_seconds],
    );
    const unprobed = await c.query<{ id: DraftId; n: number }>(
      `SELECT d.id, a.n FROM drafts d
         JOIN LATERAL (SELECT n, finished_at FROM attempts WHERE tenant_id = d.tenant_id AND draft_id = d.id ORDER BY n DESC LIMIT 1) a ON true
        WHERE d.tenant_id = $1 AND d.status = 'unknown' AND a.finished_at < clock_timestamp() - interval '60 seconds'
          AND NOT EXISTS (SELECT 1 FROM reconciliations r WHERE r.tenant_id = d.tenant_id AND r.draft_id = d.id AND r.attempt_n = a.n)
        LIMIT 200`,
      [tenantId],
    );
    return { stuck: stuck.rows, unprobed: unprobed.rows };
  });
}

/** The probe delay for a draft's tool (0 when it has no probe). */
export async function probeDelay(db: Pool, config: GateConfig, tenantId: string, draftId: DraftId): Promise<number> {
  const d = await withTenantTx(db, tenantId, (c) => getDraft(c, tenantId, draftId));
  return d ? (probeConfig(config, tenantId, d.upstreamId, d.tool)?.delaySeconds ?? 0) : 0;
}
