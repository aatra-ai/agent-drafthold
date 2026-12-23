// Plain language for the approval UI (M9b D5): what a status means, how risky a tool is, what an audit event
// says, and times people can read. Every string here is a constant or built from escaped values by the pages;
// nothing in this file produces markup.

import { relativeTime, type Tone } from "@aatra/ui";

/** How the UI names and explains a draft status. */
export interface StatusInfo {
  readonly label: string;
  readonly tone: Tone;
  /** One or two sentences for the approver: what happened and what happens next. */
  readonly explain: string;
}

const STATUS: Readonly<Record<string, StatusInfo>> = {
  pending: {
    label: "Needs decision",
    tone: "warning",
    explain: "Nothing has run. The agent is waiting for a decision.",
  },
  changes_requested: {
    label: "Changes requested",
    tone: "info",
    explain: "Nothing has run. The agent was asked to revise it and can send a new revision.",
  },
  approval_lapsed: {
    label: "Approval lapsed",
    tone: "warning",
    explain: "It was approved but did not start in time, so nothing ran. Approve it again to run it.",
  },
  blocked_tool_changed: {
    label: "Tool changed",
    tone: "danger",
    explain:
      "The tool's definition changed after this draft was made, so nothing ran. Check the tool, then approve again to run it.",
  },
  approved: { label: "Approved", tone: "info", explain: "Approved. It will be sent to the tool in a moment." },
  executing: { label: "Running", tone: "info", explain: "Sent to the tool. Waiting for its reply." },
  succeeded: { label: "Succeeded", tone: "success", explain: "It ran, and the tool reported success." },
  failed: {
    label: "Failed",
    tone: "danger",
    explain: "It did not complete: the tool returned an error, or the call could not be sent.",
  },
  unknown: {
    label: "Outcome unknown",
    tone: "danger",
    explain:
      "It may or may not have run. Check the tool, then record what happened. It is never retried automatically without a check.",
  },
  reconciled_succeeded: {
    label: "Ran (confirmed)",
    tone: "success",
    explain: "A check or a person confirmed that it ran.",
  },
  reconciled_failed: {
    label: "Did not run (confirmed)",
    tone: "neutral",
    explain: "A person recorded that it did not take effect.",
  },
  abandoned: {
    label: "Abandoned",
    tone: "neutral",
    explain: "A person stopped tracking it without confirming the outcome. It may have run.",
  },
  rejected: { label: "Rejected", tone: "neutral", explain: "Rejected. It will not run." },
  withdrawn: { label: "Withdrawn", tone: "neutral", explain: "The agent withdrew it. It will not run." },
  expired: { label: "Expired", tone: "neutral", explain: "No decision was made in time. It will not run." },
};

/** The label, tone and explanation of a draft status; an unknown status is shown by its name. */
export function statusInfo(status: string): StatusInfo {
  return STATUS[status] ?? { label: status, tone: "neutral", explain: "" };
}

/** Plain-language risk of a tool call (M9b D5). */
export interface Risk {
  readonly label: string;
  readonly detail: string;
  readonly tone: Tone;
  /** What the tool's own annotations claim; unverified, so each says "The tool says". */
  readonly hints: readonly string[];
}

const RISK: Readonly<Record<string, Omit<Risk, "hints">>> = {
  "read-only": { label: "Reads data", detail: "Only reads. It changes nothing.", tone: "neutral" },
  "write-idempotent": {
    label: "Changes data · safe to repeat",
    detail: "Changes data. Running it twice has the same effect as running it once.",
    tone: "warning",
  },
  "write-non-idempotent": {
    label: "Changes data · not safe to repeat",
    detail: "Changes data. Running it twice could make the change twice.",
    tone: "warning",
  },
  destructive: {
    label: "Deletes or overwrites",
    detail: "Can delete or overwrite data, which may not be recoverable.",
    tone: "danger",
  },
  "external-communication": {
    label: "Sends outside",
    detail: "Sends a message or data to people or systems outside your organisation.",
    tone: "danger",
  },
};

