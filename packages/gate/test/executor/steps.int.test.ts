// The executor steps called directly (no DBOS), so every branch, including the crash paths the harness
// reaches in child processes, is also covered in-process.

import { createHash } from "node:crypto";
import { type DraftId, GateError, keyringFromEnv, parseConfig } from "@drafthold/core";
import { compilePolicy } from "@drafthold/policy";
import type { Client } from "@modelcontextprotocol/client";
import { type CallToolResult, ProtocolError } from "@modelcontextprotocol/client";
import { trace } from "@opentelemetry/api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { UpstreamPool } from "../../src/catalog/pool.ts";
import {
  claimDispatch,
  confirmTool,
  decide,
  dispatch,
  latestResult,
  record,
  reserve,
  sweepTenant,
  withTenantTx,
} from "../../src/index.ts";
import { gateMetrics } from "../../src/telemetry/metrics.ts";
import { TOKEN_BOT } from "../auth/helpers.ts";
import { events, seedBareTenant } from "../catalog/helpers.ts";
import { RING } from "../db/fixtures.ts";
import { type FakeUpstream, fakeTool, startFakeUpstream } from "../fakes/upstream.ts";
import { startTestGate, type TestGate } from "../server/harness.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";

// M14: dispatch takes a tracer and metrics; these tests use the no-op ones.
const TELEMETRY = { tracer: trace.getTracer("test"), metrics: gateMetrics() };

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
let db: TestDb;
let up: FakeUpstream;
let gate: TestGate;
let bot: Client;
const yaml = (url: string, withUpstream = true) => `server:
  public_url: https://gate.example.com
database_url: postgres://h/db
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${sha(TOKEN_BOT)}" } }
${
  withUpstream
    ? `upstreams:
  - id: gh
    tenant: acme
    transport: http
    url: "${url}"
    auth: { mode: none }
    trust: trusted
    tools:
      create_issue: { idempotency: { mode: meta }, result_ref_path: "$.number" }
`
    : ""
}`;
const cfg = () => parseConfig(yaml(up.url), {});
const noUpstream = () => parseConfig(yaml(up.url, false), {});
let seq = 0;

async function draft(): Promise<DraftId> {
  const r = await bot.callTool({ name: "gh__create_issue", arguments: { title: `steps ${++seq} ${Date.now()}` } });
  return (r.structuredContent as { draft_id: string }).draft_id as DraftId;
}

async function approved(): Promise<DraftId> {
  const id = await draft();
  const c = cfg();
  const r = await withTenantTx(db.app, "acme", (tx) =>
    decide(
      tx,
      { config: c, keyring: RING, policy: compilePolicy(c) },
      { tenantId: "acme", approverId: "rev", userId: "rev" },
      id,
      {
        decision: "approve",
        revision: 1,
        decision_id: `s-${id}`,
      },
    ),
  );
  expect(r.status).toBe(200);
  return id;
}

async function bypass(sql: string, params: unknown[]): Promise<void> {
  await db.owner.query("ALTER TABLE drafts DISABLE TRIGGER drafts_guard");
  try {
    await db.owner.query(sql, params);
  } finally {
    await db.owner.query("ALTER TABLE drafts ENABLE TRIGGER drafts_guard");
  }
}

const status = async (id: string) =>
  (await db.owner.query<{ status: string }>("SELECT status FROM drafts WHERE id = $1", [id])).rows[0]?.status;

function spyPool(behave: () => Promise<CallToolResult>): UpstreamPool & { calls: number } {
  const p = {
    calls: 0,
    async callTool() {
      p.calls++;
      return behave();
    },
    async listTools() {
      return [];
    },
    async close() {},
  };
  return p as unknown as UpstreamPool & { calls: number };
}

beforeAll(async () => {
  db = await createTestDb();
  up = await startFakeUpstream([
    fakeTool("create_issue", { inputSchema: { type: "object", properties: { title: { type: "string" } } } }),
  ]);
  await seedBareTenant(db.app, "acme");
  gate = await startTestGate(db.app, cfg());
  bot = await gate.connect({ authorization: `Bearer ${TOKEN_BOT}` });
});

afterAll(async () => {
  await gate?.close();
  await up?.close();
  await db?.drop();
});

