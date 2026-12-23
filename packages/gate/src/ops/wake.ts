// Wake-ups between the serve and worker roles (M15 D3). `serve` has no executor; after an approval or a human
// retry it sends a Postgres notification, and the worker's listener starts the work at once. A lost or forged
// notification is harmless: the executor only runs an approved draft or a reserved attempt, and its dispatch
// sweep finds anything a notification missed (invariant 3).
import { isDraftId, isTenantId } from "@drafthold/core";
import pg from "pg";
import type { Executor } from "../executor/index.ts";

/** The notification channel. */
export const WAKE_CHANNEL = "drafthold_exec";

/** Sends a wake-up for one draft (and, for a human retry, its reserved attempt). */
export async function sendWake(db: pg.Pool, tenantId: string, draftId: string, retry?: number): Promise<void> {
  const payload = JSON.stringify({ t: tenantId, d: draftId, ...(retry !== undefined ? { n: retry } : {}) });
  await db.query("SELECT pg_notify($1, $2)", [WAKE_CHANNEL, payload]);
}

/**
 * An `Executor` for the serve role: `enqueue` and `retry` only send wake-ups; sweeps belong to the worker.
 * Errors are swallowed by the gate's hooks (best effort), as with the in-process executor.
 */
export function wakingExecutor(db: pg.Pool): Executor {
  return {
    enqueue: (t, id) => sendWake(db, t, id),
    retry: (t, id, n) => sendWake(db, t, id, n),
    sweep: async () => {},
    close: async () => {},
  };
}

/** A wake-up as received; null when the payload is not one this gate sends. */
export function parseWake(payload: string | undefined): { t: string; d: string; n?: number } | null {
  if (!payload) return null;
  try {
    const v = JSON.parse(payload) as { t?: unknown; d?: unknown; n?: unknown };
    if (typeof v.t !== "string" || !isTenantId(v.t)) return null;
    if (typeof v.d !== "string" || !isDraftId(v.d)) return null;
    if (v.n !== undefined && !(Number.isSafeInteger(v.n) && (v.n as number) >= 1)) return null;
    return { t: v.t, d: v.d, ...(v.n !== undefined ? { n: v.n as number } : {}) };
  } catch {
    return null;
  }
}

/**
 * Listens for wake-ups on a dedicated connection and hands them to the executor, reconnecting with backoff
 * if the connection drops. Wake-ups for tenants the config does not name are ignored.
 */
export function listenForWake(
  url: string,
  executor: Executor,
  tenants: ReadonlySet<string>,
  log: (level: "info" | "warn", msg: string, fields?: Record<string, unknown>) => void,
): { close(): Promise<void> } {
  let client: pg.Client | null = null;
  let closed = false;
  let delay = 500;
  const connect = async (): Promise<void> => {
    if (closed) return;
    const c = new pg.Client({ connectionString: url });
    c.on("notification", (m) => {
      const w = parseWake(m.payload);
      if (!w || !tenants.has(w.t)) return;
      const run = w.n !== undefined ? executor.retry(w.t, w.d as never, w.n) : executor.enqueue(w.t, w.d as never);
      run.catch((e: unknown) => log("warn", "wake-up failed", { draft_id: w.d, error: (e as Error).message }));
    });
    c.on("error", () => {
      // The 'end' handler reconnects.
    });
    c.on("end", () => {
      client = null;
      if (closed) return;
      log("warn", "wake-up listener disconnected; reconnecting");
      setTimeout(() => void connect(), delay);
      delay = Math.min(delay * 2, 30_000);
    });
    try {
      await c.connect();
      await c.query(`LISTEN ${WAKE_CHANNEL}`);
      // close() may have run while this connection was being made (review M15): do not keep it.
      if (closed) {
        await c.end().catch(() => {});
        return;
      }
      client = c;
      delay = 500;
    } catch {
      await c.end().catch(() => {});
    }
  };
  void connect();
  return {
    async close() {
      closed = true;
      await client?.end().catch(() => {});
    },
  };
}
