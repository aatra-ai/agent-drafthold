// M10: the executor (docs/modules/M10-executor.md). One DBOS workflow per approval: reserve + intent,
// a guarded dispatch with no retries, record. Sweeps expire, lapse and (re)enqueue. DBOS is process-wide,
// so one executor runs per process.

import { DBOS } from "@dbos-inc/dbos-sdk";
import { type DraftId, type GateConfig, GateError, isTenantId, type Keyring } from "@drafthold/core";
import type { Meter, Tracer } from "@opentelemetry/api";
import type { Pool } from "pg";
import type { Catalog } from "../catalog/index.ts";
import { withTenantTx } from "../db/tx.ts";
import { collect, type DeliverDeps, deliverDue } from "../notify/index.ts";
import { workerSlots, writePartition } from "../ops/partition.ts";
import { markerFor, probeFor } from "../reconcile/probe.ts";
import { type ProbeResult, probe, probeDelay, resolveProbe, stuckWork } from "../reconcile/steps.ts";
import { type GateMetrics, gateMetrics } from "../telemetry/metrics.ts";
import { readQueues } from "../telemetry/queues.ts";
import { tracerOr } from "../telemetry/spans.ts";
import { fault } from "./fault.ts";
import { injectionFor, refPathFor } from "./outcome.ts";
import { type Dispatched, dispatch, type Reserved, record, reserve, reservedFor, sweepTenant } from "./steps.ts";

export { type FaultPoint, fault } from "./fault.ts";
export {
  classifyOutcome,
  downstreamRef,
  type InjectionConfig,
  injectIdempotency,
  injectionFor,
  type Outcome,
  type RefPath,
  refPathFor,
} from "./outcome.ts";
export {
  claimDispatch,
  type Dispatched,
  dispatch,
  latestResult,
  record,
  reserve,
  reservedFor,
  sweepTenant,
} from "./steps.ts";

/** What the executor needs. */
export interface ExecutorDeps {
  /** The app pool (role gate_app). */
  readonly db: Pool;
  readonly config: GateConfig;
  readonly keyring: Keyring;
  /** Its pool makes the calls; its definitions are the reviewed ones. */
  readonly catalog: Catalog;
  /** DBOS's own database (created by DBOS if missing). */
  readonly systemDatabaseUrl: string;
  /** Stable per worker: on launch DBOS recovers this executor's unfinished workflows (S2). */
  readonly executorId: string;
  /** How often the sweeps run, in ms (30 000 in production). One sweep also runs at start. */
  readonly sweepEveryMs: number;
  /** Notification delivery overrides (tests): fetch, mailer and clock (M12). */
  readonly notify?: DeliverDeps;
  /** M14: execution spans go here (default: the global tracer). */
  readonly tracer?: Tracer;
  /** M14: metrics go here (default: the global meter, a no-op unless the SDK is started). */
  readonly meter?: Meter;
}

/** The deps with telemetry resolved, as the workflow steps use them. */
type Resolved = ExecutorDeps & { readonly tracer: Tracer; readonly metrics: GateMetrics };

/** A running executor. */
export interface Executor {
  /** Starts the workflow for a human-approved retry (M11 D6): attempt n is already reserved. */
  retry(tenantId: string, draftId: DraftId, n: number): Promise<void>;
  /** Starts (or finds) the workflow for an approved draft; does nothing for any other status. */
  enqueue(tenantId: string, draftId: DraftId): Promise<void>;
  /**
   * Runs the expiry, lapse and dispatch sweeps and delivers what is due, for every configured tenant. Everything
   * that was due when it was called is done when it returns, whatever the background timers are doing.
   */
  sweep(): Promise<void>;
  /** Stops the sweeps and shuts DBOS down. */
  close(): Promise<void>;
}

const QUEUE = "exec";
let deps: Resolved | undefined;

