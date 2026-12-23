// The working `gate_*` meta-tools (M7 D6 to D9, D12; HLD 6.1). None can approve, reject or edit on a
// reviewer's behalf (gate invariant 9). Every one reads the draft through the principal's scope.
import type { GateConfig, Keyring } from "@drafthold/core";
import type { CompiledPolicy } from "@drafthold/policy";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { Pool } from "pg";
import type { Principal } from "../auth/index.ts";
import { listCatalog } from "../catalog/store.ts";
import { type DraftRow, getRevisionArgs } from "../db/repos.ts";
import { withTenantTx } from "../db/tx.ts";
import {
  getMyDraft,
  listMyDrafts,
  reviewerComments,
  reviseDraft,
  validateArgs,
  withdrawDraft,
} from "../drafts/index.ts";
import { latestResult } from "../executor/steps.ts";
import { policyToolInput } from "../policy/input.ts";
import { runTaint } from "../policy/store.ts";
import { correctableResult, META_TOOLS, metaResult } from "./text.ts";

/** What the meta-tools need. */
export interface MetaDeps {
  readonly db: Pool;
  readonly config: GateConfig;
  readonly keyring: Keyring;
  /** Decides a revision like a new call (gate invariant 8). */
  readonly policy: CompiledPolicy;
}

const NOT_FOUND = correctableResult("not_found", "No draft with that id is visible to you.");
const POLL_MS = 1000;

function view(d: DraftRow): Record<string, unknown> {
  return {
    // Never retry the original call: the draft is the call (wording rule, gate invariant 14).
    retry_allowed: false,
    draft_id: d.id,
    status: d.status,
    revision: d.currentRevision,
    tool: `${d.upstreamId}__${d.tool}`,
    decide_by: d.decideBy?.toISOString() ?? null,
    created_at: d.createdAt.toISOString(),
  };
}

/** One line that never lets a draft read as done unless it ran (wording rule; M10 D9). */
function statusLine(d: DraftRow, notSent = false): string {
  if (notSent) {
    return `Draft ${d.id} was approved but NOT executed: the gate could not send it (${d.status}). Do not retry the original call.`;
  }
  switch (d.status) {
    case "reconciled_succeeded":
      return `Draft ${d.id} was executed: its outcome was confirmed afterwards (${d.status}), so no upstream result is stored.`;
    case "succeeded":
      return `Draft ${d.id} was approved and executed (${d.status}). The result is in structuredContent.result.`;
    case "abandoned":
      return `Draft ${d.id} was abandoned: it may have run, and a person stopped tracking it. Do not retry it.`;
    case "reconciled_failed":
      return `Draft ${d.id} did not take effect (a person checked and recorded it as failed). Do not retry it unchanged.`;
    case "failed":
      return `Draft ${d.id} was approved and sent, and the upstream refused it (${d.status}). Do not retry it unchanged.`;
    case "executing":
    case "unknown":
      return `Draft ${d.id} is ${d.status}: it may have run. Do not retry it; a person will resolve it.`;
    default:
      return `Draft ${d.id} is ${d.status}. It has NOT been executed. Do not retry the original call.`;
  }
}

const num = (v: unknown, min: number, max: number, dflt: number): number =>
  typeof v === "number" && Number.isInteger(v) ? Math.min(max, Math.max(min, v)) : dflt;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Answers one `gate_*` call. `signal` ends a wait early when the caller cancels. */
