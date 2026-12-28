import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { DraftId } from "@drafthold/core";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/main.ts";
import { transitionDraft, withTenantTx } from "../../src/index.ts";
import { readMigrations } from "../../src/ops/migrate.ts";
import { type FakeUpstream, fakeTool, startFakeUpstream } from "../fakes/upstream.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";
import { dbmate } from "../setup/global-pg.ts";

const BIN = resolve(import.meta.dirname, "../../src/cli/bin.ts");
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const AGENT = ["dh", "cliAgentToken0123456789abcdefghijklmnopqrst"].join("_");
const REV = ["dha", "cliApproverToken0123456789abcdefghijklmnop"].join("_");
const KEY = randomBytes(32).toString("base64");
const dir = mkdtempSync(join(tmpdir(), "drafthold-cli-"));

let db: TestDb;
let up: FakeUpstream;
let slow: FakeUpstream;
let configFile: string;
const children: ChildProcess[] = [];

function configFor(databaseUrl: string, upstreamUrl: string, extra = ""): string {
  return `server:
  public_url: http://127.0.0.1:8080
  listen: 127.0.0.1:0
database_url: ${databaseUrl}
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${sha(AGENT)}" } }
approvers:
  - { id: rev, tenant: acme, user_id: rev, auth: { kind: bearer, token_hash: "${sha(REV)}" } }
upstreams:
  - { id: gh, tenant: acme, transport: http, url: "${upstreamUrl}", auth: { mode: none }, trust: trusted }
worker: { executor_id: cli-test, sweep_seconds: 3600 }
${extra}`;
}

function writeConfig(name: string, text: string): string {
  const f = join(dir, name);
  writeFileSync(f, text);
  return f;
}

/** Runs the CLI in this process and captures its output. */
async function cli(argv: string[], config = configFile, extraEnv: Record<string, string> = {}) {
  let out = "";
  let err = "";
  const code = await runCli(argv, {
    out: (s) => {
      out += s;
    },
    err: (s) => {
      err += s;
    },
    env: { DRAFTHOLD_CONFIG: config, GATE_ENCRYPTION_KEY: KEY, ...extraEnv },
    cwd: dir,
  });
  return { code, out, err };
}

/** Starts a role as a child process and waits for its ready line; returns the HTTP URL when it serves. */
async function spawnRole(
  role: string,
  config = configFile,
  extraEnv: Record<string, string> = {},
): Promise<{ proc: ChildProcess; url: string | null; logs: string[] }> {
  const proc = spawn(process.execPath, [BIN, role, "--config", config], {
    env: { ...process.env, GATE_ENCRYPTION_KEY: KEY, DRAFTHOLD_CONFIG: "", ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(proc);
  const logs: string[] = [];
  return new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error(`${role} did not start:\n${logs.join("\n")}`)), 30_000);
    let buf = "";
    const onData = (d: Buffer) => {
      buf += d.toString();
      let i = buf.indexOf("\n");
      while (i !== -1) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        logs.push(line);
        try {
          const j = JSON.parse(line) as { msg?: string; url?: string };
          if (j.msg === "ready") {
            clearTimeout(timer);
            ok({ proc, url: j.url ?? null, logs });
          }
        } catch {}
        i = buf.indexOf("\n");
      }
    };
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", (d: Buffer) => logs.push(d.toString()));
    proc.on("exit", (code) => {
      clearTimeout(timer);
      fail(new Error(`${role} exited with ${code}:\n${logs.join("\n")}`));
    });
  });
}

function exited(p: ChildProcess): Promise<number | null> {
  return p.exitCode !== null ? Promise.resolve(p.exitCode) : new Promise((r) => p.once("exit", (c) => r(c)));
}

