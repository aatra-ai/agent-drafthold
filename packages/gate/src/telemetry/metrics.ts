// The gate's metrics (M14 D6, HLD 5.10). Instruments from the OTel metrics API: a no-op unless an SDK is set
// up (M14 D7) or a test passes its own meter. Labels are bounded by configuration (outcomes, decisions,
// statuses, configured upstreams and their tools, tenants).
import { type Meter, metrics } from "@opentelemetry/api";
import { TRACER_NAME } from "./semconv.ts";

/** The gate's instruments. */
export interface GateMetrics {
  /** One per tools/call through the gate, by outcome. */
  call(outcome: string): void;
  /** One per decision, with the time from creation to decision. */
  decision(d: { decision: string; upstream: string; tool: string; seconds: number }): void;
  /** One per attempt that was dispatched, by status (attempts never sent are not counted). */
  execution(status: string): void;
  /**
   * Registers the queue gauges; `read` is called on each collection and returns, per tenant, drafts waiting
   * for a decision, drafts whose outcome is unknown, and the age in seconds of the oldest unknown one.
   * Returns a function that unregisters them (an executor's close, review M14).
   */
  observeQueues(
    read: () => Promise<
      ReadonlyArray<{ tenant: string; pending: number; unknown: number; oldestUnknownSeconds: number }>
    >,
  ): () => void;
}

/** The gate's instruments on a meter (the global one by default). */
export function gateMetrics(meter: Meter = metrics.getMeter(TRACER_NAME)): GateMetrics {
  const calls = meter.createCounter("drafthold.calls", { description: "Tool calls through the gate, by outcome" });
  const decisions = meter.createCounter("drafthold.decisions", { description: "Decisions on drafts" });
  const duration = meter.createHistogram("drafthold.decision.duration", {
    description: "Time from a draft's creation to its decision",
    unit: "s",
  });
  const executions = meter.createCounter("drafthold.executions", { description: "Finished execution attempts" });
  return {
    call: (outcome) => calls.add(1, { outcome }),
    decision: (d) => {
      decisions.add(1, { decision: d.decision, upstream: d.upstream, tool: d.tool });
      duration.record(Math.max(0, d.seconds), { decision: d.decision });
    },
    execution: (status) => executions.add(1, { status }),
    observeQueues(read) {
      const pending = meter.createObservableGauge("drafthold.drafts.pending", {
        description: "Drafts waiting for a decision",
      });
      const unknown = meter.createObservableGauge("drafthold.drafts.unknown", {
        description: "Drafts whose outcome is unknown",
      });
      const age = meter.createObservableGauge("drafthold.reconcile.oldest_age", {
        description: "Age of the oldest draft waiting for reconciliation",
        unit: "s",
      });
      const callback = async (r: Parameters<Parameters<Meter["addBatchObservableCallback"]>[0]>[0]) => {
        const rows = await read().catch(() => []);
        for (const x of rows) {
          r.observe(pending, x.pending, { tenant: x.tenant });
          r.observe(unknown, x.unknown, { tenant: x.tenant });
          r.observe(age, x.oldestUnknownSeconds, { tenant: x.tenant });
        }
      };
      meter.addBatchObservableCallback(callback, [pending, unknown, age]);
      return () => meter.removeBatchObservableCallback(callback, [pending, unknown, age]);
    },
  };
}