export async function handleMetaTool(
  deps: MetaDeps,
  p: Principal,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<CallToolResult> {
  const tx = <T>(fn: Parameters<typeof withTenantTx<T>>[2]) => withTenantTx<T>(deps.db, p.tenantId, fn);
  // Each meta-tool's own declared schema is enforced (code review M7 nit), so a bad value is refused, not replaced.
  const declared = META_TOOLS.find((t) => t.name === name);
  if (declared) {
    const v = validateArgs(declared.inputSchema, args);
    if (!v.ok) return correctableResult("invalid_arguments", `The arguments were not accepted: ${v.message}`, {}, true);
  }
  switch (name) {
    case "gate_draft_status": {
      const out = await tx(async (c) => {
        const d = await getMyDraft(c, p, args.draft_id);
        if (!d) return null;
        const comments = await reviewerComments(c, p.tenantId, d.id, d.currentRevision);
        const ran = ["succeeded", "failed", "unknown", "reconciled_succeeded", "reconciled_failed"].includes(d.status);
        const outcome = ran ? await latestResult(c, deps.keyring, p.tenantId, d.id) : null;
        // The owner sees its current arguments (which an approver may have edited), so it can revise them from a
        // new session (M15 real-agent finding). Only the owning agent can read this draft (M7 D6).
        const current = await getRevisionArgs(c, deps.keyring, p.tenantId, d.id, d.currentRevision);
        return { d, comments, outcome, current };
      });
      if (!out) return NOT_FOUND;
      const notSent = (out.outcome?.error as { reason?: unknown } | null | undefined)?.reason === "not_sent";
      return metaResult(statusLine(out.d, notSent), {
        ...view(out.d),
        args: out.current,
        comments: out.comments.map((x) => ({
          revision: x.revision,
          author_type: x.authorType,
          body: x.body,
          created_at: x.createdAt.toISOString(),
        })),
        // The upstream's CallToolResult verbatim once it ran (HLD 6.1), or its error.
        ...(out.outcome?.result ? { result: out.outcome.result } : {}),
        ...(out.outcome?.error ? { error: out.outcome.error } : {}),
      });
    }
    case "gate_draft_wait": {
      const deadline = Date.now() + num(args.max_seconds, 1, 50, 30) * 1000;
      const first = await tx((c) => getMyDraft(c, p, args.draft_id));
      if (!first) return NOT_FOUND;
      let d = first;
      while (d.status === first.status && Date.now() < deadline && !signal?.aborted) {
        await sleep(Math.min(POLL_MS, deadline - Date.now()), signal);
        d = (await tx((c) => getMyDraft(c, p, first.id))) ?? d;
      }
      return metaResult(statusLine(d), { ...view(d), changed: d.status !== first.status });
    }
    case "gate_list_my_drafts": {
      const rows = await tx((c) => listMyDrafts(c, p, { status: args.status, limit: num(args.limit, 1, 100, 20) }));
      return metaResult(`${rows.length} draft(s). None has been executed unless its status says so.`, {
        drafts: rows.map(view),
      });
    }
    case "gate_withdraw_draft": {
      const r = await tx((c) => withdrawDraft(c, p, args.draft_id, args.reason));
      if (r.ok) return metaResult(`Draft ${r.draft.id} was withdrawn. It will not be executed.`, view(r.draft));
      if (r.error === "not_found") return NOT_FOUND;
      return correctableResult("not_withdrawable", `The draft is ${r.status} and can no longer be withdrawn.`, {
        status: r.status,
      });
    }
    case "gate_revise_draft": {
      const r = await tx(async (c) => {
        const d = await getMyDraft(c, p, args.draft_id);
        const tools = d ? await listCatalog(c, p.tenantId, deps.config) : [];
        const tool = d ? (tools.find((t) => t.upstreamId === d.upstreamId && t.toolName === d.tool) ?? null) : null;
        return reviseDraft(c, deps.keyring, p, {
          id: args.draft_id,
          args: args.args,
          reply: args.reply,
          tool,
          decide: async (draft, newArgs) => {
            const { tainted } = await runTaint(c, p, draft.runId ?? "", deps.config.policy.taint_window_seconds);
            return deps.policy.evaluate({
              principal: p,
              tool: policyToolInput(tool),
              args: newArgs,
              run: { tainted },
            });
          },
        });
      });
      if (r.ok) {
        return metaResult(
          `Draft ${r.draft.id} is now at revision ${r.draft.currentRevision} and waits for approval again. It has NOT been executed.`,
          view(r.draft),
        );
      }
      switch (r.error) {
        case "not_found":
          return NOT_FOUND;
        case "not_revisable":
          return correctableResult(
            "not_revisable",
            `The draft is ${r.status}; only a draft with requested changes can be revised.`,
            {
              status: r.status,
            },
          );
        case "not_allowed":
          return correctableResult(
            "not_allowed",
            `The revision was NOT accepted: ${r.reason ?? "the gate's policy does not allow it"}. Policy rule: ${r.ruleId}.`,
            { rule_id: r.ruleId },
          );
        case "tool_changed":
          return correctableResult(
            "tool_changed",
            "The draft's tool changed since the draft was made, so it cannot be revised. Make a new call instead.",
          );
        case "tool_unavailable":
          return correctableResult(
            "tool_unavailable",
            "The draft's tool is not available now, so it cannot be revised.",
          );
        default:
          return correctableResult(r.error, `The new arguments were not accepted: ${r.message}`, {}, true);
      }
    }
    default:
      return correctableResult("not_found", `Unknown gate tool ${name.slice(0, 64)}.`);
  }
}