/** The risk of a side-effect class, with the tool's own annotation claims as hints. */
export function riskOf(sideEffectClass: string, annotations: Record<string, unknown>): Risk {
  const base = RISK[sideEffectClass] ?? {
    label: sideEffectClass,
    detail: "The operator has not classified this tool.",
    tone: "warning" as const,
  };
  const hints: string[] = [];
  if (annotations.destructiveHint === true) hints.push("The tool says it is destructive.");
  if (annotations.readOnlyHint === true) hints.push("The tool says it only reads.");
  if (annotations.idempotentHint === true) hints.push("The tool says it is safe to repeat.");
  if (annotations.openWorldHint === true) hints.push("The tool says it reaches outside systems.");
  if (annotations.openWorldHint === false) hints.push("The tool says it stays inside its own system.");
  return { ...base, hints };
}

/** A tool name split for display: `tracker__create_issue` is "Create issue" on "tracker". */
export function toolLabel(qualified: string): { readonly display: string; readonly upstream: string } {
  const i = qualified.indexOf("__");
  const upstream = i > 0 ? qualified.slice(0, i) : "";
  const name = i > 0 ? qualified.slice(i + 2) : qualified;
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-.]+/g, " ")
    .trim()
    .toLowerCase();
  const display = words ? words[0]?.toUpperCase() + words.slice(1) : qualified;
  return { display, upstream };
}

const SUMMARY_KEYS = ["title", "subject", "name", "summary", "message", "text", "query", "description", "body"];

/** One line that tells drafts apart in the inbox: the first short string argument, by preference. */
export function summaryOf(args: unknown, schema?: unknown): string | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const a = args as Record<string, unknown>;
  const props =
    schema && typeof schema === "object" && (schema as { properties?: unknown }).properties
      ? Object.keys((schema as { properties: Record<string, unknown> }).properties)
      : [];
  const order = [...SUMMARY_KEYS, ...props, ...Object.keys(a)];
  for (const k of order) {
    const v = a[k];
    if (typeof v !== "string") continue;
    const line = v.trim().split("\n")[0]?.trim() ?? "";
    if (!line) continue;
    // Count characters, not UTF-16 units, so an emoji is never split (review M9b).
    const chars = Array.from(line);
    return chars.length > 120 ? `${chars.slice(0, 119).join("").trimEnd()}…` : line;
  }
  return null;
}

/** An audit event as the UI shows it. */
export interface EventLike {
  readonly event: string;
  readonly actorType: string;
  readonly actorId: string;
  readonly payload: unknown;
}

function actor(e: EventLike, me: string | null): string {
  if (e.actorType === "approver") return e.actorId === me ? "You" : e.actorId;
  if (e.actorType === "agent") return `Agent ${e.actorId}`;
  return "The gate";
}

const num = (p: Record<string, unknown>, k: string) => (typeof p[k] === "number" ? (p[k] as number) : null);
const str = (p: Record<string, unknown>, k: string) => (typeof p[k] === "string" ? (p[k] as string) : null);

const RESOLVED: Readonly<Record<string, string>> = {
  reconciled_succeeded: "it ran",
  reconciled_failed: "it did not take effect",
  executing: "retry it",
  abandoned: "abandon it",
};

