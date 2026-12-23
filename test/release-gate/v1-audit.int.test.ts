// Release gate V1, audit part (fed by M2): a passed call is audited with agent, run, user and tenant.
// The pass-through itself arrives in M6; this checks the audit row the gate writes for it.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appendAudit, verifyChain, withTenantTx } from "../../packages/gate/src/index.ts";
import { seedTenant } from "../../packages/gate/test/db/fixtures.ts";
import { createTestDb, type TestDb } from "../../packages/gate/test/setup/db.ts";

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
  await seedTenant(db.app, "acme");
});
afterAll(async () => db.drop());

describe("V1 audit part", () => {
  it("V1: a call.passed row carries agent, run, user and tenant, and the chain verifies", async () => {
    await withTenantTx(db.app, "acme", (c) =>
      appendAudit(c, {
        tenantId: "acme",
        event: "call.passed",
        actorType: "agent",
        actorId: "bot",
        agentId: "bot",
        runId: "run-1",
        userId: "user-1",
        payload: { tool: "github.list_issues" },
      }),
    );
    const rows = await withTenantTx(db.app, "acme", (c) =>
      c.query("select tenant_id, agent_id, run_id, user_id from audit_events where event = 'call.passed'"),
    );
    expect(rows.rows).toEqual([{ tenant_id: "acme", agent_id: "bot", run_id: "run-1", user_id: "user-1" }]);
    expect(await withTenantTx(db.app, "acme", (c) => verifyChain(c, "acme"))).toMatchObject({ ok: true, count: 1 });
  });
});
