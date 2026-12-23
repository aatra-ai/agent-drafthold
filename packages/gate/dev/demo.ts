// `pnpm demo`: runs the gate locally with everything built so far (M0 to M10), for trying it by hand.
// Starts a Postgres container, migrates it, seeds a tenant and an agent, starts a demo upstream, and serves
// the gate on 127.0.0.1:8080. Prints the agent token and the command to connect Claude Code, then logs every
// audited decision as it happens. Dev only: local secrets live in packages/gate/.demo (git-ignored).
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { keyringFromEnv, parseConfig } from "@drafthold/core";
import { compilePolicy } from "@drafthold/policy";
import { serve } from "@hono/node-server";
import pg from "pg";
import {
  createAuthenticator,
  createCatalog,
  createExecutor,
  createGate,
  generateAgentToken,
  generateApproverToken,
  insertAgent,
  insertTenant,
  withTenantTx,
} from "../src/index.ts";
import { startDemoUpstream } from "./demo-upstream.ts";

const GATE_PORT = Number(process.env.DEMO_GATE_PORT ?? 8080);
const UPSTREAM_PORT = Number(process.env.DEMO_UPSTREAM_PORT ?? 8091);
const PG_PORT = Number(process.env.DEMO_PG_PORT ?? 55432);
const CONTAINER = "drafthold-demo-pg";
const ROOT = resolve(import.meta.dirname, "..");
const STATE = resolve(ROOT, ".demo");
const DBMATE = resolve(ROOT, "node_modules/.bin/dbmate");

/** The audit payload fields the live feed prints (call.* and draft.* events). */
interface FeedPayload {
  tool?: string;
  draft_id?: string;
  outcome?: string;
  reason?: string;
  tainted?: boolean;
  decision?: { action?: string; rule_id?: string };
}

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const color = { passed: "\x1b[32m", denied: "\x1b[31m", other: "\x1b[36m" };

/** Local demo secrets, created once and reused so restarts keep the same token. */
function demoSecrets(): { token: string; approverToken: string; pgPassword: string; encKey: string } {
  mkdirSync(STATE, { recursive: true });
  const file = resolve(STATE, "secrets.json");
  if (existsSync(file)) {
    const old = JSON.parse(readFileSync(file, "utf8"));
    // Files from before M8 have no approver token; add one and keep the rest.
    if (!old.approverToken) {
      old.approverToken = generateApproverToken();
      writeFileSync(file, JSON.stringify(old, null, 2), { mode: 0o600 });
    }
    return old;
  }
  const s = {
    token: generateAgentToken(),
    approverToken: generateApproverToken(),
    pgPassword: randomBytes(12).toString("hex"),
    encKey: randomBytes(32).toString("base64"),
  };
  writeFileSync(file, JSON.stringify(s, null, 2), { mode: 0o600 });
  return s;
}

