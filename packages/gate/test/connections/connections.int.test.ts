// M20: OAuth sign-ins to upstreams, against a real gate, a fake sign-in server and an upstream it protects.
import { createHash } from "node:crypto";
import { type DraftId, parseConfig } from "@drafthold/core";
import { compilePolicy } from "@drafthold/policy";
import type { Client } from "@modelcontextprotocol/client";
import { trace } from "@opentelemetry/api";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Connections,
  collect,
  createCatalog,
  createConnections,
  decide,
  deliverDue,
  dispatch,
  humanReconcile,
  probe,
  record,
  reserve,
  withTenantTx,
} from "../../src/index.ts";
import { gateMetrics } from "../../src/telemetry/metrics.ts";
import { TOKEN_BOT, TOKEN_OPS } from "../auth/helpers.ts";
import { events, seedBareTenant, toolRows } from "../catalog/helpers.ts";
import { RING } from "../db/fixtures.ts";
import { type FakeOAuth, startFakeOAuth } from "../fakes/oauth.ts";
import { type FakeUpstream, fakeTool, startFakeUpstream } from "../fakes/upstream.ts";
import { startTestGate, type TestGate } from "../server/harness.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const CAROL = ["dha", "carolOauthApproverToken0123456789abcdefgh"].join("_");
const DAVE = ["dha", "daveOauthApproverToken0123456789abcdefghi"].join("_");
const GINA = ["dha", "ginaOauthApproverToken0123456789abcdefghi"].join("_");

let db: TestDb;
let up: FakeUpstream;
let oauth: FakeOAuth;
let gate: TestGate;
let connections: Connections;
let base: string;
let bot: Client;
let gbot: Client;
const notices: Array<{ event: string; body: string }> = [];
const pages: string[] = [];
/** Pages of the way back from the sign-in server: the one-time code is in their address by design. */
const returnPages: string[] = [];
const logged: string[] = [];

const config = (over: { url?: string; scopes?: string } = {}) =>
  parseConfig(
    `server:
  public_url: https://gate.example.com
database_url: postgres://h/db
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${sha(TOKEN_BOT)}" } }
  - { id: gbot, tenant: globex, auth: { kind: bearer, token_hash: "${sha(TOKEN_OPS)}" } }
approvers:
  - { id: carol, tenant: acme, user_id: carol, auth: { kind: bearer, token_hash: "${sha(CAROL)}" } }
  - { id: dave, tenant: acme, user_id: dave, auth: { kind: bearer, token_hash: "${sha(DAVE)}" } }
  - { id: gina, tenant: globex, user_id: gina, auth: { kind: bearer, token_hash: "${sha(GINA)}" } }
notify:
  - { tenant: acme, approver_webhook: { url: "https://hooks.example.com/acme", secret: "${"h".repeat(40)}" } }
policies:
  - { id: reads, match: { annotations: { readOnlyHint: true } }, action: auto }
upstreams:
  - { id: books, tenant: acme, transport: http, url: "${over.url ?? up.url}", trust: trusted, auth: { mode: oauth, scopes: ${over.scopes ?? "[books.read, books.write]"} }, tools: { create_invoice: { probe: { tool: find_invoice, args: { q: "{draft_id}" }, match: "$.items[0]", authoritative: true }, marker: { path: title, format: " {draft_id}" } } } }
  - { id: fixed, tenant: acme, transport: http, url: "${up.url}", trust: trusted, auth: { mode: oauth, scopes: [books.read], client: { id: my-app } } }
  - { id: books, tenant: globex, transport: http, url: "${up.url}", trust: trusted, auth: { mode: oauth, scopes: [books.read] } }
`,
    {},
  );

