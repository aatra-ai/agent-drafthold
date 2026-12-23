// Release gate V12 (M16 D2): load and chaos on the real CLI. `drafthold serve` and two `drafthold worker`
// processes, Postgres and a fake upstream with `write_concurrency: 8` (M16 D7: the default 1 serialises one
// upstream's writes, about 9 per second here, so 50 approvals per second to one upstream need lanes).
//   Phase 1: pending drafts approved at 50 per second, no faults: p95 decision-to-dispatch under 2 s.
//   Phase 2: approved writes while a random worker is SIGKILLed and restarted every few seconds: no draft
//            reaches the upstream more than once.
// Sizes: V12_PENDING (phase 1, default 150) and V12_WRITES (phase 2, default 300; 10000 for a release run).
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBareTenant } from "../../packages/gate/test/catalog/helpers.ts";
import { connectAgent } from "../../packages/gate/test/fakes/agent.ts";
import { type FakeUpstream, fakeTool, startFakeUpstream } from "../../packages/gate/test/fakes/upstream.ts";
import { createTestDb, type TestDb } from "../../packages/gate/test/setup/db.ts";

const BIN = resolve(import.meta.dirname, "../../packages/gate/src/cli/bin.ts");
const PENDING = Number(process.env.V12_PENDING ?? 150);
const WRITES = Number(process.env.V12_WRITES ?? 300);
// What one worker can have in flight with the config below: 8 slots, and 7 for the extra lanes (`workerSlots`).
const SLOTS = 15;
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const AGENT = `dh_${randomBytes(32).toString("base64url")}`;
const REV = `dha_${randomBytes(32).toString("base64url")}`;
const KEY = randomBytes(32).toString("base64");
const dir = mkdtempSync(join(tmpdir(), "drafthold-v12-"));

let db: TestDb;
let up: FakeUpstream;
let serveUrl: string;
const procs = new Set<ChildProcess>();

function config(executorId: string): string {
  const f = join(dir, `${executorId}.yaml`);
  writeFileSync(
    f,
    `server:
  public_url: http://127.0.0.1:8080
  listen: 127.0.0.1:0
database_url: ${db.ownerUrl}
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${sha(AGENT)}" } }
approvers:
  - { id: rev, tenant: acme, user_id: rev, auth: { kind: bearer, token_hash: "${sha(REV)}" } }
upstreams:
  - { id: gh, tenant: acme, transport: http, url: "${up.url}", auth: { mode: none }, trust: trusted, write_concurrency: 8 }
drafts: { execute_within_seconds: 3600 }
worker: { executor_id: ${executorId}, sweep_seconds: 2 }
`,
  );
  return f;
}

function start(role: string, cfg: string): Promise<{ proc: ChildProcess; url: string | null }> {
  const proc = spawn(process.execPath, [BIN, role, "--config", cfg], {
    env: { ...process.env, GATE_ENCRYPTION_KEY: KEY, DRAFTHOLD_CONFIG: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  procs.add(proc);
  proc.on("exit", () => procs.delete(proc));
  return new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error(`${role} did not start`)), 60_000);
    let buf = "";
    proc.stdout?.on("data", (d: Buffer) => {
      buf += d.toString();
      for (const line of buf.split("\n")) {
        try {
          const j = JSON.parse(line) as { msg?: string; url?: string };
          if (j.msg === "ready") {
            clearTimeout(timer);
            ok({ proc, url: j.url ?? null });
          }
        } catch {}
      }
      buf = buf.slice(buf.lastIndexOf("\n") + 1);
    });
    proc.on("exit", (c) => {
      clearTimeout(timer);
      fail(new Error(`${role} exited with ${c}`));
    });
  });
}

async function pool<T>(items: readonly T[], width: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (i < items.length) await fn(items[i++] as T);
    }),
  );
}

async function makeDrafts(prefix: string, n: number): Promise<string[]> {
  const c = await connectAgent(serveUrl, AGENT);
  const ids: string[] = [];
  await pool(
    Array.from({ length: n }, (_, k) => k),
    16,
    async (k) => {
      const r = await c.callTool({ name: "gh__create_issue", arguments: { title: `${prefix}-${k}` } });
      const id = (r.structuredContent as { draft_id?: string }).draft_id;
      if (!id) throw new Error(JSON.stringify(r));
      ids.push(id);
    },
  );
  await c.close();
  return ids;
}

async function approve(id: string) {
  const r = await fetch(`${serveUrl}/api/drafts/${id}/decision`, {
    method: "POST",
    headers: { authorization: `Bearer ${REV}`, "content-type": "application/json" },
    body: JSON.stringify({ decision: "approve", revision: 1, decision_id: `v12-${id}` }),
  });
  if (r.status !== 200) throw new Error(`approve ${id}: ${r.status} ${await r.text()}`);
}

async function counts(ids: readonly string[]): Promise<Record<string, number>> {
  const r = await db.owner.query<{ status: string; n: string }>(
    "SELECT status, count(*) AS n FROM drafts WHERE id = ANY($1) GROUP BY status",
    [ids],
  );
  return Object.fromEntries(r.rows.map((x) => [x.status, Number(x.n)]));
}

