// The quickstart smoke (M15 case 16): `docker compose up` on a clean stack, then read, draft, approve and
// execute through the real image. Uses its own compose project and env file, and removes both at the end.
//   pnpm smoke:compose
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const ROOT = resolve(import.meta.dirname, "../../..");
const COMPOSE = resolve(ROOT, "deploy/docker-compose.yml");
const ENV = resolve(ROOT, "deploy/.env.smoke");
const PROJECT = "drafthold-smoke";
const PORT = 18080;
const b64url = (n: number) => randomBytes(n).toString("base64url");
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const agentToken = `dh_${b64url(32)}`;
const approverToken = `dha_${b64url(32)}`;

function compose(...args: string[]): string {
  return execFileSync("docker", ["compose", "-p", PROJECT, "-f", COMPOSE, "--env-file", ENV, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, DRAFTHOLD_PORT: String(PORT) },
  });
}

async function waitReady(url: string) {
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(`${url}/readyz`)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("the gate did not become ready");
}

function step(msg: string) {
  console.log(`\x1b[32m✓\x1b[0m ${msg}`);
}

async function main() {
  writeFileSync(
    ENV,
    [
      `POSTGRES_PASSWORD=${randomBytes(12).toString("hex")}`,
      `APP_DB_PASSWORD=${randomBytes(12).toString("hex")}`,
      `GATE_ENCRYPTION_KEY=${randomBytes(32).toString("base64")}`,
      `PUBLIC_URL=http://localhost:${PORT}`,
      `AGENT_TOKEN_HASH=${sha(agentToken)}`,
      `APPROVER_TOKEN_HASH=${sha(approverToken)}`,
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  // The public URL: the gate checks the Host header against it (DNS-rebinding protection).
  const url = `http://localhost:${PORT}`;
  try {
    compose("up", "-d", "--build", "--wait", "--wait-timeout", "180");
    await waitReady(url);
    step("docker compose up: migrated, tenant created, gate ready");

    const c = new Client({ name: "compose-smoke", version: "1" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${agentToken}` } },
      }),
    );
    const read = await c.callTool({ name: "tracker__list_issues", arguments: {} });
    if (read.isError) throw new Error(`read failed: ${JSON.stringify(read)}`);
    step("a read passes through");

    const write = await c.callTool({ name: "tracker__create_issue", arguments: { title: "From the compose smoke" } });
    const id = (write.structuredContent as { draft_id?: string; status?: string } | undefined)?.draft_id;
    if (!id) throw new Error(`no draft: ${JSON.stringify(write)}`);
    step(`a write is held as draft ${id}, not executed`);

    const dec = await fetch(`${url}/api/drafts/${id}/decision`, {
      method: "POST",
      headers: { authorization: `Bearer ${approverToken}`, "content-type": "application/json" },
      body: JSON.stringify({ decision: "approve", revision: 1, decision_id: `smoke-${id}` }),
    });
    if (dec.status !== 200) throw new Error(`approve failed: ${dec.status} ${await dec.text()}`);
    step("approved through the API");

    let status = "";
    for (let i = 0; i < 60 && status !== "succeeded"; i++) {
      const s = await c.callTool({ name: "gate_draft_status", arguments: { draft_id: id } });
      status = String((s.structuredContent as { status?: string } | undefined)?.status ?? "");
      if (["failed", "unknown", "rejected"].includes(status)) throw new Error(`draft ended ${status}`);
      if (status !== "succeeded") await new Promise((r) => setTimeout(r, 500));
    }
    if (status !== "succeeded") throw new Error(`draft is ${status}, not succeeded`);
    const logs = compose("logs", "demo-upstream", "--no-log-prefix");
    const created = logs.split("\n").filter((l) => l.includes('"tool":"create_issue"')).length;
    if (created !== 1) throw new Error(`the upstream saw ${created} create_issue calls, not 1`);
    step("executed exactly once (the upstream saw one create_issue)");
    // The gate's sessions are the app login, which is not a superuser, so row-level security applies.
    const who = compose(
      "exec",
      "-T",
      "postgres",
      "psql",
      "-U",
      "postgres",
      "-d",
      "drafthold",
      "-tAc",
      "SELECT DISTINCT a.usename || ':' || r.rolsuper || ':' || r.rolbypassrls FROM pg_stat_activity a JOIN pg_roles r ON r.rolname = a.usename WHERE a.datname = 'drafthold' AND a.usename <> 'postgres'",
    ).trim();
    if (who !== "drafthold_app:false:false") throw new Error(`the gate connects as ${who || "nobody"}`);
    step("the gate connects as drafthold_app (not a superuser; tenant isolation applies)");
    await c.close();
    console.log("\nCompose smoke passed.");
  } finally {
    try {
      compose("down", "-v", "--remove-orphans");
    } catch {}
    rmSync(ENV, { force: true });
  }
}

await main();