/** A browser: keeps the cookie, never follows redirects, remembers every page for the leak test. */
class Browser {
  cookie = "";
  async req(method: string, path: string, form?: Record<string, string>, headers: Record<string, string> = {}) {
    const res = await fetch(`${base}${path}`, {
      method,
      redirect: "manual",
      headers: { ...(this.cookie ? { cookie: this.cookie } : {}), ...headers },
      ...(form ? { body: new URLSearchParams(form) } : {}),
    });
    const set = res.headers.get("set-cookie");
    if (set) this.cookie = set.split(";")[0] ?? "";
    const text = await res.text();
    (path.startsWith("/ui/connections/callback") ? returnPages : pages).push(text, res.headers.get("location") ?? "");
    return { status: res.status, location: res.headers.get("location"), headers: res.headers, text };
  }
  async post(path: string) {
    const page = await this.req("GET", "/ui/connections");
    return this.req("POST", path, { csrf: /name="csrf" value="([^"]+)"/.exec(page.text)?.[1] ?? "" });
  }
  /** Presses Connect; returns the address of the sign-in page. */
  async press(upstream = "books"): Promise<URL> {
    const r = await this.post(`/ui/connections/${upstream}/connect`);
    expect(r.status, r.text).toBe(200);
    return new URL((/href="(http[^"]+\/authorize[^"]+)"/.exec(r.text)?.[1] ?? "").replaceAll("&amp;", "&"));
  }
  back(q: Record<string, string>) {
    return this.req("GET", `/ui/connections/callback?${new URLSearchParams(q)}`);
  }
}
const signedIn = async (token = CAROL) => {
  const b = new Browser();
  await b.req("POST", "/ui/login", { token });
  return b;
};

type Conn = Record<"status" | "generation" | "client_enc" | "lease_id", string | number | null>;
const row = async (tenant = "acme", id = "books"): Promise<Conn | undefined> =>
  (
    await db.owner.query<Conn>("SELECT * FROM upstream_connections WHERE tenant_id = $1 AND upstream_id = $2", [
      tenant,
      id,
    ])
  ).rows[0];
const setRow = (set: string, tenant = "acme") =>
  db.owner.query(`UPDATE upstream_connections SET ${set} WHERE tenant_id = $1 AND upstream_id = 'books'`, [tenant]);
/** An access token that has run out, issued a while ago. */
const stale = () => setRow("expires_at = now() - interval '1 minute', issued_at = now() - interval '1 hour'");
const aged = () => setRow("issued_at = now() - interval '1 hour'");
/** A new sign-in without the pages. */
async function connect(tenant = "acme", approver = "carol"): Promise<number> {
  const url = await connections.start(tenant, "books", approver);
  await connections.finish(tenant, approver, oauth.approve(url));
  await gate.catalog.refresh(tenant, "books");
  return connections.generation(tenant, "books");
}
const sent = () => up.seen.filter((s) => /"method":"tools\/call"/.test(s.body)).length;
const token = (generation: number) => connections.accessToken("acme", "books", { generation, minValidMs: 30_000 });

async function draft(title: string): Promise<DraftId> {
  const r = await bot.callTool({ name: "books__create_invoice", arguments: { title } });
  const id = (r.structuredContent as { draft_id?: string } | undefined)?.draft_id;
  if (!id) throw new Error(JSON.stringify(r));
  return id as DraftId;
}
/** Approves without waking the executor, so the test decides when it is sent. */
async function approveOnly(id: DraftId): Promise<void> {
  const c = config();
  const r = await withTenantTx(db.app, "acme", (tx) =>
    decide(
      tx,
      { config: c, keyring: RING, policy: compilePolicy(c) },
      { tenantId: "acme", approverId: "carol", userId: "carol" },
      id,
      { decision: "approve", revision: 1, decision_id: `m20-${id}` },
    ),
  );
  expect(r.status).toBe(200);
}
/** Approves through the API and waits for the executor. */
async function approveAndRun(id: DraftId): Promise<string> {
  const res = await fetch(`${base}/api/drafts/${id}/decision`, {
    method: "POST",
    headers: { authorization: `Bearer ${CAROL}`, "content-type": "application/json" },
    body: JSON.stringify({ decision: "approve", revision: 1, decision_id: `m20-${id}` }),
  });
  expect(res.status).toBe(200);
  const end = Date.now() + 20_000;
  for (;;) {
    const s = (await draftRow(id)).status;
    if (!["approved", "executing"].includes(s) || Date.now() > end) return s;
    await new Promise((r) => setTimeout(r, 50));
  }
}
const draftRow = async (id: string) =>
  (await db.owner.query<{ status: string }>("SELECT status FROM drafts WHERE id = $1", [id])).rows[0] ?? { status: "" };
