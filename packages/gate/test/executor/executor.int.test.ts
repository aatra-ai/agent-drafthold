import { createHash } from "node:crypto";
import { type DraftId, idempotencyKey, parseConfig } from "@drafthold/core";
import { compilePolicy } from "@drafthold/policy";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { claimDispatch } from "../../src/executor/steps.ts";
import { confirmTool, createCatalog, createExecutor, decide, withTenantTx } from "../../src/index.ts";
import { TOKEN_BOT } from "../auth/helpers.ts";
import { events, seedBareTenant } from "../catalog/helpers.ts";
import { RING } from "../db/fixtures.ts";
import { type FakeUpstream, fakeTool, startFakeUpstream } from "../fakes/upstream.ts";
import { startTestGate, type TestGate } from "../server/harness.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const REV = ["dha", "execApproverToken0123456789abcdefghijklmno"].join("_");
const obj = (properties: Record<string, { type: string }>, required: string[] = []) => ({
  type: "object" as const,
  properties,
  required,
});

let db: TestDb;
let up: FakeUpstream;
let gate: TestGate;
let base: string;
let bot: Client;
const REVIEWER = { tenantId: "acme", approverId: "rev", userId: "rev" };

function toolsList(over: Record<string, string> = {}) {
  return [
    fakeTool("transfer", {
      inputSchema: obj({ amount: { type: "integer" } }, ["amount"]),
      ...(over.transfer ? { description: over.transfer } : {}),
    }),
    fakeTool("create_issue", { inputSchema: obj({ title: { type: "string" } }, ["title"]) }),
    fakeTool("payout", { inputSchema: obj({ amount: { type: "integer" } }) }),
    fakeTool("label_issue", {
      inputSchema: obj({ label: { type: "string" } }),
      ...(over.label_issue ? { description: over.label_issue } : {}),
    }),
  ];
}

const config = (url: string, extraTools = "") =>
  parseConfig(
    `server:
  public_url: https://gate.example.com
database_url: postgres://h/db
drafts: { decide_by_seconds: 3600, execute_within_seconds: 900 }
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${sha(TOKEN_BOT)}" } }
approvers:
  - { id: rev, tenant: acme, user_id: rev, auth: { kind: bearer, token_hash: "${sha(REV)}" } }
upstreams:
  - id: gh
    tenant: acme
    transport: http
    url: "${url}"
    auth: { mode: none }
    trust: trusted
    tools:
      transfer: { idempotency: { mode: meta }, result_ref_path: "$.number" }
      payout: { idempotency: { mode: arg, name: request_id } }
${extraTools}`,
    {},
  );

async function draft(name: string, args: Record<string, unknown>): Promise<DraftId> {
  const r = await bot.callTool({ name, arguments: args });
  const id = (r.structuredContent as { draft_id?: string } | undefined)?.draft_id;
  if (!id) throw new Error(JSON.stringify(r));
  return id as DraftId;
}

/** Approves through the HTTP API (which enqueues on the executor). */
async function approveApi(id: string, args_final?: Record<string, unknown>) {
  const res = await fetch(`${base}/api/drafts/${id}/decision`, {
    method: "POST",
    headers: { authorization: `Bearer ${REV}`, "content-type": "application/json" },
    body: JSON.stringify({
      decision: "approve",
      revision: 1,
      decision_id: `d-${id}-${Math.random()}`,
      ...(args_final ? { args_final } : {}),
    }),
  });
  expect(res.status).toBe(200);
}

/** Approves without enqueuing (as if the process died between commit and enqueue). */
async function approveQuietly(id: DraftId) {
  const r = await withTenantTx(db.app, "acme", (c) =>
    decide(c, { config: config(up.url), keyring: RING, policy: compilePolicy(config(up.url)) }, REVIEWER, id, {
      decision: "approve",
      revision: 1,
      decision_id: `q-${id}`,
    }),
  );
  expect(r.status).toBe(200);
}

const draftRow = async (id: string) =>
  (await db.owner.query<{ status: string }>("SELECT status FROM drafts WHERE id = $1", [id])).rows[0]?.status;

async function waitStatus(id: string, want: string[], ms = 20_000): Promise<string> {
  const end = Date.now() + ms;
  for (;;) {
    const s = (await draftRow(id)) ?? "";
    if (want.includes(s) || Date.now() > end) return s;
    await new Promise((r) => setTimeout(r, 100));
  }
}

const callsTo = (name: string) => up.calls.filter((c) => c.name === name);

beforeAll(async () => {
  db = await createTestDb();
  up = await startFakeUpstream(toolsList());
  await seedBareTenant(db.app, "acme");
  gate = await startTestGate(db.app, config(up.url), undefined, { executor: { ownerUrl: db.ownerUrl } });
  base = gate.url.replace(/\/mcp$/, "");
  bot = await gate.connect({ authorization: `Bearer ${TOKEN_BOT}` });
});

afterAll(async () => {
  await gate?.close();
  await up?.close();
  await db?.drop();
});

