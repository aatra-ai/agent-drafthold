import { GateError, isTenantId } from "@drafthold/core";
import type { Pool, PoolClient } from "pg";

// One tenant id rule for config and the database (M3 D11); re-exported for existing callers.
export { isTenantId };

/** Throws `invalid_argument` unless `tenantId` is a valid tenant id. */
export function assertTenantId(tenantId: unknown): asserts tenantId is string {
  if (!isTenantId(tenantId)) throw new GateError("invalid_argument", "A valid tenant id is required");
}

/**
 * Runs `fn` in a transaction as role `gate_app` with `gate.tenant_id` set, both transaction-local.
 * The only way repositories get a connection (M1 D10). `SET LOCAL ROLE` means row-level security and
 * gate_app's grants apply even if the login user owns the tables (single-DATABASE_URL deployments);
 * the login user must be a member of gate_app. Commits if `fn` resolves, rolls back if it throws; a
 * connection whose ROLLBACK fails is destroyed, never returned to the pool mid-transaction. If `fn` caught
 * a SQL error and resolved anyway, the COMMIT becomes a ROLLBACK and this throws `transaction_aborted`.
 */
export async function withTenantTx<T>(pool: Pool, tenantId: string, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  assertTenantId(tenantId);
  const c = await pool.connect();
  let broken: Error | undefined;
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL ROLE gate_app");
    await c.query("SELECT set_config('gate.tenant_id', $1, true)", [tenantId]);
    const result = await fn(c);
    // If fn swallowed a SQL error, Postgres answers COMMIT with ROLLBACK and no error: nothing was saved.
    const commit = await c.query("COMMIT");
    if (commit.command === "ROLLBACK") {
      throw new GateError("transaction_aborted", "The transaction failed inside its callback and was rolled back");
    }
    return result;
  } catch (e) {
    try {
      await c.query("ROLLBACK");
    } catch (rollbackError) {
      broken = rollbackError instanceof Error ? rollbackError : new Error("ROLLBACK failed");
    }
    throw e;
  } finally {
    c.release(broken);
  }
}
