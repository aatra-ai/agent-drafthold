// Pure checks behind the CLI (M15): the restart rule, tool snapshots and their diff, and token output.
import { createHash } from "node:crypto";
import type { GateConfig } from "@drafthold/core";
import { reasonIsShown } from "../server/text.ts";
import type { DraftStatus } from "../state/machine.ts";

/**
 * What is valid in the config but will not do what it says (#12). Shown by `config check` and logged when a
 * role starts. Like config errors, a warning names the place and never repeats the value (M15 D2).
 */
export function configWarnings(config: GateConfig): string[] {
  return config.policies
    .filter((r) => r.action === "deny" && r.reason !== undefined && !reasonIsShown(r.reason))
    .map(
      (r) =>
        `policy rule ${r.id}: agents will not see its reason, because it contains "guaranteed", "secure" or "prevents". They get a standard reason instead. Reword it to have it shown.`,
    );
}

/**
 * Whether `drafthold restart` may re-run a draft (M15 D8, HLD 5.7). Only an approved draft that never
 * dispatched is enqueued (the same workflow the executor would start; never "from a step"). Anything that
 * may have reached the upstream is refused and sent to the reconcile queue (gate invariants 1, 2).
 */
export function restartDecision(
  status: DraftStatus,
  dispatched: boolean,
): { action: "enqueue" } | { action: "refuse"; reason: string } {
  if (
    dispatched ||
    ["executing", "succeeded", "failed", "unknown", "reconciled_succeeded", "reconciled_failed", "abandoned"].includes(
      status,
    )
  ) {
    return {
      action: "refuse",
      reason:
        "This draft may already have run, so it is never restarted. Use the reconcile queue in the UI to check the tool and record what happened.",
    };
  }
  if (status !== "approved") {
    return { action: "refuse", reason: `Only an approved draft can be restarted; this one is ${status}.` };
  }
  return { action: "enqueue" };
}

/** A tool snapshot (M15 D7): each upstream's tools by name, with their fingerprints. */
export interface Snapshot {
  readonly version: 1;
  readonly tenant: string;
  /** The upstreams it was limited to (`snapshot --upstream`); absent means every upstream of the tenant. */
  readonly scope?: readonly string[];
  readonly upstreams: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

/** What changed between two snapshots, per upstream. */
export interface SnapshotDiff {
  readonly added: ReadonlyArray<{ upstream: string; tool: string }>;
  readonly removed: ReadonlyArray<{ upstream: string; tool: string }>;
  readonly changed: ReadonlyArray<{ upstream: string; tool: string }>;
}

/** A snapshot with upstreams and tools sorted, so files diff cleanly in version control. */
export function sortedSnapshot(s: Snapshot): Snapshot {
  const upstreams: Record<string, Record<string, string>> = {};
  for (const u of Object.keys(s.upstreams).sort()) {
    const tools = s.upstreams[u] ?? {};
    upstreams[u] = Object.fromEntries(
      Object.keys(tools)
        .sort()
        .map((t) => [t, tools[t] as string]),
    );
  }
  return { version: 1, tenant: s.tenant, ...(s.scope ? { scope: [...s.scope].sort() } : {}), upstreams };
}

/** A live snapshot cut down to a recorded scope, so a one-upstream snapshot is compared like with like. */
export function scopedTo(live: Snapshot, scope: readonly string[] | undefined): Snapshot {
  if (!scope) return live;
  return {
    ...live,
    upstreams: Object.fromEntries(Object.entries(live.upstreams).filter(([u]) => scope.includes(u))),
  };
}

/** Compares a recorded snapshot (`before`) with a live one (`after`). Upstreams in only one count too. */
export function diffSnapshots(before: Snapshot, after: Snapshot): SnapshotDiff {
  const added: Array<{ upstream: string; tool: string }> = [];
  const removed: Array<{ upstream: string; tool: string }> = [];
  const changed: Array<{ upstream: string; tool: string }> = [];
  const ups = [...new Set([...Object.keys(before.upstreams), ...Object.keys(after.upstreams)])].sort();
  for (const upstream of ups) {
    const a = before.upstreams[upstream] ?? {};
    const b = after.upstreams[upstream] ?? {};
    for (const tool of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      if (!(tool in a)) added.push({ upstream, tool });
      else if (!(tool in b)) removed.push({ upstream, tool });
      else if (a[tool] !== b[tool]) changed.push({ upstream, tool });
    }
  }
  return { added, removed, changed };
}

/** Reads a snapshot file's JSON, or says why it is not one. */
export function parseSnapshot(text: string): Snapshot | { error: string } {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return { error: "The snapshot file is not JSON." };
  }
  const s = v as Partial<Snapshot>;
  if (s?.version !== 1 || typeof s.tenant !== "string" || !s.upstreams || typeof s.upstreams !== "object") {
    return { error: "The file is not a drafthold snapshot (version 1)." };
  }
  if (s.scope !== undefined && !(Array.isArray(s.scope) && s.scope.every((x) => typeof x === "string"))) {
    return { error: "The snapshot has a malformed scope." };
  }
  for (const tools of Object.values(s.upstreams)) {
    if (!tools || typeof tools !== "object" || Object.values(tools).some((f) => typeof f !== "string")) {
      return { error: "The snapshot has a malformed upstream entry." };
    }
  }
  return s as Snapshot;
}

/** The output of `drafthold token`: the token once, its hash and the line for the config. */
export function tokenOutput(kind: "agent" | "approver", token: string): string {
  const hash = createHash("sha256").update(token, "utf8").digest("hex");
  const section = kind === "agent" ? "agents" : "approvers";
  return [
    `${kind === "agent" ? "Agent" : "Approver"} token (shown once; store it now, the gate keeps only the hash):`,
    "",
    `  ${token}`,
    "",
    `SHA-256 for the config under ${section}:`,
    "",
    `  auth: { kind: bearer, token_hash: "${hash}" }`,
    "",
  ].join("\n");
}
