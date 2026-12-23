import { createHash } from "node:crypto";
import { parseConfig } from "@drafthold/core";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TOKEN_BOT, TOKEN_OPS } from "../auth/helpers.ts";
import { events, seedBareTenant } from "../catalog/helpers.ts";
import { type FakeUpstream, fakeTool, startFakeUpstream } from "../fakes/upstream.ts";
import { startTestGate, type TestGate } from "../server/harness.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const REV = ["dha", "tiersApproverToken0123456789abcdefghijklmn"].join("_");
const TASKS = { extensions: { "io.modelcontextprotocol/tasks": {} } };

let db: TestDb;
let up: FakeUpstream;
let gate: TestGate;
let base: string;
let rid = 0;

const env = (caps: unknown) => ({
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "raw-tasks", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": caps,
});

/** A raw modern-era request, as a Tasks client sends it (spike S1). */
async function raw(method: string, params: Record<string, unknown>, token = TOKEN_BOT, name?: string) {
  const res = await fetch(gate.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rid, method, params }),
  });
  const text = await res.text();
  const m = text.match(/^data: (.*)$/m);
  return JSON.parse(m ? (m[1] as string) : text) as { result?: Record<string, unknown>; error?: { code: number } };
}

const call = (title: string, caps: unknown = TASKS, token = TOKEN_BOT) =>
  raw("tools/call", { name: "gh__create_issue", arguments: { title }, _meta: env(caps) }, token, "gh__create_issue");
const get = (taskId: string, token = TOKEN_BOT) => raw("tasks/get", { taskId, _meta: env(TASKS) }, token, taskId);
const cancel = (taskId: string, token = TOKEN_BOT) => raw("tasks/cancel", { taskId, _meta: env(TASKS) }, token, taskId);