const attemptError = async (id: string) =>
  (await db.owner.query<{ error: unknown }>("SELECT error FROM attempts WHERE draft_id = $1 ORDER BY n DESC", [id]))
    .rows[0]?.error;
const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content.map((c) => c.text).join("\n");
const runDispatch = (id: DraftId, r: Awaited<ReturnType<typeof reserve>>) => {
  if (r.kind !== "reserved") throw new Error("not reserved");
  return dispatch(
    {
      db: db.app,
      config: config(),
      keyring: RING,
      pool: gate.catalog.pool,
      tracer: trace.getTracer("test"),
      metrics: gateMetrics(),
    },
    "acme",
    id,
    r,
  );
};

const notify = {
  fetch: (async (_url: unknown, init?: RequestInit) => {
    notices.push({ event: new Headers(init?.headers).get("drafthold-event") ?? "", body: String(init?.body) });
    return new Response("ok");
  }) as typeof fetch,
};

beforeAll(async () => {
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" ")));
  }
  db = await createTestDb();
  const input = { type: "object" as const, properties: { title: { type: "string" } } };
  up = await startFakeUpstream([
    fakeTool("list_contacts", { annotations: { readOnlyHint: true } }),
    fakeTool("create_invoice", { inputSchema: input }),
    fakeTool("find_invoice", { annotations: { readOnlyHint: true } }),
  ]);
  oauth = await startFakeOAuth();
  oauth.protect(up);
  await seedBareTenant(db.app, "acme");
  await seedBareTenant(db.app, "globex");
  gate = await startTestGate(db.app, config(), undefined, { executor: { ownerUrl: db.ownerUrl, notify } });
  connections = gate.catalog.connections;
  base = gate.url.replace(/\/mcp$/, "");
  bot = await gate.connect({ authorization: `Bearer ${TOKEN_BOT}` });
  gbot = await gate.connect({ authorization: `Bearer ${TOKEN_OPS}` });
});

afterAll(async () => {
  vi.restoreAllMocks();
  await gate?.close();
  await up?.close();
  await oauth?.close();
  await db?.drop();
});

beforeEach(() => {
  Object.assign(oauth.knobs, {
    tokenError: null,
    tokenDown: false,
    tokenDelayMs: 0,
    expiresIn: 3600,
    refuseCalls: null,
    refuseAll: false,
    authorizationServer: null,
    loseAnswers: false,
  });
});

