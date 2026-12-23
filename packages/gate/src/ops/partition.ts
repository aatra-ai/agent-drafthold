// The executor queue's partition key (M10 D1, M16 D7): one lane per upstream by default; with
// `write_concurrency` N, a draft always lands in the same one of N lanes, so its own execution, retry and
// reconcile never run at once, while different drafts to the same upstream can.
import { createHash } from "node:crypto";
import type { GateConfig } from "@drafthold/core";

/** The queue partition for a draft's writes. */
export function writePartition(config: GateConfig, tenantId: string, upstreamId: string, draftId: string): string {
  const n = config.upstreams.find((u) => u.tenant === tenantId && u.id === upstreamId)?.write_concurrency ?? 1;
  if (n <= 1) return `${tenantId}:${upstreamId}`;
  const lane = Number.parseInt(createHash("sha256").update(draftId).digest("hex").slice(0, 8), 16) % n;
  return `${tenantId}:${upstreamId}:${lane}`;
}

/** Slots every worker has, enough for eight upstreams at one write each. */
const BASE_SLOTS = 8;

/**
 * How many workflows one worker runs at once. Each lane past an upstream's first brings a slot of its own, so an
 * upstream that hangs on every lane still leaves the others what they had with one lane each (review M16).
 */
export function workerSlots(config: GateConfig): number {
  return config.upstreams.reduce((n, u) => n + u.write_concurrency - 1, BASE_SLOTS);
}
