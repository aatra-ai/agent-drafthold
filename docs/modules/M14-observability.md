# M14: Observability
Package: `packages/gate` (`src/telemetry`: attribute names, capture, metrics, the SDK setup for the CLI; spans in `server`, `api`, `ui`, `executor`, `reconcile`), `packages/core` (an `observability` config section).
Requirements: OBS-1/2 (`traceparent` from the incoming `_meta` to the upstream and through DBOS steps; approval and execution spans **link** to the creation span), OBS-4 (tool fingerprint and policy version on spans), OBS-5 (argument and result capture `off | redacted | full`, per tenant), HLD 5.10 (span names, attributes, metrics). Gate invariant 13.
V-tests fed: **V1 span part** (an in-memory exporter sees the SERVER, CLIENT and linked execution spans).

Branch `m14-observability`, cut after M15 (not yet committed; builds on M9b and M15).

## Purpose
Let an operator follow any call from the agent's request to the upstream's reply, even when a person approved it days later, and see how the gate is doing (what waits, how fast people decide, what needs reconciling), without arguments or results leaving the gate unless the operator asks for them.

## Decisions (mine, for later review)
| # | Decision | Reason |
|---|---|---|
| D1 | **Creation context is stored.** The SERVER span of the call that creates a draft is parented to the caller's `_meta.traceparent` (M6), and its own context is stored on the draft (`drafts.trace_context`, migration 12, set at insert, never changed) | Later spans can link to it |
| D2 | **Decisions are their own traces.** Every decision (API, UI, human reconcile) opens an INTERNAL span `draft.decide` in a new trace, with a **link** to the creation span; attributes: draft id, the decision, the status after, the approver id, the policy version, the tool fingerprint | HLD 5.10: link, not one trace for days |
| D3 | **Execution is its own trace.** Each attempt's dispatch opens INTERNAL `draft.execute` (new trace, linked to the creation span) with a CLIENT child `tools/call <tool>`; the CLIENT span's context goes to the upstream as `_meta.traceparent` (and `tracestate` when present). Attributes: draft id, attempt, tool fingerprint, policy version, outcome, `error.type`. The probe of a reconcile is a CLIENT span under INTERNAL `draft.reconcile`, linked the same way. A step re-run after a crash makes new spans (the old ones may be lost with the process); the trace still links to creation | OBS-1/2 through DBOS steps |
| D4 | **Attributes** (one module, `telemetry/semconv.ts`): existing MCP and GenAI names, plus `jsonrpc.request.id`, `mcp.protocol.version`, `ai.aatra.gate.draft.id`, `.draft.status`, `.approver.id`, `.tool.fingerprint`, `.policy.version`, `.attempt`, `.outcome`, `.rule_id`, `.upstream_id`. Ids only: no tokens, no argument or result values (unless D5) | OBS-4; HLD 5.10 |
| D5 | **Capture (OBS-5)**: config `observability: { capture: off \| redacted \| full, tenants: { <id>: { capture } } }`, default `off`. When on, the SERVER span of a call and the CLIENT span of an execution carry `gen_ai.tool.call.arguments` and `gen_ai.tool.call.result` as JSON, cut to 4 KiB. `redacted` masks values under keys that look secret (core `redact` secret keys) and the tenant's configured redact paths. `off` sets nothing. Model-facing text is unchanged | Debugging when the operator chooses it; gate invariant 13 holds by default |
| D6 | **Metrics** (OTel metrics API, meter `agent-drafthold.gate`): counter `drafthold.calls` {outcome}; counter `drafthold.decisions` {decision, upstream, tool} (approval rate per tool); histogram `drafthold.decision.duration` s {decision} (time to decision, p50 and p95 in the backend); counter `drafthold.executions` {status}; observable gauges from the worker, read every sweep: `drafthold.drafts.pending` and `drafthold.drafts.unknown` {tenant}, `drafthold.reconcile.oldest_age` s {tenant}. Tool labels are `upstream`/`tool` from the catalog, so cardinality is bounded by configuration | HLD 5.10 list |
| D7 | **Export**: the CLI roles start the OTel SDK only when `OTEL_EXPORTER_OTLP_ENDPOINT` (or the traces or metrics variant) is set: a batch span processor and a periodic metric reader, both OTLP over HTTP, resource `service.name=agent-drafthold`, `service.instance.id` (executor id or host), `drafthold.role`. The standard `OTEL_*` variables configure them. On shutdown both flush. Without the variable nothing is exported and the API is a no-op. Dependencies: `@opentelemetry/sdk-trace-base`, `sdk-metrics`, `resources` 2.12.1 and `exporter-trace-otlp-http`, `exporter-metrics-otlp-http` 0.223.1 (all released 9 Nov 2026) | Opt-in, standard configuration |

## Public interface
```ts
// packages/gate/src/telemetry
export const SEMCONV: { ... };                        // every attribute name
export function traceparentOf(span: Span): string | undefined;
export function linkTo(traceparent: string | null): Link[];
export function captureMode(config: GateConfig, tenantId: string): "off" | "redacted" | "full";
export function captured(mode, value: unknown, redactPaths?: readonly string[]): string | undefined;   // attribute value
export function gateMetrics(meter?: Meter): GateMetrics;
export async function startTelemetry(o: { role: string; instanceId: string; env: Record<string, string | undefined> }): Promise<{ shutdown(): Promise<void> } | null>;
```