const READ_RETRIES = { retriesAllowed: true, maxAttempts: 5, intervalSeconds: 1, backoffRate: 2 } as const;
const TXN_RETRIES = { retriesAllowed: true, maxAttempts: 10, intervalSeconds: 1, backoffRate: 2 } as const;

/** Dispatch then record one reserved attempt; returns its status. */
async function runAttempt(
  tenantId: string,
  draftId: DraftId,
  r: Extract<Reserved, { kind: "reserved" }>,
): Promise<string> {
  const d = deps as Resolved;
  // No retries: a re-run after a crash finds the guard claimed and returns unknown (gate invariants 1, 4).
  const out: Dispatched = await DBOS.runStep(
    () =>
      dispatch(
        { db: d.db, config: d.config, keyring: d.keyring, pool: d.catalog.pool, tracer: d.tracer, metrics: d.metrics },
        tenantId,
        draftId,
        r,
      ),
    { name: "dispatch", retriesAllowed: false },
  );
  await fault("after_dispatch_before_record");
  // Safe to repeat (guarded by the attempt's in_flight status): a transient error never loses a result.
  await DBOS.runStep(() => record(d.db, d.executorId, tenantId, draftId, r.attempt, out), {
    name: "record",
    ...TXN_RETRIES,
  });
  return out.outcome.status;
}

/** Probe, resolve, and at most one retry with the same key (M11 D3, D4). */
async function reconcileFlow(tenantId: string, draftId: DraftId, n: number): Promise<string> {
  const d = deps as Resolved;
  // Give an eventually consistent search time to see the call (review M11); a durable sleep.
  const delay = await DBOS.runStep(() => probeDelay(d.db, d.config, tenantId, draftId), {
    name: "probe_delay",
    ...TXN_RETRIES,
  });
  if (delay > 0) await DBOS.sleepms(delay * 1000);
  let p: ProbeResult;
  try {
    p = await DBOS.runStep(
      () =>
        probe(
          { db: d.db, config: d.config, keyring: d.keyring, pool: d.catalog.pool, tracer: d.tracer },
          tenantId,
          draftId,
          n,
        ),
      { name: "probe", ...READ_RETRIES },
    );
  } catch {
    // Still failing after its retries: the outcome is unknown to the gate, so a person decides.
    p = { outcome: "inconclusive", sealedEvidence: null };
  }
  const res = await DBOS.runStep(() => resolveProbe(d.db, d.executorId, tenantId, draftId, n, p), {
    name: "resolve",
    ...TXN_RETRIES,
  });
  if (res.kind !== "retry") return res.kind;
  // The one automatic retry; if it ends unknown again it waits for a person (gate invariant 2).
  return runAttempt(tenantId, draftId, res.reserved);
}

async function execImpl(tenantId: string, draftId: DraftId): Promise<string> {
  const d = deps as Resolved;
  const r = await DBOS.runStep(
    async () => {
      const out = await reserve(d.db, d.config, d.executorId, tenantId, draftId);
      // Committed, not yet checkpointed by DBOS: a crash here re-runs reserve on recovery (review M10-1).
      await fault("in_reserve_after_commit");
      return out;
    },
    // Safe to repeat (a re-run continues its own attempt), so a transient error does not strand the draft.
    { name: "reserve", retriesAllowed: true, maxAttempts: 8, intervalSeconds: 1, backoffRate: 2 },
  );
  if (r.kind === "stop") return r.reason;
  await fault("after_reserve");
  const status = await runAttempt(tenantId, draftId, r);
  return status === "unknown" ? reconcileFlow(tenantId, draftId, r.attempt) : status;
}

/** Sweep-started reconcile of an unknown attempt (M11 D5). */
async function reconcileImpl(tenantId: string, draftId: DraftId, n: number): Promise<string> {
  return reconcileFlow(tenantId, draftId, n);
}

/** A human-approved retry (M11 D6): attempt n is reserved; no automatic reconcile after it. */
async function retryImpl(tenantId: string, draftId: DraftId, n: number): Promise<string> {
  const d = deps as Resolved;
  const r = await DBOS.runStep(() => reservedFor(d.db, tenantId, draftId, n), { name: "load", ...TXN_RETRIES });
  if (r.kind === "stop") return r.reason;
  return runAttempt(tenantId, draftId, r);
}

