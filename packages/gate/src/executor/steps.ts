// The executor's steps (M10 D3, D4, D7, D8). Database steps run in their own tenant transaction and do a
// guarded CAS plus its audit event together (gate invariant 5). Every branch here is reachable in-process,
// so the crash paths are tested directly as well as by the crash harness.
import {
  type DraftId,
  decryptJson,
  type Encrypted,
  encryptJson,
  type GateConfig,
  GateError,
  idempotencyKey,
  type Json,
  type Keyring,
} from "@drafthold/core";
import type { Tracer } from "@opentelemetry/api";
import type { Pool, PoolClient } from "pg";
import { lockAuditChain, transitionDraftAudited } from "../audit/chain.ts";
import type { UpstreamPool } from "../catalog/pool.ts";
import { listCatalog } from "../catalog/store.ts";
import { type DraftRow, getDraft, getRevisionArgs } from "../db/repos.ts";
import { withTenantTx } from "../db/tx.ts";
import { embedMarker, markerFor } from "../reconcile/probe.ts";
import { withoutServerInfo } from "../server/call.ts";
import type { DraftStatus } from "../state/machine.ts";
import type { GateMetrics } from "../telemetry/metrics.ts";
import { executeSpanOptions, tracedUpstreamCall } from "../telemetry/spans.ts";
import { fault } from "./fault.ts";
import {
  classifyOutcome,
  downstreamRef,
  injectIdempotency,
  injectionFor,
  type Outcome,
  refPathFor,
} from "./outcome.ts";

/** What the reserve step decided. */
export type Reserved =
  | { readonly kind: "stop"; readonly reason: "not_approved" | "lapsed" | "tool_changed" }
  | {
      readonly kind: "reserved";
      readonly attempt: number;
      readonly revision: number;
      readonly idempotencyKey: string;
      readonly upstreamId: string;
      readonly toolName: string;
      /** The fingerprint the approval bound; dispatch checks it again before calling. */
      readonly fingerprint: string;
      /** The upstream's sign-in when the attempt was made; null without OAuth (M20 D9). */
      readonly generation?: number | null;
    };

/** The executor's own audit actor fields. */
const actor = (d: DraftRow, executorId: string) => ({
  actorType: "system" as const,
  actorId: executorId,
  agentId: d.agentId,
  userId: d.userId,
  runId: d.runId,
});

/** True when `at` is set and earlier than the database clock now. */
async function past(c: PoolClient, at: Date | null): Promise<boolean> {
  const r = await c.query<{ late: boolean }>("SELECT coalesce($1::timestamptz < clock_timestamp(), false) AS late", [
    at,
  ]);
  return r.rows[0]?.late === true;
}

/**
 * Step 1 (D3): checks the draft is still approved, unlapsed and its tool unchanged, then moves it to
 * `executing` and commits the `in_flight` attempt with its idempotency key, before any call (invariant 3).
 * The row lock makes every CAS here certain; a CAS that still lost would roll the transaction back.
 */
