import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { type GateConfig, parseConfig } from "@drafthold/core";
import { compilePolicy } from "@drafthold/policy";
import { serve } from "@hono/node-server";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type Catalog, createAuthenticator, createCatalog } from "../../src/index.ts";
import { createGate, type Gate } from "../../src/server/index.ts";
import { TOKEN_BOT, TOKEN_OPS } from "../auth/helpers.ts";
import { events, seedBareTenant } from "../catalog/helpers.ts";
import { RING } from "../db/fixtures.ts";
import { type FakeUpstream, fakeTool, startFakeUpstream } from "../fakes/upstream.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

const WEB_TOOLS = [
  fakeTool("list_issues", { annotations: { readOnlyHint: true, openWorldHint: false } }),
  fakeTool("fetch_page", { annotations: { readOnlyHint: true } }),
  fakeTool("send_email"),
  fakeTool("delete_repo"),
  fakeTool("create_issue"),
  fakeTool("list_labels", { annotations: { readOnlyHint: true, openWorldHint: false } }),
  fakeTool("old_tool", { annotations: { readOnlyHint: true, openWorldHint: false } }),
];

function gateConfig(webUrl: string, otherUrl: string, onChange: "hide" | "draft" = "hide"): GateConfig {
  return parseConfig(
    `server:
  public_url: https://gate.example.com
database_url: postgres://h/db
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${sha(TOKEN_BOT)}" } }
  - { id: gbot, tenant: globex, auth: { kind: bearer, token_hash: "${sha(TOKEN_OPS)}" } }
upstreams:
  - { id: web, tenant: acme, transport: http, url: "${webUrl}", auth: { mode: none }, trust: trusted }
  - { id: other, tenant: globex, transport: http, url: "${otherUrl}", auth: { mode: none }, trust: trusted }
policy: { on_change: ${onChange} }
policies:
  - { id: no-deletes, match: { tool: web__delete_repo }, action: deny, reason: Deleting repositories is not allowed here }
  - { id: issues-draft, match: { tool: web__create_issue }, action: draft }
  - { id: taint-sends, match: { side_effect_class: external-communication, run: { tainted: true } }, action: draft }
  - { id: sends-ok, match: { tool: web__send_email }, action: auto }
  - { id: reads-pass, match: { annotations: { readOnlyHint: true }, upstream_trust: trusted }, action: auto }
`,
    {},
  );
}

let db: TestDb;
let web: FakeUpstream;
let other: FakeUpstream;
let catalog: Catalog;
let gate: Gate;
let url: string;
let stop: () => Promise<void>;
const exporter = new InMemorySpanExporter();
const tracer = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }).getTracer("test");
const clients: Client[] = [];

