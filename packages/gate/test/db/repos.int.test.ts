import { hashJson } from "@drafthold/core";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDraft,
  getDraft,
  getRevisionArgs,
  recordDecision,
  transitionDraft,
  withTenantTx,
} from "../../src/index.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";
import { draftInput, newPendingDraft, RING, seedTenant } from "./fixtures.ts";

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
  await seedTenant(db.app, "acme");
  await seedTenant(db.app, "globex");
});
afterAll(async () => db.drop());

async function sqlState(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
    return undefined;
  } catch (e) {
    return (e as { code?: string }).code;
  }
}

describe("transitionDraft (guarded CAS)", () => {
  it("M1-10: 20 concurrent pending -> approved: exactly one wins", async () => {
    const d = await newPendingDraft(db.app, "acme");
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        withTenantTx(db.app, "acme", (c) =>
          transitionDraft(c, {
            tenantId: "acme",
            draftId: d.id,
            from: "pending",
            to: "approved",
            set: { approvedRevision: 1, decidedBy: "alice", policyVersion: "p1" },
          }),
        ),
      ),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const lost = results.filter((r) => !r.ok);
    expect(lost).toHaveLength(19);
    for (const r of lost) expect(r).toEqual({ ok: false, current: "approved" });
    const row = await withTenantTx(db.app, "acme", (c) => getDraft(c, "acme", d.id));
    expect(row?.status).toBe("approved");
    expect(row?.approvedRevision).toBe(1);
  });

  it("M1-11: a stale `from` loses and changes nothing", async () => {
    const d = await newPendingDraft(db.app, "acme");
    const r = await withTenantTx(db.app, "acme", (c) =>
      transitionDraft(c, { tenantId: "acme", draftId: d.id, from: "approved", to: "executing" }),
    );
    expect(r).toEqual({ ok: false, current: "pending" });
    const row = await withTenantTx(db.app, "acme", (c) => getDraft(c, "acme", d.id));
    expect(row?.status).toBe("pending");
    expect(row?.updatedAt.getTime()).toBe(d.updatedAt.getTime());
  });
});

describe("tenant isolation", () => {
  it("M1-12: another tenant, or no tenant, sees zero rows (repos and raw SQL as gate_app)", async () => {
    const d = await newPendingDraft(db.app, "acme");
    expect(await withTenantTx(db.app, "globex", (c) => getDraft(c, "globex", d.id))).toBeNull();
    // The app filter is the second layer: asking for acme's draft while in globex's context finds nothing.
    expect(await withTenantTx(db.app, "globex", (c) => getDraft(c, "acme", d.id))).toBeNull();
    const raw = await withTenantTx(db.app, "globex", (c) => c.query("select id from drafts where id = $1", [d.id]));
    expect(raw.rowCount).toBe(0);
    const c = await db.app.connect();
    try {
      for (const t of ["drafts", "draft_revisions", "agents", "upstreams", "tenants"]) {
        const r = await c.query(`select 1 from ${t}`);
        expect(r.rowCount, t).toBe(0);
      }
    } finally {
      c.release();
    }
  });

  it("M1-13: in tenant A's context, writing a row for tenant B is refused", async () => {
    const state = await sqlState(
      withTenantTx(db.app, "acme", (c) =>
        c.query("insert into agents (tenant_id, id, name, auth_kind) values ('globex', 'sneaky', 'S', 'bearer')"),
      ),
    );
    expect(state).toBe("42501");
  });

  it("M1-14: a draft cannot reference another tenant's agent", async () => {
    // Tenant `initech` has no agent `bot`; acme and globex do. The composite key keeps it in-tenant.
    // initech gets upstream `github`, so only the agent foreign key can fail.
    await withTenantTx(db.app, "initech", async (c) => {
      await c.query("insert into tenants (id, name) values ('initech', 'I')");
      await c.query(
        "insert into upstreams (tenant_id, id, transport, endpoint, auth_mode) values ('initech', 'github', 'http', 'https://x.test', 'none')",
      );
    });
    const state = await sqlState(withTenantTx(db.app, "initech", (c) => createDraft(c, RING, draftInput("initech"))));
    expect(state).toBe("23503");
  });

  it("M1-12 (review 1): a login that owns the tables still gets RLS and gate_app's grants inside withTenantTx", async () => {
    // db.owner is the superuser that ran the migrations: the single-DATABASE_URL deployment.
    const d = await newPendingDraft(db.app, "acme");
    expect(
      await withTenantTx(db.owner, "globex", (c) => c.query("select id from drafts where id = $1", [d.id])),
    ).toMatchObject({
      rowCount: 0,
    });
    expect(
      await sqlState(withTenantTx(db.owner, "acme", (c) => c.query("delete from drafts where id = $1", [d.id]))),
    ).toBe("42501");
  });
});

