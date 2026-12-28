// `drafthold` (M15): runs the gate roles and the operator commands. Exit codes: 0 ok, 1 a check failed or the
// command could not complete, 2 a usage error (D1). Tokens are printed only by `token`, once (invariant 2).
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { type GateConfig, GateError, isDraftId, isTenantId, keyringFromEnv, parseConfig } from "@drafthold/core";
import pg from "pg";
import { generateApproverToken } from "../api/auth.ts";
import { exportAudit, verifyChain, verifyExport } from "../audit/chain.ts";
import { generateAgentToken } from "../auth/tokens.ts";
import { toolFingerprint } from "../catalog/fingerprint.ts";
import { createUpstreamPool, type UpstreamPool } from "../catalog/pool.ts";
import { createConnections } from "../connections/index.ts";
import { getDraft } from "../db/repos.ts";
import { withTenantTx } from "../db/tx.ts";
import {
  configWarnings,
  diffSnapshots,
  parseSnapshot,
  restartDecision,
  type Snapshot,
  scopedTo,
  sortedSnapshot,
  tokenOutput,
} from "../ops/checks.ts";
import { startDemoUpstream } from "../ops/demo-upstream.ts";
import { migrate, migrationStatus } from "../ops/migrate.ts";
import { configTenants, executorId, type Log, type Role, startRole } from "../ops/roles.ts";
import { sendWake } from "../ops/wake.ts";
import { startTelemetry } from "../telemetry/sdk.ts";
import { VERSION } from "../version.ts";
import { type Command, HELP, parseCli } from "./args.ts";

/** Where the CLI writes and what it reads; the process by default. */
export interface CliIo {
  /** Machine output (snapshots, exports, tokens, log lines). */
  out(s: string): void;
  /** Messages for people. */
  err(s: string): void;
  readonly env: Record<string, string | undefined>;
  readonly cwd: string;
  /** Resolves when the process is asked to stop (SIGTERM or SIGINT); roles wait on it. */
  readonly stopped?: Promise<void>;
}

function processIo(): CliIo {
  let stopped: Promise<void> | undefined;
  return {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
    env: process.env,
    cwd: process.cwd(),
    // Signal handlers are installed only when a long-running command waits on this, so one-shot commands
    // keep Node's default: one Ctrl+C stops them (review M15).
    get stopped() {
      stopped ??= new Promise<void>((done) => {
        let asked = false;
        const stop = () => {
          // A second signal exits at once (D10).
          if (asked) process.exit(1);
          asked = true;
          done();
        };
        process.on("SIGTERM", stop);
        process.on("SIGINT", stop);
      });
      return stopped;
    },
  };
}

class Failed extends Error {}

function configPath(cmd: { config?: string }, io: CliIo): string {
  return resolve(io.cwd, cmd.config ?? io.env.DRAFTHOLD_CONFIG ?? "drafthold.yaml");
}

/** Reads and validates the config; errors name the file and the path, never a value (D2). */
function loadConfig(cmd: { config?: string }, io: CliIo): GateConfig {
  const file = configPath(cmd, io);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new Failed(`Config file ${file} was not found or cannot be read. Pass --config or set DRAFTHOLD_CONFIG.`);
  }
  try {
    return parseConfig(text, io.env);
  } catch (e) {
    if (e instanceof GateError) throw new Failed(`Config ${file} is not valid: ${e.message}`);
    throw e;
  }
}

function jsonLog(io: CliIo, role: string): Log {
  return (level, msg, fields = {}) =>
    io.out(`${JSON.stringify({ time: new Date().toISOString(), level, msg, role, ...fields })}\n`);
}

async function withPool<T>(url: string, fn: (db: pg.Pool) => Promise<T>): Promise<T> {
  const db = new pg.Pool({ connectionString: url, max: 2 });
  db.on("error", () => {});
  try {
    return await fn(db);
  } finally {
    await db.end().catch(() => {});
  }
}

