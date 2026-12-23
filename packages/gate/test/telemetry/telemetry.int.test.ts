import { createHash } from "node:crypto";
import { parseConfig } from "@drafthold/core";
import type { Client } from "@modelcontextprotocol/client";
import { SpanKind } from "@opentelemetry/api";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { transitionDraft, withTenantTx } from "../../src/index.ts";
import { TOKEN_BOT } from "../auth/helpers.ts";
import { seedBareTenant } from "../catalog/helpers.ts";
import { type FakeUpstream, fakeTool, startFakeUpstream } from "../fakes/upstream.ts";
import { startTestGate, type TestGate } from "../server/harness.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const REV = ["dha", "otelApproverToken0123456789abcdefghijklmno"].join("_");
const BETA = ["dh", "otelBetaAgentToken0123456789abcdefghijklmno"].join("_");
const GAMMA = ["dh", "otelGammaAgentToken0123456789abcdefghijklmn"].join("_");
const CALLER = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

let db: TestDb;
let up: FakeUpstream;
let gate: TestGate;
let base: string;
let acme: Client;
let beta: Client;
let gamma: Client;

const spans = () => gate.exporter.getFinishedSpans();
const named = (name: string) => spans().filter((s) => s.name === name);
const attr = (s: ReadableSpan | undefined, k: string) => s?.attributes[k];
const tp = (s: ReadableSpan) => `00-${s.spanContext().traceId}-${s.spanContext().spanId}-01`;

