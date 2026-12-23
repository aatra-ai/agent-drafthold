// The OpenTelemetry SDK for the CLI roles (M14 D7): started only when an OTLP endpoint is configured, so the
// default is no export at all. Traces and metrics go over OTLP/HTTP; the standard OTEL_* variables apply.
import { metrics, trace } from "@opentelemetry/api";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { BasicTracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";

/** Where to send each signal, from the standard variables; null when nothing is configured. */
export function otlpEndpoints(
  env: Record<string, string | undefined>,
): { traces: string | null; metrics: string | null } | null {
  const base = env.OTEL_EXPORTER_OTLP_ENDPOINT?.replace(/\/+$/, "");
  const traces = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? (base ? `${base}/v1/traces` : null);
  const metricsUrl = env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT ?? (base ? `${base}/v1/metrics` : null);
  if (!traces && !metricsUrl) return null;
  return { traces: traces ?? null, metrics: metricsUrl ?? null };
}

/** A running SDK; `shutdown` flushes what is buffered. */
export interface Telemetry {
  shutdown(): Promise<void>;
}

/**
 * Starts tracing and metrics export when configured and registers them globally; returns null (nothing started)
 * otherwise. Export runs in the background, and a failing collector never affects a call (M14 invariant 4).
 */
export function startTelemetry(o: {
  readonly role: string;
  readonly instanceId: string;
  readonly version: string;
  readonly env: Record<string, string | undefined>;
  /** Metric export interval in ms (default 15 000; tests use less). */
  readonly metricIntervalMs?: number;
}): Telemetry | null {
  const ep = otlpEndpoints(o.env);
  if (!ep) return null;
  const resource = resourceFromAttributes({
    "service.name": o.env.OTEL_SERVICE_NAME ?? "agent-drafthold",
    "service.version": o.version,
    "service.instance.id": o.instanceId,
    "drafthold.role": o.role,
  });
  let tracer: BasicTracerProvider | null = null;
  if (ep.traces) {
    tracer = new BasicTracerProvider({
      resource,
      spanProcessors: [
        new BatchSpanProcessor(new OTLPTraceExporter({ url: ep.traces }), { scheduledDelayMillis: 1000 }),
      ],
    });
    trace.setGlobalTracerProvider(tracer);
  }
  let meters: MeterProvider | null = null;
  if (ep.metrics) {
    meters = new MeterProvider({
      resource,
      readers: [
        new PeriodicExportingMetricReader({
          exporter: new OTLPMetricExporter({ url: ep.metrics }),
          exportIntervalMillis: o.metricIntervalMs ?? metricInterval(o.env),
        }),
      ],
    });
    metrics.setGlobalMeterProvider(meters);
  }
  return {
    async shutdown() {
      await Promise.allSettled([tracer?.shutdown(), meters?.shutdown()]);
      // Release the globals, so a later start in the same process can register again (review M14).
      if (tracer) trace.disable();
      if (meters) metrics.disable();
    },
  };
}

/** OTEL_METRIC_EXPORT_INTERVAL in ms (the standard variable), else 15 s. */
function metricInterval(env: Record<string, string | undefined>): number {
  const n = Number(env.OTEL_METRIC_EXPORT_INTERVAL);
  return Number.isInteger(n) && n >= 100 ? n : 15_000;
}
