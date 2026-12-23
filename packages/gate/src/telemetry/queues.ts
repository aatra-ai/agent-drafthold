// The queue gauges' reading (M14 D6): per tenant, drafts waiting for a decision, drafts whose outcome is
// unknown, and how long the oldest unknown one has waited. Read through each tenant's own transaction.
import type { Pool } from "pg";
import { withTenantTx } from "../db/tx.ts";

/** One tenant's queues. */
export interface QueueReading {
  readonly tenant: string;
  readonly pending: number;
  readonly unknown: number;
  readonly oldestUnknownSeconds: number;
}

/** Reads the queues of these tenants; a tenant whose read fails is left out of this collection. */
export async function readQueues(db: Pool, tenants: readonly string[]): Promise<QueueReading[]> {
  const out: QueueReading[] = [];
  for (const t of tenants) {
    try {
      const r = await withTenantTx(db, t, (c) =>
        c.query<{ pending: string; unknown: string; age: string | null }>(
          `SELECT count(*) FILTER (WHERE status IN ('pending', 'approval_lapsed', 'blocked_tool_changed')) AS pending,
                  count(*) FILTER (WHERE status = 'unknown') AS unknown,
                  extract(epoch FROM now() - min(updated_at) FILTER (WHERE status = 'unknown')) AS age
             FROM drafts WHERE tenant_id = $1`,
          [t],
        ),
      );
      const row = r.rows[0];
      out.push({
        tenant: t,
        pending: Number(row?.pending ?? 0),
        unknown: Number(row?.unknown ?? 0),
        oldestUnknownSeconds: row?.age === null || row?.age === undefined ? 0 : Math.round(Number(row.age)),
      });
    } catch {
      // The next collection tries again.
    }
  }
  return out;
}
