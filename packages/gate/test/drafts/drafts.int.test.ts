import { createHash } from "node:crypto";
import type { DraftId } from "@drafthold/core";
import { type GateConfig, parseConfig } from "@drafthold/core";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { confirmTool, transitionDraft, withTenantTx } from "../../src/index.ts";
import { ISSUER, localJwks, makeSigner, type Signer, TOKEN_BOT } from "../auth/helpers.ts";
import { events, seedBareTenant } from "../catalog/helpers.ts";
import { type FakeUpstream, fakeTool, startFakeUpstream } from "../fakes/upstream.ts";
import { startTestGate, type TestGate } from "../server/harness.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const ISSUE_SCHEMA = {
  type: "object" as const,
  properties: { title: { type: "string" }, body: { type: "string" } },
  required: ["title"],
  additionalProperties: false,
};

function config(url: string): GateConfig {
  return parseConfig(
    `server:
  public_url: https://gate.example.com
database_url: postgres://h/db
auth:
  jwt: { issuer: "${ISSUER}", jwks_uri: "https://idp.example.com/jwks" }
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${sha(TOKEN_BOT)}" } }
  - { id: ci, tenant: acme, auth: { kind: jwt, client_id: ci-client } }
upstreams:
  - { id: gh, tenant: acme, transport: http, url: "${url}", auth: { mode: none }, trust: trusted }
policies:
  - { id: no-secret-issues, match: { tool: gh__create_issue, args: "title == 'secret'" }, action: deny }
  - { id: issues-draft, match: { tool: gh__create_issue }, action: draft }
  - { id: comments-confirm, match: { tool: gh__post_comment }, action: confirm, wait: 20 }
`,
    {},
  );
}

let db: TestDb;
let up: FakeUpstream;
let gate: TestGate;
let signer: Signer;
let bot: Client;
let alice: Client;
let bob: Client;

type Structured = Record<string, unknown>;
const sc = (r: { structuredContent?: unknown }) => (r.structuredContent ?? {}) as Structured;
const text = (r: { content?: unknown }) =>
  ((r.content ?? []) as Array<{ text?: string }>).map((x) => x.text ?? "").join(" ");

async function count(sql: string, params: unknown[] = []): Promise<number> {
  return Number((await db.owner.query<{ n: string }>(sql, params)).rows[0]?.n ?? 0);
}

async function newDraft(c: Client, title: string): Promise<DraftId> {
  const r = await c.callTool({ name: "gh__create_issue", arguments: { title } });
  expect(r.isError).toBeFalsy();
  return sc(r).draft_id as DraftId;
}

beforeAll(async () => {
  db = await createTestDb();
  up = await startFakeUpstream([
    fakeTool("create_issue", { inputSchema: ISSUE_SCHEMA }),
    fakeTool("post_comment", { inputSchema: { type: "object", properties: { body: { type: "string" } } } }),
  ]);
  await seedBareTenant(db.app, "acme");
  signer = await makeSigner("k1");
  gate = await startTestGate(db.app, config(up.url), localJwks(signer));
  bot = await gate.connect({ authorization: `Bearer ${TOKEN_BOT}` });
  alice = await gate.connect({
    authorization: `Bearer ${await signer.sign({ client_id: "ci-client", sub: "alice" })}`,
  });
  bob = await gate.connect({ authorization: `Bearer ${await signer.sign({ client_id: "ci-client", sub: "bob" })}` });
});

afterAll(async () => {
  await gate?.close();
  await up?.close();
  await db?.drop();
});

