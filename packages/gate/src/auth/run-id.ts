import { createHash, randomBytes } from "node:crypto";
import { GateError } from "@drafthold/core";
import type { Principal } from "./principal.ts";

/** `_meta` key a client may use to name its run. */
export const RUN_ID_META_KEY = "ai.aatra.gate/run_id";
/** Header a client may use to name its run (lower case, as `Headers` returns it). */
export const RUN_ID_HEADER = "drafthold-run-id";

/** Where a run id came from. */
export type RunIdSource = "meta" | "header" | "conversation" | "generated";

/** Input to {@link resolveRunId}. */
export interface RunIdInput {
  readonly principal: Principal;
  /** The request's `_meta` object, if any. */
  readonly meta?: unknown;
  /** The value of the `drafthold-run-id` header, if any. */
  readonly header?: string | null;
  /** A stable key for the conversation, such as the MCP session id. */
  readonly conversationKey?: string | null;
}

const RUN_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const ACCEPT_BELOW = 248; // largest multiple of 62 in a byte: no modulo bias

function checked(v: unknown, where: string): string {
  if (typeof v !== "string" || !RUN_ID_RE.test(v)) {
    throw new GateError(
      "invalid_argument",
      `${where} must be 1 to 128 characters of letters, digits, '.', '_', ':' or '-'`,
      {
        expose: true,
      },
    );
  }
  return v;
}

function randomRunId(): string {
  let out = "r_";
  while (out.length < 24) {
    for (const b of randomBytes(32)) {
      if (b >= ACCEPT_BELOW) continue;
      out += BASE62[b % 62];
      if (out.length === 24) break;
    }
  }
  return out;
}

/**
 * Resolves the run id for attribution (M3 D9): `_meta["ai.aatra.gate/run_id"]`, else the
 * `drafthold-run-id` header, else derived from the conversation key (with tenant, agent and user, so delegated users of one agent
 * get separate runs), else random. The caller chooses
 * these values, so the result is never used for authorization (gate invariant 10); it returns only
 * the run id and where it came from, and never changes the principal.
 */
export function resolveRunId(input: RunIdInput): { runId: string; source: RunIdSource } {
  const { meta, header, conversationKey, principal } = input;
  // An empty, null or undefined meta value counts as absent, like an empty header (code review 2).
  const fromMeta =
    meta !== null && typeof meta === "object" && Object.hasOwn(meta, RUN_ID_META_KEY)
      ? (meta as Record<string, unknown>)[RUN_ID_META_KEY]
      : undefined;
  if (fromMeta !== undefined && fromMeta !== null && fromMeta !== "") {
    return { runId: checked(fromMeta, `_meta["${RUN_ID_META_KEY}"]`), source: "meta" };
  }
  // An empty header (`Headers.get` gives "") counts as absent, like an empty conversation key.
  if (header !== undefined && header !== null && header !== "")
    return { runId: checked(header, `The ${RUN_ID_HEADER} header`), source: "header" };
  if (conversationKey !== undefined && conversationKey !== null && conversationKey !== "") {
    // A JSON array keeps the parts apart whatever characters they hold (code review 5). JSON.stringify,
    // not canonicalJson: a token's sub may hold a lone surrogate, which canonicalJson rejects.
    const parts = [principal.tenantId, principal.agentId, principal.userId, conversationKey];
    const digest = createHash("sha256").update(JSON.stringify(parts)).digest("base64url");
    return { runId: `r_${digest.slice(0, 22)}`, source: "conversation" };
  }
  return { runId: randomRunId(), source: "generated" };
}