async function agent(url: string): Promise<Client> {
  const c = new Client({ name: "cli-test", version: "1" });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${AGENT}` } },
    }),
  );
  return c;
}

async function heldDraft(c: Client, title: string): Promise<string> {
  const r = await c.callTool({ name: "gh__create_issue", arguments: { title } });
  const id = (r.structuredContent as { draft_id?: string } | undefined)?.draft_id;
  if (!id) throw new Error(JSON.stringify(r));
  return id;
}

async function approve(url: string, id: string) {
  const r = await fetch(`${url}/api/drafts/${id}/decision`, {
    method: "POST",
    headers: { authorization: `Bearer ${REV}`, "content-type": "application/json" },
    body: JSON.stringify({ decision: "approve", revision: 1, decision_id: `cli-${id}` }),
  });
  expect(r.status).toBe(200);
}

const status = async (id: string) =>
  (await db.owner.query<{ status: string }>("SELECT status FROM drafts WHERE id = $1", [id])).rows[0]?.status;

async function waitFor(fn: () => Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return fn();
}

beforeAll(async () => {
  db = await createTestDb();
  up = await startFakeUpstream([
    fakeTool("create_issue", { inputSchema: { type: "object", properties: { title: { type: "string" } } } }),
    fakeTool("list_issues", { annotations: { readOnlyHint: true } }),
  ]);
  slow = await startFakeUpstream([fakeTool("list_issues", { annotations: { readOnlyHint: true } })], {
    callDelayMs: 1500,
  });
  configFile = writeConfig(
    "drafthold.yaml",
    configFor(
      db.ownerUrl,
      up.url,
      `policies:
  - { id: reads, match: { annotations: { readOnlyHint: true } }, action: auto }
`,
    ),
  );
});

afterAll(async () => {
  for (const c of children) if (c.exitCode === null) c.kill("SIGKILL");
  await up?.close();
  await slow?.close();
  await db?.owner.query(`DROP DATABASE IF EXISTS ${db.name}_dbos WITH (FORCE)`).catch(() => {});
  await db?.drop();
});

describe("M15 CLI and ops", () => {
  it("M15-6: migrate applies everything once, is a no-op the second time, agrees with dbmate, and serialises", async () => {
    const e = await createTestDb({ empty: true });
    try {
      const first = await cli(["migrate", "--database-url", e.ownerUrl]);
      expect(first.code).toBe(0);
      expect(first.err).toMatch(/Applied \d+ migrations/);
      const second = await cli(["migrate", "--database-url", e.ownerUrl]);
      expect(second.code).toBe(0);
      expect(second.err).toMatch(/up to date/);
      const st = await cli(["migrate", "--status", "--database-url", e.ownerUrl]);
      expect(st.out).toMatch(/Pending: 0/);
      expect(dbmate(e.ownerUrl, "status")).toMatch(/Pending: 0/);
    } finally {
      await e.drop();
    }
    const f = await createTestDb({ empty: true });
    try {
      const [a, b] = await Promise.all([
        cli(["migrate", "--database-url", f.ownerUrl]),
        cli(["migrate", "--database-url", f.ownerUrl]),
      ]);
      expect([a.code, b.code]).toEqual([0, 0]);
      const n = await f.owner.query("SELECT count(*)::int AS n FROM schema_migrations");
      expect(n.rows[0]?.n).toBe(readMigrations().length);
    } finally {
      await f.drop();
    }
  });

  it("M15-6b (review): migrate --config uses that config's database, not an inherited DATABASE_URL", async () => {
    const r = await cli(["migrate", "--status", "--config", configFile], configFile, {
      DATABASE_URL: "postgres://nobody:x@127.0.0.1:1/elsewhere",
    });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/Pending: 0/);
  });

  it("M15-7: serve refuses to start while migrations are pending, naming the command", async () => {
    const e = await createTestDb({ empty: true });
    try {
      const r = await cli(["serve"], writeConfig("empty.yaml", configFor(e.ownerUrl, up.url)));
      expect(r.code).toBe(1);
      expect(r.err).toContain("drafthold migrate");
    } finally {
      await e.drop();
    }
  });

  it("M15-8: tenant add is idempotent and tenant list shows it", async () => {
    expect((await cli(["tenant", "add", "acme", "--name", "Acme"])).code).toBe(0);
    expect((await cli(["tenant", "add", "acme"])).code).toBe(0);
    const n = await db.owner.query("SELECT count(*)::int AS n FROM tenants WHERE id = 'acme'");
    expect(n.rows[0]?.n).toBe(1);
    expect((await cli(["tenant", "list"])).out).toMatch(/^acme\tAcme$/m);
  });

  it("M15-9 and M15-12: serve and worker run apart; wake-ups run approvals and retries; restart starts only what never ran", async () => {
    // The worker sweeps once at start and then hourly, so anything that runs promptly after start was woken.
    expect((await cli(["tenant", "add", "acme"])).code).toBe(0);
    const serve = await spawnRole("serve");
    const url = serve.url as string;
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const c = await agent(url);
    const read = await c.callTool({ name: "gh__list_issues", arguments: {} });
    expect(read.isError).not.toBe(true);
    const calls = (title: string) =>
      up.calls.filter((x) => x.name === "create_issue" && (x.arguments as { title?: string }).title === title).length;

    // Approved while no worker runs: nothing happens until a worker starts; its startup sweep runs it once.
    const early = await heldDraft(c, "approved before the worker");
    await approve(url, early);
    await new Promise((r) => setTimeout(r, 500));
    expect(await status(early)).toBe("approved");
    let worker = await spawnRole("worker");
    expect(worker.url).toBeNull();
    expect(await waitFor(async () => (await status(early)) === "succeeded", 15_000)).toBe(true);
    expect(calls("approved before the worker")).toBe(1);

    // With the worker up, an approval runs within 5 s: only the wake-up can do that (the sweep is hourly).
    const live = await heldDraft(c, "woken");
    await approve(url, live);
    expect(await waitFor(async () => (await status(live)) === "succeeded", 5_000)).toBe(true);

    // An approved draft nobody woke (approved straight in the database): restart starts it, and says so.
    const quiet = await heldDraft(c, "restarted");
    await withTenantTx(db.app, "acme", (x) =>
      transitionDraft(x, {
        tenantId: "acme",
        draftId: quiet as DraftId,
        from: "pending",
        to: "approved",
        set: { decidedBy: "rev", policyVersion: "pv_cli", approvedRevision: 1 },
      }),
    );
    await new Promise((r) => setTimeout(r, 1000));
    expect(await status(quiet)).toBe("approved");
    const q = await cli(["restart", quiet, "--tenant", "acme"]);
    expect(q.code, q.err).toBe(0);
    expect(q.err).toMatch(/Started/);
    expect(await waitFor(async () => (await status(quiet)) === "succeeded", 10_000)).toBe(true);
    expect(calls("restarted")).toBe(1);

    // Restart refuses a draft that ran, and sends nothing.
    const before = up.calls.length;
    const r = await cli(["restart", live, "--tenant", "acme"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/may already have run/);
    await new Promise((res) => setTimeout(res, 1000));
    expect(up.calls.length).toBe(before);

    // A human retry made while no worker runs is not lost: the next worker picks up the reserved attempt.
    worker.proc.kill("SIGTERM");
    expect(await exited(worker.proc)).toBe(0);
    const lost = await heldDraft(c, "retried while the worker was down");
    await approve(url, lost);
    for (const [from, to] of [
      ["approved", "executing"],
      ["executing", "unknown"],
    ] as const) {
      await withTenantTx(db.app, "acme", (x) =>
        transitionDraft(x, { tenantId: "acme", draftId: lost as DraftId, from, to }),
      );
    }
    await db.owner.query(
      `INSERT INTO attempts (tenant_id, draft_id, n, revision_no, idempotency_key, origin, status, dispatch_started_at, finished_at)
       VALUES ('acme', $1, 1, 1, $2, 'human_approved', 'unknown', now(), now())`,
      [lost, sha(`k-${lost}`)],
    );
    const rec = await fetch(`${url}/api/drafts/${lost}/reconcile`, {
      method: "POST",
      headers: { authorization: `Bearer ${REV}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "retry", reason: "checked: it did not run", decision_id: `rt-${lost}` }),
    });
    expect(rec.status, await rec.clone().text()).toBe(200);
    await new Promise((r) => setTimeout(r, 500));
    expect(await status(lost)).toBe("executing");
    expect(calls("retried while the worker was down")).toBe(0);
    worker = await spawnRole("worker");
    expect(await waitFor(async () => (await status(lost)) === "succeeded", 15_000)).toBe(true);
    expect(calls("retried while the worker was down")).toBe(1);

    await c.close();
    worker.proc.kill("SIGTERM");
    serve.proc.kill("SIGTERM");
    expect(await exited(worker.proc)).toBe(0);
    expect(await exited(serve.proc)).toBe(0);
  }, 120_000);

  it("M15-7b (review): with the app login, a pending migration still stops serve", async () => {
    const appCfg = writeConfig("app.yaml", configFor(db.appUrl, up.url));
    const last = (await db.owner.query<{ version: string }>("SELECT max(version) AS version FROM schema_migrations"))
      .rows[0]?.version as string;
    await db.owner.query("DELETE FROM schema_migrations WHERE version = $1", [last]);
    try {
      const r = await cli(["serve"], appCfg);
      expect(r.code).toBe(1);
      expect(r.err).toContain("drafthold migrate");
    } finally {
      await db.owner.query("INSERT INTO schema_migrations (version) VALUES ($1)", [last]);
    }
  });

  it("M15-10: audit export, offline verify, a tampered line, and the live check", async () => {
    const out = join(dir, "audit.jsonl");
    expect((await cli(["audit", "export", "--tenant", "acme", "--out", out])).code).toBe(0);
    const ok = await cli(["audit", "verify", "--file", out]);
    expect(ok.code).toBe(0);
    expect(ok.err).toMatch(/Chain verified: \d+ events/);
    const lines = readFileSync(out, "utf8").trim().split("\n");
    expect(lines.length).toBeGreaterThan(2);
    const bad = JSON.parse(lines[1] as string) as Record<string, unknown>;
    bad.event = "draft.rejected";
    lines[1] = JSON.stringify(bad);
    const tampered = join(dir, "tampered.jsonl");
    writeFileSync(tampered, `${lines.join("\n")}\n`);
    const t = await cli(["audit", "verify", "--file", tampered]);
    expect(t.code).toBe(1);
    expect(t.err).toMatch(/line 2|event 2/);
    expect((await cli(["audit", "verify", "--tenant", "acme"])).code).toBe(0);
  });

  it("M15-11: snapshot, then diff: unchanged is 0; a changed and an added tool is 1 and listed", async () => {
    const snap = join(dir, "tools.json");
    const s = await cli(["snapshot", "--tenant", "acme", "--out", snap]);
    expect(s.code).toBe(0);
    const json = JSON.parse(readFileSync(snap, "utf8")) as { upstreams: Record<string, Record<string, string>> };
    expect(Object.keys(json.upstreams.gh ?? {})).toEqual(["create_issue", "list_issues"]);
    expect((await cli(["diff", "--tenant", "acme", "--snapshot", snap])).code).toBe(0);
    up.setTools([
      fakeTool("create_issue", {
        description: "changed",
        inputSchema: { type: "object", properties: { title: { type: "string" } } },
      }),
      fakeTool("list_issues", { annotations: { readOnlyHint: true } }),
      fakeTool("delete_issue"),
    ]);
    try {
      const d = await cli(["diff", "--tenant", "acme", "--snapshot", snap]);
      expect(d.code).toBe(1);
      expect(d.out).toMatch(/changed\s+gh\s+create_issue/);
      expect(d.out).toMatch(/added\s+gh\s+delete_issue/);
    } finally {
      up.setTools([
        fakeTool("create_issue", { inputSchema: { type: "object", properties: { title: { type: "string" } } } }),
        fakeTool("list_issues", { annotations: { readOnlyHint: true } }),
      ]);
    }
  });

  it("M15-13: health and readiness; readiness fails when the database is gone", async () => {
    const e = await createTestDb();
    const cfg = writeConfig("health.yaml", configFor(e.ownerUrl, up.url));
    expect((await cli(["tenant", "add", "acme"], cfg)).code).toBe(0);
    const serve = await spawnRole("serve", cfg);
    const url = serve.url as string;
    expect((await fetch(`${url}/healthz`)).status).toBe(200);
    const ready = await fetch(`${url}/readyz`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: "ready" });
    await e.drop();
    const down = await fetch(`${url}/readyz`);
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ status: "unavailable" });
    expect((await fetch(`${url}/healthz`)).status).toBe(200);
    serve.proc.kill("SIGKILL");
  }, 60_000);

  it("M15-14: SIGTERM lets a request in flight finish, then exits 0 within 10 s", async () => {
    // Its own database: pointing tenant acme's upstream at another server would (rightly) quarantine its tools.
    const e = await createTestDb();
    const cfg = writeConfig(
      "slow.yaml",
      configFor(
        e.ownerUrl,
        slow.url,
        "policies:\n  - { id: reads, match: { annotations: { readOnlyHint: true } }, action: auto }\n",
      ).replace("executor_id: cli-test", "executor_id: cli-slow"),
    );
    try {
      expect((await cli(["tenant", "add", "acme"], cfg)).code).toBe(0);
      const all = await spawnRole("all", cfg);
      const c = await agent(all.url as string);
      const pending = c.callTool({ name: "gh__list_issues", arguments: {} });
      await new Promise((r) => setTimeout(r, 300));
      const t0 = Date.now();
      all.proc.kill("SIGTERM");
      const r = await pending;
      expect(r.isError, JSON.stringify(r)).not.toBe(true);
      expect(await exited(all.proc)).toBe(0);
      expect(Date.now() - t0).toBeLessThan(10_000);
      await c.close().catch(() => {});
    } finally {
      await e.owner.query(`DROP DATABASE IF EXISTS ${e.name}_dbos WITH (FORCE)`).catch(() => {});
      await e.drop();
    }
  }, 60_000);

  it("M15-1d and M15-5b: a usage error exits 2; generated tokens have their prefixes", async () => {
    const bad = await cli(["launch"]);
    expect(bad.code).toBe(2);
    expect(bad.err).toMatch(/Unknown command/);
    const a = await cli(["token", "agent"]);
    expect(a.code).toBe(0);
    expect(a.out).toMatch(/^\s+dh_[A-Za-z0-9_-]{43}$/m);
    const p = await cli(["token", "approver"]);
    expect(p.out).toMatch(/^\s+dha_[A-Za-z0-9_-]{43}$/m);
  });

  it("M14-10: with an OTLP endpoint the roles export spans and metrics; without one nothing is sent", async () => {
    const got: string[] = [];
    const receiver = createServer((req, res) => {
      got.push(`${req.method} ${req.url}`);
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", () => r()));
    const endpoint = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
    try {
      expect((await cli(["tenant", "add", "acme"])).code).toBe(0);
      // Without the variable: a call, and nothing reaches the receiver.
      const quiet = await spawnRole("serve");
      const q = await agent(quiet.url as string);
      await q.callTool({ name: "gh__list_issues", arguments: {} });
      await new Promise((r) => setTimeout(r, 1500));
      await q.close();
      quiet.proc.kill("SIGTERM");
      expect(await exited(quiet.proc)).toBe(0);
      expect(got).toEqual([]);
      // With it: spans and metrics arrive (flushed at the latest on shutdown).
      const loud = await spawnRole("serve", configFile, {
        OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
        OTEL_METRIC_EXPORT_INTERVAL: "500",
      });
      const c = await agent(loud.url as string);
      await c.callTool({ name: "gh__list_issues", arguments: {} });
      await heldDraft(c, "exported");
      await c.close();
      loud.proc.kill("SIGTERM");
      expect(await exited(loud.proc)).toBe(0);
      expect(got).toContain("POST /v1/traces");
      expect(got).toContain("POST /v1/metrics");
    } finally {
      await new Promise<void>((r) => receiver.close(() => r()));
    }
  }, 60_000);

  it("M15-15: config check passes a valid file, and reports error paths without values", async () => {
    const ok = await cli(["config", "check"]);
    expect(ok.code).toBe(0);
    expect(ok.err).toMatch(/Config is valid/);
    const bad = writeConfig(
      "bad.yaml",
      "server:\n  public_url: http://127.0.0.1\n  bogus: 1\ndatabase_url: postgres://u:SuperSecretValue42@h/db\n",
    );
    const r = await cli(["config", "check", "--config", bad]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/server/);
    expect(r.err + r.out).not.toContain("SuperSecretValue42");
    // #12: a deny reason that agents will not see is a warning; the file is still valid.
    const worded = writeConfig(
      "worded.yaml",
      "server:\n  public_url: http://127.0.0.1\ndatabase_url: postgres://h/db\npolicies:\n  - { id: no-deletes, action: deny, reason: This prevents data loss }\n",
    );
    const warned = await cli(["config", "check", "--config", worded]);
    expect(warned.code).toBe(0);
    expect(warned.err).toMatch(/Config is valid/);
    expect(warned.err).toMatch(/Warning: .*no-deletes/);
    const missing = await cli(["config", "check", "--config", join(dir, "nope.yaml")]);
    expect(missing.code).toBe(1);
    expect(missing.err).toMatch(/not found|cannot be read/i);
  });
});
