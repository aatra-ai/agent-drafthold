import { type GateConfig, GateError, type Keyring } from "@drafthold/core";
import type { Pool } from "pg";
import { type Connections, createConnections } from "../connections/index.ts";
import { withTenantTx } from "../db/tx.ts";
import { createUpstreamPool, type UpstreamPool } from "./pool.ts";
import { syncUpstreamTools } from "./store.ts";
import type { SyncResult } from "./types.ts";

/** Keeps the catalog in step with the upstreams (M4 D12). */
export interface Catalog {
  /** The catalog's own pool, wired so an upstream's list-changed notice triggers a refresh. */
  readonly pool: UpstreamPool;
  /** The upstreams' OAuth sign-ins, which the pool takes its tokens from (M20). */
  readonly connections: Connections;
  /**
   * Lists the upstream's tools and syncs them. Refreshes of one upstream run one at a time; requests made
   * while one runs share a single follow-up sync on a fresh listing.
   * Throws `invalid_argument` for an upstream the tenant has not configured, `upstream_unavailable` or
   * `upstream_invalid` when the listing fails (the catalog is then unchanged).
   */
  refresh(tenantId: string, upstreamId: string): Promise<SyncResult>;
  /** Syncs every upstream once and then every `refresh_seconds`. Does nothing if started or closed. */
  start(): void;
  /** Stops the timers, closes the pool (so listings in flight fail at once), then waits for the syncs. */
  close(): Promise<void>;
}

/** Dependencies of `createCatalog`. */
export interface CatalogDeps {
  readonly db: Pool;
  /** The gate's keyring; the endpoint digest in each upstream row is keyed from it. */
  readonly keyring: Keyring;
  readonly config: GateConfig;
  /** Background refreshes (timers, list-changed notices) report failures here; they never throw. */
  readonly onError?: (tenantId: string, upstreamId: string, error: unknown) => void;
}

/** Creates the catalog service and its upstream pool. */
export function createCatalog(deps: CatalogDeps): Catalog {
  const upstreams = new Map(deps.config.upstreams.map((u) => [`${u.tenant}\0${u.id}`, u]));
  // Per upstream: the sync running now, and at most one queued behind it (code review CR-6).
  const queues = new Map<string, { running: Promise<SyncResult>; next?: Promise<SyncResult> }>();
  const timers: NodeJS.Timeout[] = [];
  let started = false;
  let closed = false;

  const connections = createConnections(deps);
  const pool = createUpstreamPool(deps.config, { connections, onListChanged: (t, u) => background(t, u) });

  function refresh(tenantId: string, upstreamId: string): Promise<SyncResult> {
    const k = `${tenantId}\0${upstreamId}`;
    const up = upstreams.get(k);
    if (!up) {
      return Promise.reject(
        new GateError("invalid_argument", "That upstream is not configured for this tenant", { expose: true }),
      );
    }
    const sync = async (): Promise<SyncResult> => {
      // A sync queued before close() does not start afterwards (code review round 9).
      if (closed) throw new GateError("upstream_unavailable", "The catalog is closed", { expose: true });
      // When the listing starts, by the database clock, so syncs from several processes are ordered.
      // As text, so microseconds survive (invariant review round 12).
      const now = await deps.db.query<{ t: string }>("SELECT clock_timestamp()::text AS t");
      const listedAt = now.rows[0]?.t;
      const tools = await pool.listTools(tenantId, upstreamId);
      return withTenantTx(deps.db, tenantId, (c) =>
        syncUpstreamTools(c, up, tools, deps.keyring, listedAt ? { listedAt } : {}),
      );
    };
    const settle = (p: Promise<SyncResult>) => {
      void p
        .finally(() => {
          const q = queues.get(k);
          if (q?.running !== p) return;
          if (q.next) queues.set(k, { running: q.next });
          else queues.delete(k);
        })
        .catch(() => {});
    };
    const q = queues.get(k);
    if (!q) {
      const running = sync();
      queues.set(k, { running });
      settle(running);
      return running;
    }
    // A request that arrives mid-sync needs a fresh listing, so one more sync runs after the current
    // one; every request made meanwhile shares it.
    if (q.next) return q.next;
    const next = q.running.catch(() => undefined).then(sync);
    q.next = next;
    settle(next);
    return next;
  }

  function background(tenantId: string, upstreamId: string): void {
    if (closed) return;
    refresh(tenantId, upstreamId).catch((e: unknown) => {
      // Waiting for an approver to sign in is a state, not a failure: the Connections page shows it (M20).
      if (e instanceof GateError && e.code === "connection_required") return;
      deps.onError?.(tenantId, upstreamId, e);
    });
  }

  return {
    pool,
    connections,
    refresh,
    start() {
      if (started || closed) return;
      started = true;
      for (const up of upstreams.values()) {
        background(up.tenant, up.id);
        const t = setInterval(() => background(up.tenant, up.id), up.refresh_seconds * 1000);
        t.unref();
        timers.push(t);
      }
    },
    async close() {
      closed = true;
      for (const t of timers) clearInterval(t);
      timers.length = 0;
      // The pool closes first, so listings in flight fail at once instead of running to their deadline
      // (code review round 9); then the syncs settle.
      await pool.close();
      await Promise.allSettled([...queues.values()].flatMap((q) => (q.next ? [q.running, q.next] : [q.running])));
    },
  };
}
