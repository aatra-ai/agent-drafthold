import { describe, expect, it, vi } from "vitest";
import { hashAuditRow as hashRow } from "../../src/audit/chain.ts";
import { type AuditRow, appendAudit, GENESIS_HASH, hashAuditRow, verifyExport } from "../../src/index.ts";

const ROW: Omit<AuditRow, "hash"> = {
  tenantId: "acme",
  chainSeq: 1,
  at: "2026-11-24T00:00:00.000Z",
  agentId: null,
  runId: null,
  userId: null,
  actorType: "system",
  actorId: "system",
  event: "tool.changed",
  draftId: null,
  payload: { b: [1, "x"], a: true },
  prevHash: GENESIS_HASH,
};

/** Builds a valid exported chain of `n` events by hand (independent of exportAudit). */
function chainLines(n: number): string[] {
  const lines: string[] = [];
  let prev = GENESIS_HASH;
  for (let i = 1; i <= n; i++) {
    const row = { ...ROW, chainSeq: i, prevHash: prev, payload: { i } };
    const hash = hashRow(row);
    lines.push(JSON.stringify({ ...row, hash }));
    prev = hash;
  }
  lines.push(JSON.stringify({ chainProof: { tenantId: "acme", count: n, headHash: prev } }));
  return lines;
}

describe("audit chain (pure)", () => {
  it("M2-4: hashAuditRow is sha256(prev_hash + canonical row), checked against an independent value", () => {
    expect(GENESIS_HASH).toBe("0".repeat(64));
    // Computed separately with Python's hashlib over the RFC 8785 form of ROW.
    expect(hashAuditRow(ROW)).toBe("e89229243927649d206eade51b720176a24563e1ec212709ed2af040f1ef79f1");
  });

  it("M2-5: a valid export verifies", () => {
    const lines = chainLines(4);
    const proof = JSON.parse(lines[4] as string).chainProof;
    expect(verifyExport(lines)).toEqual({ ok: true, count: 4, headHash: proof.headHash });
  });

  it("M2-5: an empty chain export verifies with the genesis head", () => {
    expect(
      verifyExport([JSON.stringify({ chainProof: { tenantId: "acme", count: 0, headHash: GENESIS_HASH } })]),
    ).toEqual({ ok: true, count: 0, headHash: GENESIS_HASH });
  });

  it.each([
    [
      "a changed byte in event 3's payload",
      (l: string[]) => l.splice(2, 1, (l[2] as string).replace('"i":3', '"i":9')),
      3,
    ],
    ["a removed event 2", (l: string[]) => l.splice(1, 1), 2],
    ["events 2 and 3 swapped", (l: string[]) => l.splice(1, 2, l[2] as string, l[1] as string), 2],
    [
      "a changed proof head",
      (l: string[]) => l.splice(4, 1, (l[4] as string).replace(/"headHash":"[0-9a-f]/, '"headHash":"z')),
      5,
    ],
    [
      "a proof with the wrong count",
      (l: string[]) => l.splice(4, 1, (l[4] as string).replace('"count":4', '"count":5')),
      5,
    ],
    ["a missing proof", (l: string[]) => l.splice(4, 1), 5],
    ["a line that is not JSON", (l: string[]) => l.splice(1, 1, "{not json"), 2],
  ])("M2-5: %s fails at the right event", (_label, mutate, at) => {
    const lines = chainLines(4);
    mutate(lines);
    const r = verifyExport(lines);
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.brokenAt).toBe(at);
  });

  it.each([
    ["an unknown event", { event: "draft.hacked" }],
    ["policy.changed without before/after", { event: "policy.changed", payload: { after: 1 } }],
    ["config.changed without before/after", { event: "config.changed", payload: { before: 1 } }],
    ["exec.succeeded without downstream_ref", { event: "exec.succeeded", payload: { result_hash: "x" } }],
    ["a bad tenant id", { tenantId: "Bad Tenant" }],
    ["an empty actor id", { actorId: "" }],
    ["a caller-supplied timestamp", { at: new Date(0) }],
  ])("M2-6: appendAudit refuses %s before SQL", async (_label, over) => {
    const query = vi.fn();
    const err = await appendAudit(
      { query } as never,
      {
        tenantId: "acme",
        event: "tool.changed",
        actorType: "system",
        actorId: "system",
        ...over,
      } as never,
    ).catch((e: unknown) => e);
    expect((err as { code: string }).code).toBe("invalid_argument");
    expect(query).not.toHaveBeenCalled();
  });
});
