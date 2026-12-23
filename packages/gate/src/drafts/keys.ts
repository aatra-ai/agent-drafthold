// Draft dedupe keys and argument validation (M7 D2, D3).
import { canonicalJson, sha256Hex } from "@drafthold/core";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";
import type { Principal } from "../auth/index.ts";

/** Where a client puts its own tool-call id, the preferred dedupe key (DRAFT-6). */
export const TOOL_CALL_ID_META_KEY = "ai.aatra.gate/tool_call_id";
/** The fallback dedupe window (HLD 5.5). */
export const DEDUPE_BUCKET_MS = 10 * 60 * 1000;
/** Arguments larger than this, as canonical JSON, are refused (D2). */
export const MAX_ARGS_BYTES = 256 * 1024;
const MAX_TOOL_CALL_ID = 256;

/**
 * The draft dedupe key (D3): `tc:` + sha256 of the caller's tool-call id when it is a usable string, else
 * `fp:` + sha256 of the principal, tool, args hash and a 10-minute bucket. Dedupe is also per agent in the
 * database (M1), so another agent's key never returns this agent's draft.
 */
export function dedupeKey(i: {
  readonly principal: Principal;
  readonly upstreamId: string;
  readonly tool: string;
  readonly argsHash: string;
  readonly toolCallId?: unknown;
  readonly now: Date;
}): string {
  const id = i.toolCallId;
  if (typeof id === "string" && id.length > 0 && id.length <= MAX_TOOL_CALL_ID) return `tc:${sha256Hex(id)}`;
  const { tenantId, agentId, userId } = i.principal;
  const bucket = Math.floor(i.now.getTime() / DEDUPE_BUCKET_MS);
  return `fp:${sha256Hex(
    canonicalJson({ tenantId, agentId, userId, upstream: i.upstreamId, tool: i.tool, args: i.argsHash, bucket }),
  )}`;
}

/**
 * Compiled validators keyed by the schema's content hash. Ajv caches schemas by
 * `$id`, so one shared engine would check one tool's args against another tool's schema with the same `$id`
 * (code and invariant review M7-1). Bounded, oldest out first, so a long-running gate does not grow.
 */
const MAX_CACHED = 500;
const validator = new AjvJsonSchemaValidator();

/** Keywords whose value maps names to subschemas: the names are kept, only the subschemas are walked. */
const NAME_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);

/** A copy of a schema without `$id` keywords (a property named `$id` stays, since it is a name, not a keyword). */
function withoutIds(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutIds);
  if (v === null || typeof v !== "object") return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (k === "$id" && typeof x === "string") continue;
    out[k] =
      NAME_MAPS.has(k) && x !== null && typeof x === "object" && !Array.isArray(x)
        ? Object.fromEntries(Object.entries(x).map(([name, sub]) => [name, withoutIds(sub)]))
        : withoutIds(x);
  }
  return out;
}
type Check = (input: unknown) => { valid: boolean; errorMessage?: string };
const cache = new Map<string, Check>();

function compiled(schema: unknown): Check {
  const key = sha256Hex(canonicalJson(schema));
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  // The SDK's engine is shared by the whole process and caches by `$id`, so `$id`s are removed from a copy:
  // the schema is then compiled on its own content. A `$ref` to a removed `$id` fails to compile (fail closed).
  const check = validator.getValidator(withoutIds(schema) as Parameters<typeof validator.getValidator>[0]) as Check;
  cache.set(key, check);
  if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value as string);
  return check;
}

/** The result of `validateArgs`. */
export type ValidateResult =
  | { ok: true }
  | { ok: false; message: string; code: "invalid_arguments" | "invalid_schema" };

/**
 * Checks args against a tool's input schema (D2, DRAFT-1). A schema that cannot be compiled is a refusal
 * (`invalid_schema`), never a pass. Messages name paths, as the validator prints them.
 */
export function validateArgs(schema: unknown, args: unknown): ValidateResult {
  if (Buffer.byteLength(canonicalJson(args), "utf8") > MAX_ARGS_BYTES) {
    return { ok: false, code: "invalid_arguments", message: `arguments are larger than ${MAX_ARGS_BYTES} bytes` };
  }
  let check: Check;
  try {
    check = compiled(schema);
  } catch {
    return { ok: false, code: "invalid_schema", message: "the tool's input schema cannot be used to check arguments" };
  }
  const r = check(args);
  return r.valid
    ? { ok: true }
    : { ok: false, code: "invalid_arguments", message: (r.errorMessage ?? "invalid arguments").slice(0, 1000) };
}
