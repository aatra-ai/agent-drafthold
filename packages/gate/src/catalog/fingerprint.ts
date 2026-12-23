import { hashJson } from "@drafthold/core";
import type { Tool } from "./types.ts";

/**
 * The tool definition that is fingerprinted and stored: everything the upstream listed except `_meta`,
 * which is per-response metadata (M4 D1).
 */
export function toolDefinition(tool: Tool): Tool {
  const { _meta: _ignored, ...definition } = tool;
  return definition as Tool;
}

/**
 * `sha256Hex(canonicalJson(definition))` over every field but `_meta` (M4 D1). Key order does not
 * matter; any change to a value, or an added or removed field, changes it.
 */
export function toolFingerprint(tool: Tool): string {
  return hashJson(toolDefinition(tool));
}
