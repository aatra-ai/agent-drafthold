// The tools/call pipeline (TOOL-1, D6 to D10): decide with the run's taint, then pass or refuse, and audit.
import {
  canonicalJson,
  type GateConfig,
  GateError,
  type Json,
  type Keyring,
  newDraftId,
  sha256Hex,
} from "@drafthold/core";
import { type CompiledPolicy, type Decision, taintsRun } from "@drafthold/policy";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { type Context, context, SpanKind, SpanStatusCode, type Tracer, trace } from "@opentelemetry/api";
import type { Pool } from "pg";
import { appendAudit } from "../audit/chain.ts";
import type { Principal } from "../auth/index.ts";
import { resolveRunId } from "../auth/index.ts";
import { parseGatedToolName } from "../catalog/names.ts";
import type { UpstreamPool } from "../catalog/pool.ts";
import { listCatalog } from "../catalog/store.ts";
import type { CatalogTool } from "../catalog/types.ts";
import { createDraft } from "../db/repos.ts";
import { withTenantTx } from "../db/tx.ts";
import { dedupeKey, TOOL_CALL_ID_META_KEY, validateArgs } from "../drafts/index.ts";
import { policyToolInput } from "../policy/input.ts";
import { markRunTainted, runTaint } from "../policy/store.ts";
import { captured, capturedResult, captureMode } from "../telemetry/capture.ts";
import { traceparentOf } from "../telemetry/links.ts";
import type { GateMetrics } from "../telemetry/metrics.ts";
import { SEMCONV } from "../telemetry/semconv.ts";
import { safely } from "../telemetry/spans.ts";
import { draftUrl, taskExtras, taskView } from "../tiers/index.ts";
import { correctableResult, draftCreatedResult, failureResult, refusalResult } from "./text.ts";

const SERVER_INFO_META = "io.modelcontextprotocol/serverInfo";
const MAX_AUDIT_NAME = 128;
const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/** What one call needs from the gate. */
export interface CallDeps {
  readonly db: Pool;
  readonly config: GateConfig;
  /** Encrypts draft args at rest (gate invariant 13). */
  readonly keyring: Keyring;
  readonly policy: CompiledPolicy;
  readonly pool: UpstreamPool;
  readonly tracer: Tracer;
  /** M14 D6: the gate's metrics (no-op by default). */
  readonly metrics?: GateMetrics;
}

/** One downstream tools/call, already authenticated. */
export interface CallRequest {
  readonly principal: Principal;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly meta: unknown;
  readonly runIdHeader: string | null;
  /** The request declared MCP Tasks in its own capabilities (M13 D1): a held call is returned as a task. */
  readonly tasks?: boolean;
}

/** The caller's W3C trace context from `_meta.traceparent`, if well formed (attribution only). */
function callerContext(meta: unknown): Context {
  const tp = meta !== null && typeof meta === "object" ? (meta as Record<string, unknown>).traceparent : undefined;
  const m = typeof tp === "string" ? TRACEPARENT_RE.exec(tp) : null;
  if (!m?.[1] || !m[2] || !m[3] || /^0+$/.test(m[1]) || /^0+$/.test(m[2])) return context.active();
  return trace.setSpanContext(context.active(), {
    traceId: m[1],
    spanId: m[2],
    traceFlags: Number.parseInt(m[3], 16) & 1,
    isRemote: true,
  });
}

function metaValue(meta: unknown, key: string): unknown {
  return meta !== null && typeof meta === "object" && Object.hasOwn(meta, key)
    ? (meta as Record<string, unknown>)[key]
    : undefined;
}

function decisionPayload(d: Decision): Record<string, unknown> {
  return {
    action: d.action,
    rule_id: d.ruleId,
    policy_version: d.policyVersion,
    ...(d.wait !== undefined ? { wait: d.wait } : {}),
    ...(d.shadow ? { shadow: { action: d.shadow.action, rule_id: d.shadow.ruleId } } : {}),
    ...(d.observed ? { observed: { action: d.observed.action, rule_id: d.observed.ruleId } } : {}),
  };
}

/** The result without the upstream's `_meta` server info, which is never forwarded (spike S1). */
export function withoutServerInfo(r: CallToolResult): CallToolResult {
  if (!r._meta || !Object.hasOwn(r._meta, SERVER_INFO_META)) return r;
  const { [SERVER_INFO_META]: _drop, ...rest } = r._meta;
  if (Object.keys(rest).length > 0) return { ...r, _meta: rest };
  const { _meta: _empty, ...withoutMeta } = r;
  return withoutMeta;
}

