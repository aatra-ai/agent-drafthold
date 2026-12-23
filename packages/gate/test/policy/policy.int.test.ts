import { randomBytes } from "node:crypto";
import { type GateConfig, parseConfig } from "@drafthold/core";
import { compilePolicy } from "@drafthold/policy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  appendAudit,
  insertAgent,
  lockAuditChain,
  markRunTainted,
  type Principal,
  registerPolicyVersion,
  runTaint,
  verifyChain,
  withTenantTx,
} from "../../src/index.ts";
import { events, seedBareTenant } from "../catalog/helpers.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";

const BASE = "server:\n  public_url: https://gate.example.com\ndatabase_url: postgres://h/db\n";
const config = (rules: string): GateConfig => parseConfig(`${BASE}policies:\n${rules}`, {});

let db: TestDb;
let n = 0;
async function tenant(): Promise<string> {
  const id = `p${++n}`;
  await seedBareTenant(db.app, id);
  await withTenantTx(db.app, id, (c) => insertAgent(c, { tenantId: id, id: "bot", name: "Bot", authKind: "bearer" }));
  return id;
}
const who = (tenantId: string, userId: string | null = "alice"): Principal =>
  Object.freeze({ tenantId, agentId: "bot", userId, authKind: "bearer" as const });

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => db.drop());

describe("policy versions", () => {
  it("M5-14: a version is stored once, a changed policy adds one, and policy.changed holds before and after", async () => {
    const t = await tenant();
    const v1 = config("  - { id: a, match: {}, action: draft }\n");
    const r1 = await withTenantTx(db.app, t, (c) => registerPolicyVersion(c, t, v1, "ops"));
    const again = await withTenantTx(db.app, t, (c) => registerPolicyVersion(c, t, v1, "ops"));
    expect(r1.created).toBe(true);
    expect(again).toEqual({ version: r1.version, created: false });

    const v2 = config("  - { id: a, match: {}, action: deny }\n");
    const r2 = await withTenantTx(db.app, t, (c) => registerPolicyVersion(c, t, v2, "ops"));
    expect(r2.created).toBe(true);
    expect(r2.version).not.toBe(r1.version);

    const rows = await withTenantTx(db.app, t, (c) =>
      c.query<{ id: string; created_by: string }>(
        "SELECT id, created_by FROM policy_versions WHERE tenant_id = $1 ORDER BY created_at",
        [t],
      ),
    );
    expect(rows.rows.map((r) => r.id)).toEqual([r1.version, r2.version]);
    expect(rows.rows[0]?.created_by).toBe("ops");

    const changes = await events(db.app, t, "policy.changed");
    expect(changes).toHaveLength(2);
    expect(changes[0]).toMatchObject({ version: r1.version, before: null });
    expect(changes[1]).toMatchObject({
      version: r2.version,
      before: { policies: [{ action: "draft" }] },
      after: { policies: [{ action: "deny" }] },
    });
    expect(await withTenantTx(db.app, t, (c) => verifyChain(c, t))).toMatchObject({ ok: true });

    // Decisions carry the registered version.
    const d = compilePolicy(v2).evaluate({
      principal: { tenantId: t, agentId: "bot", userId: null },
      tool: null,
      args: {},
      run: { tainted: false },
    });
    expect(d.policyVersion).toBe(r2.version);
    // The decision's version is a stored row (invariant review 26).
    const stored = await withTenantTx(db.app, t, (c) =>
      c.query("SELECT id FROM policy_versions WHERE tenant_id = $1 AND id = $2", [t, d.policyVersion]),
    );
    expect(stored.rowCount).toBe(1);
  });
});

describe("policy rollback", () => {
  it("M5-14 (green): rolling back to an earlier version is audited as a change, without a new row", async () => {
    const t = await tenant();
    const v1 = config("  - { id: a, match: {}, action: draft }\n");
    const v2 = config("  - { id: a, match: {}, action: deny }\n");
    await withTenantTx(db.app, t, (c) => registerPolicyVersion(c, t, v1, "ops"));
    await withTenantTx(db.app, t, (c) => registerPolicyVersion(c, t, v2, "ops"));
    const back = await withTenantTx(db.app, t, (c) => registerPolicyVersion(c, t, v1, "ops"));
    expect(back.created).toBe(false);
    const changes = await events(db.app, t, "policy.changed");
    expect(changes).toHaveLength(3);
    expect(changes[2]).toMatchObject({
      before: { policies: [{ action: "deny" }] },
      after: { policies: [{ action: "draft" }] },
    });
  });
});