export async function reserve(
  db: Pool,
  config: GateConfig,
  executorId: string,
  tenantId: string,
  draftId: DraftId,
): Promise<Reserved> {
  return withTenantTx(db, tenantId, async (c) => {
    // One lock order everywhere: the tenant's audit lock, then the draft row (review M10; chain.ts R1-7).
    await lockAuditChain(c, tenantId);
    await c.query("SELECT 1 FROM drafts WHERE tenant_id = $1 AND id = $2 FOR UPDATE", [tenantId, draftId]);
    const d = await getDraft(c, tenantId, draftId);
    // A re-run after a crash between this step's commit and its DBOS checkpoint finds its own attempt,
    // not yet dispatched, and continues with it (review M10-1). Once dispatch started, it stops.
    if (d?.status === "executing") {
      const own = await c.query<{
        n: number;
        revision_no: number;
        idempotency_key: string;
        connection_generation: number | null;
      }>(
        `SELECT n, revision_no, idempotency_key, connection_generation FROM attempts
          WHERE tenant_id = $1 AND draft_id = $2 AND status = 'in_flight' AND dispatch_started_at IS NULL
          ORDER BY n DESC LIMIT 1`,
        [tenantId, draftId],
      );
      const a = own.rows[0];
      return a
        ? {
            kind: "reserved",
            attempt: a.n,
            revision: a.revision_no,
            idempotencyKey: a.idempotency_key,
            upstreamId: d.upstreamId,
            toolName: d.tool,
            fingerprint: d.toolFingerprint,
            generation: a.connection_generation,
          }
        : { kind: "stop", reason: "not_approved" };
    }
    if (d?.status !== "approved" || d.approvedRevision === null) return { kind: "stop", reason: "not_approved" };
    const move = async (
      to: DraftStatus,
      event: "draft.lapsed" | "draft.blocked_tool_changed",
      payload: Record<string, Json>,
    ) =>
      mustMove(
        await transitionDraftAudited(
          c,
          { tenantId, draftId, from: "approved", to },
          { ...actor(d, executorId), event, payload: { draft_id: draftId, from: "approved", ...payload } },
        ),
      );
    if (await past(c, d.lapseAt)) {
      await move("approval_lapsed", "draft.lapsed", {});
      return { kind: "stop", reason: "lapsed" };
    }
    const tool = (await listCatalog(c, tenantId, config)).find(
      (t) => t.upstreamId === d.upstreamId && t.toolName === d.tool,
    );
    if (tool?.status !== "active" || !tool.listed || tool.fingerprint !== d.toolFingerprint) {
      await move("blocked_tool_changed", "draft.blocked_tool_changed", {
        approved_fingerprint: d.toolFingerprint,
        current_fingerprint: tool?.fingerprint ?? null,
        tool_status: tool?.status ?? "missing",
      });
      return { kind: "stop", reason: "tool_changed" };
    }
    // The key comes from one place only (gate invariant 6).
    const key = idempotencyKey(draftId, d.approvedRevision);
    mustMove(
      await transitionDraftAudited(
        c,
        { tenantId, draftId, from: "approved", to: "executing" },
        {
          ...actor(d, executorId),
          event: "exec.started",
          payload: {
            draft_id: draftId,
            revision: d.approvedRevision,
            tool_fingerprint: d.toolFingerprint,
            executed_as: "service",
          },
        },
      ),
    );
    const ins = await c.query<{ n: number; connection_generation: number | null }>(
      `INSERT INTO attempts (tenant_id, draft_id, n, revision_no, idempotency_key, origin, executed_as, execute_as_reason, status, executor_id, connection_generation)
       SELECT $1::text, $2::text, coalesce(max(n), 0) + 1, $3::int, $4::text, 'human_approved', 'service', $5::text, 'in_flight', $6::text,
              (SELECT generation FROM upstream_connections WHERE tenant_id = $1::text AND upstream_id = $7::text)
         FROM attempts WHERE tenant_id = $1::text AND draft_id = $2::text
       RETURNING n, connection_generation`,
      [
        tenantId,
        draftId,
        d.approvedRevision,
        key,
        "v0.1 runs with the upstream's configured service credential",
        executorId,
        d.upstreamId,
      ],
    );
    return {
      kind: "reserved",
      attempt: Number(ins.rows[0]?.n),
      revision: d.approvedRevision,
      idempotencyKey: key,
      upstreamId: d.upstreamId,
      toolName: d.tool,
      fingerprint: d.toolFingerprint,
      generation: ins.rows[0]?.connection_generation ?? null,
    };
  });
}

/** A CAS under the row lock cannot lose; if it ever did, throw so the transaction rolls back. */
export function mustMove(r: { ok: boolean }): void {
  if (!r.ok) throw new Error("draft changed under its row lock");
}

/**
 * The dispatch guard (D4; spike S2): set once, committed before the call. False means an earlier run of the
 * dispatch step already started, so the caller must not call again (gate invariant 1).
 */
export async function claimDispatch(db: Pool, tenantId: string, draftId: DraftId, n: number): Promise<boolean> {
  return withTenantTx(db, tenantId, async (c) => {
    const r = await c.query(
      `UPDATE attempts SET dispatch_started_at = clock_timestamp()
        WHERE tenant_id = $1 AND draft_id = $2 AND n = $3 AND status = 'in_flight' AND dispatch_started_at IS NULL`,
      [tenantId, draftId, n],
    );
    return r.rowCount === 1;
  });
}

