import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { canonicalJson, type Json, sha256Hex } from "@aatra/core";
import { GateError } from "./errors.ts";

/** An encrypted JSON value. All binary fields are base64url. */
export interface Encrypted {
  v: 1;
  kid: string;
  iv: string;
  tag: string;
  ct: string;
}

/** The active key plus older keys that may only decrypt. */
export interface Keyring {
  primary: { kid: string; key: Uint8Array };
  others: Map<string, Uint8Array>;
}

const ALG = "aes-256-gcm";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const KID_RE = /^[0-9a-f]{8}$/;

function parseKey(raw: string | undefined, name: string): { kid: string; key: Uint8Array } {
  // Messages name the variable, never its value.
  if (!raw) throw new GateError("crypto_key_invalid", `${name} is not set`);
  const trimmed = raw.trim();
  if (!BASE64_RE.test(trimmed)) throw new GateError("crypto_key_invalid", `${name} is not valid base64`);
  const key = Buffer.from(trimmed, "base64");
  if (key.length !== KEY_BYTES) throw new GateError("crypto_key_invalid", `${name} must decode to ${KEY_BYTES} bytes`);
  return { kid: sha256Hex(key).slice(0, 8), key: new Uint8Array(key) };
}

/**
 * Builds a keyring from `GATE_ENCRYPTION_KEY` (base64, 32 bytes) and `GATE_ENCRYPTION_KEYS_OLD`
 * (comma-separated). A key's id is the first 8 hex characters of its SHA-256.
 */
export function keyringFromEnv(env: Record<string, string | undefined>): Keyring {
  const primary = parseKey(env.GATE_ENCRYPTION_KEY, "GATE_ENCRYPTION_KEY");
  const others = new Map<string, Uint8Array>();
  // Indexes are positions in the variable (empty entries count), so the error points at the right entry.
  (env.GATE_ENCRYPTION_KEYS_OLD?.split(",") ?? []).forEach((raw, i) => {
    if (raw.trim() === "") return;
    const k = parseKey(raw, `GATE_ENCRYPTION_KEYS_OLD[${i}]`);
    if (k.kid !== primary.kid) others.set(k.kid, k.key);
  });
  return { primary, others };
}

/**
 * AES-256-GCM with a fresh 12-byte IV. `aad` binds the ciphertext to its row. The plaintext is
 * `canonicalJson(value)`, so values JSON cannot hold exactly throw `invalid_json_value` instead of
 * being silently changed.
 */
export function encryptJson(ring: Keyring, value: Json, aad: string): Encrypted {
  // decryptJson only accepts this kid shape, so anything else would write undecryptable data.
  if (!KID_RE.test(ring.primary.kid)) {
    throw new GateError("crypto_key_invalid", "Keyring primary key id must be 8 lower-case hex characters");
  }
  if (ring.primary.key.length !== KEY_BYTES) {
    throw new GateError("crypto_key_invalid", `Keyring primary key must be ${KEY_BYTES} bytes`);
  }
  let text: string;
  try {
    text = canonicalJson(value);
  } catch {
    // canonicalJson's message names the key path; keys of protected data must not reach callers.
    throw new GateError("invalid_json_value", "Value cannot be encrypted: it is not valid JSON");
  }
  const plaintext = Buffer.from(text, "utf8");
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALG, ring.primary.key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    v: 1,
    kid: ring.primary.kid,
    iv: iv.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
    ct: ct.toString("base64url"),
  };
}

/** Decrypts and parses. Fails closed on any tampering, wrong `aad` or unknown key. */
export function decryptJson<T = Json>(ring: Keyring, enc: Encrypted, aad: string): T {
  // Stored rows are untrusted input: a NULL or malformed envelope fails closed, like tampering.
  // The kid is echoed in crypto_unknown_key, so it must have the exact key-id shape first.
  if (typeof enc !== "object" || enc === null || typeof enc.kid !== "string" || !KID_RE.test(enc.kid)) {
    throw decryptFailed();
  }
  const key = enc.kid === ring.primary.kid ? ring.primary.key : ring.others.get(enc.kid);
  if (!key) throw new GateError("crypto_unknown_key", `No key with id ${enc.kid} in the keyring`);
  // A bad key is a configuration error; reporting it as tampering would send operators the wrong way.
  if (key.length !== KEY_BYTES) throw new GateError("crypto_key_invalid", `Key ${enc.kid} must be ${KEY_BYTES} bytes`);
  try {
    const iv = Buffer.from(enc.iv, "base64url");
    const tag = Buffer.from(enc.tag, "base64url");
    if (enc.v !== 1 || iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error("bad envelope");
    const decipher = createDecipheriv(ALG, key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    const pt = Buffer.concat([decipher.update(Buffer.from(enc.ct, "base64url")), decipher.final()]);
    return JSON.parse(pt.toString("utf8")) as T;
  } catch {
    throw decryptFailed();
  }
}

function decryptFailed(): GateError {
  // Deliberately no cause: underlying errors could carry buffers or plaintext fragments.
  return new GateError("crypto_decrypt_failed", "Decryption failed: data was altered, or the key or context is wrong");
}
