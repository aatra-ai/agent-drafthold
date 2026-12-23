// Span names and attribute keys used by the gate (HLD 5.10, M14 D4). One place, so dashboards have one source.

/**
 * OpenTelemetry attribute keys the gate sets. Ids only: argument and result values appear only under the two
 * `GEN_AI_ARGS` and `GEN_AI_RESULT` keys, and only when the operator turns capture on (M14 D5).
 */
export const SEMCONV = {
  MCP_METHOD: "mcp.method.name",
  MCP_PROTOCOL_VERSION: "mcp.protocol.version",
  JSONRPC_REQUEST_ID: "jsonrpc.request.id",
  GEN_AI_TOOL: "gen_ai.tool.name",
  GEN_AI_OPERATION: "gen_ai.operation.name",
  GEN_AI_ARGS: "gen_ai.tool.call.arguments",
  GEN_AI_RESULT: "gen_ai.tool.call.result",
  ERROR_TYPE: "error.type",
  /** The gate's outcome for the call: `passed`, `denied`, `drafted`, `upstream_error`, ... */
  GATE_OUTCOME: "ai.aatra.gate.outcome",
  GATE_RULE: "ai.aatra.gate.rule_id",
  GATE_UPSTREAM: "ai.aatra.gate.upstream_id",
  GATE_DRAFT_ID: "ai.aatra.gate.draft.id",
  GATE_DRAFT_STATUS: "ai.aatra.gate.draft.status",
  GATE_APPROVER: "ai.aatra.gate.approver.id",
  GATE_DECISION: "ai.aatra.gate.decision",
  GATE_TOOL_FINGERPRINT: "ai.aatra.gate.tool.fingerprint",
  GATE_POLICY_VERSION: "ai.aatra.gate.policy.version",
  GATE_ATTEMPT: "ai.aatra.gate.attempt",
  GATE_TENANT: "ai.aatra.gate.tenant.id",
} as const;

/** Span names for the gate's own work (M14 D2, D3). Calls keep the MCP name `tools/call <tool>`. */
export const SPANS = {
  DECIDE: "draft.decide",
  EXECUTE: "draft.execute",
  RECONCILE: "draft.reconcile",
} as const;

/** The tracer and meter name the gate asks for. */
export const TRACER_NAME = "agent-drafthold.gate";