describe("M20 connecting", () => {
  it("M20-2 and M20-4: an approver connects; the gate registers, asks only for the configured scopes, and lists the tools", async () => {
    expect((await toolRows(db.app, "acme", "books")).size).toBe(0);
    const carol = await signedIn();
    const at = await carol.press();
    expect(at.searchParams.get("scope")).toBe("books.read books.write");
    expect(at.searchParams.get("code_challenge_method")).toBe("S256");
    expect(at.searchParams.get("redirect_uri")).toBe("https://gate.example.com/ui/connections/callback");
    expect(oauth.registrations).toHaveLength(1);
    expect(oauth.registrations[0]).toMatchObject({ client_name: "Drafthold", scope: "books.read books.write" });
    const done = await carol.back(oauth.approve(at));
    expect([done.status, done.location]).toEqual([303, "/ui/connections?m=connected"]);
    expect(await row()).toMatchObject({ status: "connected", generation: 1 });
    // The page's own background listing finds the tools.
    await vi.waitFor(async () => expect((await toolRows(db.app, "acme", "books")).size).toBe(3), 10_000);
    const page = await carol.req("GET", "/ui/connections");
    expect(page.text).toContain("Connected");
    expect(text(await bot.callTool({ name: "books__list_contacts", arguments: {} }))).toContain("called list_contacts");
    expect((await events(db.app, "acme", "connection.connected"))[0]).toMatchObject({
      upstream_id: "books",
      generation: 1,
    });
  });

  it("M20-3: a configured client is used and nothing is registered", async () => {
    const before = oauth.registrations.length;
    const carol = await signedIn();
    const at = await carol.press("fixed");
    expect(at.searchParams.get("client_id")).toBe("my-app");
    expect((await carol.back(oauth.approve(at))).location).toBe("/ui/connections?m=connected");
    expect(oauth.registrations).toHaveLength(before);
    expect(oauth.tokenRequests.at(-1)).toMatchObject({ client_id: "my-app" });
  });

  it("M20-5: a wrong, reused or expired state, another approver, or a wrong issuer is refused and nothing is stored", async () => {
    const carol = await signedIn();
    const dave = await signedIn(DAVE);
    const before = (await row())?.generation;
    const exchanges = () => oauth.tokenRequests.filter((t) => t.grant_type === "authorization_code").length;
    const n = exchanges();
    const refused = async (b: Browser, q: Record<string, string>) => {
      const r = await b.back(q);
      expect(r.status).toBe(400);
      expect(exchanges()).toBe(n);
      expect((await row())?.generation).toBe(before);
    };
    await refused(carol, { state: "nope", code: "c", iss: oauth.issuer });
    const forCarol = oauth.approve(await carol.press());
    await refused(dave, forCarol);
    await refused(carol, { ...oauth.approve(await carol.press()), iss: "https://evil.example.com" });
    const late = oauth.approve(await carol.press());
    await db.owner.query("UPDATE upstream_auth_flows SET expires_at = now() - interval '1 second'");
    await refused(carol, late);
    const cancelled = oauth.approve(await carol.press());
    await refused(carol, { state: cancelled.state, error: "access_denied" });
    // A good one works once.
    const good = oauth.approve(await carol.press());
    expect((await carol.back(good)).status).toBe(303);
    const after = (await row())?.generation;
    expect((await carol.back(good)).status).toBe(400);
    expect((await row())?.generation).toBe(after);
  });

  it("M20-5: back from another site without the cookie, one more step finishes the sign-in", async () => {
    const carol = await signedIn();
    const q = oauth.approve(await carol.press());
    const bare = new Browser();
    const first = await bare.back(q);
    expect(first.status).toBe(200);
    const next = first.headers.get("refresh")?.replace("0;url=", "") ?? "";
    expect(next).toMatch(/^\/ui\/connections\/callback\?step=2&/);
    // Signed out, that step asks for a sign-in and goes no further.
    expect((await bare.req("GET", next)).location).toMatch(/^\/ui\/login/);
    expect((await carol.req("GET", next)).location).toBe("/ui/connections?m=connected");
  });

  it("M20-6: an agent's token opens no connection page and there is no connection tool", async () => {
    const flows = async () => (await db.owner.query("SELECT 1 FROM upstream_auth_flows")).rowCount;
    const [n, before] = [await flows(), await row()];
    const agent = new Browser();
    const auth = { authorization: `Bearer ${TOKEN_BOT}` };
    await agent.req("POST", "/ui/login", { token: TOKEN_BOT });
    for (const [method, path] of [
      ["GET", "/ui/connections"],
      ["POST", "/ui/connections/books/connect"],
      ["POST", "/ui/connections/books/disconnect"],
      ["GET", "/ui/connections/callback?step=2&state=x&code=y"],
    ] as const) {
      const r = await agent.req(method, path, method === "POST" ? { csrf: "x" } : undefined, auth);
      expect([303, 401, 403], path).toContain(r.status);
      if (r.status === 303) expect(r.location).toMatch(/^\/ui\/login/);
    }
    expect(await flows()).toBe(n);
    expect(await row()).toEqual(before);
    const { tools } = await bot.listTools();
    expect(tools.map((t) => t.name).filter((t) => /connect|oauth|sign/i.test(t))).toEqual([]);
  });

  it("M20-15: tenants with the same upstream id do not see each other's connection", async () => {
    await connect();
    expect(await connections.list("globex")).toMatchObject([{ upstreamId: "books", status: "not_connected" }]);
    const seen = await withTenantTx(db.app, "globex", (c) => c.query("SELECT tenant_id FROM upstream_connections"));
    expect(seen.rows).toEqual([]);
    const n = sent();
    const r = await gbot.callTool({ name: "books__list_contacts", arguments: {} });
    expect(r.isError).toBe(true);
    expect(sent()).toBe(n);
    await connect("globex", "gina");
    expect(await row("acme")).not.toEqual(await row("globex"));
    expect((await gbot.callTool({ name: "books__list_contacts", arguments: {} })).isError).toBeFalsy();
  });

  it("M20-16: a sign-in server on a plain http, link-local or unreachable address is refused", async () => {
    const before = await row();
    for (const bad of ["http://login.example.com", "https://169.254.169.254", "http://169.254.169.254"]) {
      oauth.knobs.authorizationServer = bad;
      await expect(connections.start("acme", "books", "carol"), bad).rejects.toMatchObject({
        code: "upstream_unavailable",
      });
    }
    expect(await row()).toEqual(before);
  });
});

