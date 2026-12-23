import { randomBytes } from "node:crypto";
import { sha256Hex } from "@aatra/core";
import { GateError } from "./errors.ts";

/** A draft id: "d_" followed by 22 base62 characters. */
export type DraftId = string & { readonly __brand: "DraftId" };

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const ID_LENGTH = 2 + 22; // "d_" plus 22 base62 characters
const DRAFT_ID_RE = /^d_[0-9A-Za-z]{22}$/;
// Largest multiple of 62 that fits in a byte. Bytes at or above it are discarded so every
// character is equally likely (rejection sampling, no modulo bias).
const ACCEPT_BELOW = 248;

/** New draft id from crypto randomness, with no modulo bias (about 131 bits). */
export function newDraftId(): DraftId {
  let out = "d_";
  while (out.length < ID_LENGTH) {
    for (const b of randomBytes(32)) {
      if (b >= ACCEPT_BELOW) continue;
      out += BASE62[b % 62];
      if (out.length === ID_LENGTH) break;
    }
  }
  return out as DraftId;
}

/** True when `s` has the exact draft id shape. */
export function isDraftId(s: unknown): s is DraftId {
  return typeof s === "string" && DRAFT_ID_RE.test(s);
}

/**
 * The only place an idempotency key is computed (gate-invariants rule 6):
 * `sha256Hex(`${draftId}:${revision}`)`. `revision` must be a positive integer.
 */
export function idempotencyKey(draftId: DraftId, revision: number): string {
  if (!isDraftId(draftId)) throw new GateError("invalid_argument", "idempotencyKey needs a valid draft id");
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new GateError("invalid_argument", "idempotencyKey needs a positive integer revision");
  }
  return sha256Hex(`${draftId}:${revision}`);
}

const TENANT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** True when `s` is a valid tenant id: lower-case letters, digits, `_` and `-`, 1 to 63 characters, not starting with `_` or `-`. */
export function isTenantId(s: unknown): s is string {
  return typeof s === "string" && TENANT_ID_RE.test(s);
}

/**
 * True for a valid upstream id: 1 to 32 lower-case letters, digits or '-', starting with a letter, and not
 * the reserved `gate` or `gate-...` (the gate's own tools). No "_", so the first "__" in a gated tool name
 * always ends the id (M4 D2; one rule for config and names, code review round 6).
 */
export function isUpstreamId(s: unknown): s is string {
  return typeof s === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(s) && s !== "gate" && !s.startsWith("gate-");
}
