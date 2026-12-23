// Spans around the gate's own upstream calls (M14 D3): the executor's dispatch and the reconciler's probe. Each
// is a new trace (an INTERNAL root span linked to the span of the call that created the draft) with a CLIENT
// child whose context goes to the upstream as `_meta.traceparent`. Telemetry never changes a call (invariant
// 4): every telemetry step is guarded, and the call itself is the only thing whose error reaches the caller.
import type { GateConfig } from "@drafthold/core";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { context, type Link, type Span, SpanKind, SpanStatusCode, type Tracer, trace } from "@opentelemetry/api";
import type { DraftRow } from "../db/repos.ts";
import { type CaptureMode, captured, capturedResult, captureMode } from "./capture.ts";
import { linkTo, traceparentOf } from "./links.ts";
import { SEMCONV, SPANS, TRACER_NAME } from "./semconv.ts";

/** The given tracer, else the global one (kept out of the executor so it adds no branch there). */
export function tracerOr(t: Tracer | undefined): Tracer {
  return t ?? trace.getTracer(TRACER_NAME);
}

/** What a traced upstream call needs. */
export interface TracedCall {
  readonly tracer: Tracer;
  /** `draft.execute` or `draft.reconcile`. */
  readonly name: string;
  readonly tenantId: string;
  readonly draftId: string;
  readonly upstreamId: string;
  readonly tool: string;
  /** The draft's stored creation context (M14 D1), linked when valid. */
  readonly creation: string | null;
  readonly attributes?: Readonly<Record<string, string | number>>;
  readonly capture?: { readonly mode: CaptureMode; readonly paths: readonly string[]; readonly args: unknown };
}

/** Runs `f`, ignoring anything it throws: telemetry never changes a call (M14 invariant 4). */
export function safely(f: () => void): void {
  try {
    f();
  } catch {
    // Dropped on purpose.
  }
}

/**
 * The execution span options for one attempt, or null when they cannot be built. Never throws, so it can run
 * before the dispatch guard's "sending" point without turning a call that never left into a possible send.
 */
export function executeSpanOptions(
  tracer: Tracer,
  config: GateConfig,
  tenantId: string,
  draftId: string,
  r: { readonly upstreamId: string; readonly toolName: string; readonly attempt: number; readonly fingerprint: string },
  draft: DraftRow | null,
  args: unknown,
): TracedCall | null {
  try {
    const capture = captureMode(config, tenantId);
    const policyVersion = draft?.approvedPolicyVersion ?? draft?.policyVersion;
    return {
      tracer,
      name: SPANS.EXECUTE,
      tenantId,
      draftId,
      upstreamId: r.upstreamId,
      tool: r.toolName,
      creation: draft?.traceContext ?? null,
      attributes: {
        [SEMCONV.GATE_ATTEMPT]: r.attempt,
        [SEMCONV.GATE_TOOL_FINGERPRINT]: r.fingerprint,
        ...(policyVersion ? { [SEMCONV.GATE_POLICY_VERSION]: policyVersion } : {}),
      },
      capture: { ...capture, args },
    };
  } catch {
    return null;
  }
}

function openSpans(o: TracedCall): { root: Span; client: Span } {
  const links: Link[] = linkTo(o.creation);
  const root = o.tracer.startSpan(o.name, {
    kind: SpanKind.INTERNAL,
    root: true,
    links,
    attributes: {
      [SEMCONV.GATE_TENANT]: o.tenantId,
      [SEMCONV.GATE_DRAFT_ID]: o.draftId,
      [SEMCONV.GATE_UPSTREAM]: o.upstreamId,
      ...o.attributes,
    },
  });
  const client = o.tracer.startSpan(
    `tools/call ${o.tool}`,
    {
      kind: SpanKind.CLIENT,
      attributes: {
        [SEMCONV.MCP_METHOD]: "tools/call",
        [SEMCONV.GEN_AI_TOOL]: o.tool,
        [SEMCONV.GEN_AI_OPERATION]: "execute_tool",
        [SEMCONV.GATE_UPSTREAM]: o.upstreamId,
      },
    },
    trace.setSpan(context.active(), root),
  );
  const args = o.capture ? captured(o.capture.mode, o.capture.args, o.capture.paths) : undefined;
  if (args !== undefined) client.setAttribute(SEMCONV.GEN_AI_ARGS, args);
  return { root, client };
}

/**
 * Runs `call` under the two spans and returns its result; the call's own error is rethrown unchanged.
 * `outcome` names the result for the root span (`succeeded`, `found`, ...); `done` gets that name afterwards
 * (for metrics). Both are guarded. With no options, or when spans cannot start, the call runs bare.
 */
export async function tracedUpstreamCall(
  o: TracedCall | null,
  /** Gets `{ traceparent }` to spread into the upstream call (empty when there is no span). */
  call: (trace: { traceparent?: string }) => Promise<CallToolResult>,
  outcome: (r: { result?: CallToolResult; error?: unknown }) => string,
  done?: (outcome: string) => void,
): Promise<CallToolResult> {
  let spans: { root: Span; client: Span } | null = null;
  if (o) {
    try {
      spans = openSpans(o);
    } catch {
      spans = null;
    }
  }
  let tp: string | undefined;
  safely(() => {
    tp = spans ? traceparentOf(spans.client) : undefined;
  });
  const finish = (r: { result?: CallToolResult; error?: unknown }) => {
    safely(() => {
      const name = outcome(r);
      if (spans) {
        if (r.error !== undefined) {
          spans.client.setAttribute(SEMCONV.ERROR_TYPE, r.error instanceof Error ? r.error.name : "error");
          spans.client.setStatus({ code: SpanStatusCode.ERROR });
        } else if (r.result?.isError) spans.client.setAttribute(SEMCONV.ERROR_TYPE, "tool_error");
        const res = r.result && o?.capture ? capturedResult(o.capture.mode, r.result, o.capture.paths) : undefined;
        if (res !== undefined) spans.client.setAttribute(SEMCONV.GEN_AI_RESULT, res);
        spans.root.setAttribute(SEMCONV.GATE_OUTCOME, name);
      }
      done?.(name);
    });
    safely(() => {
      spans?.client.end();
      spans?.root.end();
    });
  };
  let result: CallToolResult;
  try {
    result = await call(tp ? { traceparent: tp } : {});
  } catch (e) {
    finish({ error: e });
    throw e;
  }
  finish({ result });
  return result;
}
