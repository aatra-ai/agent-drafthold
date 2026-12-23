import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AatraError, canonicalJson, hashJson, sha256Hex } from "../src/index.ts";

describe("sha256Hex", () => {
  it('M0-6: matches the NIST vector for "abc"', () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("M0-6: bytes and the equivalent UTF-8 string hash the same", () => {
    expect(sha256Hex(new Uint8Array([0x61, 0x62, 0x63]))).toBe(sha256Hex("abc"));
  });
});

describe("hashJson", () => {
  it("M0-7: equal for key-order variants, matching sha256 of the canonical form", () => {
    // Expected value computed independently: printf '{"a":2,"b":1}' | shasum -a 256
    const expected = "d3626ac30a87e6f7a6428233b3c68299976865fa5508e4267c5415c76af7a772";
    expect(hashJson({ b: 1, a: 2 })).toBe(expected);
    expect(hashJson({ a: 2, b: 1 })).toBe(expected);
  });

  it("M0-7: a changed value changes the hash", () => {
    expect(hashJson({ a: 2, b: 1 })).not.toBe(hashJson({ a: 2, b: 2 }));
    expect(hashJson({ amount: 500 })).not.toBe(hashJson({ amount: 50 }));
  });

  it("M0-7: property: equal hashes only for equal canonical forms", () => {
    fc.assert(
      fc.property(fc.jsonValue(), fc.jsonValue(), (x, y) => {
        expect(hashJson(x) === hashJson(y)).toBe(canonicalJson(x) === canonicalJson(y));
      }),
    );
  });

  it("M0-4 (review 3): errors from hashing are not marked safe to show callers", () => {
    let err: unknown;
    try {
      hashJson({ tokens: { "sk-live-SECRET": Number.NaN } });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AatraError);
    expect((err as AatraError).code).toBe("invalid_json_value");
    expect((err as AatraError).expose).toBe(false);
  });
});