/** AAD for an attempt's stored result. */
export const resultAad = (draftId: DraftId, n: number) => `attempt:${draftId}:${n}`;

/** What the dispatch step returns; DBOS checkpoints it, so the result is already encrypted. */
export interface Dispatched {
  readonly outcome: Outcome;
  readonly sealed: Json | null;
  readonly ref: string | null;
  /** Whether the call carried the tool's marker (null when none is configured or nothing was sent). */
  readonly marker?: boolean | null;
}

/** What dispatch needs. */
export interface DispatchDeps {
  readonly db: Pool;
  readonly config: GateConfig;
  readonly keyring: Keyring;
  readonly pool: UpstreamPool;
  /** M14 D3: the execution spans. */
  readonly tracer: Tracer;
  /** M14 D6: counts finished attempts. */
  readonly metrics: GateMetrics;
}

/**
 * Step 2 (D4 to D6): claims the guard, then calls the upstream once with the approved revision's args, the
 * injected key and the reviewed definition. A guard already claimed means a crash mid-call: `unknown`, no call.
 */
export async function dispatch(
  deps: DispatchDeps,
  tenantId: string,
  draftId: DraftId,
  r: Extract<Reserved, { kind: "reserved" }>,
): Promise<Dispatched> {
  const notSent = (code: string): Dispatched => ({
    outcome: { status: "failed", error: { code, message: "not sent", reason: "not_sent" } },
    sealed: null,
    ref: null,
  });
  // Before the guard is claimed: a slow or lost sign-in must not look like a call that may have run (M20 D6).
  const upstreamAuth = deps.config.upstreams.find((u) => u.tenant === tenantId && u.id === r.upstreamId)?.auth;
  const generation = upstreamAuth?.mode === "oauth" ? (r.generation ?? 0) : undefined;
  let notReady: string | undefined;
  if (generation !== undefined) {
    try {
      await deps.pool.prepare(tenantId, r.upstreamId, generation);
    } catch (e) {
      notReady = e instanceof GateError ? e.code : "connection_check_failed";
    }
  }
  if (!(await claimDispatch(deps.db, tenantId, draftId, r.attempt))) {
    return {
      outcome: { status: "unknown", error: { code: "crash_detected", message: "dispatch had already started" } },
      sealed: null,
      ref: null,
    };
  }
  if (notReady !== undefined) return notSent(notReady);
  // From here the guard is claimed: nothing may throw, or the draft would stay executing (review M10-2).
  let sending = false;
  let sentMarker: boolean | null = null;
  try {
    const { args, tool, draft } = await withTenantTx(deps.db, tenantId, async (c) => ({
      args: (await getRevisionArgs(c, deps.keyring, tenantId, draftId, r.revision)) as Record<string, unknown>,
      tool: (await listCatalog(c, tenantId, deps.config)).find(
        (t) => t.upstreamId === r.upstreamId && t.toolName === r.toolName,
      ),
      draft: await getDraft(c, tenantId, draftId),
    }));
    if (!tool) return notSent("tool_missing");
    // Re-checked here: a crash after reserve skips reserve's check on recovery (review M10-4; invariant 7).
    if (tool.status !== "active" || !tool.listed || tool.fingerprint !== r.fingerprint) return notSent("tool_changed");
    const toolCfg = deps.config.upstreams.find((u) => u.tenant === tenantId && u.id === r.upstreamId)?.tools[
      r.toolName
    ] as { idempotency?: unknown; result_ref_path?: unknown; marker?: unknown } | undefined;
    const keyed = injectIdempotency(injectionFor(toolCfg?.idempotency), args, r.idempotencyKey);
    // The marker makes a probe authoritative (M11 D1): a known transform of the approved args.
    const markerCfg = markerFor(toolCfg?.marker);
    const marked = embedMarker(keyed.args, markerCfg, draftId);
    const injected = { ...keyed, args: marked.args };
    const marker = markerCfg ? marked.embedded : null;
    sentMarker = marker;
    // Telemetry options are built before `sending`, so nothing here can turn a call that never left into a
    // possible send (review M14); tracedUpstreamCall guards all its telemetry (M14 invariant 4).
    const traced = executeSpanOptions(deps.tracer, deps.config, tenantId, draftId, r, draft, injected.args);
    sending = true;
    // Stored and shown as forwarded results are: without the upstream's server info.
    const result = withoutServerInfo(
      await tracedUpstreamCall(
        traced,
        (tc) =>
          deps.pool.callTool(tenantId, r.upstreamId, {
            tool: tool.definition,
            arguments: injected.args,
            ...(injected.metaKey ? { idempotencyKey: injected.metaKey } : {}),
            ...(generation !== undefined ? { generation } : {}),
            ...tc,
          }),
        (x) => classifyOutcome(x).status,
        (status) => deps.metrics.execution(status),
      ),
    );
    await fault("in_dispatch_after_send");
    return {
      outcome: classifyOutcome({ result }),
      // Encrypted before DBOS checkpoints this step's output (gate invariant 13).
      sealed: encryptJson(deps.keyring, result as unknown as Json, resultAad(draftId, r.attempt)) as unknown as Json,
      ref: downstreamRef(refPathFor(toolCfg?.result_ref_path), result),
      marker,
    };
  } catch (e) {
    if (!sending) return notSent("dispatch_setup_failed");
    await fault("in_dispatch_after_send");
    const o = classifyOutcome({ error: e });
    // An error outcome always carries its code; only the code and reason are kept, since an upstream error
    // message may echo argument values (invariant 13).
    const err = o.error as NonNullable<Outcome["error"]>;
    return {
      outcome: {
        status: o.status,
        error: { code: err.code, message: "", ...(err.reason ? { reason: err.reason } : {}) },
      },
      sealed: null,
      ref: null,
      marker: sentMarker,
    };
  }
}

