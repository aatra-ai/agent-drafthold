import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** New static agent token: "dh_" followed by 43 base64url characters (32 random bytes, M3 D1). */
export function generateAgentToken(): string {
  return `dh_${randomBytes(32).toString("base64url")}`;
}

/** The stored form of a static agent token: lower-case hex SHA-256 of its UTF-8 bytes (M3 D1). */
export function hashAgentToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** SHA-256 digest bytes of a token, the form compared by {@link matchTokenHash}. */
export function tokenDigest(token: string): Uint8Array {
  return createHash("sha256").update(token, "utf8").digest();
}

/**
 * Index of the hash equal to `candidate`, or -1. Every hash is compared, with no early exit, so the
 * time taken does not depend on which agent matched (SEC-3/4, M3 D3). Hashes must all be 32 bytes.
 */
export function matchTokenHash(
  candidate: Uint8Array,
  hashes: readonly Uint8Array[],
  equal: (a: Uint8Array, b: Uint8Array) => boolean = timingSafeEqual,
): number {
  let found = -1;
  for (let i = 0; i < hashes.length; i++) {
    // Branch-free accumulate: `found` keeps the first match; the loop always runs to the end.
    const hit = equal(candidate, hashes[i] as Uint8Array);
    found = hit && found === -1 ? i : found;
  }
  return found;
}
