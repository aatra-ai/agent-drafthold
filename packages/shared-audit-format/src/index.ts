// @aatra/audit-format: an append-only log where each event carries the hash of the one before it, and an export
// that anyone can check without the database. The storage is the host's: Drafthold keeps it in Postgres.
import { canonicalJson, type Json, sha256Hex } from "@aatra/core";

/** `prev_hash` of the first event in every tenant's chain. */
export const GENESIS_HASH = "0".repeat(64);

/** One event in a tenant's chain. `Event` is the host's list of event names. `at` is ISO, to the millisecond. */
export interface AuditRow<Event extends string = string> {
  tenantId: string;
  chainSeq: number;
  at: string;
  agentId: string | null;
  runId: string | null;
  userId: string | null;
  actorType: "agent" | "approver" | "system";
  actorId: string;
  event: Event;
  draftId: string | null;
  payload: Json;
  prevHash: string;
  hash: string;
}

/** Result of `verifyChain` and `verifyExport`. */
export type VerifyResult =
  | { ok: true; count: number; headHash: string }
  | { ok: false; brokenAt: number; reason: string };

/** `sha256Hex(prevHash + canonicalJson(row))`: `row` is every field except `hash` (M2 D1). */
export function hashAuditRow(row: Omit<AuditRow, "hash">): string {
  return sha256Hex(row.prevHash + canonicalJson(row as unknown as Json));
}

/** Checks one event against its position; returns a reason or null. */
export function checkLink(row: AuditRow, expectedSeq: number, prevHash: string, tenantId: string): string | null {
  if (row.tenantId !== tenantId) return "event belongs to another tenant";
  if (row.chainSeq !== expectedSeq) return `expected event ${expectedSeq}, found ${row.chainSeq}`;
  if (row.prevHash !== prevHash) return "prev_hash does not match the previous event";
  const { hash, ...rest } = row;
  if (hashAuditRow(rest) !== hash) return "hash does not match the event contents";
  return null;
}

/** The chain as JSONL lines: one canonical event per line, then the proof line (count and head) to keep elsewhere. */
export function exportLines(tenantId: string, rows: readonly AuditRow[]): string[] {
  const lines = rows.map((row) => canonicalJson(row as unknown as Json));
  const headHash = rows.at(-1)?.hash ?? GENESIS_HASH;
  lines.push(canonicalJson({ chainProof: { tenantId, count: rows.length, headHash } }));
  return lines;
}

function parseProof(line: string | undefined): { tenantId?: string; count?: number; headHash?: string } | undefined {
  if (line === undefined) return undefined;
  try {
    const v = JSON.parse(line) as { chainProof?: { tenantId?: string; count?: number; headHash?: string } };
    return v !== null && typeof v === "object" && v.chainProof ? v.chainProof : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Verifies exported lines without a database: every event links and hashes correctly, in order from
 * 1, and the final proof line names the same count and head. `brokenAt` is the 1-based line number.
 */
export function verifyExport(lines: readonly string[]): VerifyResult {
  // The proof is the last line only if it is one; otherwise every line is an event and the proof is missing.
  const proof = parseProof(lines.at(-1));
  const events = proof ? lines.slice(0, -1) : lines;
  let prev = GENESIS_HASH;
  let tenantId: string | undefined;
  for (let i = 0; i < events.length; i++) {
    let row: AuditRow;
    try {
      row = JSON.parse(events[i] as string) as AuditRow;
    } catch {
      return { ok: false, brokenAt: i + 1, reason: "line is not JSON" };
    }
    if (row === null || typeof row !== "object" || "chainProof" in row) {
      return { ok: false, brokenAt: i + 1, reason: "line is not an event" };
    }
    tenantId ??= row.tenantId;
    const reason = checkLink(row, i + 1, prev, tenantId);
    if (reason) return { ok: false, brokenAt: i + 1, reason };
    prev = row.hash;
  }
  const at = events.length + 1;
  if (!proof) return { ok: false, brokenAt: at, reason: "missing chain proof" };
  if (proof.count !== events.length) return { ok: false, brokenAt: at, reason: "proof count does not match" };
  if (proof.headHash !== prev) return { ok: false, brokenAt: at, reason: "proof head does not match" };
  if (tenantId !== undefined && proof.tenantId !== tenantId)
    return { ok: false, brokenAt: at, reason: "proof tenant does not match" };
  return { ok: true, count: events.length, headHash: prev };
}