async function connect(token: string, headers: Record<string, string> = {}): Promise<Client> {
  const c = new Client({ name: "test-client", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${token}`, ...headers } },
    }),
  );
  clients.push(c);
  return c;
}

const callText = (r: { content?: unknown }) =>
  ((r.content ?? []) as Array<{ text?: string }>).map((x) => x.text ?? "").join(" ");

beforeAll(async () => {
  db = await createTestDb();
  web = await startFakeUpstream(WEB_TOOLS);
  other = await startFakeUpstream([fakeTool("other_read", { annotations: { readOnlyHint: true } })]);
  await seedBareTenant(db.app, "acme");
  await seedBareTenant(db.app, "globex");
  const config = gateConfig(`${web.url}`, `${other.url}`);
  catalog = createCatalog({ db: db.app, keyring: RING, config });
  await catalog.refresh("acme", "web");
  await catalog.refresh("globex", "other");
  // One quarantined tool (its definition changed) and one unlisted tool.
  web.setTools(
    WEB_TOOLS.filter((t) => t.name !== "old_tool").map((t) =>
      t.name === "list_labels" ? { ...t, description: "changed" } : t,
    ),
  );
  await catalog.refresh("acme", "web");
  gate = await createGate({
    db: db.app,
    config,
    keyring: RING,
    authenticator: createAuthenticator(config),
    catalog,
    policy: compilePolicy(config),
    tracer,
  });
  const server = serve({ fetch: gate.app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((r) => server.once("listening", () => r()));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  stop = () => new Promise<void>((r) => server.close(() => r()));
});

afterEach(() => exporter.reset());

afterAll(async () => {
  for (const c of clients) await c.close().catch(() => {});
  await stop?.();
  await catalog?.close();
  await web?.close();
  await other?.close();
  await db?.drop();
});

describe("M6 downstream server", () => {
  it.each([
    ["no Authorization header", {}],
    ["a bad token", { authorization: "Bearer dh_nope" }],
  ])("M6-1: %s gets HTTP 401 before the SDK", async (_l, headers) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/^Bearer/);
    expect(await res.text()).not.toContain("dh_nope");
  });

  it("M6-2: each tenant sees only its own tools, ordered, then the gate_* tools", async () => {
    const acme = (await (await connect(TOKEN_BOT)).listTools()).tools.map((t) => t.name);
    const globex = (await (await connect(TOKEN_OPS)).listTools()).tools.map((t) => t.name);
    const upstreamPart = (names: string[]) => names.filter((n) => !n.startsWith("gate_"));
    expect(upstreamPart(acme)).toEqual([...upstreamPart(acme)].sort());
    expect(upstreamPart(acme).every((n) => n.startsWith("web__"))).toBe(true);
    expect(upstreamPart(globex)).toEqual(["other__other_read"]);
    expect(acme.slice(-5)).toEqual([
      "gate_draft_status",
      "gate_draft_wait",
      "gate_list_my_drafts",
      "gate_withdraw_draft",
      "gate_revise_draft",
    ]);
  });

  it("M6-3: quarantined and unlisted tools are hidden under on_change hide", async () => {
    const names = (await (await connect(TOKEN_BOT)).listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("web__list_labels");
    expect(names).not.toContain("web__old_tool");
    expect(names).toContain("web__list_issues");
  });

  it("M6-4: a listed tool carries the gated name, the gate's annotations and the upstream's under _meta", async () => {
    const tools = (await (await connect(TOKEN_BOT)).listTools()).tools;
    const t = tools.find((x) => x.name === "web__list_issues");
    expect(t?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(t?._meta?.["ai.aatra.gate/upstream"]).toMatchObject({
      annotations: { readOnlyHint: true, openWorldHint: false },
    });
  });

  it("M6-5 (V1): a trusted read passes, with one call.passed row and one CLIENT span", async () => {
    const before = (await events(db.app, "acme", "call.passed")).length;
    const c = await connect(TOKEN_BOT);
    const r = await c.callTool({ name: "web__list_issues", arguments: { q: "x" } });
    expect(r.isError).toBeFalsy();
    expect(web.calls.at(-1)).toMatchObject({ name: "list_issues", arguments: { q: "x" } });
    const passed = await events(db.app, "acme", "call.passed");
    expect(passed.length).toBe(before + 1);
    expect(passed.at(-1)).toMatchObject({
      tool: "web__list_issues",
      upstream_id: "web",
      decision: { action: "auto", rule_id: "reads-pass" },
    });
    const client = exporter.getFinishedSpans().filter((s) => s.kind === 2);
    expect(client).toHaveLength(1);
    expect(client[0]?.attributes).toMatchObject({
      "mcp.method.name": "tools/call",
      "gen_ai.tool.name": "list_issues",
      "gen_ai.operation.name": "execute_tool",
    });
  });

  it("M6-6: a deny rule refuses without calling the upstream", async () => {
    const calls = web.calls.length;
    const r = await (await connect(TOKEN_BOT)).callTool({ name: "web__delete_repo", arguments: {} });
    expect(web.calls.length).toBe(calls);
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({ denied: true, rule_id: "no-deletes", retry_allowed: false });
    expect(callText(r)).toContain("Deleting repositories is not allowed here");
    expect((await events(db.app, "acme", "call.denied")).at(-1)).toMatchObject({ tool: "web__delete_repo" });
  });

  // Changed in M7: a draft decision now creates a draft (it was refused before drafts existed).
  it("M6-7: a draft decision never reaches the upstream, and the decided action is audited", async () => {
    const calls = web.calls.length;
    const r = await (await connect(TOKEN_BOT)).callTool({ name: "web__create_issue", arguments: { title: "t" } });
    expect(web.calls.length).toBe(calls);
    expect(r.structuredContent).toMatchObject({ status: "pending_approval", retry_allowed: false });
    expect((await events(db.app, "acme", "draft.created")).at(-1)).toMatchObject({
      decision: { action: "draft", rule_id: "issues-draft" },
    });
  });

  it("M6-8: an unknown tool is a guard deny with no upstream call", async () => {
    const calls = web.calls.length;
    const r = await (await connect(TOKEN_BOT)).callTool({ name: "web__nope", arguments: {} });
    expect(web.calls.length).toBe(calls);
    expect(r.structuredContent).toMatchObject({ denied: true, rule_id: "guard" });
    expect((await events(db.app, "acme", "call.denied")).at(-1)).toMatchObject({ tool: "web__nope" });
  });

  it("M6-9 (V14 marking): an open-world read taints the run and the principal, so a later send is held", async () => {
    const c = await connect(TOKEN_BOT, { "drafthold-run-id": "run-taint-1" });
    const read = await c.callTool({ name: "web__fetch_page", arguments: { url: "https://x.example" } });
    expect(read.isError).toBeFalsy();
    // Changed in M7: "held" is now a draft (it was a refusal before drafts existed).
    const calls = web.calls.length;
    const held = await c.callTool({ name: "web__send_email", arguments: {} });
    expect(held.structuredContent).toMatchObject({ status: "pending_approval" });
    expect((await events(db.app, "acme", "draft.created")).at(-1)).toMatchObject({
      decision: { rule_id: "taint-sends" },
    });
    const fresh = await connect(TOKEN_BOT, { "drafthold-run-id": "run-taint-2" });
    const heldNewRun = await fresh.callTool({ name: "web__send_email", arguments: { to: "other" } });
    expect(heldNewRun.structuredContent).toMatchObject({ status: "pending_approval" });
    expect((await events(db.app, "acme", "draft.created")).at(-1)).toMatchObject({
      decision: { rule_id: "taint-sends" },
    });
    expect(web.calls.length).toBe(calls);
  });

  it("M6-10: when the taint mark cannot be written, the agent gets an error, not the upstream result", async () => {
    await db.owner.query("REVOKE INSERT ON principal_taint FROM gate_app");
    try {
      const c = await connect(TOKEN_BOT, { "drafthold-run-id": "run-fault-1" });
      const r = await c.callTool({ name: "web__fetch_page", arguments: {} });
      expect(r.isError).toBe(true);
      expect(callText(r)).not.toContain("called fetch_page");
      expect(web.calls.at(-1)?.name).toBe("fetch_page");
      expect(callText(r)).toMatch(/may have run/i);
      expect(callText(r)).toMatch(/do not retry/i);
      expect(r.structuredContent).toMatchObject({ retry_allowed: false });
    } finally {
      await db.owner.query("GRANT INSERT ON principal_taint TO gate_app");
    }
  });

  it("M6-10b: when the decision cannot be made (database error), the agent gets a fixed error and nothing runs", async () => {
    const calls = web.calls.length;
    await db.owner.query("REVOKE SELECT ON run_taint FROM gate_app");
    try {
      const r = await (await connect(TOKEN_BOT, { "drafthold-run-id": "run-fault-2" })).callTool({
        name: "web__list_issues",
        arguments: {},
      });
      expect(r.isError).toBe(true);
      expect(callText(r)).not.toMatch(/permission|denied for|run_taint|select/i);
      expect(r.structuredContent).toMatchObject({ error: "unavailable", retry_allowed: false });
      expect(web.calls.length).toBe(calls);
    } finally {
      await db.owner.query("GRANT SELECT ON run_taint TO gate_app");
    }
  });

  it("M6-14: an upstream failure on an auto call is a fixed error, audited with outcome upstream_error", async () => {
    web.setDown(true);
    try {
      const r = await (await connect(TOKEN_BOT)).callTool({ name: "web__list_issues", arguments: {} });
      expect(r.isError).toBe(true);
      expect(callText(r)).not.toMatch(/at |Error:|127\.0\.0\.1|503/);
      expect(r.structuredContent).toMatchObject({ retry_allowed: false });
      expect((await events(db.app, "acme", "call.passed")).at(-1)).toMatchObject({ outcome: "upstream_error" });
    } finally {
      web.setDown(false);
    }
  });

  it("M6-11: the upstream sees no agent token, caller header or caller _meta except traceparent", async () => {
    const c = await connect(TOKEN_BOT, { "x-secret": "s3cr3t" });
    await c.callTool({
      name: "web__list_issues",
      arguments: {},
      _meta: { traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01", "x-private": "nope" },
    });
    const req = web.seen.filter((s) => s.body.includes('"tools/call"')).at(-1);
    expect(JSON.stringify(req?.headers)).not.toContain(TOKEN_BOT);
    expect(JSON.stringify(req?.headers)).not.toContain("s3cr3t");
    expect(req?.body).not.toContain("x-private");
    expect(web.calls.at(-1)?._meta).toMatchObject({
      traceparent: expect.stringMatching(/^00-0af7651916cd43dd8448eb211c80319c-/),
    });
  });

  // Changed in M7: the meta-tools work; an unknown draft id reads as not found and changes nothing.
  it("M6-12: a gate_* meta-tool answers, and an unknown draft is not found", async () => {
    const r = await (await connect(TOKEN_BOT)).callTool({ name: "gate_draft_status", arguments: { draft_id: "d_x" } });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({ error: "not_found" });
  });

  it("M6-13: a foreign Origin is refused, and a Mcp-Method header that disagrees with the body is -32020", async () => {
    const base = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${TOKEN_BOT}`,
    };
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const foreign = await fetch(url, { method: "POST", headers: { ...base, origin: "https://evil.example" }, body });
    expect(foreign.status).toBe(403);
    for (const origin of ["http://gate.example.com", "https://gate.example.com:9999", "http://localhost:3000"]) {
      const r = await fetch(url, { method: "POST", headers: { ...base, origin }, body });
      expect(r.status, origin).toBe(403);
    }
    const same = await fetch(url, { method: "POST", headers: { ...base, origin: "https://gate.example.com" }, body });
    expect(same.status).toBe(200);
    // A modern-era request (the legacy era has no such headers), shaped as the SDK client sends one.
    const modern = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    });
    const mismatch = await fetch(url, {
      method: "POST",
      headers: { ...base, "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call" },
      body: modern,
    });
    expect(await mismatch.text()).toContain("-32020");
  });

  it("M6-15: each tenant's policy version is stored, and decisions carry it", async () => {
    const r = await db.owner.query<{ tenant_id: string; id: string }>(
      "SELECT tenant_id, id FROM policy_versions ORDER BY tenant_id",
    );
    expect(r.rows.map((x) => x.tenant_id)).toEqual(["acme", "globex"]);
    await (await connect(TOKEN_BOT)).callTool({ name: "web__list_issues", arguments: {} });
    const last = (await events(db.app, "acme", "call.passed")).at(-1) as { decision: { policy_version: string } };
    expect(r.rows.find((x) => x.tenant_id === "acme")?.id).toBe(last.decision.policy_version);
  });

  it("M6-16: audit rows hold an args hash, never the arguments or the result", async () => {
    await (await connect(TOKEN_BOT)).callTool({ name: "web__list_issues", arguments: { secret_arg: "value-123" } });
    const last = (await events(db.app, "acme", "call.passed")).at(-1);
    expect(JSON.stringify(last)).not.toContain("value-123");
    const c = await connect(TOKEN_BOT);
    for (const name of ["web__delete_repo", "web__nope", "web__create_issue"]) {
      await c.callTool({ name, arguments: { title: "t", secret_arg: "denied-456" } });
    }
    // Changed in M7: the create_issue call is a draft, so its row is draft.created (its args are stored encrypted).
    const denied = [
      ...(await events(db.app, "acme", "call.denied")).slice(-2),
      ...(await events(db.app, "acme", "draft.created")).slice(-1),
    ];
    expect(denied.map((r) => r.tool)).toEqual(["web__delete_repo", "web__nope", "web__create_issue"]);
    for (const row of denied) {
      expect(JSON.stringify(row)).not.toContain("denied-456");
      expect(row).toMatchObject({ args_hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    }
    expect(last).toMatchObject({ args_hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });
});

describe("M6 downstream server, on_change draft", () => {
  it("M6-3: a quarantined tool is listed under on_change draft, and an unlisted one still is not", async () => {
    const { startTestGate } = await import("./harness.ts");
    const draftDb = await createTestDb();
    const up = await startFakeUpstream(WEB_TOOLS);
    await seedBareTenant(draftDb.app, "acme");
    await seedBareTenant(draftDb.app, "globex");
    const config = gateConfig(up.url, other.url, "draft");
    const g = await startTestGate(draftDb.app, config);
    try {
      up.setTools(
        WEB_TOOLS.filter((t) => t.name !== "old_tool").map((t) =>
          t.name === "list_labels" ? { ...t, description: "changed" } : t,
        ),
      );
      await g.catalog.refresh("acme", "web");
      const names = (await (await g.connect({ authorization: `Bearer ${TOKEN_BOT}` })).listTools()).tools.map(
        (t) => t.name,
      );
      expect(names).toContain("web__list_labels");
      expect(names).not.toContain("web__old_tool");
    } finally {
      await g.close();
      await up.close();
      await draftDb.drop();
    }
  });
});