async function liveSnapshot(config: GateConfig, io: CliIo, tenant: string, upstream?: string): Promise<Snapshot> {
  const ups = config.upstreams.filter((u) => u.tenant === tenant && (!upstream || u.id === upstream));
  if (ups.length === 0) {
    throw new Failed(
      upstream
        ? `Tenant ${tenant} has no upstream ${upstream} in the config.`
        : `Tenant ${tenant} has no upstreams in the config.`,
    );
  }
  // An OAuth upstream is listed with the gate's own sign-in, which is in the database (M20).
  if (ups.some((u) => u.auth.mode === "oauth")) {
    const keyring = keyringFromEnv(io.env);
    return withPool(config.database_url, (db) =>
      snapshotOf(
        createUpstreamPool(config, { connections: createConnections({ db, keyring, config }) }),
        ups,
        tenant,
        upstream,
      ),
    );
  }
  return snapshotOf(createUpstreamPool(config), ups, tenant, upstream);
}

async function snapshotOf(
  pool: UpstreamPool,
  ups: GateConfig["upstreams"],
  tenant: string,
  upstream?: string,
): Promise<Snapshot> {
  try {
    const upstreams: Record<string, Record<string, string>> = {};
    for (const u of ups) {
      const tools = await pool.listTools(tenant, u.id);
      upstreams[u.id] = Object.fromEntries(tools.map((t) => [t.name, toolFingerprint(t)]));
    }
    return sortedSnapshot({ version: 1, tenant, ...(upstream ? { scope: [upstream] } : {}), upstreams });
  } finally {
    await pool.close();
  }
}

async function runRole(role: Role, cmd: { config?: string }, io: CliIo): Promise<number> {
  const config = loadConfig(cmd, io);
  const keyring = keyringFromEnv(io.env);
  const log = jsonLog(io, role);
  for (const w of configWarnings(config)) log("warn", w);
  // M14 D7: export only when an OTLP endpoint is set; started first so the gate's tracer and meters use it.
  const telemetry = startTelemetry({
    role,
    instanceId: executorId(config),
    version: VERSION,
    env: io.env,
  });
  if (telemetry) log("info", "telemetry export on");
  try {
    const running = await startRole(role, { config, keyring, log });
    await (io.stopped ?? new Promise<void>(() => {}));
    log("info", "stopping");
    await running.close();
    log("info", "stopped");
    return 0;
  } finally {
    await telemetry?.shutdown();
  }
}

