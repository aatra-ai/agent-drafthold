import { createHash } from "node:crypto";
import { canonicalJson } from "./json.ts";

/** Lower-case hex SHA-256 of a UTF-8 string or bytes. */
export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** `sha256Hex(canonicalJson(value))`: the hash used for args, tool fingerprints and audit rows. */
export function hashJson(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}