const execWf = DBOS.registerWorkflow(execImpl, { name: "exec" });
const reconcileWf = DBOS.registerWorkflow(reconcileImpl, { name: "reconcile" });
const retryWf = DBOS.registerWorkflow(retryImpl, { name: "retry" });

/** Starts DBOS and the executor in this process (M10 D1, D2). Only one per process. */
export async function createExecutor(d: ExecutorDeps): Promise<Executor> {
  // Unknown or unsupported per-tool settings stop startup (D5, AUD-2).
  for (const u of d.config.upstreams) {
    for (const [name, t] of Object.entries(u.tools)) {
      try {
        injectionFor((t as { idempotency?: unknown }).idempotency);
        refPathFor((t as { result_ref_path?: unknown }).result_ref_path);
        markerFor((t as { marker?: unknown }).marker);
        const pc = probeFor((t as { probe?: unknown }).probe);
        // An authoritative "not found" means nothing without a marker to search for (review M11).
        if (pc?.authoritative && !markerFor((t as { marker?: unknown }).marker)) {
          throw new GateError("config_invalid", "an authoritative probe needs a marker");
        }
      } catch (e) {
        throw new GateError("config_invalid", `upstreams ${u.id} tools.${name}: ${(e as Error).message}`);
      }
    }
  }
  if (deps) throw new GateError("invalid_argument", "An executor is already running in this process");
  const metrics = gateMetrics(d.meter);
  deps = { ...d, tracer: tracerOr(d.tracer), metrics };
  DBOS.setConfig({
    name: "agent-drafthold",
    systemDatabaseUrl: d.systemDatabaseUrl,
    applicationVersion: "m10",
    executorID: d.executorId,
    logLevel: "error",
    runAdminServer: false,
  } as Parameters<typeof DBOS.setConfig>[0]);
  try {
    await DBOS.launch();
    await DBOS.registerQueue(QUEUE, {
      partitionConcurrency: 1,
      workerConcurrency: workerSlots(d.config),
      minPollingIntervalMs: 100,
    });
  } catch (e) {
    // A failed start can be retried in the same process.
    deps = undefined;
    await DBOS.shutdown().catch(() => {});
    throw e;
  }

  const tenants = [
    ...new Set([...d.config.agents, ...d.config.upstreams, ...d.config.approvers].map((x) => x.tenant)),
  ].filter(isTenantId);
  // M14 D6: the queue gauges, read when metrics are collected.
  const stopGauges = metrics.observeQueues(() => readQueues(d.db, tenants));

  const enqueue = async (tenantId: string, draftId: DraftId) => {
    const row = await withTenantTx(d.db, tenantId, (c) =>
      c.query<{ upstream_id: string; decided_at: Date }>(
        "SELECT upstream_id, decided_at FROM drafts WHERE tenant_id = $1 AND id = $2 AND status = 'approved'",
        [tenantId, draftId],
      ),
    );
    for (const r of row.rows) {
      // One workflow per approval: a re-approval after a lapse or a tool change gets its own id (D8).
      await DBOS.startWorkflow(execWf, {
        workflowID: `exec:${tenantId}:${draftId}:${r.decided_at.getTime()}`,
        queueName: QUEUE,
        enqueueOptions: { queuePartitionKey: writePartition(d.config, tenantId, r.upstream_id, draftId) },
      })(tenantId, draftId);
    }
  };

  // Always one row (coalesce): reconcile is only started for a draft that exists.
  const partition = async (tenantId: string, draftId: DraftId) =>
    (
      await withTenantTx(d.db, tenantId, (c) =>
        c.query<{ up: string }>(
          "SELECT coalesce(max(upstream_id), '') AS up FROM drafts WHERE tenant_id = $1 AND id = $2",
          [tenantId, draftId],
        ),
      )
    ).rows.map((r) => r.up)[0] as string;
  // Reconcile can send the one retry, so it runs in the upstream's partition like every write (review M11).
  const startReconcile = async (tenantId: string, draftId: DraftId, n: number) => {
    const up = await partition(tenantId, draftId);
    await DBOS.startWorkflow(reconcileWf, {
      workflowID: `reconcile:${tenantId}:${draftId}:${n}`,
      queueName: QUEUE,
      enqueueOptions: { queuePartitionKey: writePartition(d.config, tenantId, up, draftId) },
    })(tenantId, draftId, n);
  };
  const retry = async (tenantId: string, draftId: DraftId, n: number) => {
    const row = await withTenantTx(d.db, tenantId, (c) =>
      c.query<{ upstream_id: string }>("SELECT upstream_id FROM drafts WHERE tenant_id = $1 AND id = $2", [
        tenantId,
        draftId,
      ]),
    );
    for (const r of row.rows) {
      // Same partition as executions: one write at a time per upstream.
      await DBOS.startWorkflow(retryWf, {
        workflowID: `retry:${tenantId}:${draftId}:${n}`,
        queueName: QUEUE,
        enqueueOptions: { queuePartitionKey: writePartition(d.config, tenantId, r.upstream_id, draftId) },
      })(tenantId, draftId, n);
    }
  };

  // One sweep at a time: a call while one runs joins it (`busy`); `last` is what close waits for.
  let busy = false;
  let last: Promise<void> = Promise.resolve();
  const sweep = () => {
    if (busy) return last;
    busy = true;
    last = (async () => {
      try {
        // One failing tenant or draft does not stop the rest; the next sweep tries again.
        for (const t of tenants) {
          const ids = await sweepTenant(d.db, d.executorId, t).catch(() => [] as DraftId[]);
          for (const id of ids) await enqueue(t, id).catch(() => {});
          // M11 D7: attempts in flight too long are unknown; unknown attempts never probed are reconciled.
          const work = await stuckWork(d.db, d.config, t).catch(() => ({ stuck: [], unprobed: [] }));
          for (const w of work.stuck) {
            const stuck = { status: "unknown" as const, error: { code: w.code, message: "" } };
            await record(d.db, d.executorId, t, w.id, w.n, { outcome: stuck, sealed: null, ref: null })
              .then(() => startReconcile(t, w.id, w.n))
              .catch(() => {});
          }
          for (const u of work.unprobed) await startReconcile(t, u.id, u.n).catch(() => {});
          // M12: notifications come from the audit chain, after this sweep's own changes are audited.
          await collect(d.db, d.config, t).catch(() => 0);
        }
      } finally {
        busy = false;
      }
    })();
    return last;
  };
  // M12: delivery runs in its own loop, so a slow receiver never holds expiry, lapse or stuck detection (review).
  // One delivery at a time, like the sweeps: a call while one runs joins it.
  let delivering: Promise<void> | null = null;
  const deliverAll = () => {
    delivering ??= (async () => {
      for (const t of tenants) await deliverDue(d.db, d.config, t, d.notify).catch(() => 0);
    })().finally(() => {
      delivering = null;
    });
    return delivering;
  };
  const deliveryTimer = setInterval(() => void deliverAll(), Math.min(d.sweepEveryMs, 5_000));

  // Background sweeps never throw; the next one tries again.
  const tick = () => void sweep().catch(() => {});
  const timer = setInterval(tick, d.sweepEveryMs);
  tick();

  return {
    enqueue,
    retry,
    // A run already under way may have passed a tenant before this call: wait for it, then make a full one.
    sweep: async () => {
      await last.catch(() => {});
      await sweep();
      await delivering;
      await deliverAll();
    },
    async close() {
      stopGauges();
      clearInterval(timer);
      clearInterval(deliveryTimer);
      await last.catch(() => {});
      await DBOS.shutdown();
      deps = undefined;
    },
  };
}