describe("drafts and revisions", () => {
  it("M1-15 (review 1): invalid args fail without naming their keys", async () => {
    const err = await withTenantTx(db.app, "acme", (c) =>
      createDraft(c, RING, draftInput("acme", { args: { customer_ssn_4111: Number.NaN } as never })),
    ).catch((e: unknown) => e);
    expect((err as { code: string }).code).toBe("invalid_json_value");
    expect(String((err as Error).message)).not.toContain("customer_ssn_4111");
  });

  it("M1-16 (review 1): a dedupe_key is per agent, and a reuse with different content is a conflict", async () => {
    await withTenantTx(db.app, "acme", (c) =>
      c.query("insert into agents (tenant_id, id, name, auth_kind) values ('acme', 'other', 'O', 'bearer')"),
    );
    const mine = await withTenantTx(db.app, "acme", (c) =>
      createDraft(c, RING, draftInput("acme", { dedupeKey: "k-2" })),
    );
    const theirs = await withTenantTx(db.app, "acme", (c) =>
      createDraft(c, RING, draftInput("acme", { dedupeKey: "k-2", agentId: "other" })),
    );
    expect(theirs.created).toBe(true);
    expect(theirs.draft.id).not.toBe(mine.draft.id);
    const err = await withTenantTx(db.app, "acme", (c) =>
      createDraft(c, RING, draftInput("acme", { dedupeKey: "k-2", args: { repo: "a/b", title: "different" } })),
    ).catch((e: unknown) => e);
    expect((err as { code: string }).code).toBe("conflict");
    // Same agent, key and args, but a different end user: also a conflict.
    for (const over of [{ userId: "bob" }]) {
      const e2 = await withTenantTx(db.app, "acme", (c) =>
        createDraft(c, RING, draftInput("acme", { dedupeKey: "k-2", ...over })),
      ).catch((e: unknown) => e);
      expect((e2 as { code: string }).code).toBe("conflict");
    }
  });

  it("M1-11 (review 2): a blocked draft is re-approved through transitionDraft with the new fingerprint", async () => {
    const d = await newPendingDraft(db.app, "acme");
    const fp2 = "f".repeat(64);
    const r = await withTenantTx(db.app, "acme", async (c) => {
      await transitionDraft(c, {
        tenantId: "acme",
        draftId: d.id,
        from: "pending",
        to: "approved",
        set: { approvedRevision: 1, decidedBy: "alice", policyVersion: "p1" },
      });
      await transitionDraft(c, { tenantId: "acme", draftId: d.id, from: "approved", to: "blocked_tool_changed" });
      return transitionDraft(c, {
        tenantId: "acme",
        draftId: d.id,
        from: "blocked_tool_changed",
        to: "approved",
        set: { toolFingerprint: fp2, policyVersion: "p2", decidedBy: "bob" },
      });
    });
    expect(r.ok && r.draft.toolFingerprint).toBe(fp2);
    expect(r.ok && r.draft.approvedPolicyVersion).toBe("p2");
  });

  it("M1-16 (review 3): a retry after re-confirmation (tool fingerprint changed since) is still a replay", async () => {
    const first = await withTenantTx(db.app, "acme", (c) =>
      createDraft(c, RING, draftInput("acme", { dedupeKey: "k-3" })),
    );
    const retry = await withTenantTx(db.app, "acme", (c) =>
      createDraft(c, RING, draftInput("acme", { dedupeKey: "k-3", toolFingerprint: "e".repeat(64) })),
    );
    expect(retry).toEqual({ created: false, draft: first.draft });
  });

  it("M1-11 (review 5): the creation policy version survives a revise; the approval binds its own", async () => {
    const d = await newPendingDraft(db.app, "acme", { policyVersion: "p-create" });
    const approved = await withTenantTx(db.app, "acme", (c) =>
      transitionDraft(c, {
        tenantId: "acme",
        draftId: d.id,
        from: "pending",
        to: "approved",
        set: { approvedRevision: 1, decidedBy: "alice", policyVersion: "p-approve" },
      }),
    );
    expect(approved.ok && [approved.draft.policyVersion, approved.draft.approvedPolicyVersion]).toEqual([
      "p-create",
      "p-approve",
    ]);
  });

  it("M1-10 (review 2): a transaction that hit an error inside fn is reported as failed, not committed", async () => {
    const d = await newPendingDraft(db.app, "acme");
    const err = await withTenantTx(db.app, "acme", async (c) => {
      await transitionDraft(c, { tenantId: "acme", draftId: d.id, from: "pending", to: "withdrawn" });
      // fn swallows a SQL error and resolves; Postgres turns the COMMIT into a ROLLBACK.
      await c.query("select 1/0").catch(() => undefined);
      return "done";
    }).catch((e: unknown) => e);
    expect((err as { code: string }).code).toBe("transaction_aborted");
    expect((await withTenantTx(db.app, "acme", (c) => getDraft(c, "acme", d.id)))?.status).toBe("pending");
  });

  it("M1-15: args are stored encrypted, hashed canonically, and bound to their revision", async () => {
    const args = { repo: "a/b", body: "card 4111-SECRET-PLAINTEXT" };
    const d = await newPendingDraft(db.app, "acme", { args });
    const raw = await db.owner.query("select * from draft_revisions where draft_id = $1", [d.id]);
    expect(JSON.stringify(raw.rows)).not.toContain("SECRET-PLAINTEXT");
    expect(raw.rows[0].args_hash).toBe(hashJson(args));
    expect(await withTenantTx(db.app, "acme", (c) => getRevisionArgs(c, RING, "acme", d.id, 1))).toEqual(args);
    // Copy revision 1's envelope into a revision 2 row: the AAD no longer matches, so decryption fails closed.
    await db.owner.query(
      `insert into draft_revisions (tenant_id, draft_id, revision_no, author_type, author_id, args_enc, args_hash)
       select tenant_id, draft_id, 2, author_type, author_id, args_enc, args_hash from draft_revisions where draft_id = $1`,
      [d.id],
    );
    const err = await withTenantTx(db.app, "acme", (c) => getRevisionArgs(c, RING, "acme", d.id, 2)).catch((e) => e);
    expect(err.code).toBe("crypto_decrypt_failed");
  });

  it("M1-16: the same dedupe_key returns the first draft and stores one row", async () => {
    const first = await withTenantTx(db.app, "acme", (c) =>
      createDraft(c, RING, draftInput("acme", { dedupeKey: "k-1" })),
    );
    const second = await withTenantTx(db.app, "acme", (c) =>
      createDraft(c, RING, draftInput("acme", { dedupeKey: "k-1" })),
    );
    expect(first.created).toBe(true);
    expect(second).toEqual({ created: false, draft: first.draft });
    const n = await db.owner.query("select count(*)::int as n from drafts where dedupe_key = 'k-1'");
    expect(n.rows[0].n).toBe(1);
  });

  it("M1-17: a decision_id is recorded once", async () => {
    const d = await newPendingDraft(db.app, "acme");
    const decision = {
      id: "dec-1",
      tenantId: "acme",
      draftId: d.id,
      revisionNo: 1,
      actorId: "alice",
      decision: "approve" as const,
      argsHash: hashJson({ repo: "a/b", title: "hello" }),
      toolFingerprint: d.toolFingerprint,
      policyVersion: "p1",
    };
    expect(await withTenantTx(db.app, "acme", (c) => recordDecision(c, decision))).toEqual({ recorded: true });
    expect(await withTenantTx(db.app, "acme", (c) => recordDecision(c, decision))).toEqual({ recorded: false });
    // The same id for different content is a conflict, not a replay.
    const err = await withTenantTx(db.app, "acme", (c) => recordDecision(c, { ...decision, decision: "reject" })).catch(
      (e: unknown) => e,
    );
    expect((err as { code: string }).code).toBe("conflict");
    const n = await db.owner.query("select count(*)::int as n from decisions where id = 'dec-1'");
    expect(n.rows[0].n).toBe(1);
    // Gate invariant 7: an approve decision binds a policy version.
    const noPolicy = await withTenantTx(db.app, "acme", (c) =>
      recordDecision(c, { ...decision, id: "dec-2", policyVersion: null }),
    ).catch((e: unknown) => e);
    expect((noPolicy as { code: string }).code).toBe("invalid_argument");
  });
});

void pg;