describe("M7 drafts", () => {
  it("M7-14: configured agents get rows at startup", async () => {
    expect(await count("SELECT count(*) AS n FROM agents WHERE tenant_id = 'acme' AND id IN ('bot', 'ci')")).toBe(2);
  });

  it("M7-1: a draft rule stores a pending draft with an encrypted revision and replies with the text tier", async () => {
    const r = await bot.callTool({ name: "gh__create_issue", arguments: { title: "Bug: login" } });
    expect(r.isError).toBeFalsy();
    const s = sc(r);
    expect(s).toMatchObject({
      status: "pending_approval",
      retry_allowed: false,
      draft: "new",
      tool: "gh__create_issue",
    });
    expect(s.approval_url).toBe(`https://gate.example.com/ui/d/${s.draft_id}`);
    expect(text(r)).toContain("NOT been executed");
    expect(up.calls).toEqual([]);
    const row = (
      await db.owner.query("SELECT status, agent_id, rule_id, current_revision FROM drafts WHERE id = $1", [s.draft_id])
    ).rows[0];
    expect(row).toEqual({ status: "pending", agent_id: "bot", rule_id: "issues-draft", current_revision: 1 });
    const rev = (
      await db.owner.query("SELECT args_enc::text AS enc FROM draft_revisions WHERE draft_id = $1", [s.draft_id])
    ).rows[0];
    expect(rev?.enc).not.toContain("Bug: login");
    const created = (await events(db.app, "acme", "draft.created")).at(-1);
    expect(created).toMatchObject({ draft_id: s.draft_id, decision: { action: "draft", rule_id: "issues-draft" } });
    expect(JSON.stringify(created)).not.toContain("Bug: login");
  });

  it.each([
    ["args that fail the schema", { body: "no title" }],
    ["args over 256 KiB", { title: "x".repeat(300_000) }],
  ])("M7-3: %s store nothing and get a correctable error", async (_l, args) => {
    const drafts = await count("SELECT count(*) AS n FROM drafts");
    const revs = await count("SELECT count(*) AS n FROM draft_revisions");
    const r = await bot.callTool({ name: "gh__create_issue", arguments: args });
    expect(r.isError).toBe(true);
    expect(sc(r)).toMatchObject({ error: "invalid_arguments", retry_allowed: true });
    expect(await count("SELECT count(*) AS n FROM drafts")).toBe(drafts);
    expect(await count("SELECT count(*) AS n FROM draft_revisions")).toBe(revs);
    expect((await events(db.app, "acme", "call.denied")).at(-1)).toMatchObject({ reason: "invalid_arguments" });
  });

  it("M7-4: the same tool-call id twice gives one draft and a replay", async () => {
    const call = {
      name: "gh__create_issue",
      arguments: { title: "tc" },
      _meta: { "ai.aatra.gate/tool_call_id": "call_abc" },
    };
    const a = await bot.callTool(call);
    const b = await bot.callTool(call);
    expect(sc(b).draft_id).toBe(sc(a).draft_id);
    expect(sc(b).draft).toBe("existing"); // was result: "replay" (M15 real-agent finding)
    expect((await events(db.app, "acme", "draft.replayed")).at(-1)).toMatchObject({ draft_id: sc(a).draft_id });
  });

  it("M7-5: the same tool-call id with different args is a dedupe conflict", async () => {
    const meta = { "ai.aatra.gate/tool_call_id": "call_conflict" };
    await bot.callTool({ name: "gh__create_issue", arguments: { title: "one" }, _meta: meta });
    const before = await count("SELECT count(*) AS n FROM drafts");
    const r = await bot.callTool({ name: "gh__create_issue", arguments: { title: "two" }, _meta: meta });
    expect(r.isError).toBe(true);
    expect(sc(r)).toMatchObject({ error: "dedupe_conflict" });
    expect(await count("SELECT count(*) AS n FROM drafts")).toBe(before);
  });

  it("M7-6: without a tool-call id, identical calls share a draft and different args do not", async () => {
    const a = await bot.callTool({ name: "gh__create_issue", arguments: { title: "fp-same" } });
    const b = await bot.callTool({ name: "gh__create_issue", arguments: { title: "fp-same" } });
    const c = await bot.callTool({ name: "gh__create_issue", arguments: { title: "fp-other" } });
    expect(sc(b).draft_id).toBe(sc(a).draft_id);
    expect(sc(c).draft_id).not.toBe(sc(a).draft_id);
  });

  it("M7-7: a confirm decision drafts, recording the action and wait", async () => {
    const r = await bot.callTool({ name: "gh__post_comment", arguments: { body: "hi" } });
    expect(sc(r)).toMatchObject({ status: "pending_approval" });
    expect((await events(db.app, "acme", "draft.created")).at(-1)).toMatchObject({
      decision: { action: "confirm", rule_id: "comments-confirm", wait: 20 },
    });
    expect(up.calls).toEqual([]);
  });

  it("M7-8: another agent or another user of the same agent cannot see or change a draft", async () => {
    const id = await newDraft(alice, "alice only");
    for (const other of [bot, bob]) {
      for (const [name, args] of [
        ["gate_draft_status", { draft_id: id }],
        ["gate_withdraw_draft", { draft_id: id }],
        ["gate_revise_draft", { draft_id: id, args: { title: "x" } }],
      ] as const) {
        const r = await other.callTool({ name, arguments: args });
        expect(sc(r), name).toMatchObject({ error: "not_found" });
      }
    }
    expect((await db.owner.query("SELECT status FROM drafts WHERE id = $1", [id])).rows[0]?.status).toBe("pending");
    expect(sc(await alice.callTool({ name: "gate_draft_status", arguments: { draft_id: id } }))).toMatchObject({
      draft_id: id,
      status: "pending",
    });
  });

  it("M7-9: withdraw works once from pending", async () => {
    const id = await newDraft(bot, "to withdraw");
    const r = await bot.callTool({ name: "gate_withdraw_draft", arguments: { draft_id: id, reason: "not needed" } });
    expect(sc(r)).toMatchObject({ draft_id: id, status: "withdrawn" });
    expect((await events(db.app, "acme", "draft.withdrawn")).at(-1)).toMatchObject({
      draft_id: id,
      reason: "not needed",
    });
    const again = await bot.callTool({ name: "gate_withdraw_draft", arguments: { draft_id: id } });
    expect(sc(again)).toMatchObject({ error: "not_withdrawable", status: "withdrawn" });
  });

  it("M7-10 (V13 part): after request changes, status shows the comment and revise makes revision 2", async () => {
    const id = await newDraft(bot, "first title");
    await withTenantTx(db.app, "acme", async (c) => {
      await transitionDraft(c, {
        tenantId: "acme",
        draftId: id,
        from: "pending",
        to: "changes_requested",
        set: { decidedBy: "reviewer-1", decisionReason: "fix title" },
      });
      await c.query(
        "INSERT INTO draft_comments (tenant_id, draft_id, revision_no, author_type, author_id, body) VALUES ('acme', $1, 1, 'approver', 'reviewer-1', 'Please add the component')",
        [id],
      );
    });
    const st = sc(await bot.callTool({ name: "gate_draft_status", arguments: { draft_id: id } }));
    expect(st).toMatchObject({ status: "changes_requested", revision: 1 });
    expect(st.comments).toEqual([
      expect.objectContaining({ author_type: "approver", body: "Please add the component" }),
    ]);
    // M15 real-agent finding: a new agent session must be able to revise without rewriting from memory, so the
    // owner sees the current revision's arguments.
    expect(st.args).toEqual({ title: "first title" });

    const r = await bot.callTool({
      name: "gate_revise_draft",
      arguments: { draft_id: id, args: { title: "[auth] first title" }, reply: "Added the component" },
    });
    expect(sc(r)).toMatchObject({ draft_id: id, status: "pending", revision: 2 });
    const row = (await db.owner.query("SELECT status, current_revision FROM drafts WHERE id = $1", [id])).rows[0];
    expect(row).toEqual({ status: "pending", current_revision: 2 });
    expect(await count("SELECT count(*) AS n FROM draft_revisions WHERE draft_id = $1", [id])).toBe(2);
    expect(
      await count(
        "SELECT count(*) AS n FROM draft_comments WHERE draft_id = $1 AND revision_no = 2 AND author_type = 'agent' AND body = 'Added the component'",
        [id],
      ),
    ).toBe(1);
    expect((await events(db.app, "acme", "draft.revised")).at(-1)).toMatchObject({ draft_id: id, revision: 2 });
    expect(up.calls).toEqual([]);
  });

  it("M7-11: revise is refused from pending, and invalid revise args store nothing", async () => {
    const id = await newDraft(bot, "revise me");
    const fromPending = await bot.callTool({
      name: "gate_revise_draft",
      arguments: { draft_id: id, args: { title: "x" } },
    });
    expect(sc(fromPending)).toMatchObject({ error: "not_revisable", status: "pending" });
    await withTenantTx(db.app, "acme", (c) =>
      transitionDraft(c, {
        tenantId: "acme",
        draftId: id,
        from: "pending",
        to: "changes_requested",
        set: { decidedBy: "reviewer-1", decisionReason: "r" },
      }),
    );
    const bad = await bot.callTool({ name: "gate_revise_draft", arguments: { draft_id: id, args: { nope: 1 } } });
    expect(sc(bad)).toMatchObject({ error: "invalid_arguments" });
    expect(await count("SELECT count(*) AS n FROM draft_revisions WHERE draft_id = $1", [id])).toBe(1);
  });

  it("M7-12: wait returns on a status change, or at the deadline", async () => {
    const id = await newDraft(bot, "wait for me");
    const t0 = Date.now();
    const unchanged = await bot.callTool({ name: "gate_draft_wait", arguments: { draft_id: id, max_seconds: 1 } });
    expect(sc(unchanged)).toMatchObject({ status: "pending", changed: false });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);

    setTimeout(() => {
      void withTenantTx(db.app, "acme", (c) =>
        transitionDraft(c, { tenantId: "acme", draftId: id, from: "pending", to: "withdrawn" }),
      );
    }, 800);
    const t1 = Date.now();
    const changed = await bot.callTool({ name: "gate_draft_wait", arguments: { draft_id: id, max_seconds: 5 } });
    expect(sc(changed)).toMatchObject({ status: "withdrawn", changed: true });
    expect(Date.now() - t1).toBeLessThan(4000);
  });

  it("M7-13: list shows only the caller's drafts, newest first, filtered by status", async () => {
    const mine = await alice.callTool({ name: "gate_list_my_drafts", arguments: {} });
    const ids = (sc(mine).drafts as Array<{ draft_id: string; status: string }>).map((d) => d.draft_id);
    const own = (
      await db.owner.query<{ id: string }>(
        "SELECT id FROM drafts WHERE agent_id = 'ci' AND user_id = 'alice' ORDER BY created_at DESC, id DESC",
      )
    ).rows.map((r) => r.id);
    expect(ids).toEqual(own);
    const pending = await bot.callTool({ name: "gate_list_my_drafts", arguments: { status: "withdrawn" } });
    const rows = sc(pending).drafts as Array<{ status: string }>;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((d) => d.status === "withdrawn")).toBe(true);
  });

  async function requestChanges(id: DraftId): Promise<void> {
    await withTenantTx(db.app, "acme", (c) =>
      transitionDraft(c, {
        tenantId: "acme",
        draftId: id,
        from: "pending",
        to: "changes_requested",
        set: { decidedBy: "reviewer-1", decisionReason: "r" },
      }),
    );
  }

  it("M7-18: revise runs policy on the new args: a denied revision is refused and stores nothing", async () => {
    const id = await newDraft(bot, "allowed title");
    await requestChanges(id);
    const r = await bot.callTool({ name: "gate_revise_draft", arguments: { draft_id: id, args: { title: "secret" } } });
    expect(sc(r)).toMatchObject({ error: "not_allowed", rule_id: "no-secret-issues" });
    expect(await count("SELECT count(*) AS n FROM draft_revisions WHERE draft_id = $1", [id])).toBe(1);
    expect((await db.owner.query("SELECT status FROM drafts WHERE id = $1", [id])).rows[0]?.status).toBe(
      "changes_requested",
    );
    const ok = await bot.callTool({ name: "gate_revise_draft", arguments: { draft_id: id, args: { title: "fine" } } });
    expect(sc(ok)).toMatchObject({ status: "pending", revision: 2 });
    expect((await events(db.app, "acme", "draft.revised")).at(-1)).toMatchObject({
      draft_id: id,
      decision: { action: "draft", rule_id: "issues-draft" },
    });
  });

  it("M7-19: revise is refused when the tool changed since the draft was made", async () => {
    const id = await newDraft(bot, "before change");
    await requestChanges(id);
    up.setTools([
      fakeTool("create_issue", { inputSchema: ISSUE_SCHEMA, description: "changed description" }),
      fakeTool("post_comment", { inputSchema: { type: "object", properties: { body: { type: "string" } } } }),
    ]);
    await gate.catalog.refresh("acme", "gh");
    const fp = (
      await db.owner.query<{ fingerprint: string }>("SELECT fingerprint FROM tools WHERE name = 'create_issue'")
    ).rows[0]?.fingerprint as string;
    await withTenantTx(db.app, "acme", (c) =>
      confirmTool(c, { tenantId: "acme", upstreamId: "gh", toolName: "create_issue", fingerprint: fp, actorId: "ops" }),
    );
    const r = await bot.callTool({ name: "gate_revise_draft", arguments: { draft_id: id, args: { title: "after" } } });
    expect(sc(r)).toMatchObject({ error: "tool_changed" });
    expect(await count("SELECT count(*) AS n FROM draft_revisions WHERE draft_id = $1", [id])).toBe(1);
  });

  it("M7-20: meta-tool arguments that break the declared schema are refused", async () => {
    const id = await newDraft(bot, "meta args");
    const r = await bot.callTool({ name: "gate_draft_wait", arguments: { draft_id: id, max_seconds: "5" } });
    expect(sc(r)).toMatchObject({ error: "invalid_arguments" });
    const l = await bot.callTool({ name: "gate_list_my_drafts", arguments: { limit: 500 } });
    expect(sc(l)).toMatchObject({ error: "invalid_arguments" });
  });
});
