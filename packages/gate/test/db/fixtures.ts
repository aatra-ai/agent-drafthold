import { type DraftId, type Keyring, keyringFromEnv, newDraftId } from "@drafthold/core";
import type pg from "pg";
import {
  createDraft,
  type DraftRow,
  insertAgent,
  insertTenant,
  insertUpstream,
  type NewDraft,
  withTenantTx,
} from "../../src/index.ts";

// Test-only key: 32 bytes of 0x01. Not a secret.
export const RING: Keyring = keyringFromEnv({ GATE_ENCRYPTION_KEY: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=" });
export const FP = "a".repeat(64);

/** A tenant with agent `bot` and upstream `github`, created through the app role. */
export async function seedTenant(app: pg.Pool, tenantId: string): Promise<void> {
  await withTenantTx(app, tenantId, async (c) => {
    await insertTenant(c, { id: tenantId, name: tenantId.toUpperCase() });
    await insertAgent(c, { tenantId, id: "bot", name: "Bot", authKind: "bearer" });
    await insertUpstream(c, {
      tenantId,
      id: "github",
      transport: "http",
      endpoint: "https://example.test/mcp",
      authMode: "service_token",
      trust: "untrusted",
    });
  });
}

export function draftInput(tenantId: string, over: Partial<NewDraft> = {}): NewDraft {
  return {
    id: newDraftId(),
    tenantId,
    agentId: "bot",
    upstreamId: "github",
    tool: "create_issue",
    sideEffectClass: "external-write",
    toolFingerprint: FP,
    policyVersion: "p1",
    args: { repo: "a/b", title: "hello" },
    ...over,
  };
}

export async function newPendingDraft(app: pg.Pool, tenantId: string, over: Partial<NewDraft> = {}): Promise<DraftRow> {
  return withTenantTx(app, tenantId, async (c) => (await createDraft(c, RING, draftInput(tenantId, over))).draft);
}

export type { DraftId };