async function api(path: string, body: unknown) {
  const r = await fetch(`${base}/api${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${REV}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(r.status, await r.clone().text()).toBe(200);
}

const status = async (id: string) =>
  (await db.owner.query<{ status: string }>("SELECT status FROM drafts WHERE id = $1", [id])).rows[0]?.status;

async function waitStatus(id: string, want: string[]) {
  const end = Date.now() + 20_000;
  let s = await status(id);
  while (!want.includes(s ?? "") && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 100));
    s = await status(id);
  }
  return s;
}

async function held(c: Client, args: Record<string, unknown>, meta?: Record<string, unknown>): Promise<string> {
  const r = await c.callTool({ name: "gh__create_issue", arguments: args, ...(meta ? { _meta: meta } : {}) });
  const id = (r.structuredContent as { draft_id?: string }).draft_id;
  if (!id) throw new Error(JSON.stringify(r));
  return id;
}

function metric(rm: Awaited<ReturnType<TestGate["metrics"]>>, name: string) {
  for (const sm of rm.scopeMetrics) for (const m of sm.metrics) if (m.descriptor.name === name) return m;
  return undefined;
}

beforeAll(async () => {
  db = await createTestDb();
  up = await startFakeUpstream([
    fakeTool("create_issue", {
      inputSchema: { type: "object", properties: { title: { type: "string" }, password: { type: "string" } } },
    }),
    fakeTool("list_issues", { annotations: { readOnlyHint: true } }),
    fakeTool("search_issues", { annotations: { readOnlyHint: true } }),
  ]);
  up.setCallHandler((name) =>
    name === "search_issues" ? { content: [{ type: "text", text: JSON.stringify({ items: [1] }) }] } : undefined,
  );
  for (const t of ["acme", "beta", "gamma"]) await seedBareTenant(db.app, t);
  const upstream = (t: string) => `  - id: gh
    tenant: ${t}
    transport: http
    url: "${up.url}"
    auth: { mode: none }
    trust: trusted
    tools:
      create_issue:
        probe: { tool: search_issues, args: { q: "x" }, match: "$.items[0]", delay_seconds: 0 }
      search_issues: { side_effect_class: read-only }
`;
  gate = await startTestGate(
    db.app,
    parseConfig(
      `server:
  public_url: https://gate.example.com
database_url: postgres://h/db
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${sha(TOKEN_BOT)}" } }
  - { id: bbot, tenant: beta, auth: { kind: bearer, token_hash: "${sha(BETA)}" } }
  - { id: gbot, tenant: gamma, auth: { kind: bearer, token_hash: "${sha(GAMMA)}" } }
approvers:
  - { id: rev, tenant: acme, user_id: rev, auth: { kind: bearer, token_hash: "${sha(REV)}" } }
upstreams:
${upstream("acme")}${upstream("beta")}${upstream("gamma")}policies:
  - { id: reads, match: { annotations: { readOnlyHint: true } }, action: auto }
observability:
  capture: off
  tenants:
    beta: { capture: redacted }
    gamma: { capture: full }
`,
      {},
    ),
    undefined,
    { executor: { ownerUrl: db.ownerUrl } },
  );
  base = gate.url.replace(/\/mcp$/, "");
  acme = await gate.connect({ authorization: `Bearer ${TOKEN_BOT}` });
  beta = await gate.connect({ authorization: `Bearer ${BETA}` });
  gamma = await gate.connect({ authorization: `Bearer ${GAMMA}` });
});

afterAll(async () => {
  await gate?.close();
  await up?.close();
  await db?.owner.query(`DROP DATABASE IF EXISTS ${db.name}_dbos WITH (FORCE)`).catch(() => {});
  await db?.drop();
});

describe("M14 observability", () => {
  it("M14-4 (V1 span part): the SERVER span continues the caller's trace, carries the ids, and its context is stored", async () => {
    gate.exporter.reset();
    const id = await held(acme, { title: "traced" }, { traceparent: CALLER });
    const server = named("tools/call gh__create_issue").find((s) => attr(s, "ai.aatra.gate.draft.id") === id);
    expect(server?.kind).toBe(SpanKind.SERVER);
    expect(server?.spanContext().traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(server?.parentSpanContext?.spanId).toBe("00f067aa0ba902b7");
    expect(attr(server, "ai.aatra.gate.rule_id")).toBe("default");
    expect(attr(server, "ai.aatra.gate.policy.version")).toMatch(/^pv_/);
    expect(attr(server, "ai.aatra.gate.tool.fingerprint")).toMatch(/^[0-9a-f]{64}$/);
    expect(attr(server, "ai.aatra.gate.outcome")).toBe("drafted");
    const stored = await db.owner.query<{ trace_context: string }>("SELECT trace_context FROM drafts WHERE id = $1", [
      id,
    ]);
    expect(stored.rows[0]?.trace_context).toBe(tp(server as ReadableSpan));
    // A pass-through call: a CLIENT child whose context reached the upstream.
    gate.exporter.reset();
    await acme.callTool({ name: "gh__list_issues", arguments: {}, _meta: { traceparent: CALLER } });
    const client = named("tools/call list_issues")[0];
    expect(client?.kind).toBe(SpanKind.CLIENT);
    expect(client?.spanContext().traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    const sent = up.calls.filter((c) => c.name === "list_issues").at(-1);
    expect((sent?._meta as { traceparent?: string } | undefined)?.traceparent).toBe(tp(client as ReadableSpan));
  });

  it("M14-5 and M14-6: approval and execution are new traces linked to the creation span; the upstream gets the CLIENT context", async () => {
    gate.exporter.reset();
    const id = await held(acme, { title: "approve and run" }, { traceparent: CALLER });
    const creation = named("tools/call gh__create_issue").find(
      (s) => attr(s, "ai.aatra.gate.draft.id") === id,
    ) as ReadableSpan;
    await api(`/drafts/${id}/decision`, { decision: "approve", revision: 1, decision_id: `o-${id}` });
    expect(await waitStatus(id, ["succeeded"])).toBe("succeeded");
    await new Promise((r) => setTimeout(r, 200));
    const decide = named("draft.decide").find((s) => attr(s, "ai.aatra.gate.draft.id") === id);
    expect(decide).toBeDefined();
    expect(decide?.spanContext().traceId).not.toBe(creation.spanContext().traceId);
    expect(decide?.parentSpanContext).toBeUndefined();
    expect(decide?.links.map((l) => l.context.spanId)).toEqual([creation.spanContext().spanId]);
    expect(attr(decide, "ai.aatra.gate.approver.id")).toBe("rev");
    expect(attr(decide, "ai.aatra.gate.decision")).toBe("approve");
    expect(attr(decide, "ai.aatra.gate.draft.status")).toBe("approved");

    const exec = named("draft.execute").find((s) => attr(s, "ai.aatra.gate.draft.id") === id);
    expect(exec?.links.map((l) => l.context.spanId)).toEqual([creation.spanContext().spanId]);
    expect(exec?.spanContext().traceId).not.toBe(creation.spanContext().traceId);
    expect(attr(exec, "ai.aatra.gate.attempt")).toBe(1);
    expect(attr(exec, "ai.aatra.gate.outcome")).toBe("succeeded");
    const client = named("tools/call create_issue").find(
      (s) => s.parentSpanContext?.spanId === exec?.spanContext().spanId,
    );
    expect(client?.kind).toBe(SpanKind.CLIENT);
    const sent = up.calls.filter(
      (c) => c.name === "create_issue" && (c.arguments as { title?: string }).title === "approve and run",
    );
    expect(sent).toHaveLength(1);
    expect((sent[0]?._meta as { traceparent?: string } | undefined)?.traceparent).toBe(tp(client as ReadableSpan));
  });

  it("M14-7: capture is absent when off, masked when redacted, and present when full", async () => {
    gate.exporter.reset();
    const args = { title: "capture", password: "hunter2" };
    const a = await held(acme, args);
    const b = await held(beta, args);
    const g = await held(gamma, args);
    const of = (id: string) =>
      named("tools/call gh__create_issue").find((s) => attr(s, "ai.aatra.gate.draft.id") === id);
    expect(attr(of(a), "gen_ai.tool.call.arguments")).toBeUndefined();
    const red = String(attr(of(b), "gen_ai.tool.call.arguments"));
    expect(red).toContain("capture");
    expect(red).not.toContain("hunter2");
    expect(String(attr(of(g), "gen_ai.tool.call.arguments"))).toContain("hunter2");
    // With capture off, no span anywhere carries an argument value.
    for (const s of spans()) {
      if (attr(s, "ai.aatra.gate.tenant.id") === "acme") expect(JSON.stringify(s.attributes)).not.toContain("hunter2");
    }
  });

  it("M14-8: counters, the decision histogram and the queue gauges", async () => {
    const id = await held(acme, { title: "for metrics" });
    await api(`/drafts/${id}/decision`, { decision: "reject", revision: 1, decision_id: `m-${id}` });
    const rm = await gate.metrics();
    const calls = metric(rm, "drafthold.calls");
    expect(calls?.dataPoints.some((p) => p.attributes.outcome === "drafted" && (p.value as number) > 0)).toBe(true);
    const decisions = metric(rm, "drafthold.decisions");
    expect(
      decisions?.dataPoints.find((p) => p.attributes.decision === "reject" && p.attributes.tool === "create_issue")
        ?.value,
    ).toBeGreaterThanOrEqual(1);
    const hist = metric(rm, "drafthold.decision.duration");
    expect(hist?.dataPoints.length).toBeGreaterThan(0);
    const execs = metric(rm, "drafthold.executions");
    expect(execs?.dataPoints.find((p) => p.attributes.status === "succeeded")?.value).toBeGreaterThanOrEqual(1);
    const pending = metric(rm, "drafthold.drafts.pending");
    const n = Number(
      (await db.owner.query("SELECT count(*) AS n FROM drafts WHERE tenant_id = 'acme' AND status = 'pending'")).rows[0]
        ?.n,
    );
    expect(pending?.dataPoints.find((p) => p.attributes.tenant === "acme")?.value).toBe(n);
    expect(metric(rm, "drafthold.drafts.unknown")).toBeDefined();
    expect(metric(rm, "drafthold.reconcile.oldest_age")).toBeDefined();
  });

  it("M14-9: a probe after an unknown outcome is a draft.reconcile span linked to creation, with a CLIENT probe", async () => {
    gate.exporter.reset();
    up.dropCalls({ after: ["create_issue"], once: true });
    const id = await held(acme, { title: "lost answer" }, { traceparent: CALLER });
    const creation = named("tools/call gh__create_issue").find(
      (s) => attr(s, "ai.aatra.gate.draft.id") === id,
    ) as ReadableSpan;
    await api(`/drafts/${id}/decision`, { decision: "approve", revision: 1, decision_id: `p-${id}` });
    expect(await waitStatus(id, ["reconciled_succeeded"])).toBe("reconciled_succeeded");
    await new Promise((r) => setTimeout(r, 200));
    const rec = named("draft.reconcile").find((s) => attr(s, "ai.aatra.gate.draft.id") === id);
    expect(rec?.links.map((l) => l.context.spanId)).toEqual([creation.spanContext().spanId]);
    expect(attr(rec, "ai.aatra.gate.outcome")).toBe("found");
    const probe = named("tools/call search_issues").find(
      (s) => s.parentSpanContext?.spanId === rec?.spanContext().spanId,
    );
    expect(probe?.kind).toBe(SpanKind.CLIENT);
  });

  it("M14-5b (review): an approval through the UI is a draft.decide span linked to creation", async () => {
    gate.exporter.reset();
    const id = await held(acme, { title: "ui approve" }, { traceparent: CALLER });
    const creation = named("tools/call gh__create_issue").find(
      (s) => attr(s, "ai.aatra.gate.draft.id") === id,
    ) as ReadableSpan;
    const login = await fetch(`${base}/ui/login`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: REV }).toString(),
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const page = await (await fetch(`${base}/ui/d/${id}`, { headers: { cookie } })).text();
    const hidden = (n: string) => page.match(new RegExp(`name="${n}" value="([^"]*)"`))?.[1] ?? "";
    const r = await fetch(`${base}/ui/d/${id}/decision`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        csrf: hidden("csrf"),
        decision_id: hidden("decision_id"),
        revision: "1",
        decision: "approve",
      }).toString(),
    });
    expect(r.status).toBe(303);
    const decide = named("draft.decide").find((s) => attr(s, "ai.aatra.gate.draft.id") === id);
    expect(decide?.links.map((l) => l.context.spanId)).toEqual([creation.spanContext().spanId]);
    expect(attr(decide, "ai.aatra.gate.approver.id")).toBe("rev");
    expect(attr(decide, "ai.aatra.gate.decision")).toBe("approve");
  });

  it("M14-7b (review): an executed draft's CLIENT span captures per mode, with results redacted", async () => {
    // beta is redacted; it has no approver, so the draft is approved through the transition helper.
    gate.exporter.reset();
    up.setCallHandler((name) =>
      name === "search_issues"
        ? { content: [{ type: "text", text: JSON.stringify({ items: [1] }) }] }
        : name === "create_issue"
          ? { content: [{ type: "text", text: JSON.stringify({ id: 9, secret: "s3cr3t" }) }] }
          : undefined,
    );
    try {
      const id = await held(beta, { title: "beta run", password: "hunter2" });
      await withTenantTx(db.app, "beta", (c) =>
        transitionDraft(c, {
          tenantId: "beta",
          draftId: id as never,
          from: "pending",
          to: "approved",
          set: { decidedBy: "ops", policyVersion: "pv_beta", approvedRevision: 1 },
        }),
      );
      await gate.executor?.enqueue("beta", id as never);
      expect(await waitStatus(id, ["succeeded"])).toBe("succeeded");
      await new Promise((r) => setTimeout(r, 200));
      const exec = named("draft.execute").find((s) => attr(s, "ai.aatra.gate.draft.id") === id);
      const client = named("tools/call create_issue").find(
        (s) => s.parentSpanContext?.spanId === exec?.spanContext().spanId,
      );
      const a = String(attr(client, "gen_ai.tool.call.arguments"));
      const res = String(attr(client, "gen_ai.tool.call.result"));
      expect(a).toContain("beta run");
      expect(a).not.toContain("hunter2");
      expect(res).toContain("9");
      expect(res).not.toContain("s3cr3t");
    } finally {
      up.setCallHandler((name) =>
        name === "search_issues" ? { content: [{ type: "text", text: JSON.stringify({ items: [1] }) }] } : undefined,
      );
    }
  });
});
