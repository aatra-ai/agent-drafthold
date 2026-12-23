import type { SideEffectClass } from "@drafthold/core";
import type { Tool } from "@modelcontextprotocol/client";

export type { SideEffectClass, Tool };

/** Where a tool's class came from: the operator's override, the tool's own definition (hints and name), or the default (M4 D5). */
export type ClassSource = "operator" | "annotations" | "default";

/** Trust the operator gave an upstream. Annotations relax nothing on `untrusted` ones (M4 D4). */
export type UpstreamTrust = "trusted" | "untrusted";

/** One tool in a tenant's catalog, with its derived class (M4). */
export interface CatalogTool {
  readonly tenantId: string;
  readonly upstreamId: string;
  /** The name the upstream uses. */
  readonly toolName: string;
  /** `<upstream>__<tool>`, the name agents see (M4 D2). */
  readonly gatedName: string;
  /** The definition as listed, without `_meta`. */
  readonly definition: Tool;
  readonly fingerprint: string;
  readonly status: "active" | "quarantined";
  /** False once the upstream stopped listing the tool (M4 D6). */
  readonly listed: boolean;
  readonly trust: UpstreamTrust;
  readonly sideEffectClass: SideEffectClass;
  readonly classSource: ClassSource;
}

/** Why a listed tool was not stored (M4 D2, D8). */
export type RejectReason = "invalid_name" | "duplicate_name" | "invalid_definition" | "too_large";

/** What one sync changed, by upstream tool name. */
export interface SyncResult {
  readonly added: string[];
  readonly changed: string[];
  readonly removed: string[];
  /** Tools listed again after being removed with the same definition. */
  readonly relisted: string[];
  readonly rejected: Array<{ name: string; reason: RejectReason }>;
  /**
   * Stored tools listed again but rejected: quarantined and unlisted at their old fingerprint, because the
   * new definition could not be stored. They cannot be confirmed until a storable definition is listed.
   */
  readonly quarantinedRejected: string[];
  /** Active tools quarantined because their upstream was repointed or newly trusted (code review round 12). */
  readonly upstreamChanged: string[];
  /** Set when the listing started before one already applied: it was skipped and nothing changed. */
  readonly stale?: true;
}
