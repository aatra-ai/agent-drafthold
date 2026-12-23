import { AatraError } from "./errors.ts";

/** A JSON value. */
export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/**
 * RFC 8785 (JCS) canonical JSON. Throws `AatraError("invalid_json_value")` for values JSON cannot
 * represent exactly: undefined, functions, symbols, bigint, NaN, Infinity, array holes,
 * non-plain objects (Date, Map, class instances) and cycles.
 */
export function canonicalJson(value: unknown): string {
  return encode(value, "$", new Set());
}

function invalid(path: string, what: string): AatraError {
  // Not exposed: the path holds key names of the value, which may be protected data (args,
  // results, audit rows). Callers that validate agent input write their own agent-facing text.
  return new AatraError("invalid_json_value", `Value at ${path} is not valid JSON: ${what}`);
}

function isPlainObject(v: object): boolean {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function encode(v: unknown, path: string, seen: Set<object>): string {
  switch (typeof v) {
    case "string":
      // RFC 8785 input is I-JSON (RFC 7493), which forbids unpaired surrogates.
      if (!v.isWellFormed()) throw invalid(path, "string with an unpaired surrogate");
      // JSON.stringify escapes exactly as RFC 8785 requires: \" \\ \b \f \n \r \t, other C0 as \u00xx (lower case).
      return JSON.stringify(v);
    case "boolean":
      return v ? "true" : "false";
    case "number":
      if (!Number.isFinite(v)) throw invalid(path, String(v));
      // ECMAScript Number-to-String is the RFC 8785 number format; -0 becomes "0".
      return Object.is(v, -0) ? "0" : String(v);
    case "object":
      break;
    default:
      throw invalid(path, typeof v);
  }
  if (v === null) return "null";
  if (seen.has(v)) throw invalid(path, "circular reference");
  seen.add(v);
  try {
    if (Array.isArray(v)) {
      const parts: string[] = [];
      for (let i = 0; i < v.length; i++) {
        if (!(i in v)) throw invalid(`${path}[${i}]`, "array hole");
        parts.push(encode(v[i], `${path}[${i}]`, seen));
      }
      return `[${parts.join(",")}]`;
    }
    if (!isPlainObject(v)) throw invalid(path, v.constructor?.name ?? "non-plain object");
    // Default sort compares UTF-16 code units, which is the order RFC 8785 requires.
    const keys = Object.keys(v).sort();
    for (const k of keys) if (!k.isWellFormed()) throw invalid(path, "key with an unpaired surrogate");
    const rec = v as Record<string, unknown>;
    return `{${keys.map((k) => `${JSON.stringify(k)}:${encode(rec[k], `${path}.${k}`, seen)}`).join(",")}}`;
  } finally {
    seen.delete(v);
  }
}
