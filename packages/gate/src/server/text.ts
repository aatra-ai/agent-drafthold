// Model-facing results for refusals and the meta-tools before M7 (D5, D8, D9). Wording rule: say the call
// was not run, never use "guaranteed", "secure" or "prevents", and set `retry_allowed: false`.
import type { CallToolResult, Tool } from "@modelcontextprotocol/server";

const NEEDS_APPROVAL = "it needs human approval, which this gate does not offer yet";
const DEFAULT_DENY = "the gate's policy does not allow it";
const BANNED = /\b(guaranteed|secure|prevents)\b/i;

/** Whether an operator's deny reason passes the wording rule (gate invariant 14); if not, agents get a fixed one. */
export function reasonIsShown(reason: string): boolean {
  return !BANNED.test(reason);
}

/** The refusal result for `deny`, and for `draft` and `confirm` before M7 (D8, D9). */
export function refusalResult(r: {
  readonly ruleId: string;
  readonly reason?: string;
  readonly kind: "deny" | "needs_approval";
}): CallToolResult {
  // An operator's reason is shown only if it passes the wording rule (gate invariant 14).
  const own = r.reason?.trim();
  const reason = r.kind === "needs_approval" ? NEEDS_APPROVAL : own && reasonIsShown(own) ? own : DEFAULT_DENY;
  const text = `This call was NOT run: ${reason}. Policy rule: ${r.ruleId}. Do not retry it unchanged; change the arguments or stop.`;
  return {
    content: [{ type: "text", text }],
    structuredContent: { message: text, denied: true, rule_id: r.ruleId, reason, retry_allowed: false },
    isError: true,
  };
}

/**
 * The fixed results when a call cannot be completed (D7, D13). None carries internals. `unavailable`: the
 * gate could not decide, so nothing ran. `upstream_error` and `audit_failed`: the upstream was called, so the
 * action may have happened; the agent must not retry it blindly.
 */
export function failureResult(
  kind: "unavailable" | "upstream_error" | "audit_failed" | "not_connected" | "unauthorized",
): CallToolResult {
  const text = {
    unavailable: "This call was NOT run: the gate could not decide on it right now. You may try again later.",
    upstream_error:
      "The upstream tool failed or did not answer. The action may have run; its result is unknown. Do not retry it; check its effect first.",
    not_connected:
      "This call was NOT run: the gate is not signed in to this tool's server. An approver must connect it on the gate's Connections page. Do not retry it until they have; tell the user.",
    unauthorized:
      "This call was NOT run: this tool's server refused the gate's sign-in. Do not retry it; tell the user that an approver should check the gate's Connections page.",
    audit_failed:
      "The gate could not record this call, so its result is withheld. The action may have run. Do not retry it; check its effect first.",
  }[kind];
  return {
    content: [{ type: "text", text }],
    structuredContent: { message: text, error: kind, retry_allowed: false },
    isError: true,
  };
}

const draftId = { draft_id: { type: "string", description: "The draft id the gate gave you." } };
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const writes = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/** The `gate_*` meta-tools (HLD 6.1), listed with their final schemas; none can approve, reject or edit. */
export const META_TOOLS: readonly Tool[] = [
  {
    name: "gate_draft_status",
    description:
      "Check a draft the approval gate created. Returns its status, its current arguments, reviewer comments, and the result once it ran.",
    inputSchema: { type: "object", properties: draftId, required: ["draft_id"] },
    annotations: readOnly,
  },
  {
    name: "gate_draft_wait",
    description: "Wait up to max_seconds (at most 50) for a draft's status to change, then return it.",
    inputSchema: {
      type: "object",
      properties: { ...draftId, max_seconds: { type: "integer", minimum: 1, maximum: 50 } },
      required: ["draft_id"],
    },
    annotations: readOnly,
  },
  {
    name: "gate_list_my_drafts",
    description: "List your recent drafts and their status.",
    inputSchema: {
      type: "object",
      properties: { status: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 100 } },
    },
    annotations: readOnly,
  },
  {
    name: "gate_withdraw_draft",
    description: "Withdraw one of your pending drafts so it is never run.",
    inputSchema: {
      type: "object",
      properties: { ...draftId, reason: { type: "string", maxLength: 500 } },
      required: ["draft_id"],
    },
    annotations: writes,
  },
  {
    name: "gate_revise_draft",
    description:
      "Answer a reviewer's requested changes with new arguments (a new revision). A person still has to approve it.",
    inputSchema: {
      type: "object",
      properties: { ...draftId, args: { type: "object" }, reply: { type: "string", maxLength: 4000 } },
      required: ["draft_id", "args"],
    },
    annotations: writes,
  },
];

/** Statuses in which a draft has certainly not run. */
const NOT_RUN: ReadonlySet<string> = new Set(["pending", "changes_requested", "withdrawn", "rejected", "expired"]);

/** The text-tier reply for a new or replayed draft (M7 D5; HLD 6.2, 6.3). */
export function draftCreatedResult(d: {
  readonly id: string;
  readonly tool: string;
  readonly decideBy: Date;
  readonly url: string;
  readonly replay: boolean;
  /** The draft's status; a replay may find it decided or withdrawn. Default `pending`. */
  readonly status?: string;
}): CallToolResult {
  const status = d.status ?? "pending";
  const check = `Check with gate_draft_status {"draft_id":"${d.id}"}. Do not retry this call.`;
  let text: string;
  if (!d.replay) {
    text = `Draft ${d.id} created. This action has NOT been executed. A human must approve it: ${d.url} . ${check}`;
  } else if (status === "pending" || status === "changes_requested") {
    text = `Draft ${d.id} already exists for this call. This action has NOT been executed. A human must approve it: ${d.url} . ${check}`;
  } else if (status === "withdrawn" || status === "rejected" || status === "expired") {
    text = `Draft ${d.id} already exists for this call and is ${status}: it has NOT been executed and will not run. Do not retry this call; make a new, different request if it is still needed.`;
  } else {
    // Decided or running (M8, M10): never say it did not run.
    text = `Draft ${d.id} already exists for this call (status ${status}). ${check}`;
  }
  return {
    content: [{ type: "text", text }],
    // The message comes first and carries the whole wording: some clients (Claude Code among them) show the
    // model only structuredContent (real-agent finding, M15). "draft" says whether this call made the draft;
    // nothing here reads as the tool's own result.
    structuredContent: {
      message: text,
      draft_id: d.id,
      status: status === "pending" ? "pending_approval" : status,
      ...(NOT_RUN.has(status) ? { executed: false } : {}),
      retry_allowed: false,
      approval_url: d.url,
      decide_by: d.decideBy.toISOString(),
      tool: d.tool,
      draft: d.replay ? "existing" : "new",
    },
  };
}

/** A correctable error for a gated call or a meta-tool: a fixed code plus a short message (M7 D2, D8, D9). */
export function correctableResult(
  error: string,
  message: string,
  extra: Record<string, unknown> = {},
  retryAllowed = false,
): CallToolResult {
  return {
    content: [{ type: "text", text: message }],
    structuredContent: { message, error, ...extra, retry_allowed: retryAllowed },
    isError: true,
  };
}

/** A meta-tool's successful answer: the structured value plus one line of text (M7 D7). */
export function metaResult(text: string, structured: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text }], structuredContent: { message: text, ...structured } };
}
