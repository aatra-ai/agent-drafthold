import { createHash } from "node:crypto";
import { type DraftId, idempotencyKey, parseConfig } from "@drafthold/core";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCatalog, createExecutor, record } from "../../src/index.ts";
import { TOKEN_BOT } from "../auth/helpers.ts";
import { events, seedBareTenant } from "../catalog/helpers.ts";
import { RING } from "../db/fixtures.ts";
import { type FakeUpstream, fakeTool, startFakeUpstream } from "../fakes/upstream.ts";
import { startTestGate, type TestGate } from "../server/harness.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const REV = ["dha", "reconApproverToken0123456789abcdefghijklmn"].join("_");
const DAVE = ["dha", "reconDaveApproverToken0123456789abcdefghij"].join("_");
const BODY = { type: "object" as const, properties: { title: { type: "string" }, body: { type: "string" } } };

let db: TestDb;
let up: FakeUpstream;
let gate: TestGate;
let base: string;
let bot: Client;

const yaml = (url: string) => `server:
  public_url: https://gate.example.com
database_url: postgres://h/db
reconcile: { stuck_after_seconds: 60 }
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${sha(TOKEN_BOT)}" } }
approvers:
  - { id: rev, tenant: acme, user_id: rev, auth: { kind: bearer, token_hash: "${sha(REV)}" } }
  - { id: dave, tenant: acme, auth: { kind: bearer, token_hash: "${sha(DAVE)}" } }
policies:
  - { id: notes-sod, match: { tool: gh__post_note }, action: draft, approval: { require_approver_not_requester: true } }
upstreams:
  - id: gh
    tenant: acme
    transport: http
    url: "${url}"
    auth: { mode: none }
    trust: trusted
    tools:
      create_issue:
        marker: { path: body, format: "\\n\\n<!-- gate:{draft_id} -->" }
        probe: { tool: search_issues, args: { q: "gate:{draft_id}" }, match: "$.items[0]", authoritative: true, delay_seconds: 0 }
      post_note: {}
      create_doc:
        marker: { path: body, format: " gate:{draft_id}" }
        probe: { tool: search_issues, args: { q: "gate:{draft_id}" }, match: "$.items[0]", authoritative: true, delay_seconds: 1 }
      search_issues: { side_effect_class: read-only }
`;

async function api(method: string, path: string, body?: unknown, token = REV) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function draftAndApprove(name: string, args: Record<string, unknown>): Promise<DraftId> {
  const r = await bot.callTool({ name, arguments: args });
  const id = (r.structuredContent as { draft_id: string }).draft_id as DraftId;
  const a = await api("POST", `/api/drafts/${id}/decision`, {
    decision: "approve",
    revision: 1,
    decision_id: `a-${id}`,
  });
  expect(a.status).toBe(200);
  return id;
}

const status = async (id: string) =>
  (await db.owner.query<{ status: string }>("SELECT status FROM drafts WHERE id = $1", [id])).rows[0]?.status;
async function waitStatus(id: string, want: string[], ms = 20_000): Promise<string> {
  const end = Date.now() + ms;
  for (;;) {
    const s = (await status(id)) ?? "";
    if (want.includes(s) || Date.now() > end) return s;
    await new Promise((r) => setTimeout(r, 100));
  }
}
/** Waits until the draft is unknown and its latest attempt has been probed (the probe follows the record). */
async function waitQueued(id: string, ms = 20_000): Promise<string> {
  const end = Date.now() + ms;
  for (;;) {
    const s = (await status(id)) ?? "";
    const probed = Number(
      (await db.owner.query("SELECT count(*) AS n FROM reconciliations WHERE draft_id = $1 AND method = 'probe'", [id]))
        .rows[0]?.n,
    );
    if ((s === "unknown" && probed > 0) || Date.now() > end) return s;
    await new Promise((r) => setTimeout(r, 100));
  }
}
const attempts = async (id: string) =>
  (await db.owner.query("SELECT n, status, idempotency_key FROM attempts WHERE draft_id = $1 ORDER BY n", [id])).rows;
