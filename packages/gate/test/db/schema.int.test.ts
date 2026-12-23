import { readdirSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TRANSITIONS, withTenantTx } from "../../src/index.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";
import { dbmate, MIGRATIONS_DIR } from "../setup/global-pg.ts";
import { newPendingDraft, seedTenant } from "./fixtures.ts";

const GATE_TABLES = [
  "agents",
  "attempts",
  "audit_events",
  "decisions",
  "draft_comments",
  "draft_revisions",
  "draft_status_transitions",
  "drafts",
  // M12 (migration 10): the notification outbox.
  "notifications",
  "notify_cursor",
  "policy_versions",
  "principal_taint",
  "reconciliations",
  "run_state",
  "run_taint",
  "tenants",
  "tools",
  // M20 (migration 13): OAuth sign-ins to upstreams.
  "upstream_auth_flows",
  "upstream_connections",
  "upstreams",
];

async function sqlState(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
    return undefined;
  } catch (e) {
    return (e as { code?: string }).code;
  }
}

describe("migrations", () => {
  let empty: TestDb;
  beforeAll(async () => {
    empty = await createTestDb({ empty: true });
  });
  afterAll(async () => empty.drop());

  async function tables(): Promise<string[]> {
    const r = await empty.owner.query<{ t: string }>(
      "select table_name as t from information_schema.tables where table_schema = 'public' and table_name <> 'schema_migrations' order by 1",
    );
    return r.rows.map((x) => x.t);
  }

  it("M1-6: dbmate up, down (all), up all succeed; down leaves no gate tables", async () => {
    const count = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).length;
    expect(count).toBeGreaterThan(0);
    dbmate(empty.ownerUrl, "up");
    expect(await tables()).toEqual(GATE_TABLES);
    for (let i = 0; i < count; i++) dbmate(empty.ownerUrl, "down");
    expect(await tables()).toEqual([]);
    dbmate(empty.ownerUrl, "up");
    expect(await tables()).toEqual(GATE_TABLES);
  });
});

