import { createHash } from "node:crypto";
import { GateError, parseConfig } from "@drafthold/core";
import { describe, expect, it } from "vitest";
import { createApproverAuthenticator, generateApproverToken } from "../../src/api/index.ts";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const AGENT_HASH = "a".repeat(64);

const cfg = (approvers: string) =>
  parseConfig(
    `server:\n  public_url: https://gate.example.com\ndatabase_url: x\nagents:\n  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${AGENT_HASH}" } }\napprovers:\n${approvers}`,
    {},
  );

describe("M8 approver credentials", () => {
  it("M8-2: an approver hash equal to an agent's is refused, naming the path, never the hash", () => {
    try {
      cfg(`  - { id: alice, tenant: acme, auth: { kind: bearer, token_hash: "${AGENT_HASH}" } }\n`);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(GateError);
      expect((e as GateError).code).toBe("config_invalid");
      expect((e as Error).message).toContain("approvers[0].auth.token_hash");
      expect((e as Error).message).not.toContain(AGENT_HASH);
    }
  });

  it("M8-2: duplicate approver ids and hashes are refused", () => {
    const h = "b".repeat(64);
    expect(() =>
      cfg(
        `  - { id: alice, tenant: acme, auth: { kind: bearer, token_hash: "${h}" } }\n  - { id: bob, tenant: acme, auth: { kind: bearer, token_hash: "${h}" } }\n`,
      ),
    ).toThrow(/approvers\[1\]\.auth\.token_hash/);
    expect(() =>
      cfg(
        `  - { id: alice, tenant: acme, auth: { kind: bearer, token_hash: "${"c".repeat(64)}" } }\n  - { id: alice, tenant: acme, auth: { kind: bearer, token_hash: "${"d".repeat(64)}" } }\n`,
      ),
    ).toThrow(/approvers\[1\]\.id/);
  });

  it("M8-3: tokens are dha_ plus 43 base64url characters, and only a known hash resolves", () => {
    const t = generateApproverToken();
    expect(t).toMatch(/^dha_[A-Za-z0-9_-]{43}$/);
    expect(generateApproverToken()).not.toBe(t);
    const auth = createApproverAuthenticator(
      cfg(`  - { id: alice, tenant: acme, user_id: u-alice, auth: { kind: bearer, token_hash: "${sha(t)}" } }\n`),
    );
    expect(auth.authenticate(new Headers({ authorization: `Bearer ${t}` }))).toEqual({
      tenantId: "acme",
      approverId: "alice",
      userId: "u-alice",
    });
    for (const h of [{}, { authorization: "Bearer dha_unknown" }, { authorization: `Basic ${t}` }]) {
      expect(() => auth.authenticate(new Headers(h))).toThrow(GateError);
    }
    try {
      auth.authenticate(new Headers({ authorization: "Bearer dha_unknown" }));
    } catch (e) {
      expect((e as Error).message).not.toContain("dha_unknown");
    }
  });
});
