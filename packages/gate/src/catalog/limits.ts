/**
 * `_meta` key on a listed entry that could not be recovered as a tool (pool.ts). The catalog rejects such
 * entries as `invalid_definition`. Upstreams cannot set it: the wrapper drops their `_meta`.
 */
export const INVALID_TOOL_META_KEY = "ai.aatra.gate/invalid_tool";

/** `_meta` key under which the pool carries a listed tool, as JSON text, past the SDK (pool.ts). */
export const RAW_TOOL_META_KEY = "ai.aatra.gate/raw_tool";

/** Most tools one upstream may list (M4 D8). */
export const MAX_TOOLS_PER_UPSTREAM = 1000;
/** Largest tool definition, in bytes of canonical JSON (M4 D8). */
export const MAX_TOOL_DEFINITION_BYTES = 64 * 1024;

/**
 * Deepest nesting allowed in a tool definition. Checked without recursion before anything recursive
 * (schema checks, canonical JSON, audit redaction, Postgres jsonb) walks the definition (review round 4).
 */
export const MAX_TOOL_NESTING = 64;
