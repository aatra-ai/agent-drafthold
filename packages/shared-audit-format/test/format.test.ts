import { describe, expect, it } from "vitest";
import { type AuditRow, exportLines, GENESIS_HASH, hashAuditRow, verifyExport } from "../src/index.ts";

/** A three-event chain with fixed contents. */
function chain(tenantId = "acme"): AuditRow[] {
  const rows: AuditRow[] = [];
  for (const [i, event] of ["draft.created", "draft.approved", "exec.succeeded"].entries()) {
    const row: Omit<AuditRow, "hash"> = {
      tenantId,
      chainSeq: i + 1,
      at: `2026-12-23T10:00:0${i}.000Z`,
      agentId: "bot",
      runId: null,
      userId: "ann",
      actorType: i === 1 ? "approver" : "agent",
      actorId: i === 1 ? "ann" : "bot",
      event,
      draftId: "d_1",
      payload: { n: i, title: "é ünï" },
      prevHash: rows.at(-1)?.hash ?? GENESIS_HASH,
    };
    rows.push({ ...row, hash: hashAuditRow(row) });
  }
  return rows;
}

describe("M18 audit format", () => {
  it("M18-3: the format is frozen: these events always give this head hash", () => {
    // If this fails, exports already kept by users stop verifying. Add a new version instead.
    expect(chain().at(-1)?.hash).toBe("4033fa288ba84d4498a83e597e0fda317d0d3bce928e7f6a49e315c8cfa24cc5");
  });

  it("M18-3: an export verifies without a database; an empty chain does too", () => {
    const rows = chain();
    expect(verifyExport(exportLines("acme", rows))).toEqual({ ok: true, count: 3, headHash: rows[2]?.hash });
    expect(verifyExport(exportLines("acme", []))).toEqual({ ok: true, count: 0, headHash: GENESIS_HASH });
  });

  it("M18-3: a changed, removed, reordered or foreign event, or a wrong proof, is found and located", () => {
    const lines = exportLines("acme", chain());
    const at = (l: string[]) => {
      const r = verifyExport(l);
      return r.ok ? "ok" : r.brokenAt;
    };
    expect(at(lines.map((l, i) => (i === 1 ? l.replace('"n":1', '"n":9') : l)))).toBe(2);
    expect(at([lines[0], lines[2], lines[3]] as string[])).toBe(2);
    expect(at([lines[1], lines[0], lines[2], lines[3]] as string[])).toBe(1);
    expect(at(lines.slice(0, -1))).toBe(4);
    expect(at([...lines.slice(0, 2), lines[3] as string])).toBe(3);
    expect(at([...lines.slice(0, 3), exportLines("other", chain("other"))[3] as string])).toBe(4);
    expect(at(["not json", ...lines])).toBe(1);
    expect(at(["null", ...lines])).toBe(1);
  });
});
