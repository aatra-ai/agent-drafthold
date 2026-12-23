import { describe, expect, it } from "vitest";
import { canTransition, DRAFT_STATUSES, type DraftStatus, TERMINAL_STATUSES, TRANSITIONS } from "../../src/index.ts";

// Written out by hand from HLD section 9 plus brief decision D8, independently of the implementation.
const EXPECTED_EDGES: ReadonlyArray<[DraftStatus, DraftStatus]> = [
  ["pending", "changes_requested"],
  ["pending", "withdrawn"],
  ["pending", "rejected"],
  ["pending", "expired"],
  ["pending", "approved"],
  ["changes_requested", "pending"],
  ["changes_requested", "withdrawn"],
  ["changes_requested", "expired"],
  ["approved", "executing"],
  ["approved", "approval_lapsed"],
  ["approved", "blocked_tool_changed"],
  ["approval_lapsed", "approved"],
  ["approval_lapsed", "rejected"],
  ["blocked_tool_changed", "approved"],
  ["blocked_tool_changed", "rejected"],
  ["executing", "succeeded"],
  ["executing", "failed"],
  ["executing", "unknown"],
  ["unknown", "reconciled_succeeded"],
  ["unknown", "reconciled_failed"],
  ["unknown", "executing"],
  ["unknown", "abandoned"],
];
const key = (a: string, b: string) => `${a}->${b}`;
const EXPECTED = new Set(EXPECTED_EDGES.map(([a, b]) => key(a, b)));

describe("draft state machine", () => {
  it("M1-1: TRANSITIONS equals the HLD edge list, edge for edge", () => {
    const actual = new Set(Object.entries(TRANSITIONS).flatMap(([from, tos]) => tos.map((to) => key(from, to))));
    expect([...actual].sort()).toEqual([...EXPECTED].sort());
    expect(Object.keys(TRANSITIONS).sort()).toEqual([...DRAFT_STATUSES].sort());
  });

  it("M1-2: canTransition is true exactly for the listed edges (all 225 ordered pairs)", () => {
    let checked = 0;
    for (const from of DRAFT_STATUSES) {
      for (const to of DRAFT_STATUSES) {
        expect(canTransition(from, to), key(from, to)).toBe(EXPECTED.has(key(from, to)));
        checked++;
      }
    }
    expect(checked).toBe(225);
  });

  it("M1-3: every status is reachable from pending; terminal statuses have no way out", () => {
    const seen = new Set<DraftStatus>(["pending"]);
    const queue: DraftStatus[] = ["pending"];
    while (queue.length) {
      const s = queue.shift() as DraftStatus;
      for (const t of TRANSITIONS[s])
        if (!seen.has(t)) {
          seen.add(t);
          queue.push(t);
        }
    }
    expect([...seen].sort()).toEqual([...DRAFT_STATUSES].sort());
    expect([...TERMINAL_STATUSES].sort()).toEqual(
      [
        "withdrawn",
        "rejected",
        "expired",
        "succeeded",
        "failed",
        "reconciled_succeeded",
        "reconciled_failed",
        "abandoned",
      ].sort(),
    );
    for (const t of TERMINAL_STATUSES) expect(TRANSITIONS[t]).toEqual([]);
  });

  it("M1-2: an unknown status (e.g. from an old row) is never a valid edge", () => {
    expect(canTransition("archived" as DraftStatus, "pending")).toBe(false);
  });
});