/** Step 3 (D7): the attempt and the draft take the outcome, with its audit event, in one transaction. */
export async function record(
  db: Pool,
  executorId: string,
  tenantId: string,
  draftId: DraftId,
  n: number,
  out: Dispatched,
): Promise<"recorded" | "already"> {
  return withTenantTx(db, tenantId, async (c) => {
    await lockAuditChain(c, tenantId);
    const { outcome } = out;
    const upd = await c.query(
      `UPDATE attempts SET status = $4, finished_at = clock_timestamp(), response_enc = $5, error = $6, downstream_ref = $7, marker_embedded = $8
        WHERE tenant_id = $1 AND draft_id = $2 AND n = $3 AND status = 'in_flight'`,
      [
        tenantId,
        draftId,
        n,
        outcome.status,
        out.sealed ? JSON.stringify(out.sealed) : null,
        outcome.error ? JSON.stringify({ code: outcome.error.code, reason: outcome.error.reason ?? null }) : null,
        out.ref,
        out.marker ?? null,
      ],
    );
    // A replayed record step finds the attempt recorded already: nothing to change.
    if (upd.rowCount !== 1) return "already";
    const d = (await getDraft(c, tenantId, draftId)) as DraftRow;
    // A retry that was not sent says nothing about an earlier attempt that may have run (review M20): unless a
    // probe showed that one did not run, the draft is still unknown and a person decides.
    const open =
      outcome.status === "failed" && outcome.error?.reason === "not_sent" && n > 1
        ? await c.query(
            `SELECT 1 FROM attempts a WHERE a.tenant_id = $1 AND a.draft_id = $2 AND a.n < $3 AND a.status = 'unknown'
                AND NOT EXISTS (SELECT 1 FROM reconciliations r WHERE r.tenant_id = a.tenant_id AND r.draft_id = a.draft_id
                                 AND r.attempt_n = a.n AND r.method = 'probe' AND r.outcome = 'not_found')`,
            [tenantId, draftId, n],
          )
        : null;
    const to = open?.rowCount ? "unknown" : outcome.status;
    mustMove(
      await transitionDraftAudited(
        c,
        { tenantId, draftId, from: "executing", to },
        {
          ...actor(d, executorId),
          event: `exec.${to}`,
          payload: {
            draft_id: draftId,
            attempt: n,
            // AUD-2: the upstream's record id when the tool configures result_ref_path, else null.
            ...(outcome.status === "succeeded" ? { downstream_ref: out.ref } : {}),
            ...(outcome.error ? { error_code: outcome.error.code, reason: outcome.error.reason ?? null } : {}),
          },
        },
      ),
    );
    return "recorded";
  });
}