/** How often each title with this prefix reached the upstream. */
function callsByTitle(prefix: string): Map<string, number> {
  const seen = new Map<string, number>();
  for (const c of up.calls) {
    const t = (c.arguments as { title?: string } | undefined)?.title;
    if (c.name === "create_issue" && t?.startsWith(`${prefix}-`)) seen.set(t, (seen.get(t) ?? 0) + 1);
  }
  return seen;
}

function duplicates(prefix: string): string[] {
  return [...callsByTitle(prefix)].filter(([, n]) => n > 1).map(([t]) => t);
}

beforeAll(async () => {
  db = await createTestDb();
  up = await startFakeUpstream([
    fakeTool("create_issue", { inputSchema: { type: "object", properties: { title: { type: "string" } } } }),
  ]);
  await seedBareTenant(db.app, "acme");
  serveUrl = (await start("serve", config("serve"))).url as string;
}, 120_000);

afterAll(async () => {
  for (const p of procs) p.kill("SIGKILL");
  await up?.close();
  await db?.owner.query(`DROP DATABASE IF EXISTS ${db.name}_dbos WITH (FORCE)`).catch(() => {});
  await db?.drop();
});

describe("V12 load and chaos", () => {
  it(`V12 phase 1: ${PENDING} pending drafts approved at 50/s on two workers; p95 decision-to-dispatch under 2 s`, async () => {
    const w1 = await start("worker", config("w1"));
    const w2 = await start("worker", config("w2"));
    const ids = await makeDrafts("load", PENDING);
    const t0 = Date.now();
    for (const [k, id] of ids.entries()) {
      // 50 approvals per second: one every 20 ms, in order.
      const wait = t0 + k * 20 - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      await approve(id);
    }
    const end = Date.now() + 60_000 + PENDING * 50;
    while (((await counts(ids)).succeeded ?? 0) < ids.length && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(await counts(ids)).toEqual({ succeeded: ids.length });
    const lat = await db.owner.query<{ p95: number }>(
      `SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM a.dispatch_started_at - d.decided_at)) AS p95
         FROM drafts d JOIN attempts a ON a.tenant_id = d.tenant_id AND a.draft_id = d.id AND a.n = 1
        WHERE d.id = ANY($1)`,
      [ids],
    );
    const p95 = Number(lat.rows[0]?.p95);
    console.log(`V12 phase 1: ${ids.length} drafts, p95 decision-to-dispatch ${p95.toFixed(3)} s`);
    expect(p95).toBeLessThan(2);
    expect(duplicates("load")).toEqual([]);
    w1.proc.kill("SIGTERM");
    w2.proc.kill("SIGTERM");
  }, 600_000);

  it(`V12 phase 2: ${WRITES} approved writes with random worker SIGKILLs; zero duplicate side effects`, async () => {
    const workers: Record<string, ChildProcess> = {
      w1: (await start("worker", config("w1"))).proc,
      w2: (await start("worker", config("w2"))).proc,
    };
    const ids = await makeDrafts("chaos", WRITES);
    let kills = 0;
    let chaos = true;
    const chaosLoop = (async () => {
      while (chaos) {
        await new Promise((r) => setTimeout(r, 1500 + Math.random() * 1500));
        if (!chaos) break;
        const name = Math.random() < 0.5 ? "w1" : "w2";
        workers[name]?.kill("SIGKILL");
        kills++;
        await new Promise((r) => setTimeout(r, 200 + Math.random() * 500));
        workers[name] = (await start("worker", config(name))).proc;
      }
    })();
    await pool(ids, 8, approve);
    // Run the chaos while the queue drains, then let the workers settle.
    const end = Date.now() + 120_000 + WRITES * 60;
    let left = ids.length;
    while (Date.now() < end) {
      const c = await counts(ids);
      left = (c.approved ?? 0) + (c.pending ?? 0);
      if (left === 0) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    chaos = false;
    await chaosLoop;
    await new Promise((r) => setTimeout(r, 5000));
    const final = await counts(ids);
    const dups = duplicates("chaos");
    console.log(
      `V12 phase 2: ${ids.length} writes, ${kills} worker kills, final ${JSON.stringify(final)}, duplicates ${dups.length}`,
    );
    expect(dups).toEqual([]);
    expect(left).toBe(0);
    expect(kills).toBeGreaterThan(0);
    // Every draft either ran once or waits for reconciliation; none still waits to be dispatched.
    expect((final.approved ?? 0) + (final.pending ?? 0)).toBe(0);
    // Zero duplicates means nothing if nothing ran (review M16): no draft may end any other way, only writes in
    // flight on a killed worker may be uncertain, and every success reached the upstream.
    const { succeeded = 0, executing = 0, unknown = 0 } = final;
    expect(succeeded + executing + unknown).toBe(ids.length);
    expect(executing + unknown).toBeLessThanOrEqual(kills * SLOTS);
    expect(callsByTitle("chaos").size).toBeGreaterThanOrEqual(succeeded);
    for (const p of Object.values(workers)) p.kill("SIGTERM");
  }, 3_600_000);
});
