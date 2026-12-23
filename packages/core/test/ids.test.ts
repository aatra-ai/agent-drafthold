import { describe, expect, it } from "vitest";
import { type DraftId, GateError, idempotencyKey, isDraftId, newDraftId } from "../src/index.ts";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

describe("newDraftId", () => {
  it("M0-8: 10,000 ids all have the right shape and are distinct", () => {
    const ids = Array.from({ length: 10_000 }, () => newDraftId());
    for (const id of ids) expect(id).toMatch(/^d_[0-9A-Za-z]{22}$/);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("M0-9: characters are uniformly distributed (no modulo bias)", () => {
    const counts = new Map<string, number>();
    const n = 200_000;
    for (let i = 0; i < n; i++) {
      for (const ch of newDraftId().slice(2)) counts.set(ch, (counts.get(ch) ?? 0) + 1);
    }
    const expected = (n * 22) / 62;
    for (const ch of BASE62) {
      const c = counts.get(ch) ?? 0;
      expect(Math.abs(c - expected) / expected, `char ${ch}`).toBeLessThan(0.05);
    }
    // 4.4 million characters: allow for a loaded machine (the integration run shares the CPU).
  }, 30_000);
});

describe("isDraftId", () => {
  it.each([
    ["d_abc"],
    ["x_AAAAAAAAAAAAAAAAAAAAAA"],
    ["d_AAAAAAAAAAAAAAAAAAAAAAA"],
    ["d_AAAAAAAAAAAAAAAAAAAAA-"],
    [42],
    [null],
    [undefined],
  ])("M0-10: rejects %s", (v) => {
    expect(isDraftId(v)).toBe(false);
  });

  it("M0-10: accepts a generated id and a hand-written valid one", () => {
    expect(isDraftId(newDraftId())).toBe(true);
    expect(isDraftId("d_AAAAAAAAAAAAAAAAAAAAAA")).toBe(true);
  });
});

describe("idempotencyKey", () => {
  const draft = "d_AAAAAAAAAAAAAAAAAAAAAA" as DraftId;

  it("M0-11: stable per (draft, revision) and equal to sha256 of 'draft:revision'", () => {
    // Expected values computed independently: printf 'd_AAAAAAAAAAAAAAAAAAAAAA:1' | shasum -a 256
    expect(idempotencyKey(draft, 1)).toBe("d86e5f581b440fe6fe20b72e6f634b4c985c49045d8a1ac9a80ab1a0f09fc7d1");
    expect(idempotencyKey(draft, 1)).toBe(idempotencyKey(draft, 1));
    expect(idempotencyKey(draft, 2)).toBe("97bc32bc5ac5733adcf445aa5435ca7a2293f1473e4dfc010ab48a2b66bbadb5");
  });

  it.each([[0], [-1], [1.5], [Number.NaN], [Number.POSITIVE_INFINITY]])("M0-12: rejects revision %s", (rev) => {
    let err: unknown;
    try {
      idempotencyKey(draft, rev);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GateError);
    expect((err as GateError).code).toBe("invalid_argument");
  });

  it("M0-12: rejects a malformed draft id", () => {
    expect(() => idempotencyKey("not-a-draft" as DraftId, 1)).toThrow(GateError);
  });
});