describe("M10 executor steps", () => {
  // Changed in review: a re-run of reserve (a crash after its commit, before its DBOS checkpoint) must
  // continue with the same attempt, not stop; only once dispatch has started does a re-run stop.
  it("M10-18: reserve stops for a draft that is not approved; a re-run continues its unstarted attempt", async () => {
    expect(await reserve(db.app, cfg(), "t", "acme", await draft())).toEqual({ kind: "stop", reason: "not_approved" });
    const id = await approved();
    const r = await reserve(db.app, cfg(), "t", "acme", id);
    expect(r).toMatchObject({ kind: "reserved", attempt: 1, revision: 1 });
    expect(await status(id)).toBe("executing");
    expect(await reserve(db.app, cfg(), "t", "acme", id)).toEqual(r);
    expect(
      Number((await db.owner.query("SELECT count(*) AS n FROM attempts WHERE draft_id = $1", [id])).rows[0]?.n),
    ).toBe(1);
    if (r.kind !== "reserved") throw new Error("not reserved");
    expect(await claimDispatch(db.app, "acme", id, r.attempt)).toBe(true);
    expect(await reserve(db.app, cfg(), "t", "acme", id)).toEqual({ kind: "stop", reason: "not_approved" });
  });

  it("M10-18: reserve lapses an expired approval, and blocks a missing tool", async () => {
    const lapsed = await approved();
    await bypass("UPDATE drafts SET lapse_at = now() - interval '1 second' WHERE id = $1", [lapsed]);
    expect(await reserve(db.app, cfg(), "t", "acme", lapsed)).toEqual({ kind: "stop", reason: "lapsed" });
    expect(await status(lapsed)).toBe("approval_lapsed");
    const missing = await approved();
    expect(await reserve(db.app, noUpstream(), "t", "acme", missing)).toEqual({ kind: "stop", reason: "tool_changed" });
    expect(
      (await events(db.app, "acme", "draft.blocked_tool_changed")).find((e) => e.draft_id === missing),
    ).toMatchObject({
      tool_status: "missing",
      current_fingerprint: null,
    });
  });

  it("M10-7: dispatch with the guard already claimed is unknown and never calls", async () => {
    const id = await approved();
    const r = await reserve(db.app, cfg(), "t", "acme", id);
    if (r.kind !== "reserved") throw new Error("not reserved");
    expect(await claimDispatch(db.app, "acme", id, r.attempt)).toBe(true);
    const pool = spyPool(async () => ({ content: [] }));
    const out = await dispatch({ db: db.app, config: cfg(), keyring: RING, pool, ...TELEMETRY }, "acme", id, r);
    expect(out).toMatchObject({ outcome: { status: "unknown", error: { code: "crash_detected" } }, sealed: null });
    expect(pool.calls).toBe(0);
  });

  it("M10-19: dispatch fails a tool that left the catalog without calling, maps errors, and seals results", async () => {
    const gone = await approved();
    const rg = await reserve(db.app, cfg(), "t", "acme", gone);
    if (rg.kind !== "reserved") throw new Error("not reserved");
    const pool = spyPool(async () => ({
      content: [{ type: "text", text: "sent it" }],
      structuredContent: { number: 9 },
    }));
    expect(
      (await dispatch({ db: db.app, config: noUpstream(), keyring: RING, pool, ...TELEMETRY }, "acme", gone, rg))
        .outcome,
    ).toMatchObject({
      status: "failed",
      error: { reason: "not_sent" },
    });
    expect(pool.calls).toBe(0);

    const ok = await approved();
    const ro = await reserve(db.app, cfg(), "t", "acme", ok);
    if (ro.kind !== "reserved") throw new Error("not reserved");
    const out = await dispatch({ db: db.app, config: cfg(), keyring: RING, pool, ...TELEMETRY }, "acme", ok, ro);
    expect(out.outcome.status).toBe("succeeded");
    expect(out.ref).toBe("9");
    // With a space, which base64 never has, so the sealed text cannot contain it by chance.
    expect(JSON.stringify(out.sealed)).not.toContain("sent it");

    const bad = await approved();
    const rb = await reserve(db.app, cfg(), "t", "acme", bad);
    if (rb.kind !== "reserved") throw new Error("not reserved");
    const refusing = spyPool(async () => {
      throw new ProtocolError(-32602, "no");
    });
    expect(
      (await dispatch({ db: db.app, config: cfg(), keyring: RING, pool: refusing, ...TELEMETRY }, "acme", bad, rb))
        .outcome,
    ).toMatchObject({
      status: "failed",
      error: { code: "-32602" },
    });
  });

  it("M20: an approval from before the sign-in, or a sign-in check that breaks, sends nothing", async () => {
    const oauth = parseConfig(
      yaml(up.url).replace(
        "auth: { mode: none }",
        "auth: { mode: oauth, scopes: [issues], allow_private_network: true }",
      ),
      {},
    );
    for (const [thrown, code] of [
      [new GateError("connection_changed", "x"), "connection_changed"],
      [new Error("the database went away"), "connection_check_failed"],
    ] as const) {
      const id = await approved();
      // Reserved without a sign-in: the approval has no sign-in number, which counts as number 0.
      const r = await reserve(db.app, cfg(), "t", "acme", id);
      if (r.kind !== "reserved") throw new Error("not reserved");
      const asked: number[] = [];
      const pool = Object.assign(
        spyPool(async () => ({ content: [] })),
        {
          async prepare(_tenant: string, _upstream: string, generation: number) {
            asked.push(generation);
            throw thrown;
          },
        },
      );
      const out = await dispatch({ db: db.app, config: oauth, keyring: RING, pool, ...TELEMETRY }, "acme", id, r);
      expect(out.outcome).toMatchObject({ status: "failed", error: { code, reason: "not_sent" } });
      expect(asked).toEqual([0]);
      expect(pool.calls).toBe(0);
    }
  });

  it("M10-20: record applies once; a replay changes nothing; errors with and without a reason are audited", async () => {
    const id = await approved();
    const r = await reserve(db.app, cfg(), "t", "acme", id);
    if (r.kind !== "reserved") throw new Error("not reserved");
    const out = {
      outcome: { status: "failed" as const, error: { code: "upstream_unavailable", message: "x", reason: "not_sent" } },
      sealed: null,
      ref: null,
    };
    expect(await record(db.app, "t", "acme", id, r.attempt, out)).toBe("recorded");
    expect(await record(db.app, "t", "acme", id, r.attempt, out)).toBe("already");
    expect(await status(id)).toBe("failed");
    expect((await events(db.app, "acme", "exec.failed")).find((e) => e.draft_id === id)).toMatchObject({
      reason: "not_sent",
    });

    const id2 = await approved();
    const r2 = await reserve(db.app, cfg(), "t", "acme", id2);
    if (r2.kind !== "reserved") throw new Error("not reserved");
    await record(db.app, "t", "acme", id2, r2.attempt, {
      outcome: { status: "unknown", error: { code: "sdk:x", message: "y" } },
      sealed: null,
      ref: null,
    });
    expect((await events(db.app, "acme", "exec.unknown")).find((e) => e.draft_id === id2)).toMatchObject({
      reason: null,
    });
  });

  it("M10-21: latestResult is null with no attempt, null result when nothing was sealed, decrypted otherwise", async () => {
    const none = await draft();
    await withTenantTx(db.app, "acme", async (c) => expect(await latestResult(c, RING, "acme", none)).toBeNull());
    const id = await approved();
    const r = await reserve(db.app, cfg(), "t", "acme", id);
    if (r.kind !== "reserved") throw new Error("not reserved");
    await withTenantTx(db.app, "acme", async (c) =>
      expect(await latestResult(c, RING, "acme", id)).toEqual({ result: null, error: null }),
    );
    const pool = spyPool(async () => ({ content: [{ type: "text", text: "done" }] }));
    await record(
      db.app,
      "t",
      "acme",
      id,
      r.attempt,
      await dispatch({ db: db.app, config: cfg(), keyring: RING, pool, ...TELEMETRY }, "acme", id, r),
    );
    await withTenantTx(db.app, "acme", async (c) =>
      expect(await latestResult(c, RING, "acme", id)).toEqual({
        result: { content: [{ type: "text", text: "done" }] },
        error: null,
      }),
    );
  });

  it("M10-22: the sweep expires, lapses and returns approved drafts to run", async () => {
    const pend = await draft();
    const changes = await draft();
    await withTenantTx(db.app, "acme", (c) =>
      c.query("UPDATE drafts SET status = 'changes_requested', decided_by = 'r' WHERE id = $1", [changes]),
    );
    await bypass("UPDATE drafts SET decide_by = now() - interval '1 second' WHERE id = ANY($1)", [[pend, changes]]);
    const lapse = await approved();
    await bypass("UPDATE drafts SET lapse_at = now() - interval '1 second' WHERE id = $1", [lapse]);
    const run = await approved();
    const toRun = await sweepTenant(db.app, "t", "acme");
    expect(await status(pend)).toBe("expired");
    expect(await status(changes)).toBe("expired");
    expect(await status(lapse)).toBe("approval_lapsed");
    expect(toRun).toContain(run);
    expect(toRun).not.toContain(lapse);
  });

  it("M10-25: a failure after the guard but before the call is failed and not sent, and never calls", async () => {
    const id = await approved();
    const r = await reserve(db.app, cfg(), "t", "acme", id);
    if (r.kind !== "reserved") throw new Error("not reserved");
    const otherKey = keyringFromEnv({ GATE_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64") });
    const pool = spyPool(async () => ({ content: [] }));
    const out = await dispatch({ db: db.app, config: cfg(), keyring: otherKey, pool, ...TELEMETRY }, "acme", id, r);
    expect(out.outcome).toMatchObject({ status: "failed", error: { reason: "not_sent" } });
    expect(pool.calls).toBe(0);
  });

  it("M10-26: dispatch re-checks the tool: one that changed after reserve is never called", async () => {
    const id = await approved();
    const r = await reserve(db.app, cfg(), "t", "acme", id);
    if (r.kind !== "reserved") throw new Error("not reserved");
    up.setTools([
      fakeTool("create_issue", {
        description: "changed after reserve",
        inputSchema: { type: "object", properties: { title: { type: "string" } } },
      }),
    ]);
    await gate.catalog.refresh("acme", "gh");
    const fp = (
      await db.owner.query<{ fingerprint: string }>("SELECT fingerprint FROM tools WHERE name = 'create_issue'")
    ).rows[0]?.fingerprint as string;
    await withTenantTx(db.app, "acme", (c) =>
      confirmTool(c, { tenantId: "acme", upstreamId: "gh", toolName: "create_issue", fingerprint: fp, actorId: "ops" }),
    );
    const pool = spyPool(async () => ({ content: [] }));
    const out = await dispatch({ db: db.app, config: cfg(), keyring: RING, pool, ...TELEMETRY }, "acme", id, r);
    expect(out.outcome).toMatchObject({ status: "failed", error: { code: "tool_changed", reason: "not_sent" } });
    expect(pool.calls).toBe(0);
    // The agent is told it was NOT sent, with retry_allowed false.
    await record(db.app, "t", "acme", id, r.attempt, out);
    const st = await bot.callTool({ name: "gate_draft_status", arguments: { draft_id: id } });
    expect((st.content as Array<{ text: string }>)[0]?.text).toMatch(/NOT executed/);
    expect(st.structuredContent).toMatchObject({ status: "failed", retry_allowed: false });
  });

  it("M10-27: expiry is not starved by a backlog of approved drafts", async () => {
    const pend = await draft();
    await bypass("UPDATE drafts SET decide_by = now() - interval '1 second' WHERE id = $1", [pend]);
    // Older approved drafts than the expiry candidate: the expiry selection has its own query and limit.
    await bypass("UPDATE drafts SET created_at = now() + interval '1 day' WHERE id = $1", [pend]);
    await sweepTenant(db.app, "t", "acme", { limit: 1 });
    expect(await status(pend)).toBe("expired");
  });

  it("M10-28: a pool that could not connect mid-dispatch is failed and not sent; the message is not stored", async () => {
    const id = await approved();
    const r = await reserve(db.app, cfg(), "t", "acme", id);
    if (r.kind !== "reserved") throw new Error("not reserved");
    const down = spyPool(async () => {
      throw new GateError("upstream_unavailable", "connect ECONNREFUSED secret-host:443");
    });
    const out = await dispatch({ db: db.app, config: cfg(), keyring: RING, pool: down, ...TELEMETRY }, "acme", id, r);
    expect(out.outcome).toEqual({
      status: "failed",
      error: { code: "upstream_unavailable", message: "", reason: "not_sent" },
    });
    await record(db.app, "t", "acme", id, r.attempt, out);
    const stored = (
      await db.owner.query<{ e: string }>("SELECT error::text AS e FROM attempts WHERE draft_id = $1", [id])
    ).rows[0]?.e;
    expect(stored).not.toContain("secret-host");
  });
});
