import { timingSafeEqual } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { matchTokenHash } from "../../src/auth/tokens.ts";
import { generateAgentToken, hashAgentToken } from "../../src/index.ts";

describe("static agent tokens", () => {
  it("M3-1: hashAgentToken is lower-case hex SHA-256 (FIPS 180-2 vector)", () => {
    expect(hashAgentToken("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("M3-1: generateAgentToken gives dh_ plus 43 base64url characters, different each time", () => {
    const a = generateAgentToken();
    const b = generateAgentToken();
    expect(a).toMatch(/^dh_[A-Za-z0-9_-]{43}$/);
    expect(b).toMatch(/^dh_[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
  });

  const h = (n: number) => new Uint8Array(32).fill(n);
  const hashes = [h(1), h(2), h(3)];

  it.each([
    ["the first", h(1), 0],
    ["the last", h(3), 2],
    ["no", h(9), -1],
  ])("M3-4: when %s hash matches, every configured hash is compared in constant time", (_label, candidate, want) => {
    const equal = vi.fn((a: Uint8Array, b: Uint8Array) => timingSafeEqual(a, b));
    expect(matchTokenHash(candidate, hashes, equal)).toBe(want);
    expect(equal).toHaveBeenCalledTimes(3);
  });

  it("M3-4: matchTokenHash finds the right index with its default comparator (constant time is checked in constant-time.test.ts)", () => {
    expect(matchTokenHash(h(2), hashes)).toBe(1);
    expect(matchTokenHash(h(7), hashes)).toBe(-1);
  });
});