async function run(cmd: Command, io: CliIo): Promise<number> {
  switch (cmd.cmd) {
    case "help":
      io.out(HELP);
      return 0;
    case "version":
      io.out(`${VERSION}\n`);
      return 0;
    case "serve":
    case "worker":
    case "all":
      return runRole(cmd.cmd, cmd, io);
    case "start": {
      const config = loadConfig(cmd, io);
      return runRole(config.roles, cmd, io);
    }
    case "token": {
      io.out(tokenOutput(cmd.kind, cmd.kind === "agent" ? generateAgentToken() : generateApproverToken()));
      return 0;
    }
    case "config-check": {
      const config = loadConfig(cmd, io);
      io.err(
        `Config is valid: ${configTenants(config).length} tenant(s), ${config.agents.length} agent(s), ${config.approvers.length} approver(s), ${config.upstreams.length} upstream(s), ${config.policies.length} policy rule(s).\n`,
      );
      for (const w of configWarnings(config)) io.err(`Warning: ${w}\n`);
      return 0;
    }
    case "migrate": {
      // An explicit --config wins over an inherited $DATABASE_URL (review M15).
      const url =
        cmd.databaseUrl ??
        (cmd.config ? loadConfig(cmd, io).database_url : undefined) ??
        io.env.DATABASE_URL ??
        loadConfig(cmd, io).database_url;
      if (cmd.status) {
        const s = await migrationStatus(url);
        for (const f of s.applied) io.out(`[x] ${f}\n`);
        for (const f of s.pending) io.out(`[ ] ${f}\n`);
        io.out(`\nApplied: ${s.applied.length}\nPending: ${s.pending.length}\n`);
        return 0;
      }
      const r = await migrate(url);
      io.err(r.applied.length ? `Applied ${r.applied.length} migrations.\n` : "The database is up to date.\n");
      return 0;
    }
    case "tenant-add": {
      if (!isTenantId(cmd.id)) {
        throw new Failed("A tenant id is 1 to 63 lower-case letters, digits, _ or -, not starting with _ or -.");
      }
      const config = loadConfig(cmd, io);
      const added = await withPool(config.database_url, (db) =>
        withTenantTx(db, cmd.id, async (c) => {
          // Idempotent even when two run at once (review M15).
          const r = await c.query("INSERT INTO tenants (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [
            cmd.id,
            cmd.name ?? cmd.id,
          ]);
          return (r.rowCount ?? 0) > 0;
        }),
      );
      io.err(added ? `Tenant ${cmd.id} created.\n` : `Tenant ${cmd.id} already exists.\n`);
      return 0;
    }
    case "tenant-list": {
      const config = loadConfig(cmd, io);
      // Each tenant is read through its own tenant transaction (RLS); the config names which to look at.
      await withPool(config.database_url, async (db) => {
        for (const t of configTenants(config)) {
          const r = await withTenantTx(db, t, (c) =>
            c.query<{ name: string }>("SELECT name FROM tenants WHERE id = $1", [t]),
          );
          io.out(`${t}\t${r.rows[0]?.name ?? "(not created: run drafthold tenant add)"}\n`);
        }
      });
      return 0;
    }
    case "audit-export": {
      const config = loadConfig(cmd, io);
      const lines = await withPool(config.database_url, (db) =>
        withTenantTx(db, cmd.tenant, (c) => exportAudit(c, cmd.tenant)),
      );
      const text = `${lines.join("\n")}\n`;
      if (cmd.out) {
        writeFileSync(resolve(io.cwd, cmd.out), text);
        io.err(`Exported ${lines.length - 1} events with the chain proof to ${cmd.out}.\n`);
      } else io.out(text);
      return 0;
    }
    case "audit-verify": {
      let r: ReturnType<typeof verifyExport>;
      if (cmd.file) {
        let text: string;
        try {
          text = readFileSync(resolve(io.cwd, cmd.file), "utf8");
        } catch {
          throw new Failed(`Export file ${cmd.file} was not found or cannot be read.`);
        }
        // Keep blank lines in place so "line N" matches the file; only the final newline is dropped (review M15).
        const lines = text.split("\n");
        if (lines.at(-1) === "") lines.pop();
        r = verifyExport(lines);
      } else {
        const config = loadConfig(cmd, io);
        const tenant = cmd.tenant as string;
        r = await withPool(config.database_url, (db) => withTenantTx(db, tenant, (c) => verifyChain(c, tenant)));
      }
      if (r.ok) {
        io.err(`Chain verified: ${r.count} events, no gap or change. Head ${r.headHash}.\n`);
        return 0;
      }
      io.err(`Chain check FAILED at ${cmd.file ? "line" : "event"} ${r.brokenAt}: ${r.reason}\n`);
      return 1;
    }
    case "snapshot": {
      const config = loadConfig(cmd, io);
      const s = await liveSnapshot(config, io, cmd.tenant, cmd.upstream);
      const text = `${JSON.stringify(s, null, 2)}\n`;
      if (cmd.out) {
        writeFileSync(resolve(io.cwd, cmd.out), text);
        const n = Object.values(s.upstreams).reduce((a, t) => a + Object.keys(t).length, 0);
        io.err(`Wrote ${n} tools from ${Object.keys(s.upstreams).length} upstream(s) to ${cmd.out}.\n`);
      } else io.out(text);
      return 0;
    }
    case "diff": {
      const config = loadConfig(cmd, io);
      let text: string;
      try {
        text = readFileSync(resolve(io.cwd, cmd.snapshot), "utf8");
      } catch {
        throw new Failed(`Snapshot file ${cmd.snapshot} was not found or cannot be read.`);
      }
      const before = parseSnapshot(text);
      if ("error" in before) throw new Failed(before.error);
      if (before.tenant !== cmd.tenant)
        throw new Failed(`The snapshot is for tenant ${before.tenant}, not ${cmd.tenant}.`);
      // A one-upstream snapshot is compared with that upstream only; a full one with every upstream the tenant
      // has now, so an upstream added to the config shows as added (review M15).
      const live = scopedTo(await liveSnapshot(config, io, cmd.tenant), before.scope);
      const d = diffSnapshots(before, live);
      for (const [kind, rows] of [
        ["added", d.added],
        ["removed", d.removed],
        ["changed", d.changed],
      ] as const) {
        for (const r of rows) io.out(`${kind}\t${r.upstream}\t${r.tool}\n`);
      }
      const n = d.added.length + d.removed.length + d.changed.length;
      if (n === 0) {
        io.err("No differences: the live tools match the snapshot.\n");
        return 0;
      }
      io.err(`${n} difference(s) from the snapshot. Review them, then update the snapshot.\n`);
      return 1;
    }
    case "restart": {
      if (!isDraftId(cmd.draftId)) throw new Failed(`${cmd.draftId} is not a draft id.`);
      if (!isTenantId(cmd.tenant)) throw new Failed(`${cmd.tenant} is not a tenant id.`);
      const config = loadConfig(cmd, io);
      return withPool(config.database_url, async (db) => {
        const found = await withTenantTx(db, cmd.tenant, async (c) => {
          const d = await getDraft(c, cmd.tenant, cmd.draftId as never);
          if (!d) return null;
          const a = await c.query(
            "SELECT 1 FROM attempts WHERE tenant_id = $1 AND draft_id = $2 AND dispatch_started_at IS NOT NULL LIMIT 1",
            [cmd.tenant, cmd.draftId],
          );
          return { status: d.status, dispatched: (a.rowCount ?? 0) > 0 };
        });
        if (!found) throw new Failed(`Tenant ${cmd.tenant} has no draft ${cmd.draftId}.`);
        const decision = restartDecision(found.status, found.dispatched);
        if (decision.action === "refuse") {
          io.err(`Not restarted: ${decision.reason}\n`);
          return 1;
        }
        await sendWake(db, cmd.tenant, cmd.draftId);
        // Report what happened, not what was asked (review M15): wait briefly for the draft to leave "approved".
        const end = Date.now() + 15_000;
        let now: string = found.status;
        while (Date.now() < end) {
          now = await withTenantTx(
            db,
            cmd.tenant,
            async (c) => (await getDraft(c, cmd.tenant, cmd.draftId as never))?.status ?? "",
          );
          if (now !== "approved") break;
          await new Promise((r) => setTimeout(r, 250));
        }
        if (now !== "approved") {
          io.err(`Started draft ${cmd.draftId}; it is now ${now}.\n`);
          return 0;
        }
        io.err(
          `Draft ${cmd.draftId} did not start within 15 s. Either no worker is running (start one: drafthold worker), or this approval's workflow already ended without sending it. Nothing was sent. If it stays approved, it lapses at its deadline and can be approved again.\n`,
        );
        return 1;
      });
    }
    case "demo-upstream": {
      const log = jsonLog(io, "demo-upstream");
      const up = await startDemoUpstream(cmd.port, (name) => log("info", "call", { tool: name }), cmd.host);
      log("info", "ready", { url: up.url });
      await (io.stopped ?? new Promise<void>(() => {}));
      await up.close();
      return 0;
    }
  }
}

/** Runs `drafthold` with these arguments; resolves to the exit code. */
export async function runCli(argv: readonly string[], io: CliIo = processIo()): Promise<number> {
  const cmd = parseCli(argv);
  if ("usage" in cmd) {
    io.err(`${cmd.usage}\n\n${HELP}`);
    return 2;
  }
  try {
    return await run(cmd, io);
  } catch (e) {
    if (e instanceof Failed) io.err(`${e.message}\n`);
    else if (e instanceof GateError) io.err(`${e.message}\n`);
    else io.err(`drafthold ${cmd.cmd} failed: ${(e as Error).message}\n`);
    return 1;
  }
}