/** The latest attempt's decrypted result and error, for `gate_draft_status` (D9); null when none. */
export async function latestResult(
  c: PoolClient,
  keyring: Keyring,
  tenantId: string,
  draftId: DraftId,
): Promise<{ result: Json | null; error: Json | null } | null> {
  const r = await c.query<{ n: number; response_enc: Encrypted | null; error: Json | null }>(
    "SELECT n, response_enc, error FROM attempts WHERE tenant_id = $1 AND draft_id = $2 ORDER BY n DESC LIMIT 1",
    [tenantId, draftId],
  );
  const a = r.rows[0];
  if (!a) return null;
  return {
    result: a.response_enc ? decryptJson(keyring, a.response_enc, resultAad(draftId, a.n)) : null,
    error: a.error,
  };
}

/**
 * The sweeps (D8): expire undecided drafts past `decide_by` and lapse approvals past `lapse_at`, each a guarded
 * CAS plus audit (a draft that moved on meanwhile is left alone by the CAS). Returns the approved drafts that
 * still need a workflow (the dispatch sweep, D2). Each selection has its own query and limit, so a backlog of
 * approved drafts never starves expiry (review M10-5), and one failing draft does not stop the others.
 */
export async function sweepTenant(
  db: Pool,
  executorId: string,
  tenantId: string,
  opts: { readonly limit?: number } = {},
): Promise<DraftId[]> {
  const limit = opts.limit ?? 500;
  const select = (where: string) =>
    withTenantTx(db, tenantId, (c) =>
      c.query<{ id: DraftId; status: DraftStatus }>(
        `SELECT id, status FROM drafts WHERE tenant_id = $1 AND ${where} ORDER BY created_at LIMIT $2`,
        [tenantId, limit],
      ),
    );
  const moves: Array<{ to: DraftStatus; event: "draft.expired" | "draft.lapsed"; where: string }> = [
    {
      to: "expired",
      event: "draft.expired",
      where: "status IN ('pending', 'changes_requested') AND decide_by < clock_timestamp()",
    },
    { to: "approval_lapsed", event: "draft.lapsed", where: "status = 'approved' AND lapse_at < clock_timestamp()" },
  ];
  for (const m of moves) {
    for (const row of (await select(m.where)).rows) {
      await withTenantTx(db, tenantId, async (c) => {
        const d = (await getDraft(c, tenantId, row.id)) as DraftRow;
        await transitionDraftAudited(
          c,
          { tenantId, draftId: row.id, from: row.status, to: m.to },
          { ...actor(d, executorId), event: m.event, payload: { draft_id: row.id, from: row.status } },
        );
      }).catch(() => {});
    }
  }
  const run = await select("status = 'approved' AND (lapse_at IS NULL OR lapse_at >= clock_timestamp())");
  return run.rows.map((r) => r.id);
}

/** Attempt n of a draft as a dispatchable reservation, if it is still `in_flight` and not yet dispatched. */
export async function reservedFor(db: Pool, tenantId: string, draftId: DraftId, n: number): Promise<Reserved> {
  return withTenantTx(db, tenantId, async (c) => {
    const d = await getDraft(c, tenantId, draftId);
    const a = (
      await c.query<{ revision_no: number; idempotency_key: string; connection_generation: number | null }>(
        `SELECT revision_no, idempotency_key, connection_generation FROM attempts
          WHERE tenant_id = $1 AND draft_id = $2 AND n = $3 AND status = 'in_flight' AND dispatch_started_at IS NULL`,
        [tenantId, draftId, n],
      )
    ).rows[0];
    if (d?.status !== "executing" || !a) return { kind: "stop", reason: "not_approved" };
    return {
      kind: "reserved",
      attempt: n,
      revision: a.revision_no,
      idempotencyKey: a.idempotency_key,
      upstreamId: d.upstreamId,
      toolName: d.tool,
      fingerprint: d.toolFingerprint,
      generation: a.connection_generation,
    };
  });
}
