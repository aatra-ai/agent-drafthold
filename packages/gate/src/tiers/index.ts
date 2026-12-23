// M13: response tiers (docs/modules/M13-tiers.md). Which reply a client gets for a held call, and the Tasks view
// of a draft. Text stays the default: Claude Code's headless runs do not declare Tasks (spike S1).

import type { Keyring } from "@drafthold/core";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { PoolClient } from "pg";
import type { DraftRow } from "../db/repos.ts";
import { reviewerComments } from "../drafts/index.ts";
import { latestResult } from "../executor/steps.ts";

/** The MCP Tasks extension id. */
export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
const CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const POLL_MS = 5000;
const RETENTION_MS = 7 * 24 * 3600_000;

/** The approval page of a draft, built in one place for every tier and message. */
export function draftUrl(publicUrl: string, draftId: string): string {
  return `${publicUrl.replace(/\/+$/, "")}/ui/d/${draftId}`;
}

/**
 * What a task needs besides the draft (review M13: one loader for `tools/call` and `tasks/get`): the latest
 * reviewer comment while changes are requested, and the stored upstream result once it ran or failed.
 */
export async function taskExtras(
  c: PoolClient,
  keyring: Keyring,
  tenantId: string,
  d: DraftRow,
): Promise<{ comment?: string; result?: unknown }> {
  const comment =
    d.status === "changes_requested"
      ? (await reviewerComments(c, tenantId, d.id, d.currentRevision)).at(-1)?.body
      : undefined;
  const ran = ["succeeded", "reconciled_succeeded", "failed"].includes(d.status)
    ? await latestResult(c, keyring, tenantId, d.id)
    : null;
  return { ...(comment ? { comment } : {}), ...(ran?.result ? { result: ran.result } : {}) };
}

/** A draft as an MCP task (M13 D2, D3). Never `input_required`, and never the JSON-RPC-only `failed`. */
export interface TaskView {
  readonly taskId: string;
  readonly status: "working" | "completed";
  readonly statusMessage: string;
  readonly createdAt: string;
  readonly lastUpdatedAt: string;
  readonly ttlMs: number;
  readonly pollIntervalMs: number;
  readonly result?: CallToolResult;
  /** The draft id, link and `retry_allowed: false` on every task (wording rule; review M13). */
  readonly _meta: {
    readonly "ai.aatra.gate/draft": {
      readonly draft_id: string;
      readonly approval_url: string;
      readonly retry_allowed: false;
    };
  };
}

/** True when this request's own client capabilities declare MCP Tasks (M13 D1; read per request). */
export function wantsTasks(envelope: unknown): boolean {
  if (envelope === null || typeof envelope !== "object") return false;
  const caps = (envelope as Record<string, unknown>)[CLIENT_CAPABILITIES];
  if (caps === null || typeof caps !== "object") return false;
  const ext = (caps as { extensions?: unknown }).extensions;
  return ext !== null && typeof ext === "object" && Object.hasOwn(ext, TASKS_EXTENSION);
}

const done = (text: string, isError: boolean): CallToolResult => ({
  content: [{ type: "text", text }],
  ...(isError ? { isError: true } : {}),
});

/** The Tasks view of a draft (M13 D3): what a Tasks client sees from `tools/call` and `tasks/get`. */
export function taskView(
  d: DraftRow,
  x: { readonly url: string; readonly comment?: string; readonly result?: unknown; readonly now: Date },
): TaskView {
  const base = {
    taskId: d.id,
    createdAt: d.createdAt.toISOString(),
    lastUpdatedAt: d.updatedAt.toISOString(),
    // How long the task is kept, counted from its creation (review M13): the decision window plus result retention.
    ttlMs: Math.max(0, (d.decideBy?.getTime() ?? d.createdAt.getTime()) - d.createdAt.getTime()) + RETENTION_MS,
    pollIntervalMs: POLL_MS,
    _meta: { "ai.aatra.gate/draft": { draft_id: d.id, approval_url: x.url, retry_allowed: false as const } },
  };
  const working = (statusMessage: string): TaskView => ({ ...base, status: "working", statusMessage });
  const completed = (statusMessage: string, result: CallToolResult): TaskView => ({
    ...base,
    status: "completed",
    statusMessage,
    result,
  });
  const id = d.id;
  const check = `Check with tasks/get or gate_draft_status {"draft_id":"${id}"}. Do not retry this call.`;
  switch (d.status) {
    case "pending":
      return working(`Awaiting human approval: ${x.url} . This action has NOT been executed yet. ${check}`);
    case "changes_requested":
      return working(
        `A reviewer asked for changes${x.comment ? `: "${x.comment}"` : ""}. It has NOT been executed. Revise it with gate_revise_draft {"draft_id":"${id}"} (review: ${x.url} ). ${check}`,
      );
    case "approved":
      return working(`Approved; it will be executed shortly. ${check}`);
    case "executing":
      return working(`Being executed now; it may have run. ${check}`);
    case "approval_lapsed":
    case "blocked_tool_changed":
      return working(`Waiting for re-approval (${d.status}): ${x.url} . It has NOT been executed. ${check}`);
    case "unknown":
      return working(`The outcome is unknown: it may have run. A person will reconcile it. ${check}`);
    case "succeeded":
    case "reconciled_succeeded": {
      const r = x.result as CallToolResult | undefined;
      const fallback =
        d.status === "reconciled_succeeded"
          ? `Draft ${id} was executed; its outcome was confirmed afterwards, so no upstream result is stored.`
          : `Draft ${id} was executed; no upstream result is stored.`;
      return completed(`Executed (${d.status}).`, r?.content ? r : done(fallback, false));
    }
    case "failed": {
      // Failed covers a refusal by the upstream and a call that could not be sent; say only what is true of both.
      const r = x.result as CallToolResult | undefined;
      return completed(
        "Did not complete.",
        r?.content
          ? r
          : done(
              `Draft ${id} was approved but did not complete: the upstream refused it or it could not be sent. Do not retry it unchanged.`,
              true,
            ),
      );
    }
    case "abandoned":
      return completed(
        "Abandoned.",
        done(`Draft ${id} was abandoned: it may have run, and a person stopped tracking it. Do not retry it.`, true),
      );
    case "reconciled_failed":
      return completed(
        "Did not take effect.",
        done(`Draft ${id} did not take effect (a person checked and recorded it as failed).`, true),
      );
    default:
      // rejected, expired, withdrawn
      return completed(
        `Not executed (${d.status}).`,
        done(`Draft ${id} was ${d.status}: it has NOT been executed and will not run.`, true),
      );
  }
}