## Invariants
1. With capture `off` (the default), no span or metric carries an argument or result value (gate invariant 13).
2. Approval and execution spans start new traces and link to the creation span; nothing holds a span open across a wait for a person.
3. The upstream receives the trace context of the CLIENT span that called it, and nothing else from the gate's telemetry.
4. Telemetry failures never change a call's outcome (export is asynchronous; a failing exporter is dropped silently).

## Acceptance cases
| # | Given | When | Then | Layer |
|---|---|---|---|---|
| 1 | The attribute module | load | every key unique and namespaced | unit |
| 2 | Values and modes | `captured` | off: undefined; redacted: secret keys and configured paths masked; full: as is; over 4 KiB cut with a marker | unit |
| 3 | Config with a default and a tenant override; a bad mode | parse; `captureMode` | the override wins; the bad mode is `config_invalid` | unit |
| 4 | **V1 span part**: a call with `_meta.traceparent` | held, then passed | SERVER span is a child of the caller's context; it has the rule, policy version, tool fingerprint and draft id; the draft stores the span's context | int |
| 5 | A held draft | approve through the API, and through the UI | one `draft.decide` span each, in a new trace, linked to the creation span, with the approver id and decision | int |
| 6 | An approved draft | the executor runs it | `draft.execute` in a new trace linked to creation; a CLIENT child; the upstream got `_meta.traceparent` equal to the CLIENT span's | int |
| 7 | Capture off, redacted (tenant override), full | calls with a `password` argument | off: no capture attributes anywhere; redacted: the password masked; full: present | int |
| 8 | Calls, decisions and executions | read the in-memory metric reader | counters, the decision histogram and the pending and unknown gauges have the right values | int |
| 9 | An unknown draft with a probe | reconcile | `draft.reconcile` linked to creation, with a CLIENT probe span | int |
| 10 | `drafthold all` with `OTEL_EXPORTER_OTLP_ENDPOINT` at a local OTLP receiver; without it | a held call | spans and metrics arrive; without the variable the receiver gets nothing | int |

## Out of scope
Logs over OTLP (the JSON logs stay on stdout, M15 D11); dashboards; exemplars; tracing inside DBOS's own internals.

## Review log
One combined round (code review at medium plus the invariant reviewer). Fixed findings got a test.

- **R1 (both, important), fixed:** telemetry sat on the paths that decide outcomes. A span or metric that threw inside dispatch could turn a sent call into `unknown` (and, after a "not found" probe, a resend), or turn a never-sent call into a possible send; the execution counter ran inside the call's `try`. Now: the execution span options are built before the dispatch's "sending" point and never throw; `tracedUpstreamCall` guards every telemetry step, keeps only the upstream call inside the classification, and counts metrics in a guarded callback. Test M14-11 (a throwing tracer, outcome callback and metric never change the result or the call's own error).
- **R2 (both, important), fixed:** the decision span read the draft again inside the decision's transaction; a failing read would abort the transaction and roll back the approval. The read now runs in a savepoint and is guarded; the span's start, attributes, metric and end are guarded too, with a non-recording span as the fallback. The pass-through call's metric is guarded the same way.
- **R3 (invariant review, medium), fixed:** `redacted` did not redact results: secrets inside a result's JSON text went out as-is. Results are captured through `capturedResult`: JSON text is parsed and redacted by key, other text is replaced, and the upstream's `_meta` is never captured in any mode. Tests M14-2b (unit) and M14-7b (an execution's CLIENT span under `redacted`).
- **R4 (invariant review, medium), fixed:** no test covered a UI approval's span. Test M14-5b.
- **Nits fixed:** the queue gauges are unregistered when an executor closes; SDK shutdown releases the global providers so a later start can register; the execution span's policy version is set only when known (never "null"); reconcile actions stay out of the decision metrics; the executions counter is documented as dispatched attempts.
- **Test change (M10):** `executor/steps.int.test.ts` passes the two new required dispatch deps (no-op tracer and metrics); behaviour assertions unchanged.
- **Coverage note:** `test:int:cov` excludes five files that run only inside spawned `drafthold` processes (`cli/bin.ts`, `ops/roles.ts`, `ops/wake.ts`, `ops/demo-upstream.ts`, `telemetry/sdk.ts`): the CLI integration tests exercise them end to end (M15-9, M15-13, M15-14, M14-10) and mutation checks confirmed those tests depend on them, but V8 coverage cannot see into child processes. Executor branches stay at 100%.
- **Recorded (Low):** `tracestate` is not forwarded (only `traceparent`); attempts never sent (`tool_changed`, `crash_detected`) are not in `drafthold.executions`; the decision metric is recorded before the transaction commits; `jsonrpc.request.id` and `mcp.protocol.version` are named in the attribute module but not set yet (the call handler does not see them); M14-10 exercises `serve`, not `all`, through the CLI; the unknown and oldest-age gauges are checked for presence, not values.

## DoD
- [x] every case has a named test
- [x] pnpm check and pnpm test:int green
- [x] both reviews clean or reasoned
- [x] no skipped tests, no TODO without an issue
- [x] exported types have TSDoc
- [x] traceability updated, V-tests present (V1 span part in `test/release-gate/v1-pass-through.int.test.ts`)
- [x] model-facing text passes the wording rule
- [x] changeset added