describe("policy audit text", () => {
  it("M5-14 (code review 4): policy.changed keeps rule text that looks like a header list", async () => {
    const t = await tenant();
    const v = config("  - { id: a, match: { args: ['token_count > 100', \"model == 'x'\"] }, action: draft }\n");
    await withTenantTx(db.app, t, (c) => registerPolicyVersion(c, t, v, "ops"));
    const [ev] = await events(db.app, t, "policy.changed");
    expect(ev).toMatchObject({ after: { policies: [{ match: { args: ["token_count > 100", "model == 'x'"] } }] } });
  });

  it("M5-14 (code review 4): a missing previous version body fails closed instead of auditing before: null", async () => {
    const t = await tenant();
    await withTenantTx(db.app, t, (c) =>
      registerPolicyVersion(c, t, config("  - { id: a, match: {}, action: draft }\n"), "ops"),
    );
    await db.owner.query("DELETE FROM policy_versions WHERE tenant_id = $1", [t]);
    await expect(
      withTenantTx(db.app, t, (c) =>
        registerPolicyVersion(c, t, config("  - { id: a, match: {}, action: deny }\n"), "ops"),
      ),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("M5-14 (code review 8): a latest policy.changed without a version fails closed instead of auditing before: null", async () => {
    const t = await tenant();
    await withTenantTx(db.app, t, (c) =>
      registerPolicyVersion(c, t, config("  - { id: a, match: {}, action: draft }\n"), "ops"),
    );
    await withTenantTx(db.app, t, async (c) => {
      await lockAuditChain(c, t);
      await appendAudit(c, {
        tenantId: t,
        event: "policy.changed",
        actorType: "system",
        actorId: "other",
        payload: { before: null, after: null },
      });
    });
    await expect(
      withTenantTx(db.app, t, (c) =>
        registerPolicyVersion(c, t, config("  - { id: a, match: {}, action: deny }\n"), "ops"),
      ),
    ).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("run taint", () => {
  it("M5-16 (invariant review 2): taint calls refuse a transaction set to another tenant", async () => {
    const a = await tenant();
    const b = await tenant();
    await expect(withTenantTx(db.app, b, (c) => runTaint(c, who(a), "run-1", 3600))).rejects.toMatchObject({
      code: "invalid_argument",
    });
    await expect(withTenantTx(db.app, b, (c) => markRunTainted(c, who(a), "run-1"))).rejects.toMatchObject({
      code: "invalid_argument",
    });
  });

  it("M5-15: taint holds for the run, for a new run of the same principal, not for another user, and not after the window", async () => {
    const t = await tenant();
    await withTenantTx(db.app, t, (c) => markRunTainted(c, who(t), "run-1"));
    const taint = (p: Principal, run: string, windowSeconds = 3600) =>
      withTenantTx(db.app, t, (c) => runTaint(c, p, run, windowSeconds));
    expect(await taint(who(t), "run-1")).toEqual({ tainted: true });
    expect(await taint(who(t), "run-2")).toEqual({ tainted: true });
    expect(await taint(who(t, "bob"), "run-3")).toEqual({ tainted: false });
    // Run 1 itself stays tainted; another run of the principal only within the window.
    await withTenantTx(db.app, t, (c) =>
      c.query("UPDATE principal_taint SET tainted_at = now() - interval '2 hours' WHERE tenant_id = $1", [t]),
    );
    expect(await taint(who(t), "run-2")).toEqual({ tainted: false });
    expect(await taint(who(t), "run-1")).toEqual({ tainted: true });
  });

  it("M5-15 (invariant review 1): taint follows the user who read, even on a run id another user created", async () => {
    const t = await tenant();
    await withTenantTx(db.app, t, (c) => markRunTainted(c, who(t, "alice"), "shared"));
    // Bob reuses Alice's run id for a tainting read, then switches to a new run id.
    await withTenantTx(db.app, t, (c) => markRunTainted(c, who(t, "bob"), "shared"));
    expect(await withTenantTx(db.app, t, (c) => runTaint(c, who(t, "bob"), "fresh", 3600))).toEqual({ tainted: true });
  });

  it("M5-15 (code review 1): a new tainting read after the window taints the principal again", async () => {
    const t = await tenant();
    await withTenantTx(db.app, t, (c) => markRunTainted(c, who(t), "run-1"));
    await withTenantTx(db.app, t, (c) =>
      c.query("UPDATE principal_taint SET tainted_at = now() - interval '2 hours' WHERE tenant_id = $1", [t]),
    );
    expect(await withTenantTx(db.app, t, (c) => runTaint(c, who(t), "run-2", 3600))).toEqual({ tainted: false });
    await withTenantTx(db.app, t, (c) => markRunTainted(c, who(t), "run-3"));
    expect(await withTenantTx(db.app, t, (c) => runTaint(c, who(t), "run-2", 3600))).toEqual({ tainted: true });
  });

  it("M5-15 (code review 9): taint is still recorded for an agent with no agents row (no run row is possible)", async () => {
    const t = `p${++n}`;
    await seedBareTenant(db.app, t);
    await withTenantTx(db.app, t, (c) => markRunTainted(c, who(t), "run-1"));
    expect(await withTenantTx(db.app, t, (c) => runTaint(c, who(t), "run-2", 3600))).toEqual({ tainted: true });
  });

  it("M5-14 (code review 17): a tenant's audit holds only the rules that can apply to it", async () => {
    const t = await tenant();
    const cfg = config(
      "  - { id: s, match: {}, action: draft }\n  - { id: other, match: { principal: { tenant: zz-other, user: 'ceo@other.example' } }, action: deny }\n",
    );
    await withTenantTx(db.app, t, (c) => registerPolicyVersion(c, t, cfg, "ops"));
    const [change] = await events(db.app, t, "policy.changed");
    expect(JSON.stringify(change)).not.toContain("ceo@other.example");
  });

  it("M5-14 (code review 21): a hand-built config with a rule without match is config_invalid", async () => {
    const t = await tenant();
    const cfg = config("  - { id: a, match: {}, action: draft }\n");
    const broken = { ...cfg, policies: [{ id: "a", mode: "enforce", action: "draft" }] } as unknown as GateConfig;
    await expect(withTenantTx(db.app, t, (c) => registerPolicyVersion(c, t, broken, "ops"))).rejects.toMatchObject({
      code: "config_invalid",
    });
  });

  it("M5-14 (code review 16): a previous version whose body no longer matches its sha is a conflict", async () => {
    const t = await tenant();
    const { version } = await withTenantTx(db.app, t, (c) =>
      registerPolicyVersion(c, t, config("  - { id: a, match: {}, action: draft }\n"), "ops"),
    );
    await db.owner.query("UPDATE policy_versions SET body = '{}' WHERE tenant_id = $1 AND id = $2", [t, version]);
    await expect(
      withTenantTx(db.app, t, (c) =>
        registerPolicyVersion(c, t, config("  - { id: a, match: {}, action: deny }\n"), "ops"),
      ),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("M5-14 (code review 9): a stored version with the same id but another body is a conflict", async () => {
    const t = await tenant();
    const cfg = config("  - { id: a, match: {}, action: draft }\n");
    const { version } = await withTenantTx(db.app, t, (c) => registerPolicyVersion(c, t, cfg, "ops"));
    await db.owner.query("UPDATE policy_versions SET body = '{}', sha = $3 WHERE tenant_id = $1 AND id = $2", [
      t,
      version,
      "0".repeat(64),
    ]);
    await expect(withTenantTx(db.app, t, (c) => registerPolicyVersion(c, t, cfg, "ops"))).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("M5-15 (invariant review 10): for an agent with no agents row the run stays tainted after the window", async () => {
    const t = `p${++n}`;
    await seedBareTenant(db.app, t);
    await withTenantTx(db.app, t, (c) => markRunTainted(c, who(t), "run-1"));
    await withTenantTx(db.app, t, (c) =>
      c.query("UPDATE principal_taint SET tainted_at = now() - interval '2 hours' WHERE tenant_id = $1", [t]),
    );
    const taint = (run: string) => withTenantTx(db.app, t, (c) => runTaint(c, who(t), run, 3600));
    expect(await taint("run-1")).toEqual({ tainted: true });
    expect(await taint("run-2")).toEqual({ tainted: false });
  });

  it("M5-15 (code review 14): taint is stamped when it is marked, not when the transaction began", async () => {
    const t = await tenant();
    const started = await withTenantTx(db.app, t, async (c) => {
      const s = await c.query<{ t: Date }>("SELECT now() AS t");
      await c.query("SELECT pg_sleep(1.2)");
      await markRunTainted(c, who(t), "run-1");
      return s.rows[0]?.t as Date;
    });
    // Both stamps: the run's own and the principal's, which sets the cross-run window (invariant review 15).
    for (const table of ["run_taint", "principal_taint"]) {
      const r = await withTenantTx(db.app, t, (c) =>
        c.query<{ at: Date }>(`SELECT tainted_at AS at FROM ${table} WHERE tenant_id = $1`, [t]),
      );
      const at = r.rows[0]?.at;
      expect(at).toBeInstanceOf(Date);
      expect((at as Date).getTime() - started.getTime()).toBeGreaterThan(1000);
    }
  });

  it("M5-15 (code review 16): marking taint takes the tenant audit lock first, like any write", async () => {
    const t = await tenant();
    const held = await withTenantTx(db.app, t, async (c) => {
      await markRunTainted(c, who(t), "run-1");
      const r = await c.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted",
      );
      return r.rows[0]?.n;
    });
    expect(held).toBeGreaterThan(0);
  });

  it("M5-15 (code review 18): an empty user id is stored apart from no user", async () => {
    const t = await tenant();
    await withTenantTx(db.app, t, (c) => markRunTainted(c, who(t, ""), "run-1"));
    // Code review 30: the agent's own calls count every principal's taint, so the separation is checked in storage.
    const keys = await withTenantTx(db.app, t, (c) =>
      c.query<{ k: string }>("SELECT user_key AS k FROM principal_taint WHERE tenant_id = $1", [t]),
    );
    expect(keys.rows.map((r) => r.k)).not.toContain("");
    expect(await withTenantTx(db.app, t, (c) => runTaint(c, who(t, "bob"), "run-2", 3600))).toEqual({ tainted: false });
  });

  it.each([undefined, 0, -5, 1.5])("M5-15 (code review 24): a taint window of %s is invalid_argument", async (w) => {
    const t = await tenant();
    await expect(
      withTenantTx(db.app, t, (c) => runTaint(c, who(t), "run-1", w as unknown as number)),
    ).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("M5-15 (code review 30): switching between the agent's own and a delegated principal does not clear taint", async () => {
    const t = await tenant();
    const taint = (p: Principal, run: string) => withTenantTx(db.app, t, (c) => runTaint(c, p, run, 3600));
    await withTenantTx(db.app, t, (c) => markRunTainted(c, who(t, "alice"), "run-1"));
    // The agent acting for itself may carry what it read for alice.
    expect(await taint(who(t, null), "run-2")).toEqual({ tainted: true });
    // Another user is still a separate principal (invariant review 1).
    expect(await taint(who(t, "bob"), "run-3")).toEqual({ tainted: false });
    const t2 = await tenant();
    await withTenantTx(db.app, t2, (c) => markRunTainted(c, who(t2, null), "run-1"));
    // The agent's own tainting read counts for every user it then acts for.
    expect(await withTenantTx(db.app, t2, (c) => runTaint(c, who(t2, "alice"), "run-2", 3600))).toEqual({
      tainted: true,
    });
  });

  it("M5-15 (code review 30): a very long user id can be marked tainted", async () => {
    const t = await tenant();
    // Random hex does not compress, so the raw id would overflow the btree index row.
    const long = randomBytes(4000).toString("hex");
    await withTenantTx(db.app, t, (c) => markRunTainted(c, who(t, long), "run-1"));
    expect(await withTenantTx(db.app, t, (c) => runTaint(c, who(t, long), "run-2", 3600))).toEqual({ tainted: true });
  });

  it("M5-15: a principal without a user is its own principal", async () => {
    const t = await tenant();
    await withTenantTx(db.app, t, (c) => markRunTainted(c, who(t, null), "run-1"));
    expect(await withTenantTx(db.app, t, (c) => runTaint(c, who(t, null), "run-9", 3600))).toEqual({ tainted: true });
    // Code review 30: the agent's own tainting read counts for the users it then acts for.
    expect(await withTenantTx(db.app, t, (c) => runTaint(c, who(t, "alice"), "run-9", 3600))).toEqual({
      tainted: true,
    });
  });

  it("M5-16: taint and versions in tenant A are not visible in tenant B", async () => {
    const a = await tenant();
    const b = await tenant();
    await withTenantTx(db.app, a, (c) => markRunTainted(c, who(a), "run-1"));
    await withTenantTx(db.app, a, (c) =>
      registerPolicyVersion(c, a, config("  - { id: x, match: {}, action: draft }\n"), "ops"),
    );
    expect(await withTenantTx(db.app, b, (c) => runTaint(c, who(b), "run-1", 3600))).toEqual({ tainted: false });
    // RLS itself, not only the app filter (invariant review 2): no tenant filter in these queries.
    const seen = await withTenantTx(db.app, b, async (c) => ({
      taint: (await c.query("SELECT count(*)::int AS n FROM principal_taint")).rows[0]?.n,
      runTaint: (await c.query("SELECT count(*)::int AS n FROM run_taint")).rows[0]?.n,
      runs: (await c.query("SELECT count(*)::int AS n FROM run_state")).rows[0]?.n,
      versions: (await c.query("SELECT count(*)::int AS n FROM policy_versions")).rows[0]?.n,
    }));
    // run_taint added (invariant review 15).
    expect(seen).toEqual({ taint: 0, runTaint: 0, runs: 0, versions: 0 });
  });
});