const reconRows = async (id: string) =>
  (
    await db.owner.query(
      "SELECT attempt_n, method, outcome, actor_id, reason FROM reconciliations WHERE draft_id = $1 ORDER BY id",
      [id],
    )
  ).rows;

beforeAll(async () => {
  db = await createTestDb();
  up = await startFakeUpstream([
    fakeTool("create_issue", { inputSchema: BODY }),
    fakeTool("post_note", { inputSchema: BODY }),
    fakeTool("create_doc", { inputSchema: { type: "object", properties: { title: { type: "string" }, body: {} } } }),
    fakeTool("search_issues", {
      inputSchema: { type: "object", properties: { q: { type: "string" } } },
      annotations: { readOnlyHint: true },
    }),
  ]);
  // GitHub-shaped search: issues whose body contains the query text.
  up.setCallHandler((name, args, calls) => {
    if (name !== "search_issues") return undefined;
    const q = String(args.q ?? "");
    const items = calls
      .filter((c) => c.name === "create_issue" && String((c.arguments as { body?: string }).body ?? "").includes(q))
      .map((c, i) => ({ number: i + 1, title: (c.arguments as { title?: string }).title }));
    return { content: [{ type: "text", text: JSON.stringify({ items }) }], structuredContent: { items } };
  });
  await seedBareTenant(db.app, "acme");
  gate = await startTestGate(db.app, parseConfig(yaml(up.url), {}), undefined, { executor: { ownerUrl: db.ownerUrl } });
  base = gate.url.replace(/\/mcp$/, "");
  bot = await gate.connect({ authorization: `Bearer ${TOKEN_BOT}` });
});

afterAll(async () => {
  await gate?.close();
  await up?.close();
  await db?.drop();
});

