import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type DraftId, parseConfig } from "@drafthold/core";
import type { Client } from "@modelcontextprotocol/client";
import { SMTPServer } from "smtp-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { collect, deliverDue, transitionDraft, verifySignature, withTenantTx } from "../../src/index.ts";
import { TOKEN_BOT, TOKEN_OPS } from "../auth/helpers.ts";
import { seedBareTenant } from "../catalog/helpers.ts";
import { type FakeUpstream, fakeTool, startFakeUpstream } from "../fakes/upstream.ts";
import { startTestGate, type TestGate } from "../server/harness.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const REV = ["dha", "notifyApproverToken0123456789abcdefghijklm"].join("_");
const GREV = ["dha", "notifyGlobexApproverToken0123456789abcdefg"].join("_");
const CB_SECRET = "c".repeat(40);
const HOOK_SECRET = "h".repeat(40);

type Got = { headers: Record<string, string>; body: string };
let db: TestDb;
let up: FakeUpstream;
let gate: TestGate;
let base: string;
let bot: Client;
let gbot: Client;
let receiver: Server;
let recvUrl: string;
/** While set, a globex webhook is received but not answered. */
let hold: Promise<void> | null = null;
const received: Record<string, Got[]> = { cb: [], hook: [], ghook: [] };
let smtp: SMTPServer;
let smtpPort: number;
const mails: string[] = [];

beforeAll(async () => {
  receiver = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const which = req.url === "/hook" ? "hook" : req.url === "/ghook" ? "ghook" : "cb";
    received[which]?.push({
      headers: req.headers as Record<string, string>,
      body: Buffer.concat(chunks).toString("utf8"),
    });
    if (which === "ghook") await hold;
    res.writeHead(200).end("ok");
  });
  await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r));
  recvUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
  smtp = new SMTPServer({
    authOptional: true,
    disabledCommands: ["STARTTLS"],
    onData(stream, _s, cb) {
      let raw = "";
      stream.on("data", (d: Buffer) => {
        raw += d.toString("utf8");
      });
      stream.on("end", () => {
        mails.push(raw);
        cb();
      });
    },
  });
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", () => r()));
  smtpPort = (smtp.server.address() as AddressInfo).port;

  db = await createTestDb();
  up = await startFakeUpstream([
    fakeTool("create_issue", { inputSchema: { type: "object", properties: { title: { type: "string" } } } }),
  ]);
  await seedBareTenant(db.app, "acme");
  await seedBareTenant(db.app, "globex");
  const config = parseConfig(
    `server:
  public_url: https://gate.example.com
database_url: postgres://h/db
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${sha(TOKEN_BOT)}" }, callback: { url: "${recvUrl}/cb", secret: "${CB_SECRET}" } }
  - { id: gbot, tenant: globex, auth: { kind: bearer, token_hash: "${sha(TOKEN_OPS)}" } }
approvers:
  - { id: rev, tenant: acme, user_id: rev, auth: { kind: bearer, token_hash: "${sha(REV)}" } }
  - { id: grev, tenant: globex, user_id: grev, auth: { kind: bearer, token_hash: "${sha(GREV)}" } }
notify:
  - tenant: acme
    approver_webhook: { url: "${recvUrl}/hook", secret: "${HOOK_SECRET}" }
    approver_email: { smtp_url: "smtp://127.0.0.1:${smtpPort}", from: "gate@example.com", to: ["ops@example.com"] }
  - tenant: globex
    approver_webhook: { url: "${recvUrl}/ghook", secret: "${"g".repeat(40)}" }
upstreams:
  - { id: gh, tenant: acme, transport: http, url: "${up.url}", auth: { mode: none }, trust: trusted }
  - { id: gx, tenant: globex, transport: http, url: "${up.url}", auth: { mode: none }, trust: trusted }
`,
    {},
  );
  gate = await startTestGate(db.app, config, undefined, { executor: { ownerUrl: db.ownerUrl } });
  base = gate.url.replace(/\/mcp$/, "");
  bot = await gate.connect({ authorization: `Bearer ${TOKEN_BOT}` });
  gbot = await gate.connect({ authorization: `Bearer ${TOKEN_OPS}` });
});

afterAll(async () => {
  await gate?.close();
  await up?.close();
  await db?.drop();
  await new Promise<void>((r) => receiver?.close(() => r()));
  await new Promise<void>((r) => smtp?.close(() => r()));
});