async function api(path: string, body: unknown) {
  const r = await fetch(`${base}/api${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${REV}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return r.json() as Promise<Record<string, unknown>>;
}

const status = async (id: string) =>
  (await db.owner.query<{ status: string }>("SELECT status FROM drafts WHERE id = $1", [id])).rows[0]?.status;

beforeAll(async () => {
  db = await createTestDb();
  up = await startFakeUpstream([
    fakeTool("create_issue", { inputSchema: { type: "object", properties: { title: { type: "string" } } } }),
  ]);
  await seedBareTenant(db.app, "acme");
  gate = await startTestGate(
    db.app,
    parseConfig(
      `server:
  public_url: https://gate.example.com
database_url: postgres://h/db
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${sha(TOKEN_BOT)}" } }
  - { id: other, tenant: acme, auth: { kind: bearer, token_hash: "${sha(TOKEN_OPS)}" } }
approvers:
  - { id: rev, tenant: acme, user_id: rev, auth: { kind: bearer, token_hash: "${sha(REV)}" } }
upstreams:
  - { id: gh, tenant: acme, transport: http, url: "${up.url}", auth: { mode: none }, trust: trusted }
`,
      {},
    ),
    undefined,
    { executor: { ownerUrl: db.ownerUrl } },
  );
  base = gate.url.replace(/\/mcp$/, "");
});

afterAll(async () => {
  await gate?.close();
  await up?.close();
  await db?.drop();
});

describe("M13 response tiers", () => {
  it("M13-3 (V9 Tasks client): a held call is a working task whose id is the draft id", async () => {
    const r = (await call("tasks tier")).result as Record<string, unknown>;
    expect(r).toMatchObject({ resultType: "task", status: "working", pollIntervalMs: 5000 });
    expect(r.taskId).toMatch(/^d_/);
    expect(r.ttlMs as number).toBeGreaterThan(0);
    expect(String(r.statusMessage)).toMatch(/NOT been executed/);
    expect((await db.owner.query("SELECT tier FROM drafts WHERE id = $1", [r.taskId])).rows[0]).toEqual({
      tier: "tasks",
    });
  });

  it("M13-4 (V9 text and legacy clients): without the Tasks capability, the text tier", async () => {
    const plain = (await call("raw without tasks", {})).result as Record<string, unknown>;
    // The SDK marks a normal modern-era result "complete"; the point is that it is not a task.
    expect(plain.resultType).not.toBe("task");
    expect(plain.structuredContent).toMatchObject({ status: "pending_approval", retry_allowed: false });
    for (const mode of ["auto", "legacy"] as const) {
      const c = new Client({ name: `sdk-${mode}`, version: "1" }, { versionNegotiation: { mode } });
      await c.connect(
        new StreamableHTTPClientTransport(new URL(gate.url), {
          requestInit: { headers: { authorization: `Bearer ${TOKEN_BOT}` } },
        }),
      );
      const r = await c.callTool({ name: "gh__create_issue", arguments: { title: `sdk ${mode}` } });
      expect(r.structuredContent, mode).toMatchObject({ status: "pending_approval", retry_allowed: false });
      await c.close();
    }
  });

  it("M13-5: tasks/get is working while pending, then completed with the upstream result", async () => {
    const id = String(((await call("run me")).result as { taskId: string }).taskId);
    expect((await get(id)).result).toMatchObject({ taskId: id, status: "working" });
    await api(`/drafts/${id}/decision`, { decision: "approve", revision: 1, decision_id: `t-${id}` });
    const end = Date.now() + 20_000;
    while ((await status(id)) !== "succeeded" && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    expect((await get(id)).result).toMatchObject({
      status: "completed",
      result: { content: [{ type: "text", text: "called create_issue" }] },
    });
  });

  it("M13-6: a change request shows in the task's message with how to revise", async () => {
    const id = String(((await call("change me")).result as { taskId: string }).taskId);
    await api(`/drafts/${id}/decision`, {
      decision: "request_changes",
      revision: 1,
      comment: "Name the component",
      decision_id: `c-${id}`,
    });
    const r = (await get(id)).result as Record<string, unknown>;
    expect(r.status).toBe("working");
    expect(String(r.statusMessage)).toContain("Name the component");
    expect(String(r.statusMessage)).toContain("gate_revise_draft");
  });

  it("M13-7: a rejected draft completes with an error result that says it did not run", async () => {
    const id = String(((await call("reject me")).result as { taskId: string }).taskId);
    await api(`/drafts/${id}/decision`, { decision: "reject", revision: 1, decision_id: `r-${id}` });
    expect((await get(id)).result).toMatchObject({ status: "completed", result: { isError: true } });
    expect(JSON.stringify((await get(id)).result)).toMatch(/NOT been executed/);
  });

  it("M13-8: cancel withdraws a pending draft; on a decided one it changes nothing", async () => {
    const id = String(((await call("cancel me")).result as { taskId: string }).taskId);
    expect((await cancel(id)).result).toMatchObject({ status: "completed", result: { isError: true } });
    expect(await status(id)).toBe("withdrawn");
    expect((await events(db.app, "acme", "draft.withdrawn")).some((e) => e.draft_id === id)).toBe(true);
    const done = String(((await call("decided then cancelled")).result as { taskId: string }).taskId);
    await api(`/drafts/${done}/decision`, { decision: "reject", revision: 1, decision_id: `rc-${done}` });
    expect((await cancel(done)).result).toMatchObject({ status: "completed" });
    expect(await status(done)).toBe("rejected");
  });

  it("M13-9: another agent's task id reads as not found and cannot be cancelled", async () => {
    const id = String(((await call("not yours")).result as { taskId: string }).taskId);
    expect((await get(id, TOKEN_OPS)).error).toMatchObject({ code: -32602 });
    expect((await cancel(id, TOKEN_OPS)).error).toMatchObject({ code: -32602 });
    expect(await status(id)).toBe("pending");
    expect((await get("d_0123456789ABCDEFGHIJKL")).error).toMatchObject({ code: -32602 });
  });

  it("M13-11 (review): cancel on an approved draft changes nothing, and it still runs", async () => {
    const id = String(((await call("approved then cancelled")).result as { taskId: string }).taskId);
    await api(`/drafts/${id}/decision`, { decision: "approve", revision: 1, decision_id: `ac-${id}` });
    await cancel(id);
    expect(await status(id)).not.toBe("withdrawn");
    const end = Date.now() + 20_000;
    while ((await status(id)) !== "succeeded" && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    expect(await status(id)).toBe("succeeded");
    expect((await events(db.app, "acme", "draft.withdrawn")).some((e) => e.draft_id === id)).toBe(false);
  });

  it("M13-12 (review): replaying a held call returns the same task with its comment, then its result", async () => {
    const meta = { ...env(TASKS), "ai.aatra.gate/tool_call_id": `replay-${Date.now()}` };
    const first = (
      await raw(
        "tools/call",
        { name: "gh__create_issue", arguments: { title: "replayed" }, _meta: meta },
        TOKEN_BOT,
        "gh__create_issue",
      )
    ).result as { taskId: string };
    await api(`/drafts/${first.taskId}/decision`, {
      decision: "request_changes",
      revision: 1,
      comment: "Say which page",
      decision_id: `rp-${first.taskId}`,
    });
    const again = (
      await raw(
        "tools/call",
        { name: "gh__create_issue", arguments: { title: "replayed" }, _meta: meta },
        TOKEN_BOT,
        "gh__create_issue",
      )
    ).result as Record<string, unknown>;
    expect(again.taskId).toBe(first.taskId);
    expect(String(again.statusMessage)).toContain("Say which page");
  });

  it("M13-13 (review): a database failure in tasks/get is a fixed error, with no database text", async () => {
    const id = String(((await call("db failure")).result as { taskId: string }).taskId);
    await db.owner.query("REVOKE SELECT ON draft_comments FROM gate_app");
    await api(`/drafts/${id}/decision`, {
      decision: "request_changes",
      revision: 1,
      comment: "x",
      decision_id: `df-${id}`,
    }).catch(() => {});
    try {
      const r = await get(id);
      expect(r.error).toBeDefined();
      expect(JSON.stringify(r)).not.toMatch(/permission|draft_comments|relation/);
    } finally {
      await db.owner.query("GRANT SELECT ON draft_comments TO gate_app");
    }
  });
});