/** Runs one call through policy, the upstream (for `auto`) and the audit chain. */
export async function handleToolCall(deps: CallDeps, req: CallRequest): Promise<CallToolResult> {
  const { principal } = req;
  const parent = callerContext(req.meta);
  const span = deps.tracer.startSpan(
    `tools/call ${req.name.slice(0, MAX_AUDIT_NAME)}`,
    {
      kind: SpanKind.SERVER,
      attributes: { [SEMCONV.MCP_METHOD]: "tools/call", [SEMCONV.GEN_AI_TOOL]: req.name.slice(0, MAX_AUDIT_NAME) },
    },
    parent,
  );
  let dispatched = false;
  // Every outcome goes on the span and into the calls counter, once (M14 D6).
  let outcomeLabel = "unavailable";
  const mark = (o: string) => {
    outcomeLabel = o;
    span.setAttribute(SEMCONV.GATE_OUTCOME, o);
  };
  span.setAttribute(SEMCONV.GATE_TENANT, principal.tenantId);
  // M14 D5: arguments on the span only when the operator turned capture on for this tenant.
  const capture = captureMode(deps.config, principal.tenantId);
  safely(() => {
    const a = captured(capture.mode, req.arguments, capture.paths);
    if (a !== undefined) span.setAttribute(SEMCONV.GEN_AI_ARGS, a);
  });
  try {
    const { runId, source } = resolveRunId({ principal, meta: req.meta, header: req.runIdHeader });
    const argsHash = sha256Hex(canonicalJson(req.arguments));
    const actor = {
      tenantId: principal.tenantId,
      actorType: "agent" as const,
      actorId: principal.agentId,
      agentId: principal.agentId,
      userId: principal.userId,
      runId,
    };
    const parsed = parseGatedToolName(req.name);
    // An unknown name is agent-supplied text: kept bounded in the audit chain.
    const auditName = parsed ? req.name : req.name.slice(0, MAX_AUDIT_NAME);
    const base = {
      tool: auditName,
      upstream_id: parsed?.upstreamId ?? null,
      run_id_source: source,
      args_hash: argsHash,
    };

    // Decide, and audit a refusal, in one READ COMMITTED tenant transaction. If that fails nothing has run,
    // and the agent gets a fixed message, never the database's (D13).
    const decided = await withTenantTx(deps.db, principal.tenantId, async (c) => {
      const tools = await listCatalog(c, principal.tenantId, deps.config);
      const tool: CatalogTool | null = tools.find((t) => t.gatedName === req.name) ?? null;
      // Arguments are checked against the tool's schema before policy, so an argument predicate that cannot
      // be evaluated on a malformed value never hides the correctable error (M7 D2, changed in review).
      const invalid = tool ? validateArgs(tool.definition.inputSchema, req.arguments) : { ok: true as const };
      const { tainted } = await runTaint(c, principal, runId, deps.config.policy.taint_window_seconds);
      const decision = deps.policy.evaluate({
        principal,
        tool: policyToolInput(tool),
        args: req.arguments,
        run: { tainted },
      });
      const denied = async (reason?: string) =>
        appendAudit(c, {
          ...actor,
          event: "call.denied",
          payload: { ...base, decision: decisionPayload(decision), tainted, ...(reason ? { reason } : {}) },
        } as Parameters<typeof appendAudit>[1]);

      // draft and confirm: a durable draft, committed with its audit event before the reply (M7 D1).
      if (tool && !invalid.ok) {
        await denied(invalid.code);
        return {
          tool,
          decision,
          tainted,
          outcome: { kind: "invalid" as const, code: invalid.code, message: invalid.message },
        };
      }
      if (tool && (decision.action === "draft" || decision.action === "confirm")) {
        const now = new Date();
        let created: Awaited<ReturnType<typeof createDraft>>;
        try {
          created = await createDraft(c, deps.keyring, {
            id: newDraftId(),
            tenantId: principal.tenantId,
            agentId: principal.agentId,
            runId,
            userId: principal.userId,
            upstreamId: tool.upstreamId,
            tool: tool.toolName,
            sideEffectClass: tool.sideEffectClass,
            toolFingerprint: tool.fingerprint,
            policyVersion: decision.policyVersion,
            ruleId: decision.ruleId,
            tier: req.tasks ? "tasks" : "text",
            decideBy: new Date(now.getTime() + deps.config.drafts.decide_by_seconds * 1000),
            executeWithinSeconds: deps.config.drafts.execute_within_seconds,
            dedupeKey: dedupeKey({
              principal,
              upstreamId: tool.upstreamId,
              tool: tool.toolName,
              argsHash,
              toolCallId: metaValue(req.meta, TOOL_CALL_ID_META_KEY),
              now,
            }),
            args: req.arguments as Json,
            // M14 D1: later decide, execute and reconcile spans link to this call's span.
            traceContext: traceparentOf(span) ?? null,
          });
        } catch (e) {
          // Same tool-call id, different call: createDraft wrote nothing, so the transaction is still usable.
          if (!(e instanceof GateError && e.code === "conflict")) throw e;
          await denied("dedupe_conflict");
          return { tool, decision, tainted, outcome: { kind: "dedupe_conflict" as const } };
        }
        const d = created.draft;
        await appendAudit(c, {
          ...actor,
          draftId: d.id,
          event: created.created ? "draft.created" : "draft.replayed",
          payload: {
            ...base,
            draft_id: d.id,
            decision: {
              ...decisionPayload(decision),
              // Every approval that may apply; M8 must require all of them (M5 IR32, M7 carried note).
              ...(decision.approval ? { approval: decision.approval as Json } : {}),
              ...(decision.approvals ? { approvals: decision.approvals as Json } : {}),
            },
            tainted,
            tool_fingerprint: tool.fingerprint,
          },
        } as Parameters<typeof appendAudit>[1]);
        return { tool, decision, tainted, outcome: { kind: "drafted" as const, draft: d, replay: !created.created } };
      }
      if (decision.action !== "auto" || !tool) {
        await denied();
        return { tool, decision, tainted, outcome: { kind: "refused" as const } };
      }
      return { tool, decision, tainted, outcome: { kind: "auto" as const } };
    });

    const { tool, decision, tainted, outcome } = decided;
    span.setAttribute(SEMCONV.GATE_RULE, decision.ruleId);
    span.setAttribute(SEMCONV.GATE_POLICY_VERSION, decision.policyVersion);
    if (tool) span.setAttribute(SEMCONV.GATE_TOOL_FINGERPRINT, tool.fingerprint);
    if (outcome.kind === "drafted") span.setAttribute(SEMCONV.GATE_DRAFT_ID, outcome.draft.id);
    if (outcome.kind === "drafted") {
      mark(outcome.replay ? "draft_replayed" : "drafted");
      const d = outcome.draft;
      const url = draftUrl(deps.config.server.public_url, d.id);
      // M13 D2: a Tasks client gets the draft as a task; every other client gets the text tier. A replay of a
      // decided draft shows its comment or result, as tasks/get does (review M13).
      if (req.tasks) {
        const extra = outcome.replay
          ? await withTenantTx(deps.db, principal.tenantId, (c) => taskExtras(c, deps.keyring, principal.tenantId, d))
          : {};
        return { resultType: "task", ...taskView(d, { url, now: new Date(), ...extra }) } as unknown as CallToolResult;
      }
      return draftCreatedResult({
        id: d.id,
        tool: req.name,
        decideBy: d.decideBy ?? new Date(),
        url,
        replay: outcome.replay,
        status: d.status,
      });
    }
    if (outcome.kind === "invalid") {
      mark("invalid_arguments");
      return outcome.code === "invalid_arguments"
        ? correctableResult(
            outcome.code,
            `This call was NOT run: the arguments do not match the tool's input schema (${outcome.message}). Fix them and call again.`,
            {},
            true,
          )
        : correctableResult(
            outcome.code,
            "This call was NOT run: the tool's input schema cannot be used to check arguments, so it cannot be drafted. Do not retry it; tell the user.",
          );
    }
    if (outcome.kind === "dedupe_conflict") {
      mark("dedupe_conflict");
      return correctableResult(
        "dedupe_conflict",
        "This call was NOT run: its tool-call id was already used for a different call. Use a new tool-call id.",
      );
    }
    if (outcome.kind === "refused" || !tool) {
      mark("denied");
      return refusalResult({
        ruleId: decision.ruleId,
        ...(decision.reason ? { reason: decision.reason } : {}),
        kind: decision.action === "deny" ? "deny" : "needs_approval",
      });
    }

    // auto: call the upstream with no transaction open, under a CLIENT span.
    const serverCtx = trace.setSpan(parent, span);
    const client = deps.tracer.startSpan(
      `tools/call ${tool.toolName}`,
      {
        kind: SpanKind.CLIENT,
        attributes: {
          [SEMCONV.MCP_METHOD]: "tools/call",
          [SEMCONV.GEN_AI_TOOL]: tool.toolName,
          [SEMCONV.GEN_AI_OPERATION]: "execute_tool",
          [SEMCONV.GATE_UPSTREAM]: tool.upstreamId,
        },
      },
      serverCtx,
    );
    const sc = client.spanContext();
    const traceparent = trace.isSpanContextValid(sc)
      ? `00-${sc.traceId}-${sc.spanId}-${(sc.traceFlags & 1).toString(16).padStart(2, "0")}`
      : undefined;
    let result: CallToolResult | undefined;
    // M20: refused before it was sent, or by the upstream at its door, so the agent can be told it did not run.
    let refused: "not_connected" | "unauthorized" | "unavailable" | undefined;
    const oauth = deps.config.upstreams.some(
      (u) => u.tenant === principal.tenantId && u.id === tool.upstreamId && u.auth.mode === "oauth",
    );
    dispatched = true;
    try {
      result = await deps.pool.callTool(principal.tenantId, tool.upstreamId, {
        tool: tool.definition,
        arguments: req.arguments,
        readOnly: tool.sideEffectClass === "read-only",
        ...(traceparent ? { traceparent } : {}),
      });
      if (result.isError) client.setAttribute(SEMCONV.ERROR_TYPE, "tool_error");
      const r = result;
      safely(() => {
        const res = capturedResult(capture.mode, r, capture.paths);
        if (res !== undefined) client.setAttribute(SEMCONV.GEN_AI_RESULT, res);
      });
    } catch (e) {
      if (e instanceof GateError && (e.code === "connection_required" || e.code === "connection_changed"))
        refused = "not_connected";
      if (e instanceof GateError && e.code === "upstream_unauthorized") refused = "unauthorized";
      // The pool raises this only for a call that never left.
      if (oauth && e instanceof GateError && e.code === "upstream_unavailable") refused = "unavailable";
      client.setAttribute(SEMCONV.ERROR_TYPE, e instanceof Error ? e.name : "error");
      client.setStatus({ code: SpanStatusCode.ERROR });
    } finally {
      client.end();
    }

    const passOutcome = result ? "passed" : (refused ?? "upstream_error");
    try {
      await withTenantTx(deps.db, principal.tenantId, async (c) => {
        await appendAudit(c, {
          ...actor,
          event: "call.passed",
          payload: {
            ...base,
            decision: decisionPayload(decision),
            tainted,
            outcome: passOutcome,
            ...(result ? { is_error: result.isError === true } : {}),
          },
        } as Parameters<typeof appendAudit>[1]);
        // The result reaches the agent only if a tainting read is recorded with it (SEC-9; M5 CR19-4, IR2).
        if (
          result &&
          taintsRun({ trust: tool.trust, annotations: tool.definition.annotations ?? {}, status: tool.status })
        ) {
          await markRunTainted(c, principal, runId);
        }
      });
    } catch {
      mark("audit_failed");
      span.setStatus({ code: SpanStatusCode.ERROR });
      return failureResult("audit_failed");
    }
    mark(passOutcome);
    return result ? withoutServerInfo(result) : failureResult(refused ?? "upstream_error");
  } catch {
    // Anything thrown here (run id, arguments, the decision transaction, a refusal's audit) is internal; the
    // agent gets a fixed message, never the error's own text (D13). Before dispatch nothing has run.
    mark(dispatched ? "audit_failed" : "unavailable");
    span.setStatus({ code: SpanStatusCode.ERROR });
    return failureResult(dispatched ? "audit_failed" : "unavailable");
  } finally {
    span.end();
    // A metrics failure never replaces a result the upstream already produced (review M14).
    safely(() => deps.metrics?.call(outcomeLabel));
  }
}
