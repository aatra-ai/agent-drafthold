// The engine's view of a catalog tool (M5 PolicyInput.tool). One place, so every caller (calls, revisions,
// decisions) passes the same fields: trust, class, class source, annotations, status and listed flag.
import type { PolicyInput } from "@drafthold/policy";
import type { CatalogTool } from "../catalog/types.ts";

/** The policy engine's tool input for a catalog entry, or null for a tool the catalog does not hold. */
export function policyToolInput(tool: CatalogTool | null): PolicyInput["tool"] {
  return (
    tool && {
      gatedName: tool.gatedName,
      upstreamId: tool.upstreamId,
      trust: tool.trust,
      sideEffectClass: tool.sideEffectClass,
      classSource: tool.classSource,
      annotations: (tool.definition.annotations ?? {}) as Record<string, unknown>,
      status: tool.status,
      listed: tool.listed,
    }
  );
}
