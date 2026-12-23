// W3C trace context helpers (M14 D1 to D3): a span's context as `traceparent`, and links back to a stored one.
import { type Link, type Span, type SpanContext, trace } from "@opentelemetry/api";

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/** A span's context as a W3C `traceparent`, or undefined for a non-recording no-op span. */
export function traceparentOf(span: Span): string | undefined {
  const sc = span.spanContext();
  if (!trace.isSpanContextValid(sc)) return undefined;
  return `00-${sc.traceId}-${sc.spanId}-${(sc.traceFlags & 1).toString(16).padStart(2, "0")}`;
}

/** A remote span context from a `traceparent`, or null when it is missing or malformed (all-zero ids too). */
export function parseTraceparent(tp: unknown): SpanContext | null {
  const m = typeof tp === "string" ? TRACEPARENT_RE.exec(tp) : null;
  if (!m?.[1] || !m[2] || !m[3] || /^0+$/.test(m[1]) || /^0+$/.test(m[2])) return null;
  return { traceId: m[1], spanId: m[2], traceFlags: Number.parseInt(m[3], 16) & 1, isRemote: true };
}

/** Links to a stored creation context; none when there is no valid one. */
export function linkTo(tp: string | null | undefined): Link[] {
  const sc = parseTraceparent(tp);
  return sc ? [{ context: sc, attributes: { "ai.aatra.gate.link": "draft.created" } }] : [];
}