/** One sentence for an audit event (M9b D5); `me` is the viewing approver. Unknown events show their name. */
export function eventSentence(e: EventLike, me: string | null): string {
  const a = actor(e, me);
  const p = (e.payload && typeof e.payload === "object" ? e.payload : {}) as Record<string, unknown>;
  const rev = num(p, "revision");
  const attempt = num(p, "attempt");
  const decision = (p.decision && typeof p.decision === "object" ? p.decision : {}) as Record<string, unknown>;
  const rule = str(decision, "rule_id") ?? str(p, "rule_id");
  switch (e.event) {
    case "call.passed":
      return `${a} made a call that the policy let through`;
    case "call.denied":
      return `${a} made a call that the policy denied`;
    case "draft.created":
      return `${a} proposed this call${rule ? ` (held by rule ${rule})` : ""}`;
    case "draft.replayed":
      return `${a} sent the same call again; the existing draft was returned`;
    case "draft.edited":
      return `${a} edited the arguments${rev ? ` (revision ${rev})` : ""}`;
    case "draft.revised":
      return `${a} sent a revision${rev ? ` (revision ${rev})` : ""}`;
    case "draft.changes_requested":
      return `${a} requested changes`;
    case "draft.approved":
      return `${a} approved${rev ? ` revision ${rev}` : ""}${p.edited === true ? " after editing it" : ""}`;
    case "draft.rejected":
      return `${a} rejected it`;
    case "draft.expired":
      return "It expired without a decision";
    case "draft.withdrawn":
      return `${a} withdrew it`;
    case "draft.lapsed":
      return str(p, "reason") === "connection_changed"
        ? "The approval was undone, because the tool's server was connected again or disconnected"
        : "The approval lapsed before it started";
    case "draft.blocked_tool_changed":
      return "It was held because the tool changed after approval";
    case "exec.started":
      return `${a} sent it to the tool${attempt ? ` (attempt ${attempt})` : ""}`;
    case "exec.succeeded":
      return "The tool reported success";
    case "exec.failed":
      return "It failed: the tool returned an error or the call could not be sent";
    case "exec.unknown":
      return "The outcome is unknown: it may have run";
    case "reconcile.probe": {
      const o = str(p, "outcome");
      const said = o === "found" ? "it ran" : o === "not_found" ? "it did not run" : "the answer was inconclusive";
      return `${a} asked the tool what happened: ${said}`;
    }
    case "reconcile.resolved": {
      const to = str(p, "to");
      return `${a} recorded the outcome${to && RESOLVED[to] ? `: ${RESOLVED[to]}` : ""}`;
    }
    case "reconcile.abandoned":
      return `${a} abandoned it without confirming the outcome`;
    case "tool.changed":
      return `${str(p, "upstream_id") ?? "A tool server"} changed its tool ${str(p, "tool") ?? ""} (${(str(p, "change") ?? "changed").replaceAll("_", " ")})`;
    case "tool.confirmed":
      return `${a} accepted the changed tool ${str(p, "tool") ?? ""} of ${str(p, "upstream_id") ?? "a tool server"}`;
    case "connection.started":
      return `${a} started a sign-in to ${str(p, "upstream_id") ?? "an upstream"}`;
    case "connection.connected":
      return `${a} connected ${str(p, "upstream_id") ?? "an upstream"}`;
    case "connection.refreshed":
      return `The sign-in to ${str(p, "upstream_id") ?? "an upstream"} was renewed`;
    case "connection.reconnect_required":
      return `The sign-in to ${str(p, "upstream_id") ?? "an upstream"} ended; it must be connected again`;
    case "connection.disconnected":
      return `${a} disconnected ${str(p, "upstream_id") ?? "an upstream"}`;
    default:
      return e.event;
  }
}

/** How urgent a decision is: overdue, or under a quarter of the window left. */
export function dueInfo(createdAt: string, decideBy: string | null, now: Date): { text: string; tone: Tone } | null {
  if (!decideBy) return null;
  const end = new Date(decideBy).getTime();
  const start = new Date(createdAt).getTime();
  const left = end - now.getTime();
  if (left <= 0) return { text: `Overdue · was due ${relativeTime(decideBy, now)}`, tone: "danger" };
  const tone: Tone = left < (end - start) / 4 ? "warning" : "neutral";
  return { text: `Due ${relativeTime(decideBy, now)}`, tone };
}