function docker(...args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function startPostgres(password: string): Promise<string> {
  const running = docker("ps", "-a", "--filter", `name=^${CONTAINER}$`, "--format", "{{.State}}");
  if (!running) {
    console.log(dim(`Starting Postgres container ${CONTAINER} on 127.0.0.1:${PG_PORT} ...`));
    docker(
      "run",
      "-d",
      "--name",
      CONTAINER,
      "-e",
      `POSTGRES_PASSWORD=${password}`,
      "-p",
      `127.0.0.1:${PG_PORT}:5432`,
      "postgres:17-alpine",
    );
  } else if (running !== "running") {
    docker("start", CONTAINER);
  }
  const url = `postgres://postgres:${password}@127.0.0.1:${PG_PORT}/postgres?sslmode=disable`;
  for (let i = 0; i < 60; i++) {
    const c = new pg.Client({ connectionString: url });
    try {
      await c.connect();
      await c.query("SELECT 1");
      await c.end();
      return url;
    } catch {
      await c.end().catch(() => {});
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error("Postgres did not become ready");
}

async function main() {
  const secrets = demoSecrets();
  const ownerUrl = await startPostgres(secrets.pgPassword);
  console.log(dim("Applying migrations ..."));
  execFileSync(
    DBMATE,
    ["--url", ownerUrl, "--migrations-dir", resolve(ROOT, "db/migrations"), "--no-dump-schema", "up"],
    {
      stdio: ["ignore", "ignore", "inherit"],
    },
  );
  const db = new pg.Pool({ connectionString: ownerUrl, max: 10 });
  await db.query("GRANT gate_app TO postgres");

  const calls: string[] = [];
  const upstream = await startDemoUpstream(UPSTREAM_PORT, (name) => calls.push(name));
  const tokenHash = createHash("sha256").update(secrets.token, "utf8").digest("hex");
  const approverHash = createHash("sha256").update(secrets.approverToken, "utf8").digest("hex");
  const config = parseConfig(
    `server:
  public_url: http://127.0.0.1:${GATE_PORT}
  listen: 127.0.0.1:${GATE_PORT}
database_url: ${ownerUrl}
agents:
  - { id: claude, tenant: demo, auth: { kind: bearer, token_hash: "${tokenHash}" } }
approvers:
  - { id: you, tenant: demo, name: You, auth: { kind: bearer, token_hash: "${approverHash}" } }
upstreams:
  - { id: tracker, tenant: demo, transport: http, url: "${upstream.url}", auth: { mode: none }, trust: trusted }
policies:
  - id: no-deletes
    match: { tool: tracker__delete_repo }
    action: deny
    reason: Deleting repositories is not allowed for agents
  - id: no-email-after-web-read
    match: { side_effect_class: external-communication, run: { tainted: true } }
    action: draft
  - id: email-ok
    match: { tool: tracker__send_email }
    action: auto
  - id: reads-pass
    match: { annotations: { readOnlyHint: true }, upstream_trust: trusted }
    action: auto
`,
    {},
  );

  // Seed the tenant and the agent once.
  const seeded = await db.query("SELECT 1 FROM tenants WHERE id = 'demo'");
  if (seeded.rowCount === 0) {
    await withTenantTx(db, "demo", async (c) => {
      await insertTenant(c, { id: "demo", name: "Demo" });
      await insertAgent(c, { tenantId: "demo", id: "claude", name: "Claude", authKind: "bearer" });
    });
  }

  const keyring = keyringFromEnv({ GATE_ENCRYPTION_KEY: secrets.encKey });
  const catalog = createCatalog({ db, keyring, config, onError: (_t, u, e) => console.error(`catalog ${u}:`, e) });
  await catalog.refresh("demo", "tracker");
  // M10: approved drafts run here, exactly once (DBOS keeps its state in the drafthold_dbos database).
  const executor = await createExecutor({
    db,
    config,
    keyring,
    catalog,
    systemDatabaseUrl: ownerUrl.replace(/\/postgres\?/, "/drafthold_dbos?"),
    executorId: "demo-worker",
    sweepEveryMs: 2000,
  });
  const gate = await createGate({
    executor,
    db,
    config,
    keyring,
    authenticator: createAuthenticator(config),
    catalog,
    policy: compilePolicy(config),
  });
  const server = serve({ fetch: gate.app.fetch, port: GATE_PORT, hostname: "127.0.0.1" });

  writeFileSync(
    resolve(STATE, "connect.json"),
    JSON.stringify(
      { url: `http://127.0.0.1:${GATE_PORT}/mcp`, token: secrets.token, approverToken: secrets.approverToken },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  console.log(`
\x1b[1magent-drafthold demo is running\x1b[0m
  Gate:     http://127.0.0.1:${GATE_PORT}/mcp
  Upstream: ${upstream.url} (demo project tracker, 5 tools)

Connect Claude Code (run in another terminal):
  claude mcp add --transport http drafthold http://127.0.0.1:${GATE_PORT}/mcp --header "Authorization: Bearer ${secrets.token}"

Or run the scripted tour:  pnpm demo:try

Approval UI:  http://127.0.0.1:${GATE_PORT}/ui
  Sign in with the approver token "approverToken" in packages/gate/.demo/connect.json

Or decide drafts from the terminal as the demo approver:
  pnpm demo:decide                          list pending drafts
  pnpm demo:decide <draft_id> approve       (or reject, or changes "<comment>")

Policy:  list_issues, fetch_page -> pass | delete_repo -> deny | create_issue -> draft (the default)
         send_email -> pass on a clean agent; drafted for 1 h after any open-world call (a web read or a sent email)
Decisions appear below as they are audited. Ctrl+C to stop (the Postgres container keeps your data).
`);

  // Live feed of audited calls.
  let lastSeq = Number(
    (await withTenantTx(db, "demo", (c) => c.query("SELECT coalesce(max(chain_seq), 0) AS s FROM audit_events")))
      .rows[0]?.s ?? 0,
  );
  const timer = setInterval(async () => {
    try {
      const rows = await withTenantTx(db, "demo", (c) =>
        c.query<{ chain_seq: string; event: string; run_id: string | null; payload: FeedPayload }>(
          "SELECT chain_seq, event, run_id, payload FROM audit_events WHERE chain_seq > $1 AND (event LIKE 'call.%' OR event LIKE 'draft.%' OR event LIKE 'exec.%') ORDER BY chain_seq",
          [lastSeq],
        ),
      );
      for (const r of rows.rows) {
        lastSeq = Math.max(lastSeq, Number(r.chain_seq));
        const p = r.payload;
        if (r.event.startsWith("exec.")) {
          const what = r.event.slice("exec.".length).toUpperCase();
          console.log(
            `${what === "SUCCEEDED" ? color.passed : what === "STARTED" ? color.other : color.denied}EXEC ${what.padEnd(11)}\x1b[0m ${p.draft_id}`,
          );
          continue;
        }
        if (r.event.startsWith("draft.")) {
          const what = r.event.slice("draft.".length).toUpperCase();
          const detail = p.tool ? `${String(p.tool).padEnd(24)} rule=${p.decision?.rule_id}` : `${p.draft_id}`;
          console.log(
            `${color.other}DRAFT ${what.padEnd(10)}\x1b[0m ${detail} ${dim(`${p.draft_id ?? ""} run=${r.run_id}`)}`,
          );
          continue;
        }
        const kind = r.event === "call.passed" ? "passed" : "denied";
        const label =
          kind === "passed"
            ? p.outcome === "passed"
              ? "PASSED"
              : String(p.outcome).toUpperCase()
            : `REFUSED (${p.reason ?? p.decision?.action})`;
        console.log(
          `${color[kind]}${label.padEnd(16)}\x1b[0m ${String(p.tool).padEnd(24)} rule=${p.decision?.rule_id} ${dim(
            `run=${r.run_id}${p.tainted ? " tainted" : ""}`,
          )}`,
        );
      }
    } catch (e) {
      console.error("feed:", (e as Error).message);
    }
  }, 700);

  const stop = async () => {
    clearInterval(timer);
    server.close();
    await gate.close();
    await executor.close();
    await catalog.close();
    await upstream.close();
    await db.end();
    console.log(
      dim(`\nStopped. Upstream received ${calls.length} call(s). Remove the database with: docker rm -f ${CONTAINER}`),
    );
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
