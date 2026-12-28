// Release gate V5 (fed by M10): kill the worker with SIGKILL at (a) after reserve, (b) during dispatch after
// the upstream received the call, (c) after dispatch but before record; restart with the same executor id.
// (a) executes once, (b) ends unknown and is never re-sent, (c) ends succeeded from the checkpoint.
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { type DraftId, parseConfig } from "@drafthold/core";
import { compilePolicy } from "@drafthold/policy";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decide, withTenantTx } from "../../src/index.ts";
import { TOKEN_BOT } from "../auth/helpers.ts";
import { events, seedBareTenant } from "../catalog/helpers.ts";
import { RING } from "../db/fixtures.ts";
import { type FakeUpstream, fakeTool, startFakeUpstream } from "../fakes/upstream.ts";
import { startTestGate, type TestGate } from "../server/harness.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";

const ITERATIONS = Number(process.env.CRASH_ITERATIONS ?? 2);
const KEY = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

let db: TestDb;
let up: FakeUpstream;
let gate: TestGate;
let bot: Client;
let yaml: string;
let sysUrl: string;
const children = new Set<ChildProcess>();

function startWorker(
  fault?: string,
  workerYaml = yaml,
): { child: ChildProcess; reached: Promise<string>; ready: Promise<void> } {
  const child = spawn(process.execPath, [resolve(import.meta.dirname, "worker.ts")], {
    cwd: resolve(import.meta.dirname, "../.."),
    env: {
      ...process.env,
      NODE_ENV: "test",
      CRASH_CONFIG: workerYaml,
      CRASH_APP_URL: db.appUrl,
      CRASH_SYS_URL: sysUrl,
      CRASH_KEY: KEY,
      ...(fault ? { GATE_FAULT: fault } : { GATE_FAULT: "" }),
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  children.add(child);
  let buf = "";
  let onReached: (p: string) => void = () => {};
  let onReady: () => void = () => {};
  const reached = new Promise<string>((r) => {
    onReached = r;
  });
  const ready = new Promise<void>((r) => {
    onReady = r;
  });
  child.stdout?.on("data", (d) => {
    buf += String(d);
    for (const line of buf.split("\n")) {
      if (line.startsWith("FAULT_REACHED ")) onReached(line.slice(14).trim());
      if (line.startsWith("WORKER_READY")) onReady();
    }
  });
  child.stderr?.on("data", () => {});
  return { child, reached, ready };
}

function kill(child: ChildProcess): Promise<void> {
  return new Promise((r) => {
    if (child.exitCode !== null || child.signalCode !== null) return r();
    child.once("exit", () => r());
    try {
      process.kill(-(child.pid as number), "SIGKILL");
    } catch {
      r();
    }
  });
}

const status = async (id: string) =>
  (await db.owner.query<{ status: string }>("SELECT status FROM drafts WHERE id = $1", [id])).rows[0]?.status;

async function waitStatus(id: string, want: string[], ms = 60_000): Promise<string> {
  const end = Date.now() + ms;
  for (;;) {
    const s = (await status(id)) ?? "";
    if (want.includes(s) || Date.now() > end) return s;
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function approvedDraft(title: string, args: Record<string, unknown> = {}): Promise<DraftId> {
  const r = await bot.callTool({ name: "gh__create_issue", arguments: { title, ...args } });
  const id = (r.structuredContent as { draft_id: string }).draft_id as DraftId;
  const cfg = parseConfig(yaml, {});
  const out = await withTenantTx(db.app, "acme", (c) =>
    decide(
      c,
      { config: cfg, keyring: RING, policy: compilePolicy(cfg) },
      { tenantId: "acme", approverId: "rev", userId: "rev" },
      id,
      {
        decision: "approve",
        revision: 1,
        decision_id: `crash-${id}`,
      },
    ),
  );
  expect(out.status).toBe(200);
  return id;
}

const calls = (title: string) => up.calls.filter((c) => (c.arguments as { title?: string }).title === title).length;

beforeAll(async () => {
  db = await createTestDb();
  up = await startFakeUpstream([
    fakeTool("create_issue", {
      inputSchema: { type: "object", properties: { title: { type: "string" }, body: { type: "string" } } },
    }),
    fakeTool("search_issues", {
      inputSchema: { type: "object", properties: { q: { type: "string" } } },
      annotations: { readOnlyHint: true },
    }),
  ]);
  // GitHub-shaped search over the issues created so far (M11 V5 b).
  up.setCallHandler((name, args, calls) => {
    if (name !== "search_issues") return undefined;
    const items = calls
      .filter(
        (c) =>
          c.name === "create_issue" && String((c.arguments as { body?: string }).body ?? "").includes(String(args.q)),
      )
      .map((_c, i) => ({ number: i + 1 }));
    return { content: [{ type: "text", text: JSON.stringify({ items }) }], structuredContent: { items } };
  });
  await seedBareTenant(db.app, "acme");
  yaml = `server:
  public_url: https://gate.example.com
database_url: postgres://h/db
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${sha(TOKEN_BOT)}" } }
approvers:
  - { id: rev, tenant: acme, user_id: rev, auth: { kind: bearer, token_hash: "${"e".repeat(64)}" } }
upstreams:
  - { id: gh, tenant: acme, transport: http, url: "${up.url}", auth: { mode: none }, trust: trusted }
`;
  const u = new URL(db.ownerUrl);
  u.pathname = `${u.pathname}_dbos`;
  sysUrl = u.toString();
  gate = await startTestGate(db.app, parseConfig(yaml, {}));
  bot = await gate.connect({ authorization: `Bearer ${TOKEN_BOT}` });
});

afterAll(async () => {
  for (const c of children) await kill(c);
  await gate?.close();
  await up?.close();
  await db?.drop();
});

const CASES = [
  // Added in review: committed by reserve, not yet checkpointed by DBOS (the re-run must continue, not stop).
  { point: "in_reserve_after_commit", final: "succeeded", calls: 1 },
  { point: "after_reserve", final: "succeeded", calls: 1 },
  { point: "in_dispatch_after_send", final: "unknown", calls: 1 },
  { point: "after_dispatch_before_record", final: "succeeded", calls: 1 },
] as const;

describe("M10 crash harness (V5)", () => {
  for (const c of CASES) {
    it(`M10-${12 + CASES.indexOf(c)} (V5 ${["a0", "a", "b", "c"][CASES.indexOf(c)]}): killed at ${c.point}, restarted: ${c.final}, ${c.calls} upstream call`, async () => {
      for (let i = 0; i < ITERATIONS; i++) {
        const title = `crash ${c.point} ${i} ${Date.now()}`;
        const id = await approvedDraft(title);
        const first = startWorker(c.point);
        expect(await first.reached).toBe(c.point);
        await kill(first.child);
        const second = startWorker();
        await second.ready;
        expect(await waitStatus(id, ["succeeded", "failed", "unknown"])).toBe(c.final);
        // Give a wrongly retried dispatch time to show up before counting.
        await new Promise((r) => setTimeout(r, 500));
        expect(calls(title)).toBe(c.calls);
        const att = (await db.owner.query("SELECT n, status FROM attempts WHERE draft_id = $1", [id])).rows;
        expect(att).toEqual([{ n: 1, status: c.final }]);
        expect((await events(db.app, "acme", `exec.${c.final}`)).some((e) => e.draft_id === id)).toBe(true);
        await kill(second.child);
      }
    }, 240_000);
  }
});

describe("M11 crash harness (V5 b with a marker probe)", () => {
  it("M11-4 (V5 b): killed after the upstream received the call; the marker probe reconciles it, one call", async () => {
    const probeYaml = yaml.replace(
      /( {2}- \{ id: gh, tenant: acme, transport: http, url: "[^"]+", auth: \{ mode: none \}, trust: trusted) \}/,
      `$1, tools: { create_issue: { marker: { path: body, format: " gate:{draft_id}" }, probe: { tool: search_issues, args: { q: "gate:{draft_id}" }, match: "$.items[0]", authoritative: true, delay_seconds: 0 } } } }`,
    );
    expect(probeYaml).toContain("probe:");
    for (let i = 0; i < ITERATIONS; i++) {
      const title = `crash probe ${i} ${Date.now()}`;
      // The marker needs a body to be added to (#11).
      const id = await approvedDraft(title, { body: "Hello" });
      const first = startWorker("in_dispatch_after_send", probeYaml);
      expect(await first.reached).toBe("in_dispatch_after_send");
      await kill(first.child);
      const second = startWorker(undefined, probeYaml);
      await second.ready;
      // unknown passes on the way to reconciled_succeeded, so wait for the final status.
      expect(await waitStatus(id, ["reconciled_succeeded", "succeeded", "failed"])).toBe("reconciled_succeeded");
      await new Promise((r) => setTimeout(r, 500));
      expect(calls(title)).toBe(1);
      expect((await events(db.app, "acme", "reconcile.probe")).find((e) => e.draft_id === id)).toMatchObject({
        outcome: "found",
      });
      await kill(second.child);
    }
  }, 240_000);
});