describe("M20 calling", () => {
  it("M20-7: when not connected the agent is told plainly that nothing ran", async () => {
    await connect();
    const carol = await signedIn();
    expect((await carol.post("/ui/connections/books/disconnect")).location).toBe("/ui/connections?m=disconnected");
    const n = sent();
    const r = await bot.callTool({ name: "books__list_contacts", arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/NOT run.*approver must connect/s);
    expect(sent()).toBe(n);
  });

  it("M20-8: an expired token is refreshed once, then the approved call is sent exactly once", async () => {
    await connect();
    const id = await draft("expired token");
    await stale();
    const [refreshes, n] = [oauth.refreshes(), sent()];
    expect(await approveAndRun(id)).toBe("succeeded");
    expect(oauth.refreshes()).toBe(refreshes + 1);
    expect(sent()).toBe(n + 1);
  });

  it.each([
    ["M20-9", 401, 1],
    ["M20-10", 403, 0],
  ] as const)(
    "%s: an approved write the upstream answers with %i is not sent again",
    async (_case, refusal, renewed) => {
      await connect();
      await aged();
      const id = await draft(`refused ${refusal}`);
      oauth.knobs.refuseCalls = refusal;
      const [n, tokens, before] = [sent(), oauth.tokenRequests.length, (await row())?.generation];
      expect(await approveAndRun(id)).toBe("failed");
      expect(await attemptError(id)).toEqual({ code: "upstream_unauthorized", reason: "unauthorized" });
      expect(sent()).toBe(n + 1);
      // After a 401 the token is renewed for the next call; this one stays refused (review M6).
      await vi.waitFor(() => expect(oauth.tokenRequests).toHaveLength(tokens + renewed), 5_000);
      expect((await row())?.generation).toBe(before);
    },
  );

  it("M20-11: a read answered with 401 is refreshed and sent once more", async () => {
    await connect();
    await aged();
    oauth.revokeAccess();
    const [refreshes, n] = [oauth.refreshes(), sent()];
    const r = await bot.callTool({ name: "books__list_contacts", arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(oauth.refreshes()).toBe(refreshes + 1);
    expect(sent()).toBe(n + 2);
  });

  it("M20-23: a server that refuses every new token gets one refresh, and the agent a clear answer", async () => {
    await connect();
    await aged();
    oauth.knobs.refuseAll = true;
    const refreshes = oauth.refreshes();
    for (let i = 0; i < 2; i++) {
      const r = await bot.callTool({ name: "books__list_contacts", arguments: {} });
      expect(r.isError).toBe(true);
      expect(text(r)).toMatch(/NOT run.*refused the gate's sign-in/s);
    }
    expect(oauth.refreshes()).toBe(refreshes + 1);
  });

  it("M20-14: a new sign-in undoes approvals that have not run, and stops one already being prepared", async () => {
    await connect();
    const waiting = await draft("approved before");
    const started = await draft("being prepared");
    await approveOnly(waiting);
    await approveOnly(started);
    const reserved = await reserve(db.app, config(), "t", "acme", started);
    const n = sent();
    await connect();
    expect((await draftRow(waiting)).status).toBe("approval_lapsed");
    expect((await runDispatch(started, reserved)).outcome).toMatchObject({
      status: "failed",
      error: { code: "connection_changed", reason: "not_sent" },
    });
    expect(sent()).toBe(n);
  });
});

describe("M20 refreshing", () => {
  it("M20-12: 20 callers in two processes with a stale token make one refresh", async () => {
    const generation = await connect();
    const other = new pg.Pool({ connectionString: db.appUrl, max: 10 });
    const second = createCatalog({ db: other, keyring: RING, config: config() });
    try {
      await stale();
      oauth.knobs.tokenDelayMs = 300;
      const refreshes = oauth.refreshes();
      const got = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          (i % 2 ? second.connections : connections).accessToken("acme", "books", { generation, minValidMs: 30_000 }),
        ),
      );
      expect(new Set(got).size).toBe(1);
      expect(oauth.refreshes()).toBe(refreshes + 1);
    } finally {
      await second.close();
      await other.end();
    }
  });

  it("M20-13: a network error keeps the connection; invalid_grant asks for a new sign-in with one notice", async () => {
    const generation = await connect();
    await collect(db.app, config(), "acme");
    await stale();
    oauth.knobs.tokenDown = true;
    await expect(token(generation)).rejects.toMatchObject({ code: "upstream_unavailable" });
    expect(await row()).toMatchObject({ status: "connected", lease_id: null });
    oauth.knobs.tokenDown = false;
    oauth.knobs.tokenError = "invalid_grant";
    await expect(token(generation)).rejects.toMatchObject({ code: "connection_required" });
    await expect(token(generation)).rejects.toMatchObject({ code: "connection_required" });
    expect(await row()).toMatchObject({ status: "reconnect_required" });
    const mine = () => notices.filter((x) => x.event === "connection.reconnect_required");
    await collect(db.app, config(), "acme");
    await deliverDue(db.app, config(), "acme", notify);
    await vi.waitFor(() => expect(mine()).toHaveLength(1), 5_000);
    expect(JSON.parse(mine()[0]?.body ?? "")).toMatchObject({
      connection: { upstream_id: "books", url: "https://gate.example.com/ui/connections" },
    });
    const page = await (await signedIn()).req("GET", "/ui/connections");
    expect(page.text).toContain("Connect again");
  });

  it("M20-18: a worker that dies after the server took its refresh token sends nothing and asks for a new sign-in", async () => {
    const generation = await connect();
    const id = await draft("died while refreshing");
    await approveOnly(id);
    const reserved = await reserve(db.app, config(), "t", "acme", id);
    await stale();
    // What such a worker leaves behind: a refresh token that is used up, and a lease.
    oauth.knobs.loseAnswers = true;
    await token(generation).catch(() => {});
    oauth.knobs.loseAnswers = false;
    await setRow("lease_id = 'dead', lease_until = clock_timestamp() + interval '500 milliseconds'");
    const n = sent();
    expect((await runDispatch(id, reserved)).outcome).toMatchObject({
      status: "failed",
      error: { code: "connection_required", reason: "not_sent" },
    });
    expect(sent()).toBe(n);
    expect(await row()).toMatchObject({ status: "reconnect_required" });
  });

  it("M20-20: a new sign-in wins over a refresh in flight", async () => {
    const generation = await connect();
    await stale();
    oauth.knobs.tokenDelayMs = 500;
    const late = token(generation);
    late.catch(() => {});
    await new Promise((r) => setTimeout(r, 100));
    oauth.knobs.tokenDelayMs = 0;
    const url = await connections.start("acme", "books", "carol");
    await connections.finish("acme", "carol", oauth.approve(url));
    const now = await connections.generation("acme", "books");
    const fresh = await token(now);
    await expect(late).rejects.toMatchObject({ code: "connection_changed" });
    expect(await token(now)).toBe(fresh);
  });

  it("M20-21: when the process that holds the lease dies, another takes over once the lease ends", async () => {
    const generation = await connect();
    await stale();
    await setRow("lease_id = 'dead', lease_until = clock_timestamp() + interval '1 second'");
    const [refreshes, at] = [oauth.refreshes(), Date.now()];
    await token(generation);
    expect(Date.now() - at).toBeGreaterThan(800);
    expect(oauth.refreshes()).toBe(refreshes + 1);
  });

  it("M20-22: after invalid_client the next sign-in registers a new client; otherwise the client is kept", async () => {
    const generation = await connect();
    const n = oauth.registrations.length;
    await connect();
    expect(oauth.registrations).toHaveLength(n);
    await stale();
    oauth.knobs.tokenError = "invalid_client";
    await expect(token(generation + 1)).rejects.toMatchObject({ code: "connection_required" });
    expect((await row())?.client_enc).toBeNull();
    oauth.knobs.tokenError = null;
    await connect();
    expect(oauth.registrations).toHaveLength(n + 1);
  });

  it("M20-23: a token without a stated life is used, and one that cannot last long is refreshed only once per call", async () => {
    oauth.knobs.expiresIn = undefined;
    await token(await connect());
    oauth.knobs.expiresIn = 10;
    const generation = await connect();
    const refreshes = oauth.refreshes();
    await token(generation);
    expect(oauth.refreshes()).toBe(refreshes + 1);
  });
});

describe("M20 after a lost answer", () => {
  /** A write that ran while its answer was lost, recorded as unknown. */
  async function lost(title: string): Promise<DraftId> {
    await connect();
    const id = await draft(title);
    await approveOnly(id);
    const reserved = await reserve(db.app, config(), "t", "acme", id);
    up.dropCalls({ after: ["create_invoice"], once: true });
    const out = await runDispatch(id, reserved);
    expect(out.outcome.status).toBe("unknown");
    await record(db.app, "t", "acme", id, 1, out);
    return id;
  }
  const retry = (id: DraftId) =>
    withTenantTx(db.app, "acme", (c) =>
      humanReconcile(c, "t", { tenantId: "acme", approverId: "carol", userId: "carol" }, id, {
        action: "retry",
        reason: "looks lost",
        decision_id: `retry-${id}`,
      }),
    );
  const ask = (id: DraftId) =>
    probe({ db: db.app, config: config(), keyring: RING, pool: gate.catalog.pool }, "acme", id, 1);

  it("review H1: after a new sign-in the probe does not ask the other account", async () => {
    up.setCallHandler((name) =>
      name === "find_invoice"
        ? { content: [{ type: "text", text: "{}" }], structuredContent: { items: [] } }
        : undefined,
    );
    try {
      const id = await lost("asked in the wrong place");
      expect((await ask(id)).outcome).toBe("not_found");
      await connect();
      const n = sent();
      expect((await ask(id)).outcome).toBe("inconclusive");
      expect(sent()).toBe(n);
      expect((await draftRow(id)).status).toBe("unknown");
    } finally {
      up.setCallHandler(null);
    }
  });

  it("review H2: a retry that could never be sent is refused and the draft stays unknown", async () => {
    const id = await lost("retry after a new sign-in");
    await connect();
    expect(await retry(id)).toMatchObject({ status: 409, body: { error: "connection_changed" } });
    expect((await draftRow(id)).status).toBe("unknown");
  });

  it("review H2: a retry overtaken by a new sign-in leaves the draft unknown, not failed", async () => {
    const id = await lost("retry overtaken");
    const r = await retry(id);
    expect(r.status).toBe(200);
    await connect();
    const n = sent();
    const out = await runDispatch(id, r.retry as Awaited<ReturnType<typeof reserve>>);
    expect(out.outcome.error).toMatchObject({ code: "connection_changed", reason: "not_sent" });
    await record(db.app, "t", "acme", id, 2, out);
    expect(sent()).toBe(n);
    expect((await draftRow(id)).status).toBe("unknown");
  });
});

describe("M20 review findings", () => {
  const other = (over: { url?: string; scopes?: string }) =>
    createConnections({ db: db.app, keyring: RING, config: config(over) });

  it("review M1: a refresh that outlasts its lease is still saved", async () => {
    const generation = await connect();
    await stale();
    oauth.knobs.tokenDelayMs = 500;
    const slow = token(generation);
    await new Promise((r) => setTimeout(r, 150));
    await setRow("lease_id = 'other', lease_until = clock_timestamp() - interval '1 second'");
    expect(await slow).toMatch(/^atk_/);
    expect(await row()).toMatchObject({ status: "connected" });
  });

  it("review M2: a client the server forgot is replaced, as is one registered for other scopes", async () => {
    await connect();
    const n = oauth.registrations.length;
    const at = await connections.start("acme", "books", "carol");
    oauth.knobs.tokenError = "invalid_client";
    await expect(connections.finish("acme", "carol", oauth.approve(at))).rejects.toMatchObject({
      code: "upstream_unavailable",
    });
    oauth.knobs.tokenError = null;
    await connect();
    expect(oauth.registrations).toHaveLength(n + 1);
    await other({ scopes: "[books.read]" }).start("acme", "books", "carol");
    expect(oauth.registrations).toHaveLength(n + 2);
    await connect();
    await connections.disconnect("acme", "books", "carol");
    const before = oauth.registrations.length;
    await connect();
    expect(oauth.registrations).toHaveLength(before + 1);
  });

  it("review M3: tokens are not sent to a new address of the same upstream", async () => {
    const generation = await connect();
    const moved = other({ url: "http://127.0.0.1:9/mcp" });
    await expect(moved.accessToken("acme", "books", { generation, minValidMs: 1 })).rejects.toMatchObject({
      code: "connection_required",
    });
    expect(await row()).toMatchObject({ status: "reconnect_required" });
  });

  it("review M5: during an outage of the sign-in server a token that is still good is used", async () => {
    const generation = await connect();
    await setRow("expires_at = now() + interval '100 seconds'");
    oauth.knobs.tokenDown = true;
    const want = { generation, minValidMs: 120_000 };
    expect(await connections.accessToken("acme", "books", want)).toMatch(/^atk_/);
    await setRow("expires_at = now() + interval '20 seconds'");
    await expect(connections.accessToken("acme", "books", want)).rejects.toMatchObject({
      code: "upstream_unavailable",
    });
    // The agent is told that such a read did not run (review L5).
    await stale();
    const r = await bot.callTool({ name: "books__list_contacts", arguments: {} });
    expect(text(r)).not.toMatch(/may have run/i);
  });

  it("review L3: an approval given on a page from before a new sign-in is refused", async () => {
    await connect();
    const id = await draft("old page");
    const carol = await signedIn();
    const page = (await carol.req("GET", `/ui/d/${id}`)).text;
    const field = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(page)?.[1] ?? "";
    const form = {
      csrf: field("csrf"),
      decision_id: field("decision_id"),
      revision: "1",
      connection: field("connection"),
      decision: "approve",
    };
    expect(Number(form.connection)).toBeGreaterThan(0);
    await connect();
    expect((await carol.req("POST", `/ui/d/${id}/decision`, form)).location).toContain("m=connection_changed");
    expect((await draftRow(id)).status).toBe("pending");
  });
});

describe("M20 secrecy", () => {
  it("M20-17: no token, code or verifier is in the database, audit log, spans, logs, notices or pages", async () => {
    const carol = await signedIn();
    await carol.back(oauth.approve(await carol.press()));
    await carol.req("GET", "/ui/audit");
    const tables = await db.owner.query<{ t: string }>(
      "SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public'",
    );
    const stored: string[] = [];
    for (const { t } of tables.rows) {
      const r = await db.owner.query<{ x: string }>(`SELECT row_to_json(z)::text AS x FROM ${t} z`);
      stored.push(...r.rows.map((x) => x.x));
    }
    const spans = gate.exporter
      .getFinishedSpans()
      .map((s) => JSON.stringify([s.name, s.attributes, s.events, s.status]));
    const places = { stored, spans, pages, logged, notices: notices.map((x) => x.body) };
    expect(stored.length).toBeGreaterThan(50);
    expect(spans.length).toBeGreaterThan(0);
    expect(oauth.secrets.size).toBeGreaterThan(30);
    for (const [where, all] of Object.entries(places)) {
      const joined = all.join("\n");
      for (const s of oauth.secrets) expect(joined.includes(s), where).toBe(false);
    }
    // The way back holds the code it was given, once, and never a token or verifier.
    const back = returnPages.join("\n");
    for (const s of oauth.secrets) if (!s.startsWith("code_")) expect(back.includes(s)).toBe(false);
  });
});
