// Release gate V14, policy part (fed by M5): a run reads an untrusted web page, then calls send_email on a
// trusted upstream; the taint rule drafts it although the tool is otherwise auto. Marking the run tainted
// on a real pass-through read is M6's part.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseConfig } from "../../packages/core/src/index.ts";
import { insertAgent, markRunTainted, type Principal, runTaint, withTenantTx } from "../../packages/gate/src/index.ts";
import { seedBareTenant } from "../../packages/gate/test/catalog/helpers.ts";
import { createTestDb, type TestDb } from "../../packages/gate/test/setup/db.ts";
import { compilePolicy, taintsRun } from "../../packages/policy/src/index.ts";

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
  await seedBareTenant(db.app, "acme");
  await withTenantTx(db.app, "acme", (c) =>
    insertAgent(c, { tenantId: "acme", id: "bot", name: "Bot", authKind: "bearer" }),
  );
});
afterAll(async () => db.drop());

const config = parseConfig(
  `server:
  public_url: https://gate.example.com
database_url: postgres://h/db
policies:
  - id: no-exfil-after-untrusted-read
    match: { side_effect_class: external-communication, run: { tainted: true } }
    action: draft
  - id: mail-ok
    match: { tool: "mail__send_email" }
    action: auto
`,
  {},
);

describe("V14 policy part", () => {
  it("M5-17 (V14): after an untrusted read, send_email on a trusted upstream is drafted by the taint rule", async () => {
    const principal: Principal = Object.freeze({
      tenantId: "acme",
      agentId: "bot",
      userId: "alice",
      authKind: "bearer",
    });
    const policy = compilePolicy(config);
    const sendEmail = {
      gatedName: "mail__send_email",
      upstreamId: "mail",
      trust: "trusted" as const,
      sideEffectClass: "external-communication",
      classSource: "annotations" as const,
      annotations: {},
      status: "active" as const,
      listed: true,
    };
    const decide = async (runId: string) => {
      const run = await withTenantTx(db.app, "acme", (c) => runTaint(c, principal, runId, 3600));
      return policy.evaluate({ principal, tool: sendEmail, args: { to: "x@example.com" }, run });
    };

    // Before any untrusted read the tool is auto.
    expect(await decide("run-1")).toMatchObject({ action: "auto", ruleId: "mail-ok" });

    // The run reads a web page from an untrusted upstream.
    const fetchPage = { trust: "untrusted" as const, annotations: { readOnlyHint: true }, status: "active" as const };
    expect(taintsRun(fetchPage)).toBe(true);
    await withTenantTx(db.app, "acme", (c) => markRunTainted(c, principal, "run-1"));

    expect(await decide("run-1")).toMatchObject({ action: "draft", ruleId: "no-exfil-after-untrusted-read" });
    // A fresh run id does not clear it.
    expect(await decide("run-2")).toMatchObject({ action: "draft", ruleId: "no-exfil-after-untrusted-read" });
  });
});
