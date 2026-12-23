import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import {
  decryptJson,
  type Encrypted,
  encryptJson,
  GateError,
  type Json,
  type Keyring,
  keyringFromEnv,
} from "../src/index.ts";

// Test-only keys: 32 bytes of 0x01 and of 0x02. Not secrets.
const K1 = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
const K2 = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=";
// Computed independently: sha256 of the raw key bytes, first 8 hex characters.
const KID1 = "72cd6e84";
const KID2 = "75877bb4";
const PLAINTEXT = { card_note: "hunter2-plaintext", amount: 500 };
const AAD = "draft_revisions:d_AAAAAAAAAAAAAAAAAAAAAA:1";

function caught(fn: () => unknown): GateError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(GateError);
    return e as GateError;
  }
  throw new Error("expected a throw");
}

function flip(b64url: string): string {
  const buf = Buffer.from(b64url, "base64url");
  buf[0] = (buf[0] ?? 0) ^ 0x01;
  return buf.toString("base64url");
}

function expectNoSecrets(err: GateError) {
  const text = `${err.message} ${String(err.cause ?? "")}`;
  expect(text).not.toContain("hunter2");
  expect(text).not.toContain(K1);
  expect(text).not.toContain(K2);
}

describe("encryptJson / decryptJson", () => {
  let ring: Keyring;
  beforeAll(() => {
    ring = keyringFromEnv({ GATE_ENCRYPTION_KEY: K1 });
  });

  it("M0-13: round-trips, and two encryptions of the same value differ", () => {
    const a = encryptJson(ring, PLAINTEXT, AAD);
    const b = encryptJson(ring, PLAINTEXT, AAD);
    expect(decryptJson(ring, a, AAD)).toEqual(PLAINTEXT);
    expect(a.v).toBe(1);
    expect(a.kid).toBe(KID1);
    expect(a.iv).not.toBe(b.iv);
    expect(a.ct).not.toBe(b.ct);
    expect(Buffer.from(a.iv, "base64url").length).toBe(12);
    expect(JSON.stringify(a)).not.toContain("hunter2");
  });

  it("M0-13: property: any JSON value round-trips", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (v) => {
        expect(decryptJson(ring, encryptJson(ring, v as Json, AAD), AAD)).toEqual(JSON.parse(JSON.stringify(v)));
      }),
      { numRuns: 200 },
    );
  });

  it.each([["ct"], ["iv"], ["tag"]] as const)("M0-14: a flipped byte in %s fails closed without leaking", (field) => {
    const enc = encryptJson(ring, PLAINTEXT, AAD);
    const bad: Encrypted = { ...enc, [field]: flip(enc[field]) };
    const err = caught(() => decryptJson(ring, bad, AAD));
    expect(err.code).toBe("crypto_decrypt_failed");
    expectNoSecrets(err);
  });

  it("M0-15: a different aad fails closed", () => {
    const enc = encryptJson(ring, PLAINTEXT, AAD);
    const err = caught(() => decryptJson(ring, enc, "draft_revisions:d_BBBBBBBBBBBBBBBBBBBBBB:1"));
    expect(err.code).toBe("crypto_decrypt_failed");
  });

  it("M0-16: data under an old key still decrypts; new encryptions use the primary key", () => {
    const oldRing = keyringFromEnv({ GATE_ENCRYPTION_KEY: K1 });
    const enc = encryptJson(oldRing, PLAINTEXT, AAD);
    const rotated = keyringFromEnv({ GATE_ENCRYPTION_KEY: K2, GATE_ENCRYPTION_KEYS_OLD: K1 });
    expect(rotated.primary.kid).toBe(KID2);
    expect(decryptJson(rotated, enc, AAD)).toEqual(PLAINTEXT);
    expect(encryptJson(rotated, PLAINTEXT, AAD).kid).toBe(KID2);
  });

  it("M0-17: an unknown kid fails with crypto_unknown_key", () => {
    const enc = encryptJson(keyringFromEnv({ GATE_ENCRYPTION_KEY: K2 }), PLAINTEXT, AAD);
    const err = caught(() => decryptJson(ring, enc, AAD));
    expect(err.code).toBe("crypto_unknown_key");
  });

  it.each([
    ["NaN", { a: Number.NaN }],
    ["a Date", { d: new Date(0) }],
    ["a Map", { m: new Map([[1, 2]]) }],
    ["undefined", undefined],
    ["a bigint", { amount: 10n }],
  ])("M0-13 (review): refuses to encrypt %s rather than changing it", (_label, value) => {
    const err = caught(() => encryptJson(ring, value as unknown as Json, AAD));
    expect(err.code).toBe("invalid_json_value");
  });

  it.each([
    ["null", null],
    ["a string", "not an envelope"],
    ["missing fields", { v: 1, kid: KID1 }],
  ])("M0-14 (review): a malformed envelope (%s) fails closed", (_label, enc) => {
    const err = caught(() => decryptJson(ring, enc as unknown as Encrypted, AAD));
    expect(err.code).toBe("crypto_decrypt_failed");
  });

  it("M0-13 (review 3): a keyring whose primary kid has the wrong shape cannot encrypt", () => {
    const bad: Keyring = { primary: { kid: "k1", key: ring.primary.key }, others: new Map() };
    const err = caught(() => encryptJson(bad, PLAINTEXT, AAD));
    expect(err.code).toBe("crypto_key_invalid");
  });

  it("M0-13 (review 4): a keyring whose primary key is not 32 bytes cannot encrypt", () => {
    const bad: Keyring = { primary: { kid: KID1, key: new Uint8Array(16) }, others: new Map() };
    const err = caught(() => encryptJson(bad, PLAINTEXT, AAD));
    expect(err.code).toBe("crypto_key_invalid");
  });

  it("M0-14 (review 5): a wrong-length key on decrypt is a key error, not tampering", () => {
    const enc = encryptJson(keyringFromEnv({ GATE_ENCRYPTION_KEY: K2 }), PLAINTEXT, AAD);
    const bad: Keyring = { primary: ring.primary, others: new Map([[KID2, new Uint8Array(16)]]) };
    const err = caught(() => decryptJson(bad, enc, AAD));
    expect(err.code).toBe("crypto_key_invalid");
  });

  it("M0-13 (review 2): a non-JSON value fails without exposing its keys", () => {
    const err = caught(() => encryptJson(ring, { tokens: { "sk-live-SECRET": Number.NaN } } as unknown as Json, AAD));
    expect(err.code).toBe("invalid_json_value");
    expect(err.expose).toBe(false);
    expect(err.message).not.toContain("sk-live-SECRET");
    expect(err.cause).toBeUndefined();
  });

  it.each([
    ["a long kid", "x".repeat(10_000)],
    ["a control sequence", "\x1b[31mred"],
    ["upper-case hex", KID1.toUpperCase()],
  ])("M0-14 (review 2): a stored envelope with %s fails closed and is not echoed", (_label, kid) => {
    const enc = { ...encryptJson(ring, PLAINTEXT, AAD), kid };
    const err = caught(() => decryptJson(ring, enc, AAD));
    expect(err.code).toBe("crypto_decrypt_failed");
    expect(err.message).not.toContain(kid);
  });
});

describe("keyringFromEnv", () => {
  it.each([
    ["missing", {}],
    ["empty", { GATE_ENCRYPTION_KEY: "" }],
    ["not base64", { GATE_ENCRYPTION_KEY: "not base64 at all!!" }],
    ["16 bytes", { GATE_ENCRYPTION_KEY: Buffer.alloc(16, 7).toString("base64") }],
    ["bad old key", { GATE_ENCRYPTION_KEY: K1, GATE_ENCRYPTION_KEYS_OLD: "short" }],
  ])("M0-18: rejects a %s key without echoing it", (_label, env) => {
    const err = caught(() => keyringFromEnv(env));
    expect(err.code).toBe("crypto_key_invalid");
    for (const v of Object.values(env)) if (v) expect(err.message).not.toContain(v);
  });

  it("M0-18 (review): a bad old key is named by its position in the variable", () => {
    const err = caught(() => keyringFromEnv({ GATE_ENCRYPTION_KEY: K1, GATE_ENCRYPTION_KEYS_OLD: `${K2},,short` }));
    expect(err.message).toContain("GATE_ENCRYPTION_KEYS_OLD[2]");
  });
});
