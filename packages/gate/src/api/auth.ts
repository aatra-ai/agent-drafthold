// Approver credentials (M8 D1). A separate credential type from agent tokens: agent tokens are never looked
// up here and approver tokens are never looked up by the MCP authenticator (gate invariant 9).
import { createHash, randomBytes } from "node:crypto";
import { type GateConfig, GateError } from "@drafthold/core";

/** A verified approver. */
export interface Approver {
  readonly tenantId: string;
  readonly approverId: string;
  /** The approver's identity at the IdP, for separation of duties (M8 D8), or null. */
  readonly userId: string | null;
}

/** Verifies the `authorization` header of an `/api` request. */
export interface ApproverAuthenticator {
  /** Resolves the approver, or throws `unauthenticated` with a fixed message (no token or hash echoed). */
  authenticate(headers: Headers): Approver;
}

/** A new approver token: `dha_` plus 32 random bytes, base64url. Store only its sha256 (`token_hash`). */
export function generateApproverToken(): string {
  return `dha_${randomBytes(32).toString("base64url")}`;
}

const BEARER = /^Bearer ([A-Za-z0-9._~+/=-]{1,512})$/;

/** Builds the approver authenticator from config (a hash lookup; the hash of a secret leaks nothing). */
export function createApproverAuthenticator(config: GateConfig): ApproverAuthenticator {
  // parseConfig checks these too; a config built another way must not let one token pick between approvers
  // or double as an agent token (gate invariant 9).
  const agentHashes = new Set(config.agents.flatMap((g) => (g.auth.kind === "bearer" ? [g.auth.token_hash] : [])));
  const byHash = new Map<string, Approver>();
  for (const a of config.approvers) {
    if (byHash.has(a.auth.token_hash) || agentHashes.has(a.auth.token_hash)) {
      throw new GateError("config_invalid", "An approver token hash is duplicated or equals an agent's");
    }
    byHash.set(a.auth.token_hash, { tenantId: a.tenant, approverId: a.id, userId: a.user_id ?? null });
  }
  return {
    authenticate(headers) {
      const m = BEARER.exec(headers.get("authorization") ?? "");
      if (!m?.[1]) throw new GateError("unauthenticated", "missing or malformed approver credentials");
      const found = byHash.get(createHash("sha256").update(m[1], "utf8").digest("hex"));
      if (!found) throw new GateError("unauthenticated", "invalid approver credentials");
      return found;
    },
  };
}