describe("schema", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb();
    await seedTenant(db.app, "acme");
    // Tenant `sweep`: 3,000 drafts, few of them due, so the planner has real statistics (M1-19).
    await seedTenant(db.app, "sweep");
    await db.owner.query(`
      insert into drafts (id, tenant_id, agent_id, upstream_id, tool, side_effect_class, tool_fingerprint, status,
                          decide_by, execute_within, policy_version)
      select 'd_' || lpad(i::text, 22, '0'), 'sweep', 'bot', 'github', 't', 'x', repeat('a', 64), 'pending',
             now() + (case when i % 100 = 0 then interval '-1 hour' else interval '1 day' end), interval '1 hour', 'p1'
      from generate_series(1, 3000) i`);
    await db.owner.query(`
      insert into draft_revisions (tenant_id, draft_id, revision_no, author_type, author_id, args_enc, args_hash)
      select 'sweep', id, 1, 'agent', 'bot', '{"v":1,"kid":"x","iv":"x","tag":"x","ct":"x"}', repeat('b', 64)
      from drafts where tenant_id = 'sweep'`);
    await db.owner.query(
      "update drafts set status = 'changes_requested', decided_by = 'alice' where tenant_id = 'sweep' and right(id, 2) in ('01', '02')",
    );
    await db.owner.query(`update drafts set status = 'approved', approved_revision = 1, decided_by = 'alice', approved_policy_version = 'p1'
                          where tenant_id = 'sweep' and right(id, 2) in ('03', '04')`);
    await db.owner.query("update drafts set status = 'executing' where tenant_id = 'sweep' and right(id, 2) = '04'");
    await db.owner.query("analyze drafts");
  });
  afterAll(async () => db.drop());

  it("M1-7: the database transition table equals TRANSITIONS", async () => {
    const r = await db.app.query<{ f: string; t: string }>(
      "select from_status as f, to_status as t from draft_status_transitions",
    );
    const fromDb = r.rows.map((x) => `${x.f}->${x.t}`).sort();
    const fromTs = Object.entries(TRANSITIONS)
      .flatMap(([f, ts]) => ts.map((t) => `${f}->${t}`))
      .sort();
    expect(fromDb).toEqual(fromTs);
  });

  it("M1-8: a direct UPDATE to a disallowed status is refused by the trigger", async () => {
    const d = await newPendingDraft(db.app, "acme");
    const state = await sqlState(
      withTenantTx(db.app, "acme", (c) => c.query("update drafts set status = 'succeeded' where id = $1", [d.id])),
    );
    expect(state).toBe("23514");
  });

  it("M1-8: a temp table cannot shadow the transition table for the trigger", async () => {
    const d = await newPendingDraft(db.app, "acme");
    const state = await sqlState(
      withTenantTx(db.app, "acme", async (c) => {
        await c.query("create temp table draft_status_transitions (from_status text, to_status text) on commit drop");
        await c.query("insert into draft_status_transitions values ('pending', 'succeeded')");
        await c.query("update drafts set status = 'succeeded' where id = $1", [d.id]);
      }),
    );
    expect(state).toBe("23514");
  });

  it.each([
    [
      "approved_revision without a status change",
      "approved",
      "update drafts set approved_revision = null where id = $1",
    ],
    [
      "tool_fingerprint while pending",
      "pending",
      `update drafts set tool_fingerprint = '${"c".repeat(64)}' where id = $1`,
    ],
    ["policy_version while approved", "approved", "update drafts set policy_version = 'p2' where id = $1"],
    ["the tool", "pending", "update drafts set tool = 'delete_repo' where id = $1"],
    ["the run id", "pending", "update drafts set run_id = 'other-run' where id = $1"],
    ["current_revision outside a revise", "pending", "update drafts set current_revision = 2 where id = $1"],
    [
      "decided_at without a decision",
      "approved",
      "update drafts set decided_at = now() + interval '10 years' where id = $1",
    ],
    ["decided_by without a decision", "approved", "update drafts set decided_by = 'mallory' where id = $1"],
    ["execute_within", "approved", "update drafts set execute_within = null where id = $1"],
    ["decide_by", "pending", "update drafts set decide_by = null where id = $1"],
    ["lapse_at directly", "approved", "update drafts set lapse_at = now() + interval '1 year' where id = $1"],
    ["approve without binding a revision", "pending", "update drafts set status = 'approved' where id = $1"],
  ])("M1-8 (review 1): a direct UPDATE cannot change %s", async (_label, status, sql) => {
    const d = await newPendingDraft(db.app, "acme", {
      executeWithinSeconds: 600,
      decideBy: new Date(Date.now() + 86_400_000),
    });
    if (status === "approved") {
      await withTenantTx(db.app, "acme", (c) =>
        c.query(
          "update drafts set status = 'approved', approved_revision = 1, decided_by = 'alice', approved_policy_version = 'p1' where id = $1",
          [d.id],
        ),
      );
    }
    expect(await sqlState(withTenantTx(db.app, "acme", (c) => c.query(sql, [d.id])))).toBe("23514");
  });

  it("M1-8 (review 2): an approval must bind the current revision, not an older one", async () => {
    const d = await newPendingDraft(db.app, "acme");
    const err = await withTenantTx(db.app, "acme", async (c) => {
      await c.query("update drafts set status = 'changes_requested', decided_by = 'alice' where id = $1", [d.id]);
      await c.query(
        `insert into draft_revisions (tenant_id, draft_id, revision_no, author_type, author_id, args_enc, args_hash)
           select tenant_id, draft_id, 2, author_type, author_id, args_enc, args_hash from draft_revisions where draft_id = $1`,
        [d.id],
      );
      await c.query("update drafts set status = 'pending', current_revision = 2 where id = $1", [d.id]);
      await c.query(
        "update drafts set status = 'approved', approved_revision = 1, decided_by = 'alice', approved_policy_version = 'p1' where id = $1",
        [d.id],
      );
    }).catch((e: { code?: string; message?: string }) => e);
    expect(err).toMatchObject({ code: "23514", message: "an approval must bind the current revision" });
  });

  it("M1-8 (review 3): approval stamps decided_at with the database clock and lapse_at = now + execute_within", async () => {
    const d = await newPendingDraft(db.app, "acme", { executeWithinSeconds: 3600 });
    // A caller-supplied decided_at (10 years ahead) is ignored: the approval cannot be stretched.
    await withTenantTx(db.app, "acme", (c) =>
      c.query(
        "update drafts set status = 'approved', approved_revision = 1, decided_by = 'alice', decided_at = now() + interval '10 years', approved_policy_version = 'p1' where id = $1",
        [d.id],
      ),
    );
    const r = await db.owner.query<{ lag: number; window: number }>(
      `select extract(epoch from (now() - decided_at))::float8 as lag, extract(epoch from (lapse_at - decided_at))::float8 as window
       from drafts where id = $1`,
      [d.id],
    );
    expect(Math.abs(r.rows[0]?.lag ?? 1e9)).toBeLessThan(60);
    expect(r.rows[0]?.window).toBe(3600);
  });

  it("M1-8 (review 3): a re-approval records the new approver and a fresh lapse window", async () => {
    const d = await newPendingDraft(db.app, "acme", { executeWithinSeconds: 1 });
    await withTenantTx(db.app, "acme", async (c) => {
      await c.query(
        "update drafts set status = 'approved', approved_revision = 1, decided_by = 'alice', approved_policy_version = 'p1' where id = $1",
        [d.id],
      );
      await c.query("update drafts set status = 'approval_lapsed' where id = $1", [d.id]);
    });
    // Let the first approval's 1-second window pass, so a stale lapse_at would already be in the past.
    await db.owner.query("select pg_sleep(1.2)");
    await withTenantTx(db.app, "acme", (c) =>
      c.query(
        "update drafts set status = 'approved', decided_by = 'bob', approved_policy_version = 'p2' where id = $1",
        [d.id],
      ),
    );
    const r = await db.owner.query("select decided_by, lapse_at > now() as fresh from drafts where id = $1", [d.id]);
    expect(r.rows[0]).toEqual({ decided_by: "bob", fresh: true });
  });

  it.each([
    [
      "approve with no approver",
      "pending",
      "update drafts set status = 'approved', approved_revision = 1, approved_policy_version = 'p1' where id = $1",
    ],
    [
      "change the tool fingerprint on a first approval",
      "pending",
      `update drafts set status = 'approved', approved_revision = 1, decided_by = 'a', approved_policy_version = 'p1', tool_fingerprint = '${"c".repeat(64)}' where id = $1`,
    ],
    [
      "approve with no policy version",
      "pending",
      "update drafts set status = 'approved', approved_revision = 1, decided_by = 'a' where id = $1",
    ],
  ])("M1-8 (review 3): a direct UPDATE cannot %s", async (_label, _status, sql) => {
    const d = await newPendingDraft(db.app, "acme");
    expect(await sqlState(withTenantTx(db.app, "acme", (c) => c.query(sql, [d.id])))).toBe("23514");
  });

  it.each([
    [
      "re-approve a lapsed approval without naming the approver",
      "approval_lapsed",
      "update drafts set status = 'approved', approved_policy_version = 'p2' where id = $1",
    ],
    [
      "re-approve a lapsed approval without binding a policy version",
      "approval_lapsed",
      "update drafts set status = 'approved', decided_by = 'bob' where id = $1",
    ],
    [
      "approve a revised draft on the change-requester's name",
      "revised",
      "update drafts set status = 'approved', approved_revision = 2, approved_policy_version = 'p2' where id = $1",
    ],
  ])("M1-8 (review 4): a decision cannot reuse the previous decision's fields: %s", async (_label, setup, sql) => {
    const d = await newPendingDraft(db.app, "acme", { executeWithinSeconds: 60 });
    await withTenantTx(db.app, "acme", async (c) => {
      if (setup === "approval_lapsed") {
        await c.query(
          "update drafts set status = 'approved', approved_revision = 1, decided_by = 'alice', approved_policy_version = 'p1' where id = $1",
          [d.id],
        );
        await c.query("update drafts set status = 'approval_lapsed' where id = $1", [d.id]);
      } else {
        await c.query(
          "update drafts set status = 'changes_requested', decided_by = 'alice', decision_reason = 'fix' where id = $1",
          [d.id],
        );
        await c.query(
          `insert into draft_revisions (tenant_id, draft_id, revision_no, author_type, author_id, args_enc, args_hash)
           select tenant_id, draft_id, 2, author_type, author_id, args_enc, args_hash from draft_revisions where draft_id = $1`,
          [d.id],
        );
        await c.query("update drafts set status = 'pending', current_revision = 2 where id = $1", [d.id]);
      }
    });
    expect(await sqlState(withTenantTx(db.app, "acme", (c) => c.query(sql, [d.id])))).toBe("23514");
  });

  it("M1-9 (review 3): decision fields cannot be pre-filled at insert", async () => {
    const d = await withTenantTx(db.app, "acme", async (c) => {
      await c.query(
        `insert into drafts (id, tenant_id, agent_id, upstream_id, tool, side_effect_class, tool_fingerprint, status,
           decided_by, decided_at, decision_reason, approved_revision)
         values ('d_CCCCCCCCCCCCCCCCCCCCCC', 'acme', 'bot', 'github', 't', 'x', $1, 'pending', 'mallory', now(), 'r', 1)`,
        ["b".repeat(64)],
      );
      return c.query(
        "select decided_by, decided_at, decision_reason, approved_revision from drafts where id = 'd_CCCCCCCCCCCCCCCCCCCCCC'",
      );
    });
    expect(d.rows[0]).toEqual({ decided_by: null, decided_at: null, decision_reason: null, approved_revision: null });
  });

  it("M1-12 (review 2): every tenant table forces row-level security, so even the owner is subject to it", async () => {
    const r = await db.owner.query<{ relname: string; force: boolean; rls: boolean }>(
      `select c.relname, c.relforcerowsecurity as force, c.relrowsecurity as rls
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'r' and c.relname not in ('schema_migrations', 'draft_status_transitions')
       order by 1`,
    );
    expect(r.rows.length).toBeGreaterThan(10);
    for (const row of r.rows)
      expect({ t: row.relname, rls: row.rls, force: row.force }).toEqual({ t: row.relname, rls: true, force: true });
  });

  it("M1-8 (review 1): binding fields change only on the edges that set them", async () => {
    const d = await newPendingDraft(db.app, "acme");
    await withTenantTx(db.app, "acme", async (c) => {
      await c.query("update drafts set status = 'changes_requested', decided_by = 'alice' where id = $1", [d.id]);
      // Revise: changes_requested -> pending with the next revision (the revision row comes from M7).
      await c.query(
        `insert into draft_revisions (tenant_id, draft_id, revision_no, author_type, author_id, args_enc, args_hash)
         select tenant_id, draft_id, 2, author_type, author_id, args_enc, args_hash from draft_revisions where draft_id = $1`,
        [d.id],
      );
      await c.query("update drafts set status = 'pending', current_revision = 2 where id = $1", [d.id]);
      await c.query(
        "update drafts set status = 'approved', approved_revision = 2, approved_policy_version = 'p1', decided_by = 'alice' where id = $1",
        [d.id],
      );
      await c.query("update drafts set status = 'blocked_tool_changed' where id = $1", [d.id]);
      await c.query(
        `update drafts set status = 'approved', tool_fingerprint = '${"d".repeat(64)}', decided_by = 'bob', approved_policy_version = 'p2' where id = $1`,
        [d.id],
      );
    });
    const r = await db.owner.query(
      "select status, current_revision, approved_revision, tool_fingerprint from drafts where id = $1",
      [d.id],
    );
    expect(r.rows[0]).toEqual({
      status: "approved",
      current_revision: 2,
      approved_revision: 2,
      tool_fingerprint: "d".repeat(64),
    });
  });

  it("M1-9: a draft cannot be inserted with a status other than pending", async () => {
    const state = await sqlState(
      withTenantTx(db.app, "acme", (c) =>
        c.query(
          `insert into drafts (id, tenant_id, agent_id, upstream_id, tool, side_effect_class, tool_fingerprint, status)
           values ('d_BBBBBBBBBBBBBBBBBBBBBB', 'acme', 'bot', 'github', 't', 'x', $1, 'approved')`,
          ["b".repeat(64)],
        ),
      ),
    );
    expect(state).toBe("23514");
  });

  it.each([
    ["DELETE", "delete from drafts"],
    ["TRUNCATE", "truncate drafts"],
    ["CREATE TABLE", "create table evil (x int)"],
    ["UPDATE append-only decisions", "update decisions set actor_id = 'x'"],
    ["UPDATE append-only draft_revisions", "update draft_revisions set rationale = 'x'"],
    ["write the transition table", "insert into draft_status_transitions values ('pending', 'succeeded')"],
  ])("M1-18: gate_app cannot %s", async (_label, sql) => {
    expect(await sqlState(withTenantTx(db.app, "acme", (c) => c.query(sql)))).toBe("42501");
  });

  it.each([
    ["pending expiry", "status = 'pending' and decide_by < now()", "drafts_waiting_decide_by"],
    ["changes_requested expiry", "status = 'changes_requested' and decide_by < now()", "drafts_waiting_decide_by"],
    ["approval lapse", "status = 'approved' and lapse_at < now()", "drafts_approved_lapse_at"],
  ])(
    "M1-19: the %s sweep, run as gate_app on a realistic table, uses its partial index",
    async (_label, where, index) => {
      const plan = await withTenantTx(db.app, "sweep", (c) =>
        c.query<{ "QUERY PLAN": string }>(`explain select id from drafts where ${where}`),
      );
      expect(plan.rows.map((x) => x["QUERY PLAN"]).join("\n")).toContain(index);
    },
  );
});

void pg;