describe("M11 reconciler", () => {
  it("M11-3: a malformed marker or probe setting stops executor startup", async () => {
    const cfg = parseConfig(yaml(up.url), {});
    const bad = {
      ...cfg,
      upstreams: [{ ...cfg.upstreams[0], tools: { create_issue: { probe: { tool: "s", args: {}, match: "items" } } } }],
    };
    const catalog = createCatalog({ db: db.app, keyring: RING, config: bad as never });
    await expect(
      createExecutor({
        db: db.app,
        config: bad as never,
        keyring: RING,
        catalog,
        systemDatabaseUrl: "postgres://x/y",
        executorId: "x",
        sweepEveryMs: 1000,
      }),
    ).rejects.toMatchObject({ code: "config_invalid" });
    // An authoritative probe needs a marker to search for (review M11).
    const noMarker = {
      ...cfg,
      upstreams: [
        {
          ...cfg.upstreams[0],
          tools: { create_issue: { probe: { tool: "s", args: {}, match: "$.items[0]", authoritative: true } } },
        },
      ],
    };
    await expect(
      createExecutor({
        db: db.app,
        config: noMarker as never,
        keyring: RING,
        catalog,
        systemDatabaseUrl: "postgres://x/y",
        executorId: "x",
        sweepEveryMs: 1000,
      }),
    ).rejects.toMatchObject({ code: "config_invalid" });
    await catalog.close();
  });

  it("M11-4 (V5 b, in process): the call ran but its answer was lost; the marker probe finds it", async () => {
    up.dropCalls({ after: ["create_issue"] });
    try {
      const id = await draftAndApprove("gh__create_issue", { title: "lost answer", body: "Hello" });
      expect(await waitStatus(id, ["reconciled_succeeded", "succeeded", "failed"])).toBe("reconciled_succeeded");
      const sent = up.calls.filter(
        (c) => c.name === "create_issue" && (c.arguments as { title: string }).title === "lost answer",
      );
      expect(sent).toHaveLength(1);
      expect((sent[0]?.arguments as { body?: string } | undefined)?.body).toBe(`Hello\n\n<!-- gate:${id} -->`);
      expect(await reconRows(id)).toEqual([
        { attempt_n: 1, method: "probe", outcome: "found", actor_id: "test-executor", reason: null },
      ]);
      expect((await events(db.app, "acme", "reconcile.probe")).find((e) => e.draft_id === id)).toMatchObject({
        outcome: "found",
      });
    } finally {
      up.dropCalls({});
    }
  });

  it("M11-5: the first send never arrived; an authoritative not_found allows one retry with the same key", async () => {
    up.dropCalls({ before: ["create_issue"], once: true });
    const id = await draftAndApprove("gh__create_issue", { title: "never arrived", body: "B" });
    expect(await waitStatus(id, ["succeeded", "reconciled_succeeded"])).toBe("succeeded");
    const a = await attempts(id);
    expect(a.map((x) => x.status)).toEqual(["unknown", "succeeded"]);
    expect(a[0]?.idempotency_key).toBe(idempotencyKey(id, 1));
    expect(a[1]?.idempotency_key).toBe(a[0]?.idempotency_key);
    expect(up.calls.filter((c) => (c.arguments as { title?: string }).title === "never arrived")).toHaveLength(1);
    expect((await reconRows(id))[0]).toMatchObject({ attempt_n: 1, outcome: "not_found" });
    // Never a third automatic attempt.
    await gate.executor?.sweep();
    expect((await attempts(id)).length).toBe(2);
  });

  it("M11-6 (V6): with no probe the draft waits for a person; mark succeeded is audited with actor and reason", async () => {
    up.dropCalls({ after: ["post_note"] });
    let id: DraftId;
    try {
      id = await draftAndApprove("gh__post_note", { title: "no probe" });
      expect(await waitQueued(id)).toBe("unknown");
    } finally {
      up.dropCalls({});
    }
    expect(await reconRows(id)).toEqual([
      { attempt_n: 1, method: "probe", outcome: "inconclusive", actor_id: "test-executor", reason: null },
    ]);
    const r = await api("POST", `/api/drafts/${id}/reconcile`, {
      action: "mark_succeeded",
      reason: "Saw the note in the tracker",
      evidence_url: "https://tracker.example/notes/1",
      decision_id: `r-${id}`,
    });
    expect(r).toMatchObject({ status: 200, body: { status: "reconciled_succeeded", replay: false } });
    expect((await reconRows(id)).at(-1)).toEqual({
      attempt_n: 1,
      method: "human",
      outcome: "mark_succeeded",
      actor_id: "rev",
      reason: "Saw the note in the tracker",
    });
    expect((await events(db.app, "acme", "reconcile.resolved")).find((e) => e.draft_id === id)).toMatchObject({
      method: "human",
      reason: "Saw the note in the tracker",
    });
    const st = await bot.callTool({ name: "gate_draft_status", arguments: { draft_id: id } });
    expect((st.content as Array<{ text: string }>)[0]?.text).toMatch(
      /was executed: its outcome was confirmed afterwards/,
    );
  });

  it("M11-7: mark failed, abandon and retry each change the draft; bad input and agents are refused; one action per id", async () => {
    const make = async (title: string) => {
      up.dropCalls({ after: ["post_note"] });
      try {
        const id = await draftAndApprove("gh__post_note", { title });
        expect(await waitQueued(id)).toBe("unknown");
        return id;
      } finally {
        up.dropCalls({});
      }
    };
    const f = await make("to fail");
    expect(
      (await api("POST", `/api/drafts/${f}/reconcile`, { action: "mark_failed", decision_id: `f-${f}` })).status,
    ).toBe(400);
    expect(
      (
        await api(
          "POST",
          `/api/drafts/${f}/reconcile`,
          { action: "mark_failed", reason: "x", decision_id: `f-${f}` },
          TOKEN_BOT,
        )
      ).status,
    ).toBe(401);
    const body = { action: "mark_failed", reason: "Not in the tracker", decision_id: `f-${f}` };
    expect((await api("POST", `/api/drafts/${f}/reconcile`, body)).body).toMatchObject({ status: "reconciled_failed" });
    expect((await api("POST", `/api/drafts/${f}/reconcile`, body)).body).toMatchObject({ replay: true });
    expect((await reconRows(f)).filter((r) => r.method === "human")).toHaveLength(1);
    const st = await bot.callTool({ name: "gate_draft_status", arguments: { draft_id: f } });
    expect((st.content as Array<{ text: string }>)[0]?.text).toMatch(/did not take effect/);

    const ab = await make("to abandon");
    expect(
      (
        await api("POST", `/api/drafts/${ab}/reconcile`, {
          action: "abandon",
          reason: "Gave up",
          decision_id: `ab-${ab}`,
        })
      ).body,
    ).toMatchObject({
      status: "abandoned",
    });
    expect((await events(db.app, "acme", "reconcile.abandoned")).some((e) => e.draft_id === ab)).toBe(true);

    const rt = await make("to retry");
    const before = up.calls.filter((c) => (c.arguments as { title?: string }).title === "to retry").length;
    const r = await api("POST", `/api/drafts/${rt}/reconcile`, {
      action: "retry",
      reason: "Checked: not there",
      decision_id: `rt-${rt}`,
    });
    expect(r.body).toMatchObject({ status: "executing" });
    expect(await waitStatus(rt, ["succeeded"])).toBe("succeeded");
    const a = await attempts(rt);
    expect(a.map((x) => x.status)).toEqual(["unknown", "succeeded"]);
    expect(a[1]?.idempotency_key).toBe(a[0]?.idempotency_key);
    expect(up.calls.filter((c) => (c.arguments as { title?: string }).title === "to retry").length).toBe(before + 1);
  });

  it("M11-8 (V16): an attempt stuck in flight with no worker is flagged unknown and reconciled; a late record changes nothing", async () => {
    up.dropCalls({ before: ["create_issue"] });
    let id: DraftId;
    try {
      // Approve without enqueueing: reserve by hand, as a worker that then died would have.
      const r = await bot.callTool({ name: "gh__create_issue", arguments: { title: "stuck", body: "S" } });
      id = (r.structuredContent as { draft_id: string }).draft_id as DraftId;
    } finally {
      up.dropCalls({});
    }
    const { decide, reserve, withTenantTx } = await import("../../src/index.ts");
    const { compilePolicy } = await import("@drafthold/policy");
    const cfg = parseConfig(yaml(up.url), {});
    await withTenantTx(db.app, "acme", (c) =>
      decide(
        c,
        { config: cfg, keyring: RING, policy: compilePolicy(cfg) },
        { tenantId: "acme", approverId: "rev", userId: "rev" },
        id,
        {
          decision: "approve",
          revision: 1,
          decision_id: `stuck-${id}`,
        },
      ),
    );
    const res = await reserve(db.app, cfg, "dead-worker", "acme", id);
    expect(res.kind).toBe("reserved");
    await db.owner.query("UPDATE attempts SET started_at = now() - interval '2 hours' WHERE draft_id = $1", [id]);
    await gate.executor?.sweep();
    // Nothing reached the upstream, so the authoritative probe says not_found and the one retry runs it.
    expect(await waitStatus(id, ["succeeded", "reconciled_succeeded"])).toBe("succeeded");
    const a = await attempts(id);
    expect(a.map((x) => x.status)).toEqual(["unknown", "succeeded"]);
    expect((await events(db.app, "acme", "exec.unknown")).find((e) => e.draft_id === id)).toMatchObject({
      error_code: "stuck",
    });
    // The dead worker comes back and records attempt 1: nothing changes.
    expect(
      await record(db.app, "dead-worker", "acme", id, 1, { outcome: { status: "succeeded" }, sealed: null, ref: null }),
    ).toBe("already");
    expect((await attempts(id)).map((x) => x.status)).toEqual(["unknown", "succeeded"]);
  });

  it("M11-10: a retry for an attempt that is no longer reserved stops without calling", async () => {
    const { reservedFor } = await import("../../src/index.ts");
    const r = await bot.callTool({ name: "gh__post_note", arguments: { title: "not reserved" } });
    const id = (r.structuredContent as { draft_id: string }).draft_id as DraftId;
    expect(await reservedFor(db.app, "acme", id, 1)).toEqual({ kind: "stop", reason: "not_approved" });
    const before = up.calls.length;
    await gate.executor?.retry("acme", id, 1);
    await new Promise((res) => setTimeout(res, 1500));
    expect(up.calls.length).toBe(before);
    expect(await status(id)).toBe("pending");
  });

  it("M11-9: the agent is told plainly what a reconciled or abandoned draft means", async () => {
    const texts: Record<string, string> = {};
    for (const action of ["mark_succeeded", "abandon"] as const) {
      up.dropCalls({ after: ["post_note"] });
      let id: DraftId;
      try {
        id = await draftAndApprove("gh__post_note", { title: `wording ${action}` });
        expect(await waitQueued(id)).toBe("unknown");
      } finally {
        up.dropCalls({});
      }
      await api("POST", `/api/drafts/${id}/reconcile`, { action, reason: "checked", decision_id: `w-${action}-${id}` });
      const st = await bot.callTool({ name: "gate_draft_status", arguments: { draft_id: id } });
      texts[action] = (st.content as Array<{ text: string }>)[0]?.text ?? "";
      expect(st.structuredContent).toMatchObject({ retry_allowed: false });
    }
    expect(texts.mark_succeeded).toMatch(/was executed: its outcome was confirmed afterwards/);
    expect(texts.mark_succeeded).not.toMatch(/structuredContent\.result/);
    expect(texts.abandon).toMatch(/abandoned: it may have run/);
  });

  it("M11-11: when the marker could not be embedded, not found never allows a retry", async () => {
    up.dropCalls({ before: ["create_doc"], once: true });
    const id = await draftAndApprove("gh__create_doc", { title: "object body", body: { blocks: [] } });
    expect(await waitQueued(id)).toBe("unknown");
    expect((await attempts(id)).length).toBe(1);
    expect((await db.owner.query("SELECT marker_embedded FROM attempts WHERE draft_id = $1", [id])).rows[0]).toEqual({
      marker_embedded: false,
    });
    expect((await reconRows(id))[0]).toMatchObject({ outcome: "not_found" });
  });

  it("#11: a call without the marked argument is sent without it, and not found never allows a retry", async () => {
    // Sent as approved: on a tool that edits a record, a body holding only the marker would replace the text.
    const sent = await draftAndApprove("gh__create_doc", { title: "no body, sent" });
    expect(await waitStatus(sent, ["succeeded", "failed", "unknown"])).toBe("succeeded");
    expect(
      up.calls.filter((c) => (c.arguments as { title?: string }).title === "no body, sent").map((c) => c.arguments),
    ).toEqual([{ title: "no body, sent" }]);
    // Without a marker, "not found" proves nothing, so a person decides.
    up.dropCalls({ before: ["create_doc"], once: true });
    const lost = await draftAndApprove("gh__create_doc", { title: "no body, lost" });
    expect(await waitQueued(lost)).toBe("unknown");
    expect((await reconRows(lost))[0]).toMatchObject({ outcome: "not_found" });
    expect((await attempts(lost)).length).toBe(1);
  });

  it("M11-12: separation of duties applies to reconcile actions too", async () => {
    up.dropCalls({ after: ["post_note"] });
    let id: DraftId;
    try {
      id = await draftAndApprove("gh__post_note", { title: "sod reconcile" });
      expect(await waitQueued(id)).toBe("unknown");
    } finally {
      up.dropCalls({});
    }
    const r = await api(
      "POST",
      `/api/drafts/${id}/reconcile`,
      { action: "retry", reason: "x", decision_id: `sod-${id}` },
      DAVE,
    );
    expect(r).toMatchObject({ status: 403, body: { error: "separation_of_duties" } });
    expect(await status(id)).toBe("unknown");
  });

  it("M11-13: a dispatched call is flagged only after the call cap, and then never retried automatically", async () => {
    const r = await bot.callTool({ name: "gh__create_issue", arguments: { title: "slow live call", body: "L" } });
    const id = (r.structuredContent as { draft_id: string }).draft_id as DraftId;
    const { decide, reserve, withTenantTx, claimDispatch } = await import("../../src/index.ts");
    const { compilePolicy } = await import("@drafthold/policy");
    const cfg = parseConfig(yaml(up.url), {});
    await withTenantTx(db.app, "acme", (c) =>
      decide(
        c,
        { config: cfg, keyring: RING, policy: compilePolicy(cfg) },
        { tenantId: "acme", approverId: "rev", userId: "rev" },
        id,
        {
          decision: "approve",
          revision: 1,
          decision_id: `slow-${id}`,
        },
      ),
    );
    expect((await reserve(db.app, cfg, "other-worker", "acme", id)).kind).toBe("reserved");
    expect(await claimDispatch(db.app, "acme", id, 1)).toBe(true);
    await db.owner.query(
      "UPDATE attempts SET marker_embedded = true, started_at = now() - interval '2 hours', dispatch_started_at = now() - interval '30 minutes' WHERE draft_id = $1",
      [id],
    );
    await gate.executor?.sweep();
    expect(await status(id)).toBe("executing");
    await db.owner.query("UPDATE attempts SET dispatch_started_at = now() - interval '2 hours' WHERE draft_id = $1", [
      id,
    ]);
    await gate.executor?.sweep();
    expect(await waitQueued(id)).toBe("unknown");
    expect((await events(db.app, "acme", "exec.unknown")).find((e) => e.draft_id === id)).toMatchObject({
      error_code: "stuck_dispatched",
    });
    expect((await reconRows(id))[0]).toMatchObject({ outcome: "not_found" });
    expect((await attempts(id)).length).toBe(1);
  });

  it("M11-14: a resolve step re-run after a crash continues the retry it reserved", async () => {
    const r = await bot.callTool({ name: "gh__create_issue", arguments: { title: "rerun resolve", body: "R" } });
    const id = (r.structuredContent as { draft_id: string }).draft_id as DraftId;
    const { decide, reserve, withTenantTx, claimDispatch, resolveProbe } = await import("../../src/index.ts");
    const { compilePolicy } = await import("@drafthold/policy");
    const cfg = parseConfig(yaml(up.url), {});
    await withTenantTx(db.app, "acme", (c) =>
      decide(
        c,
        { config: cfg, keyring: RING, policy: compilePolicy(cfg) },
        { tenantId: "acme", approverId: "rev", userId: "rev" },
        id,
        {
          decision: "approve",
          revision: 1,
          decision_id: `rerun-${id}`,
        },
      ),
    );
    expect((await reserve(db.app, cfg, "w", "acme", id)).kind).toBe("reserved");
    expect(await claimDispatch(db.app, "acme", id, 1)).toBe(true);
    await record(db.app, "w", "acme", id, 1, {
      outcome: { status: "unknown", error: { code: "sdk:x", message: "" } },
      sealed: null,
      ref: null,
      marker: true,
    });
    const notFound = { outcome: "not_found" as const, sealedEvidence: null };
    const first = await resolveProbe(db.app, "w", "acme", id, 1, notFound);
    expect(first).toMatchObject({ kind: "retry", reserved: { attempt: 2 } });
    // The checkpoint was lost: the step runs again and must hand back the same reservation.
    expect(await resolveProbe(db.app, "w", "acme", id, 1, notFound)).toEqual(first);
    expect((await attempts(id)).length).toBe(2);
  });
});
