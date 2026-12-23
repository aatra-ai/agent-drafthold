import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { insertAgent, withTenantTx } from "../../src/index.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";
import { seedTenant } from "./fixtures.ts";

async function sqlState(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
    return undefined;
  } catch (e) {
    return (e as { code?: string }).code;
  }
}

describe("run_state is per agent", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb();
    await seedTenant(db.app, "acme");
    await withTenantTx(db.app, "acme", (c) =>
      insertAgent(c, { tenantId: "acme", id: "ops", name: "Ops", authKind: "bearer" }),
    );
  });
  afterAll(async () => db.drop());

  const insert = (agent: string, run: string) =>
    withTenantTx(db.app, "acme", (c) =>
      c.query("INSERT INTO run_state (tenant_id, run_id, agent_id) VALUES ('acme', $1, $2)", [run, agent]),
    );

  it("M3 (code review 2): two agents choosing the same run id get separate rows", async () => {
    await insert("bot", "run-1");
    await insert("ops", "run-1");
    const rows = await withTenantTx(db.app, "acme", (c) =>
      c.query<{ agent_id: string }>("SELECT agent_id FROM run_state WHERE run_id = 'run-1' ORDER BY agent_id"),
    );
    expect(rows.rows.map((r) => r.agent_id)).toEqual(["bot", "ops"]);
  });

  it("M3 (code review 2): one agent cannot have the same run id twice", async () => {
    await insert("bot", "run-2");
    expect(await sqlState(insert("bot", "run-2"))).toBe("23505");
  });
});