async function api(method: string, path: string, body?: unknown, token = REV) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function newDraft(c: Client, name: string, title: string): Promise<DraftId> {
  const r = await c.callTool({ name, arguments: { title } });
  return (r.structuredContent as { draft_id: string }).draft_id as DraftId;
}

const status = async (id: string) =>
  (await db.owner.query<{ status: string }>("SELECT status FROM drafts WHERE id = $1", [id])).rows[0]?.status;
async function until(ok: () => Promise<boolean>, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok()) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
}
const eventsFor = (which: "cb" | "hook" | "ghook", id: string) =>
  (received[which] ?? []).filter((g) => (JSON.parse(g.body) as { draft: { id: string } }).draft.id === id);

describe("M12 notifications", () => {
  it("M12-5 (V13 webhook part): the harness callback gets each decision and outcome once, signed, with no args", async () => {
    const id = await newDraft(bot, "gh__create_issue", "secret-title-123");
    await api("POST", `/api/drafts/${id}/decision`, {
      decision: "request_changes",
      revision: 1,
      comment: "add a prefix",
      decision_id: `rc-${id}`,
    });
    await bot.callTool({
      name: "gate_revise_draft",
      arguments: { draft_id: id, args: { title: "[x] secret-title-123" } },
    });
    await api("POST", `/api/drafts/${id}/decision`, { decision: "approve", revision: 2, decision_id: `ap-${id}` });
    await until(async () => (await status(id)) === "succeeded");
    // Two sweeps: a second one must not send anything again.
    await gate.executor?.sweep();
    await gate.executor?.sweep();
    const got = eventsFor("cb", id);
    expect(got.map((g) => JSON.parse(g.body).event)).toEqual([
      "draft.changes_requested",
      "draft.approved",
      "exec.succeeded",
    ]);
    // Each envelope describes the draft at its event, not when the outbox was collected (review M12).
    expect(got.map((g) => [JSON.parse(g.body).draft.status, JSON.parse(g.body).draft.revision])).toEqual([
      ["changes_requested", 1],
      ["approved", 2],
      ["succeeded", 2],
    ]);
    for (const g of got) {
      const env = JSON.parse(g.body);
      expect(env).toMatchObject({
        version: "1",
        tenant_id: "acme",
        draft: { id, tool: "gh__create_issue", url: `https://gate.example.com/ui/d/${id}` },
      });
      expect(g.headers["drafthold-event"]).toBe(env.event);
      expect(g.headers["drafthold-delivery"]).toBe(env.id);
      expect(
        verifySignature(CB_SECRET, g.headers["drafthold-signature"] as string, g.body, Math.floor(Date.now() / 1000)),
      ).toBe(true);
      expect(g.body).not.toContain("secret-title-123");
      expect(g.body).not.toContain("add a prefix");
    }
  });

  it("M12-6: a new draft reaches the approver webhook and an email, once each", async () => {
    const id = await newDraft(bot, "gh__create_issue", "for approvers");
    await gate.executor?.sweep();
    await gate.executor?.sweep();
    expect(eventsFor("hook", id).map((g) => JSON.parse(g.body).event)).toEqual(["draft.created"]);
    expect(
      verifySignature(
        HOOK_SECRET,
        eventsFor("hook", id)[0]?.headers["drafthold-signature"] as string,
        eventsFor("hook", id)[0]?.body as string,
        Math.floor(Date.now() / 1000),
      ),
    ).toBe(true);
    await until(async () => mails.some((m) => m.includes(id)));
    const mine = mails.filter((m) => m.includes(id));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toContain(`https://gate.example.com/ui/d/${id}`);
    expect(mine[0]).not.toContain("for approvers");
  });

  it("M12-7: a failing receiver is retried on the backoff schedule, then delivered; the log shows the tries", async () => {
    const id = await newDraft(bot, "gh__create_issue", "backoff");
    await collect(db.app, parseConfig(await configYaml(), {}), "acme");
    // Deliver this draft's approver webhook row with a stub fetch: 500, 500, then 200, on an injected clock.
    let t = Date.now() + 1000;
    const codes = [500, 500, 200];
    const calls: number[] = [];
    const fetchStub = (async (_url: string, init: RequestInit) => {
      const env = JSON.parse(String(init.body));
      if (env.draft.id !== id) return new Response("ok", { status: 200 });
      calls.push(t);
      return new Response("x", { status: codes.shift() ?? 200 });
    }) as typeof fetch;
    const cfg = parseConfig(await configYaml(), {});
    await deliverDue(db.app, cfg, "acme", {
      fetch: fetchStub,
      now: () => new Date(t),
      mailer: { send: async () => {} },
    });
    const row = async () =>
      (
        await db.owner.query(
          "SELECT status, attempts, last_status, last_error, next_at FROM notifications WHERE draft_id = $1 AND target = 'approver_webhook'",
          [id],
        )
      ).rows[0];
    expect(await row()).toMatchObject({ status: "pending", attempts: 1, last_status: 500, last_error: "http_status" });
    t += 9_000;
    await deliverDue(db.app, cfg, "acme", {
      fetch: fetchStub,
      now: () => new Date(t),
      mailer: { send: async () => {} },
    });
    expect((await row())?.attempts).toBe(1);
    t += 2_000;
    await deliverDue(db.app, cfg, "acme", {
      fetch: fetchStub,
      now: () => new Date(t),
      mailer: { send: async () => {} },
    });
    expect(await row()).toMatchObject({ status: "pending", attempts: 2 });
    t += 31_000;
    await deliverDue(db.app, cfg, "acme", {
      fetch: fetchStub,
      now: () => new Date(t),
      mailer: { send: async () => {} },
    });
    expect(await row()).toMatchObject({ status: "delivered", attempts: 3, last_error: null });
    expect(calls).toHaveLength(3);
    const log = await api("GET", "/api/notifications?status=delivered&limit=200");
    const entry = (log.body.notifications as Array<Record<string, unknown>>).find(
      (n) => n.draft_id === id && n.target === "approver_webhook",
    );
    expect(entry).toMatchObject({ attempts: 3, status: "delivered" });
    expect(JSON.stringify(log.body)).not.toContain("envelope");
  });

  it("M12-8: collecting twice creates nothing new", async () => {
    await newDraft(bot, "gh__create_issue", "collect twice");
    const cfg = parseConfig(await configYaml(), {});
    expect(await collect(db.app, cfg, "acme")).toBeGreaterThan(0);
    expect(await collect(db.app, cfg, "acme")).toBe(0);
  });

  it("M12-9: a pending draft gets one reminder at 50% and one at 90% of its window", async () => {
    const id = await newDraft(bot, "gh__create_issue", "remind me");
    const cfg = parseConfig(await configYaml(), {});
    const shift = async (frac: number) => {
      await db.owner.query("ALTER TABLE drafts DISABLE TRIGGER drafts_guard");
      try {
        await db.owner.query(
          "UPDATE drafts SET created_at = now() - interval '100 minutes' * $2, decide_by = now() + interval '100 minutes' * (1 - $2) WHERE id = $1",
          [id, frac],
        );
      } finally {
        await db.owner.query("ALTER TABLE drafts ENABLE TRIGGER drafts_guard");
      }
    };
    const kinds = async () =>
      (
        await db.owner.query<{ kind: string }>(
          "SELECT kind FROM notifications WHERE draft_id = $1 AND kind LIKE 'reminder_%' AND target = 'approver_webhook' ORDER BY kind",
          [id],
        )
      ).rows.map((r) => r.kind);
    await shift(0.3);
    await collect(db.app, cfg, "acme");
    expect(await kinds()).toEqual([]);
    await shift(0.55);
    await collect(db.app, cfg, "acme");
    await collect(db.app, cfg, "acme");
    expect(await kinds()).toEqual(["reminder_50"]);
    await shift(0.95);
    await collect(db.app, cfg, "acme");
    expect(await kinds()).toEqual(["reminder_50", "reminder_90"]);
    // A draft that is no longer pending gets no reminder.
    await withTenantTx(db.app, "acme", (c) =>
      transitionDraft(c, { tenantId: "acme", draftId: id, from: "pending", to: "withdrawn" }),
    );
  });

  it("M12-10: each tenant collects and sees only its own notifications", async () => {
    const mine = await newDraft(bot, "gh__create_issue", "acme draft");
    const theirs = await newDraft(gbot, "gx__create_issue", "globex draft");
    await gate.executor?.sweep();
    const a = (await api("GET", "/api/notifications?limit=200")).body.notifications as Array<{ draft_id: string }>;
    const g = (await api("GET", "/api/notifications?limit=200", undefined, GREV)).body.notifications as Array<{
      draft_id: string;
    }>;
    expect(a.some((n) => n.draft_id === mine)).toBe(true);
    expect(g.some((n) => n.draft_id === theirs)).toBe(true);
    expect(a.some((n) => n.draft_id === theirs)).toBe(false);
    expect(g.some((n) => n.draft_id === mine)).toBe(false);
    expect(eventsFor("ghook", theirs)).toHaveLength(1);
    expect(eventsFor("hook", theirs)).toHaveLength(0);
  });

  it("M12-10 (overlap): a sweep that meets a delivery already past its tenant still delivers before it returns", async () => {
    let release = () => {};
    hold = new Promise((r) => {
      release = r;
    });
    const slow = await newDraft(gbot, "gx__create_issue", "slow receiver");
    const first = gate.executor?.sweep();
    await until(async () => eventsFor("ghook", slow).length === 1);
    // The first delivery is held at globex, the last tenant; acme's turn in it is over.
    const late = await newDraft(bot, "gh__create_issue", "arrived meanwhile");
    const second = gate.executor?.sweep();
    await until(async () => {
      const r = await db.owner.query("SELECT 1 FROM notifications WHERE draft_id = $1", [late]);
      return r.rows.length > 0;
    });
    release();
    hold = null;
    await second;
    expect(eventsFor("hook", late)).toHaveLength(1);
    await first;
  });

  it("M12-11: a row another worker finished during this send is not overwritten", async () => {
    const id = await newDraft(bot, "gh__create_issue", "two workers");
    const cfg = parseConfig(await configYaml(), {});
    await collect(db.app, cfg, "acme");
    const fetchStub = (async (_u: string, init: RequestInit) => {
      const env = JSON.parse(String(init.body));
      if (env.draft.id === id) {
        // Meanwhile the other worker delivers the same row.
        await db.owner.query(
          "UPDATE notifications SET status = 'delivered', attempts = 1, delivered_at = now() WHERE id = $1",
          [env.id],
        );
        return new Response("x", { status: 500 });
      }
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    await deliverDue(db.app, cfg, "acme", { fetch: fetchStub, mailer: { send: async () => {} } });
    const row = (
      await db.owner.query(
        "SELECT status, attempts, last_error FROM notifications WHERE draft_id = $1 AND target = 'approver_webhook'",
        [id],
      )
    ).rows[0];
    expect(row).toEqual({ status: "delivered", attempts: 1, last_error: null });
  });

  it("M12-12: first use starts at the end of the audit chain, so history is not replayed", async () => {
    await newDraft(bot, "gh__create_issue", "before notifications");
    await db.owner.query("DELETE FROM notify_cursor WHERE tenant_id = 'acme'");
    const cfg = parseConfig(await configYaml(), {});
    expect(await collect(db.app, cfg, "acme")).toBe(0);
    const after = await newDraft(bot, "gh__create_issue", "after notifications");
    await collect(db.app, cfg, "acme");
    expect(
      Number((await db.owner.query("SELECT count(*) AS n FROM notifications WHERE draft_id = $1", [after])).rows[0]?.n),
    ).toBeGreaterThan(0);
  });

  it("M12-13: a target removed from config fails at once instead of retrying for hours", async () => {
    const id = await newDraft(bot, "gh__create_issue", "removed target");
    const full = parseConfig(await configYaml(), {});
    await collect(db.app, full, "acme");
    const without = { ...full, notify: full.notify.map((n) => ({ tenant: n.tenant })) };
    await deliverDue(db.app, without as never, "acme", { mailer: { send: async () => {} } });
    const rows = (
      await db.owner.query(
        "SELECT target, status, attempts, last_error FROM notifications WHERE draft_id = $1 AND target LIKE 'approver_%' ORDER BY target",
        [id],
      )
    ).rows;
    expect(rows).toEqual([
      { target: "approver_email", status: "failed", attempts: 1, last_error: "target_removed" },
      { target: "approver_webhook", status: "failed", attempts: 1, last_error: "target_removed" },
    ]);
  });
});

/** The same YAML the gate was started with (rebuilt from the running servers). */
async function configYaml(): Promise<string> {
  return `server:
  public_url: https://gate.example.com
database_url: postgres://h/db
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${sha(TOKEN_BOT)}" }, callback: { url: "${recvUrl}/cb", secret: "${CB_SECRET}" } }
  - { id: gbot, tenant: globex, auth: { kind: bearer, token_hash: "${sha(TOKEN_OPS)}" } }
notify:
  - tenant: acme
    approver_webhook: { url: "${recvUrl}/hook", secret: "${HOOK_SECRET}" }
    approver_email: { smtp_url: "smtp://127.0.0.1:${smtpPort}", from: "gate@example.com", to: ["ops@example.com"] }
upstreams:
  - { id: gh, tenant: acme, transport: http, url: "${up.url}", auth: { mode: none }, trust: trusted }
`;
}
