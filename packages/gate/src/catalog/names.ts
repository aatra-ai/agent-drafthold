import { isUpstreamId } from "@drafthold/core";

// The MCP tool-name rule: 1 to 128 of A-Z a-z 0-9 _ - .
const TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const SEPARATOR = "__";
/** Longest gated name (HLD 4: client tool-name limit). */
const MAX_GATED_LENGTH = 128;

/** `<upstream>__<tool>`, or null when either part breaks the naming rule (M4 D2). */
export function gatedToolName(upstreamId: string, toolName: string): string | null {
  if (!isUpstreamId(upstreamId) || !TOOL_NAME_RE.test(toolName)) return null;
  const gated = `${upstreamId}${SEPARATOR}${toolName}`;
  return gated.length <= MAX_GATED_LENGTH ? gated : null;
}

/** Splits a gated name at its first `__`; null when it is not one (M4 D2). */
export function parseGatedToolName(name: string): { upstreamId: string; toolName: string } | null {
  const at = name.indexOf(SEPARATOR);
  if (at < 0) return null;
  const upstreamId = name.slice(0, at);
  const toolName = name.slice(at + SEPARATOR.length);
  return gatedToolName(upstreamId, toolName) === null ? null : { upstreamId, toolName };
}
