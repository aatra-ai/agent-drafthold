import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AuditInput,
  appendAudit,
  exportAudit,
  GENESIS_HASH,
  getDraft,
  lockAuditChain,
  transitionDraftAudited,
  verifyChain,
  verifyExport,
  withTenantTx,
} from "../../src/index.ts";
import { newPendingDraft, seedTenant } from "../db/fixtures.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
  for (const t of ["acme", "globex", "chain2", "conc-a", "conc-b", "redact", "txn"]) await seedTenant(db.app, t);
});
afterAll(async () => db.drop());

const ev = (tenantId: string, over: Partial<AuditInput> = {}): AuditInput => ({
  tenantId,
  event: "tool.changed",
  actorType: "system",
  actorId: "system",
  payload: { n: 1 },
  ...over,
});

async function sqlState(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
    return undefined;
  } catch (e) {
    return (e as { code?: string }).code;
  }
}

describe("audit chain", () => {
  it("M2-7: appends link from the genesis hash and verify", async () => {
    const rows = [];
    for (let i = 1; i <= 3; i++)
      rows.push(await withTenantTx(db.app, "acme", (c) => appendAudit(c, ev("acme", { payload: { i } }))));
    expect(rows.map((r) => r.chainSeq)).toEqual([1, 2, 3]);
    expect(rows[0]?.prevHash).toBe(GENESIS_HASH);
    expect(rows[1]?.prevHash).toBe(rows[0]?.hash);
    expect(rows[2]?.prevHash).toBe(rows[1]?.hash);
    expect(await withTenantTx(db.app, "acme", (c) => verifyChain(c, "acme"))).toEqual({
      ok: true,
      count: 3,
      headHash: rows[2]?.hash,
    });
  });

  it("M2-8: a changed byte or a deleted event breaks verification at that event", async () => {
    for (let i = 1; i <= 3; i++)
      await withTenantTx(db.app, "chain2", (c) => appendAudit(c, ev("chain2", { payload: { i } })));
    // Tamper as the owner (superuser), which is what an attacker with database access would do.
    await db.owner.query("update audit_events set payload = '{\"i\": 7}' where tenant_id = 'chain2' and chain_seq = 2");
    let r = await withTenantTx(db.app, "chain2", (c) => verifyChain(c, "chain2"));
    expect(r).toMatchObject({ ok: false, brokenAt: 2 });
    await db.owner.query("update audit_events set payload = '{\"i\": 2}' where tenant_id = 'chain2' and chain_seq = 2");
    expect(await withTenantTx(db.app, "chain2", (c) => verifyChain(c, "chain2"))).toMatchObject({ ok: true });
    await db.owner.query("delete from audit_events where tenant_id = 'chain2' and chain_seq = 2");
    r = await withTenantTx(db.app, "chain2", (c) => verifyChain(c, "chain2"));
    expect(r).toMatchObject({ ok: false, brokenAt: 2 });
  });

  it("M2-9: concurrent appends keep one contiguous chain per tenant", async () => {
    await Promise.all([
      ...Array.from({ length: 20 }, (_, i) =>
        withTenantTx(db.app, "conc-a", (c) => appendAudit(c, ev("conc-a", { payload: { i } }))),
      ),
      ...Array.from({ length: 10 }, (_, i) =>
        withTenantTx(db.app, "conc-b", (c) => appendAudit(c, ev("conc-b", { payload: { i } }))),
      ),
    ]);
    expect(await withTenantTx(db.app, "conc-a", (c) => verifyChain(c, "conc-a"))).toMatchObject({
      ok: true,
      count: 20,
    });
    expect(await withTenantTx(db.app, "conc-b", (c) => verifyChain(c, "conc-b"))).toMatchObject({
      ok: true,
      count: 10,
    });
  });

  it.each([
    ["UPDATE", "update audit_events set actor_id = 'x'"],
    ["DELETE", "delete from audit_events"],
    ["TRUNCATE", "truncate audit_events"],
  ])("M2-10: %s on audit_events is refused for gate_app, also through an owner login", async (_label, sql) => {
    await withTenantTx(db.app, "acme", (c) => appendAudit(c, ev("acme")));
    expect(await sqlState(withTenantTx(db.app, "acme", (c) => c.query(sql)))).toBe("42501");
    expect(await sqlState(withTenantTx(db.owner, "acme", (c) => c.query(sql)))).toBe("42501");
  });

  it("M2-11: another tenant sees none of the events, and its own chain is unaffected", async () => {
    await withTenantTx(db.app, "acme", (c) => appendAudit(c, ev("acme")));
    const seen = await withTenantTx(db.app, "globex", (c) =>
      c.query("select 1 from audit_events where tenant_id = 'acme'"),
    );
    expect(seen.rowCount).toBe(0);
    await withTenantTx(db.app, "globex", (c) => appendAudit(c, ev("globex")));
    expect(await withTenantTx(db.app, "globex", (c) => verifyChain(c, "globex"))).toMatchObject({ ok: true, count: 1 });
  });

  it("M2-12: bodies are redacted before they are written; mode none drops them", async () => {
    const payload = {
      args: { password: ["hunter2", "PLAIN"].join("-"), card: { number: "4111-PLAIN" }, note: "fine" },
      // Built at runtime so the test file holds nothing token-shaped for the secret scan.
      result: { api_key: ["sk", "PLAIN"].join("-") },
    };
    await withTenantTx(db.app, "redact", (c) =>
      appendAudit(c, ev("redact", { event: "exec.started", payload }), {
        mode: "redacted",
        paths: ["$.args.card.number"],
      }),
    );
    await withTenantTx(db.app, "redact", (c) =>
      appendAudit(c, ev("redact", { event: "exec.started", payload }), { mode: "none" }),
    );
    const raw = await db.owner.query("select payload from audit_events where tenant_id = 'redact' order by chain_seq");
    expect(JSON.stringify(raw.rows)).not.toContain("PLAIN");
    expect(raw.rows[0].payload).toEqual({
      args: { password: "[REDACTED]", card: { number: "[REDACTED]" }, note: "fine" },
      result: { api_key: "[REDACTED]" },
    });
    expect(raw.rows[1].payload).toEqual({});
    expect(await withTenantTx(db.app, "redact", (c) => verifyChain(c, "redact"))).toMatchObject({ ok: true, count: 2 });
  });

  it("M2-12 (review 1): mode none keeps before/after, drops bodies at any depth and non-object payloads", async () => {
    await withTenantTx(db.app, "redact", async (c) => {
      await appendAudit(c, ev("redact", { event: "policy.changed", payload: { before: { v: 1 }, after: { v: 2 } } }), {
        mode: "none",
      });
      await appendAudit(
        c,
        ev("redact", { event: "exec.started", payload: { attempt: { result: { card: "4111-NESTED" } }, n: 1 } }),
        {
          mode: "none",
        },
      );
      await appendAudit(c, ev("redact", { event: "exec.started", payload: [{ args: { card: "4111-ARRAY" } }] }), {
        mode: "none",
      });
    });
    const raw = await db.owner.query(
      "select payload from audit_events where tenant_id = 'redact' order by chain_seq desc limit 3",
    );
    expect(raw.rows.map((r) => r.payload).reverse()).toEqual([
      { before: { v: 1 }, after: { v: 2 } },
      { attempt: {}, n: 1 },
      {},
    ]);
  });

  it("M2-12 (review 3): mode none keeps policy text inside before/after; downstream_ref is redacted like the rest", async () => {
    await withTenantTx(db.app, "redact", async (c) => {
      await appendAudit(
        c,
        ev("redact", {
          event: "policy.changed",
          payload: { before: { match: { args: "amount > 100" } }, after: { match: { args: "amount > 10" } } },
        }),
        { mode: "none" },
      );
      await appendAudit(
        c,
        ev("redact", {
          event: "exec.succeeded",
          payload: { downstream_ref: { id: "cs_1", client_secret: "cs_secret_x" } },
        }),
      );
    });
    const raw = await db.owner.query(
      "select payload from audit_events where tenant_id = 'redact' order by chain_seq desc limit 2",
    );
    expect(raw.rows.map((r) => r.payload).reverse()).toEqual([
      { before: { match: { args: "amount > 100" } }, after: { match: { args: "amount > 10" } } },
      { downstream_ref: { id: "cs_1", client_secret: "[REDACTED]" } },
    ]);
  });

  it("M4 D9: mode none keeps tool.changed before/after whole (a tool schema may have a property named args)", async () => {
    const def = { name: "run", inputSchema: { type: "object", properties: { args: { type: "array" } } } };
    const payload = {
      change: "changed",
      upstream_id: "github",
      tool: "run",
      before: { fingerprint: "a".repeat(64), definition: def },
      after: { fingerprint: "b".repeat(64), definition: { ...def, description: "v2" } },
    };
    await withTenantTx(db.app, "redact", (c) =>
      appendAudit(c, ev("redact", { event: "tool.changed", payload }), { mode: "none" }),
    );
    const raw = await db.owner.query(
      "select payload from audit_events where tenant_id = 'redact' order by chain_seq desc limit 1",
    );
    expect(raw.rows[0].payload).toEqual(payload);
  });

  it("M2-12 (review 3): mode none drops bodies inside before/after of events other than policy and config changes", async () => {
    await withTenantTx(db.app, "redact", (c) =>
      appendAudit(
        c,
        ev("redact", {
          event: "draft.edited",
          payload: { before: { args: { a: 1 }, n: 1 }, after: { args: { a: 2 }, n: 2 } },
        }),
        {
          mode: "none",
        },
      ),
    );
    const raw = await db.owner.query(
      "select payload from audit_events where tenant_id = 'redact' order by chain_seq desc limit 1",
    );
    expect(raw.rows[0].payload).toEqual({ before: { n: 1 }, after: { n: 2 } });
  });

  it.each([
    ["a Date", new Date(0)],
    ["a Buffer", Buffer.from("hi")],
  ])("M2-6 (review 3): a whole payload that is %s is rejected in every mode", async (_label, payload) => {
    for (const mode of ["redacted", "full", "none"] as const) {
      const err = await withTenantTx(db.app, "redact", (c) =>
        appendAudit(c, ev("redact", { event: "exec.started", payload: payload as never }), { mode }),
      ).catch((e: unknown) => e);
      expect((err as { code: string }).code, mode).toBe("invalid_json_value");
    }
  });

  it("M2-9 (review 3): lockAuditChain refuses a bad or different tenant", async () => {
    for (const t of ["Acme ", "globex"]) {
      const err = await withTenantTx(db.app, "acme", (c) => lockAuditChain(c, t)).catch((e: unknown) => e);
      expect((err as { code: string }).code).toBe("invalid_argument");
    }
  });

  it("M2-12 (review 2): mode none does not flatten non-JSON objects; they are rejected", async () => {
    const err = await withTenantTx(db.app, "redact", (c) =>
      appendAudit(c, ev("redact", { event: "exec.started", payload: { when: new Date(0) } as never }), {
        mode: "none",
      }),
    ).catch((e: unknown) => e);
    expect((err as { code: string }).code).toBe("invalid_json_value");
  });

  it("M2-13 (review 1): a __proto__ key in a payload is stored as data and the chain verifies", async () => {
    const payload = JSON.parse('{"args":{"__proto__":"kept","a":1}}');
    await withTenantTx(db.app, "redact", (c) => appendAudit(c, ev("redact", { event: "exec.started", payload })));
    const raw = await db.owner.query(
      "select payload from audit_events where tenant_id = 'redact' order by chain_seq desc limit 1",
    );
    expect(JSON.stringify(raw.rows[0].payload)).toContain('"__proto__":"kept"');
    expect(await withTenantTx(db.app, "redact", (c) => verifyChain(c, "redact"))).toMatchObject({ ok: true });
  });

  it("M2-11 (review 1): verifying or exporting another tenant's chain from this tenant's transaction is refused", async () => {
    const calls: Array<(c: PoolClient) => Promise<unknown>> = [
      (c) => verifyChain(c, "globex"),
      (c) => exportAudit(c, "globex"),
    ];
    for (const call of calls) {
      const err = await withTenantTx(db.app, "acme", (c) => call(c)).catch((e: unknown) => e);
      expect((err as { code: string }).code).toBe("invalid_argument");
    }
  });

  it("M2-9 (review 1): appends outside READ COMMITTED are refused", async () => {
    const c = await db.app.connect();
    try {
      await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await c.query("SET LOCAL ROLE gate_app");
      await c.query("SELECT set_config('gate.tenant_id', 'acme', true)");
      const err = await appendAudit(c, ev("acme")).catch((e: unknown) => e);
      expect((err as { code: string }).code).toBe("invalid_argument");
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  });

  it("M2-7 (review 1): event times never go backwards within a chain", async () => {
    const rows = [];
    for (let i = 0; i < 5; i++) rows.push(await withTenantTx(db.app, "acme", (c) => appendAudit(c, ev("acme"))));
    for (let i = 1; i < rows.length; i++) expect((rows[i]?.at ?? "") >= (rows[i - 1]?.at ?? "")).toBe(true);
  });

  it("M2-14: an export verifies offline and its proof matches verifyChain", async () => {
    const lines = await withTenantTx(db.app, "acme", (c) => exportAudit(c, "acme"));
    const live = await withTenantTx(db.app, "acme", (c) => verifyChain(c, "acme"));
    expect(verifyExport(lines)).toEqual(live);
    expect(live.ok).toBe(true);
  });
});

describe("transitionDraftAudited", () => {
  const approve = { event: "draft.approved" as const, actorType: "approver" as const, actorId: "alice" };

  it("M2-13: a successful change writes its event in the same transaction", async () => {
    const d = await newPendingDraft(db.app, "txn");
    const r = await withTenantTx(db.app, "txn", (c) =>
      transitionDraftAudited(
        c,
        {
          tenantId: "txn",
          draftId: d.id,
          from: "pending",
          to: "approved",
          set: { approvedRevision: 1, decidedBy: "alice", policyVersion: "p1" },
        },
        approve,
      ),
    );
    expect(r.ok).toBe(true);
    const events = await db.owner.query(
      "select event, draft_id from audit_events where tenant_id = 'txn' and draft_id = $1",
      [d.id],
    );
    expect(events.rows).toEqual([{ event: "draft.approved", draft_id: d.id }]);
  });

  it("M2-13: a lost race appends nothing", async () => {
    const d = await newPendingDraft(db.app, "txn");
    const r = await withTenantTx(db.app, "txn", (c) =>
      transitionDraftAudited(c, { tenantId: "txn", draftId: d.id, from: "approved", to: "executing" }, approve),
    );
    expect(r).toEqual({ ok: false, current: "pending" });
    const events = await db.owner.query("select 1 from audit_events where draft_id = $1", [d.id]);
    expect(events.rowCount).toBe(0);
  });

  it("M2-13 (review 1): an invalid event payload is refused before the status change runs", async () => {
    const d = await newPendingDraft(db.app, "txn");
    const err = await withTenantTx(db.app, "txn", async (c) => {
      const r = await transitionDraftAudited(
        c,
        {
          tenantId: "txn",
          draftId: d.id,
          from: "pending",
          to: "approved",
          set: { approvedRevision: 1, decidedBy: "alice", policyVersion: "p1" },
        },
        { ...approve, payload: { bad: Number.NaN } },
      ).catch((e: unknown) => e);
      // The caller swallows the error; nothing may have changed.
      const row = await getDraft(c, "txn", d.id);
      return { r, status: row?.status };
    });
    expect((err.r as { code: string }).code).toBe("invalid_json_value");
    expect(err.status).toBe("pending");
  });

  it("M2-13: if the audit append fails, the status change rolls back with it", async () => {
    const d = await newPendingDraft(db.app, "txn");
    const err = await withTenantTx(db.app, "txn", (c) =>
      transitionDraftAudited(
        c,
        {
          tenantId: "txn",
          draftId: d.id,
          from: "pending",
          to: "approved",
          set: { approvedRevision: 1, decidedBy: "alice", policyVersion: "p1" },
        },
        // Postgres jsonb cannot store a NUL character: the INSERT fails after the UPDATE succeeded.
        { ...approve, payload: { note: `a${String.fromCharCode(0)}b` } },
      ),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((await withTenantTx(db.app, "txn", (c) => getDraft(c, "txn", d.id)))?.status).toBe("pending");
  });
});
