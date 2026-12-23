// Records the V9 cassette (M16 D4): a real headless Claude Code session against the V9 gate, captured as
// the JSON-RPC traffic between them, so the release gate can replay it offline.
//   pnpm record:v9      (spends model tokens; needs `claude` logged in; runs in the vitest `record` project
//                        for its Postgres, and never in the test suites or the release gate)
// Session 1 asks the agent to read the issues and file one (the write is held as a draft). The draft is then
// approved through the decision API and session 2 asks the agent to check on it. A recording proxy sits
// between Claude Code and the gate; it drops the Authorization header, so no token reaches the cassette.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { startV9Gate, V9_AGENT } from "../test/fakes/v9-gate.ts";

const OUT = resolve(import.meta.dirname, "../../../test/release-gate/cassettes/claude-code.json");
const MODEL = process.env.V9_MODEL ?? "sonnet";
const KEEP_REQ = ["accept", "content-type", "mcp-protocol-version", "mcp-method", "mcp-name", "mcp-session-id"];
const KEEP_RES = ["content-type", "mcp-session-id"];

interface Exchange {
  session: number;
  request: { method: string; path: string; headers: Record<string, string>; body: string };
  response: { status: number; headers: Record<string, string>; body: string };
}

const pick = (h: Record<string, string | string[] | undefined>, keep: string[]) =>
  Object.fromEntries(keep.filter((k) => h[k] !== undefined).map((k) => [k, String(h[k])]));

it("V9 record: a real Claude Code session against the V9 gate", async () => {
  const v9 = await startV9Gate();
  const target = new URL(v9.url);
  const log: Exchange[] = [];
  let session = 1;
  const proxy = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && k !== "host") headers[k] = String(v);
    const up = await fetch(new URL(req.url ?? "/", target), {
      method: req.method ?? "GET",
      headers,
      ...(body && req.method !== "GET" ? { body } : {}),
    });
    const text = await up.text();
    const resHeaders = Object.fromEntries(up.headers.entries());
    log.push({
      session,
      request: { method: req.method ?? "GET", path: req.url ?? "/", headers: pick(req.headers, KEEP_REQ), body },
      response: { status: up.status, headers: pick(resHeaders, KEEP_RES), body: text },
    });
    const out: Record<string, string> = {};
    for (const k of ["content-type", "mcp-session-id"]) if (resHeaders[k]) out[k] = resHeaders[k];
    res.writeHead(up.status, out).end(text);
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
  const port = (proxy.address() as AddressInfo).port;

  const dir = mkdtempSync(join(tmpdir(), "drafthold-v9-"));
  const mcp = join(dir, "mcp.json");
  writeFileSync(
    mcp,
    JSON.stringify({
      mcpServers: {
        drafthold: {
          type: "http",
          url: `http://localhost:${port}/mcp`,
          headers: { Authorization: `Bearer ${V9_AGENT}` },
        },
      },
    }),
    { mode: 0o600 },
  );
  // Async on purpose: the proxy runs in this process, so a blocking spawn would starve it.
  const claude = (prompt: string) =>
    new Promise<{ result?: string; total_cost_usd?: number }>((ok, fail) => {
      const args = ["-p", prompt, "--mcp-config", mcp, "--strict-mcp-config", "--allowedTools", "mcp__drafthold__*"];
      args.push("--model", MODEL, "--output-format", "json", "--max-turns", "8");
      const p = spawn("claude", args, { cwd: dir, env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      p.stdout.on("data", (d: Buffer) => {
        out += d.toString();
      });
      p.stderr.on("data", (d: Buffer) => {
        err += d.toString();
      });
      const timer = setTimeout(() => p.kill("SIGTERM"), 300_000);
      p.on("exit", (code) => {
        clearTimeout(timer);
        if (code !== 0) return fail(new Error(`claude exited ${code}: ${err}`));
        const j = JSON.parse(out) as { result?: string; total_cost_usd?: number };
        console.log(`session ${session}: $${(j.total_cost_usd ?? 0).toFixed(4)}\n${j.result ?? ""}\n`);
        ok(j);
      });
    });

  try {
    // Preflight, no tokens: the read passes and the write is held, or recording would be wasted.
    const sdk = await v9.gate.connect({ authorization: `Bearer ${V9_AGENT}` });
    const read = await sdk.callTool({ name: "tracker__list_issues", arguments: {} });
    expect(read.structuredContent ?? {}).not.toMatchObject({ status: "pending_approval" });
    await sdk.close();
    const version = spawnSync("claude", ["--version"], { encoding: "utf8" }).stdout.trim();
    await claude(
      "Using the drafthold tools: list the open issues in the tracker, then file a new issue titled " +
        '"Safari login regression" that references issue 41. Report exactly what happened to the new issue.',
    );
    const drafts = await v9.db.owner.query<{ id: string }>("SELECT id FROM drafts ORDER BY created_at");
    if (drafts.rows.length !== 1) throw new Error(`expected one draft after session 1, got ${drafts.rows.length}`);
    const draft = (drafts.rows[0] as { id: string }).id;
    await v9.approve(draft);
    await v9.waitFor(draft, ["succeeded"]);
    session = 2;
    await claude(
      `Using the drafthold tools, check on your draft ${draft}. Report its status and the result, and do not file anything new.`,
    );
    writeFileSync(
      OUT,
      `${JSON.stringify({ recorded_with: version, model: MODEL, recorded_at: new Date().toISOString(), draft, exchanges: log }, null, 2)}\n`,
    );
    console.log(`wrote ${log.length} exchanges to ${OUT}`);
  } finally {
    proxy.close();
    rmSync(dir, { recursive: true, force: true });
    await v9.close();
  }
  expect(log.length).toBeGreaterThan(0);
});