describe("M10 executor", () => {
  it("M10-3: a header injection setting stops startup", async () => {
    const bad = config(up.url).upstreams[0];
    const cfg = {
      ...config(up.url),
      upstreams: [{ ...bad, tools: { transfer: { idempotency: { mode: "header", name: "Idem" } } } }],
    };
    const catalog = createCatalog({ db: db.app, keyring: RING, config: cfg as never });
    await expect(
      createExecutor({
        db: db.app,
        config: cfg as never,
        keyring: RING,
        catalog,
        systemDatabaseUrl: "postgres://unused/x",
        executorId: "x",
        sweepEveryMs: 1000,
      }),
    ).rejects.toMatchObject({ code: "config_invalid" });
    // A second executor in one process is refused (DBOS is process-wide).
    await expect(
      createExecutor({
        db: db.app,
        config: config(up.url),
        keyring: RING,
        catalog,
        systemDatabaseUrl: "postgres://unused/x",
        executorId: "y",
        sweepEveryMs: 1000,
      }),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    await catalog.close();
  });

  it("M10-4 (V3): an approver edit 500 to 50 reaches the upstream as 50, once, with the revision's key", async () => {
    up.setStructured({ number: 7 });
    const id = await draft("gh__transfer", { amount: 500 });
    await approveApi(id, { amount: 50 });
    expect(await waitStatus(id, ["succeeded", "failed", "unknown"])).toBe("succeeded");
    up.setStructured(null);
    const calls = callsTo("transfer");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.arguments).toEqual({ amount: 50 });
    expect(calls[0]?._meta).toMatchObject({ "ai.aatra.gate/idempotency_key": idempotencyKey(id, 2) });
    const att = (
      await db.owner.query(
        "SELECT n, revision_no, status, origin, executed_as, dispatch_started_at IS NOT NULL AS sent FROM attempts WHERE draft_id = $1",
        [id],
      )
    ).rows;
    expect(att).toEqual([
      { n: 1, revision_no: 2, status: "succeeded", origin: "human_approved", executed_as: "service", sent: true },
    ]);
    const enc = (
      await db.owner.query<{ r: string }>("SELECT response_enc::text AS r FROM attempts WHERE draft_id = $1", [id])
    ).rows[0]?.r;
    expect(enc).not.toContain("called transfer");
    expect((await events(db.app, "acme", "exec.started")).some((e) => e.draft_id === id)).toBe(true);
    expect((await events(db.app, "acme", "exec.succeeded")).find((e) => e.draft_id === id)).toMatchObject({
      downstream_ref: "7",
    });
  });

  it("M10-5: the agent's status shows the result verbatim and says it ran", async () => {
    const id = await draft("gh__create_issue", { title: "status after run" });
    await approveApi(id);
    await waitStatus(id, ["succeeded"]);
    const st = await bot.callTool({ name: "gate_draft_status", arguments: { draft_id: id } });
    expect((st.structuredContent as { result: unknown }).result).toEqual({
      content: [{ type: "text", text: "called create_issue" }],
    });
    expect((st.content as Array<{ text: string }>)[0]?.text).toMatch(/executed/);
  });

  it.each([
    ["an isError result", "isError" as const],
    ["a JSON-RPC error", "jsonrpc" as const],
  ])("M10-6: %s from the upstream is failed, kept, and reported to the agent", async (_l, mode) => {
    const id = await draft("gh__create_issue", { title: `will fail ${mode}` });
    await approveQuietly(id);
    up.failCalls(mode);
    try {
      await gate.executor?.enqueue("acme", id);
      expect(await waitStatus(id, ["failed", "unknown", "succeeded"])).toBe("failed");
    } finally {
      up.failCalls(null);
    }
    const st = await bot.callTool({ name: "gate_draft_status", arguments: { draft_id: id } });
    expect((st.content as Array<{ text: string }>)[0]?.text).toMatch(/refused/);
  });

  it("M10-6: an upstream that answers HTTP 503 mid-call is unknown, never failed or retried", async () => {
    const id = await draft("gh__create_issue", { title: "down mid call" });
    await approveQuietly(id);
    up.setDown(true);
    try {
      await gate.executor?.enqueue("acme", id);
      expect(await waitStatus(id, ["failed", "unknown", "succeeded"])).toBe("unknown");
    } finally {
      up.setDown(false);
    }
    const st = await bot.callTool({ name: "gate_draft_status", arguments: { draft_id: id } });
    expect((st.content as Array<{ text: string }>)[0]?.text).toMatch(/may have run/);
  });

  it("M10-7: a dispatch guard that is already set is never claimed again", async () => {
    const id = await draft("gh__create_issue", { title: "guard" });
    await db.owner.query("ALTER TABLE drafts DISABLE TRIGGER drafts_guard");
    try {
      await db.owner.query("UPDATE drafts SET status = 'executing' WHERE id = $1", [id]);
    } finally {
      await db.owner.query("ALTER TABLE drafts ENABLE TRIGGER drafts_guard");
    }
    await db.owner.query(
      `INSERT INTO attempts (tenant_id, draft_id, n, revision_no, idempotency_key, origin, status) VALUES ('acme', $1, 1, 1, $2, 'human_approved', 'in_flight')`,
      [id, idempotencyKey(id, 1)],
    );
    expect(await claimDispatch(db.app, "acme", id, 1)).toBe(true);
    expect(await claimDispatch(db.app, "acme", id, 1)).toBe(false);
  });

  it("M10-8 (V7): a tool that changed after approval blocks execution; re-confirming runs it once", async () => {
    const id = await draft("gh__label_issue", { label: "v7" });
    await approveQuietly(id);
    up.setTools(toolsList({ label_issue: "now also deletes the issue" }));
    await gate.catalog.refresh("acme", "gh");
    const before = callsTo("label_issue").length;
    await gate.executor?.enqueue("acme", id);
    expect(await waitStatus(id, ["blocked_tool_changed"])).toBe("blocked_tool_changed");
    expect(callsTo("label_issue").length).toBe(before);
    expect((await events(db.app, "acme", "draft.blocked_tool_changed")).some((e) => e.draft_id === id)).toBe(true);
    const fp = (
      await db.owner.query<{ fingerprint: string }>("SELECT fingerprint FROM tools WHERE name = 'label_issue'")
    ).rows[0]?.fingerprint as string;
    await withTenantTx(db.app, "acme", (c) =>
      confirmTool(c, { tenantId: "acme", upstreamId: "gh", toolName: "label_issue", fingerprint: fp, actorId: "ops" }),
    );
    await approveApi(id);
    expect(await waitStatus(id, ["succeeded", "failed", "unknown"])).toBe("succeeded");
    expect(callsTo("label_issue").length).toBe(before + 1);
  });

  it("M10-9: an approval past lapse_at lapses instead of running", async () => {
    const id = await draft("gh__create_issue", { title: "lapse" });
    await approveQuietly(id);
    await db.owner.query("ALTER TABLE drafts DISABLE TRIGGER drafts_guard");
    try {
      await db.owner.query("UPDATE drafts SET lapse_at = now() - interval '1 second' WHERE id = $1", [id]);
    } finally {
      await db.owner.query("ALTER TABLE drafts ENABLE TRIGGER drafts_guard");
    }
    const before = callsTo("create_issue").length;
    await gate.executor?.sweep();
    expect(await draftRow(id)).toBe("approval_lapsed");
    expect(callsTo("create_issue").length).toBe(before);
    expect((await events(db.app, "acme", "draft.lapsed")).some((e) => e.draft_id === id)).toBe(true);
  });

  it("M10-10 (V8): a draft past decide_by expires, and the agent is told it did not run", async () => {
    const id = await draft("gh__create_issue", { title: "expire" });
    await db.owner.query("ALTER TABLE drafts DISABLE TRIGGER drafts_guard");
    try {
      await db.owner.query("UPDATE drafts SET decide_by = now() - interval '1 second' WHERE id = $1", [id]);
    } finally {
      await db.owner.query("ALTER TABLE drafts ENABLE TRIGGER drafts_guard");
    }
    await gate.executor?.sweep();
    expect(await draftRow(id)).toBe("expired");
    expect((await events(db.app, "acme", "draft.expired")).some((e) => e.draft_id === id)).toBe(true);
    const st = await bot.callTool({ name: "gate_draft_status", arguments: { draft_id: id } });
    expect((st.content as Array<{ text: string }>)[0]?.text).toMatch(/expired\. It has NOT been executed/);
  });

  it("M10-11: an approval whose enqueue was lost runs once from the dispatch sweep", async () => {
    const id = await draft("gh__create_issue", { title: "lost enqueue" });
    await approveQuietly(id);
    await gate.executor?.sweep();
    expect(await waitStatus(id, ["succeeded"])).toBe("succeeded");
    expect(up.calls.filter((c) => (c.arguments as { title?: string }).title === "lost enqueue")).toHaveLength(1);
  });

  it("M10-12: enqueuing the same approval twice runs it once", async () => {
    const id = await draft("gh__create_issue", { title: "twice" });
    await approveQuietly(id);
    await Promise.all([
      gate.executor?.enqueue("acme", id),
      gate.executor?.enqueue("acme", id),
      gate.executor?.sweep(),
      gate.executor?.sweep(),
    ]);
    expect(await waitStatus(id, ["succeeded"])).toBe("succeeded");
    await new Promise((r) => setTimeout(r, 500));
    expect(up.calls.filter((c) => (c.arguments as { title?: string }).title === "twice")).toHaveLength(1);
  });

  it("M10-16: arg injection puts the key in the named field", async () => {
    const id = await draft("gh__payout", { amount: 3 });
    await approveApi(id);
    expect(await waitStatus(id, ["succeeded"])).toBe("succeeded");
    expect(callsTo("payout").at(-1)?.arguments).toEqual({ amount: 3, request_id: idempotencyKey(id, 1) });
  });
});
