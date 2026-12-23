// The process roles (M15 D3): `serve` (MCP, UI and API), `worker` (executor, sweeps, reconciler, notification
// delivery) and `all` (both). Startup checks, health endpoints (D9) and graceful shutdown (D10) live here.
import type { AddressInfo } from "node:net";
import { hostname } from "node:os";
import { type GateConfig, GateError, type Keyring } from "@drafthold/core";
import { compilePolicy } from "@drafthold/policy";
import { serve as listen } from "@hono/node-server";
import pg from "pg";
import { createAuthenticator } from "../auth/index.ts";
import { createCatalog } from "../catalog/index.ts";
import { withTenantTx } from "../db/tx.ts";
import { createExecutor, type Executor } from "../executor/index.ts";
import { createGate } from "../server/index.ts";
import { MIGRATIONS_DIR, migrationStatus } from "./migrate.ts";
import { listenForWake, wakingExecutor } from "./wake.ts";

/** A process role. */
export type Role = "serve" | "worker" | "all";

/** A structured log line writer (M15 D11). Never pass tokens, args or results. */
export type Log = (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;

/** What a role needs to start. */
export interface RoleOptions {
  readonly config: GateConfig;
  readonly keyring: Keyring;
  readonly log: Log;
  /** Where migrations live (tests). */
  readonly migrationsDir?: string;
}

/** A running role. */
export interface Running {
  /** The HTTP origin when the role serves, else null. */
  readonly url: string | null;
  /**
   * Stops accepting work, waits up to `graceMs` (8 s by default, inside Docker's 10 s stop timeout) for
   * requests in flight, then releases everything.
   */
  close(graceMs?: number): Promise<void>;
}

/** DBOS's database: `worker.system_database_url`, else `database_url` with the database renamed `<name>_dbos`. */
export function systemDatabaseUrl(config: GateConfig): string {
  if (config.worker.system_database_url) return config.worker.system_database_url;
  const u = new URL(config.database_url);
  const name = decodeURIComponent(u.pathname.replace(/^\//, "")) || "postgres";
  u.pathname = `/${encodeURIComponent(`${name}_dbos`)}`;
  return u.toString();
}

/** The worker's stable executor id (M10 S2): configured, else the host name made safe. */
export function executorId(config: GateConfig): string {
  if (config.worker.executor_id) return config.worker.executor_id;
  const h = hostname()
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .slice(0, 64);
  return h || "worker";
}

/** `server.listen` as host and port; both are required (review M15: ":8080" is refused, not guessed). */
export function hostPort(listenAt: string): { host: string; port: number } {
  const i = listenAt.lastIndexOf(":");
  const host = i > 0 ? listenAt.slice(0, i).replace(/^\[|\]$/g, "") : "";
  const port = Number(i > 0 ? listenAt.slice(i + 1) : Number.NaN);
  if (!host || !Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new GateError("config_invalid", "server.listen must be host:port, for example 0.0.0.0:8080");
  }
  return { host, port };
}

/** The tenants the config names (agents, approvers and upstreams). */
export function configTenants(config: GateConfig): string[] {
  return [
    ...new Set([
      ...config.agents.map((a) => a.tenant),
      ...config.approvers.map((a) => a.tenant),
      ...config.upstreams.map((u) => u.tenant),
    ]),
  ].sort();
}

/** Starts a role. Refuses while migrations are pending (D4). */
export async function startRole(role: Role, o: RoleOptions): Promise<Running> {
  const { config, keyring, log } = o;
  let pending: string[] = [];
  try {
    pending = (await migrationStatus(config.database_url, o.migrationsDir ?? MIGRATIONS_DIR)).pending;
  } catch (e) {
    // A login that cannot read schema_migrations (a split owner and app login) cannot check; say so and go on.
    const code = (e as { code?: string }).code;
    if (code === "42501") log("warn", "cannot read schema_migrations; skipping the migration check");
    else throw new GateError("config_invalid", `The database cannot be reached: ${(e as Error).message}`);
  }
  if (pending.length > 0) {
    throw new GateError(
      "config_invalid",
      `${pending.length} database migration(s) are pending. Run: drafthold migrate (as the database owner)`,
    );
  }

  const db = new pg.Pool({ connectionString: config.database_url, max: 20 });
  db.on("error", (e) => log("warn", "database connection error", { error: e.message }));
  const catalog = createCatalog({
    db,
    keyring,
    config,
    onError: (_t, u, e) => log("warn", "catalog refresh failed", { upstream: u, error: (e as Error).message }),
  });
  const tenants = configTenants(config);
  const cleanup: Array<() => Promise<void>> = [];
  const release = async () => {
    for (const f of cleanup.reverse()) await f().catch(() => {});
    await catalog.close().catch(() => {});
    await db.end().catch(() => {});
  };

  try {
    let executor: Executor | undefined;
    if (role !== "serve") {
      executor = await createExecutor({
        db,
        config,
        keyring,
        catalog,
        systemDatabaseUrl: systemDatabaseUrl(config),
        executorId: executorId(config),
        sweepEveryMs: config.worker.sweep_seconds * 1000,
      });
      const ex = executor;
      cleanup.push(() => ex.close());
      const listener = listenForWake(config.database_url, ex, new Set(tenants), log);
      cleanup.push(() => listener.close());
      // A human retry reserves attempt n and wakes the worker; if no worker was listening, the wake-up is lost
      // and the executor's sweep (approved drafts only) would not find it. Start such retries here, at startup
      // and every sweep (review M15). The retry workflow id is per attempt, so this never starts one twice.
      const recoverRetries = async () => {
        for (const t of tenants) {
          const r = await withTenantTx(db, t, (c) =>
            c.query<{ draft_id: string; n: number }>(
              `SELECT a.draft_id, a.n FROM attempts a JOIN drafts d ON d.tenant_id = a.tenant_id AND d.id = a.draft_id
                WHERE a.tenant_id = $1 AND d.status = 'executing' AND a.status = 'in_flight'
                  AND a.dispatch_started_at IS NULL AND a.n > 1 LIMIT 100`,
              [t],
            ),
          ).catch(() => ({ rows: [] }));
          for (const x of r.rows) await ex.retry(t, x.draft_id as never, x.n).catch(() => {});
        }
      };
      await recoverRetries();
      const retryTimer = setInterval(() => void recoverRetries(), config.worker.sweep_seconds * 1000);
      cleanup.push(async () => clearInterval(retryTimer));
    }
    if (role === "worker") {
      log("info", "ready", { role, executor_id: executorId(config) });
      return {
        url: null,
        close: async () => {
          await release();
        },
      };
    }

    // serve and all: list every upstream once, then keep refreshing.
    await Promise.allSettled(
      config.upstreams.map((u) =>
        catalog.refresh(u.tenant, u.id).catch((e: unknown) => {
          if (e instanceof GateError && e.code === "connection_required") {
            log("info", "upstream needs a sign-in: connect it on the Connections page", { upstream: u.id });
            return;
          }
          log("warn", "upstream listing failed at startup", { upstream: u.id, error: (e as Error).message });
        }),
      ),
    );
    catalog.start();
    const gate = await createGate({
      db,
      config,
      keyring,
      authenticator: createAuthenticator(config),
      catalog,
      policy: compilePolicy(config),
      executor: executor ?? wakingExecutor(db),
    });
    cleanup.push(() => gate.close());
    gate.app.get("/healthz", (c) => c.json({ status: "ok" }));
    gate.app.get("/readyz", async (c) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          db.query("SELECT 1"),
          new Promise((_, fail) => {
            timer = setTimeout(() => fail(new Error("timeout")), 2000);
          }),
        ]);
        return c.json({ status: "ready" });
      } catch {
        return c.json({ status: "unavailable" }, 503);
      } finally {
        clearTimeout(timer);
      }
    });

    const { host, port } = hostPort(config.server.listen);
    const server = listen({ fetch: gate.app.fetch, port, hostname: host });
    await new Promise<void>((ok, fail) => {
      server.once("error", fail);
      server.once("listening", () => ok());
    });
    const addr = server.address() as AddressInfo;
    const url = `http://${addr.family === "IPv6" ? `[${addr.address}]` : addr.address}:${addr.port}`;
    log("info", "ready", { role, url, ...(executor ? { executor_id: executorId(config) } : {}) });
    return {
      url,
      close: async (graceMs = 8_000) => {
        // Stop accepting, let requests in flight finish (up to graceMs), then release everything (D10).
        const http = server as unknown as {
          close(cb: () => void): void;
          closeIdleConnections?: () => void;
          closeAllConnections?: () => void;
        };
        await new Promise<void>((done) => {
          const timer = setTimeout(() => {
            http.closeAllConnections?.();
            done();
          }, graceMs);
          http.close(() => {
            clearTimeout(timer);
            done();
          });
          http.closeIdleConnections?.();
        });
        await release();
      },
    };
  } catch (e) {
    await release();
    throw e;
  }
}
