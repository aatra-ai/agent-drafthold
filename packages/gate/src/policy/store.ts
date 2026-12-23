import { canonicalJson, type GateConfig, GateError, type Json, sha256Hex } from "@drafthold/core";
import { assertPolicyShape, policyFor, policyVersion } from "@drafthold/policy";
import type { PoolClient } from "pg";
import { appendAudit, assertTxTenant, lockAuditChain } from "../audit/chain.ts";
import type { Principal } from "../auth/principal.ts";
import { assertTenantId } from "../db/tx.ts";

/** The canonical policy body that a version names (M5 D10). */
function policyBody(config: GateConfig, tenantId: string): string {
  // Only the rules that can apply to this tenant: another tenant's rules, users and reasons stay out of this
  // tenant's version and audit chain (code review 17).
  return canonicalJson(policyFor(config, tenantId) as unknown as Json);
}

/**
 * Makes the config's policy the tenant's active version (M5 D10). The version row is stored if new, and
 * `policy.changed` is audited with the previously active body (or null) and this one whenever the active
 * version changes, including a rollback to an older version. The active version is the one named by the
 * tenant's latest `policy.changed` event. Run in `withTenantTx` for `tenantId`.
 */
export async function registerPolicyVersion(
  c: PoolClient,
  tenantId: string,
  config: GateConfig,
  actorId: string,
): Promise<{ version: string; created: boolean }> {
  assertTenantId(tenantId);
  assertPolicyShape(config);
  const version = policyVersion(config, tenantId);
  const body = policyBody(config, tenantId);
  await lockAuditChain(c, tenantId);
  const active = await c.query<{ version: string | null }>(
    `SELECT payload->>'version' AS version FROM audit_events
     WHERE tenant_id = $1 AND event = 'policy.changed' ORDER BY chain_seq DESC LIMIT 1`,
    [tenantId],
  );
  // A latest policy.changed with no version would read as a first policy; fail closed (code review 8).
  if (active.rows[0] && active.rows[0].version === null) {
    throw new GateError("conflict", "The latest policy.changed event has no version; the active policy is unknown");
  }
  const activeVersion = active.rows[0]?.version ?? null;
  const inserted = await c.query(
    `INSERT INTO policy_versions (tenant_id, id, sha, body, created_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (tenant_id, id) DO NOTHING`,
    [tenantId, version, sha256Hex(body), body, actorId],
  );
  // The same id with another body would bind decisions to rules that did not make them (code review 9).
  if (inserted.rowCount === 0) {
    const stored = await c.query<{ sha: string }>("SELECT sha FROM policy_versions WHERE tenant_id = $1 AND id = $2", [
      tenantId,
      version,
    ]);
    if (stored.rows[0]?.sha !== sha256Hex(body)) {
      throw new GateError("conflict", `Policy version ${version} is stored with a different body`);
    }
  }
  if (activeVersion !== version) {
    let before: Json = null;
    if (activeVersion !== null) {
      const prev = await c.query<{ body: string; sha: string }>(
        "SELECT body, sha FROM policy_versions WHERE tenant_id = $1 AND id = $2",
        [tenantId, activeVersion],
      );
      // A missing previous body would read as a first policy; fail closed instead (code review 4).
      if (!prev.rows[0]) {
        throw new GateError(
          "conflict",
          `The active policy version ${activeVersion} has no stored body; restore it first`,
        );
      }
      // The previous body goes into the append-only chain, so it must be the one that ran (code review 16).
      if (sha256Hex(prev.rows[0].body) !== prev.rows[0].sha) {
        throw new GateError("conflict", `The active policy version ${activeVersion} does not match its stored hash`);
      }
      before = JSON.parse(prev.rows[0].body) as Json;
    }
    await appendAudit(
      c,
      {
        tenantId,
        event: "policy.changed",
        actorType: "system",
        actorId,
        payload: { version, before, after: JSON.parse(body) as Json },
      },
      // Policy text is operator config, not a secret: audited whole, so a rule such as
      // `args: ['token_count > 100', ...]` is not redacted as a header list (code review 4).
      { mode: "full" },
    );
  }
  return { version, created: inserted.rowCount === 1 };
}

/** The principal_taint key for a principal's user ('' when there is none). */
function userKey(principal: Principal): string {
  // "" is no user; a user id, even an empty one, is prefixed so the two never share a bucket (code review 18).
  // Hashed, so a long `sub` fits the primary-key index (code review 30).
  return principal.userId === null ? "" : `u:${sha256Hex(principal.userId)}`;
}

/**
 * Marks the principal's run tainted now (the wall clock, not the transaction start; code review 14) (M5 D9): the run row, and the principal's own taint, keyed by the
 * user who did the tainting read (so reusing another user's run id cannot dodge it; invariant review 1).
 * Run in `withTenantTx` for the principal's tenant. Takes the tenant audit lock first (code review 16). M6 must
 * mark taint in the same transaction that audits the call, which takes that lock anyway, so this adds no
 * serialisation (code reviews 18 and 19). The principal's taint is written first and needs no agent
 * row; the run row references `agents`, so for an agent with no row yet (agents are provisioned in M15) it is
 * skipped; the run's own taint is also kept in `run_taint`, which needs no agent row, so it never expires
 * (code review 9, invariant review 10).
 */
export async function markRunTainted(c: PoolClient, principal: Principal, runId: string): Promise<void> {
  assertTenantId(principal.tenantId);
  // The tenant audit lock first, like any write that may share a transaction with an audit event, so lock
  // order is always the same (code review 16). lockAuditChain also asserts the transaction's tenant, so a
  // transaction set to another tenant is refused before any write (invariant review 2; code review 33).
  await lockAuditChain(c, principal.tenantId);
  await c.query(
    `INSERT INTO principal_taint (tenant_id, agent_id, user_key, tainted_at) VALUES ($1, $2, $3, clock_timestamp())
     ON CONFLICT (tenant_id, agent_id, user_key) DO UPDATE SET tainted_at = GREATEST(principal_taint.tainted_at, clock_timestamp())`,
    [principal.tenantId, principal.agentId, userKey(principal)],
  );
  // The run's own taint, which never expires and needs no agents row (invariant review 10).
  await c.query(
    `INSERT INTO run_taint (tenant_id, agent_id, run_id, tainted_at) VALUES ($1, $2, $3, clock_timestamp())
     ON CONFLICT (tenant_id, agent_id, run_id) DO UPDATE SET tainted_at = GREATEST(run_taint.tainted_at, clock_timestamp())`,
    [principal.tenantId, principal.agentId, runId],
  );
  // run_state is kept in step where the agent row exists (M1 readers); without one it is skipped.
  await c.query("SAVEPOINT run_taint");
  try {
    await c.query(
      `INSERT INTO run_state (tenant_id, agent_id, run_id, tainted, tainted_at)
       VALUES ($1, $2, $3, true, clock_timestamp())
       ON CONFLICT (tenant_id, agent_id, run_id)
       DO UPDATE SET tainted = true, tainted_at = GREATEST(run_state.tainted_at, clock_timestamp()), last_seen = now()`,
      [principal.tenantId, principal.agentId, runId],
    );
  } catch (e) {
    // Only a missing agent row (foreign key) is tolerated; anything else still fails the transaction.
    if ((e as { code?: string }).code !== "23503") throw e;
    await c.query("ROLLBACK TO SAVEPOINT run_taint");
  }
  await c.query("RELEASE SAVEPOINT run_taint");
}

/**
 * Whether the run is tainted: the run itself (at any time), or within `windowSeconds` a tainting read by this
 * agent for this user, or by the agent for itself; a call with no user counts every principal of the agent
 * (M5 D8, code review 30). A new `run_id` does not clear it.
 */
export async function runTaint(
  c: PoolClient,
  principal: Principal,
  runId: string,
  windowSeconds: number,
): Promise<{ tainted: boolean }> {
  assertTenantId(principal.tenantId);
  // A missing or non-positive window would read every principal as untainted (code review 24).
  if (!Number.isSafeInteger(windowSeconds) || windowSeconds < 1) {
    throw new GateError("invalid_argument", "runTaint needs a taint window of at least one second");
  }
  // Defence in depth: a transaction set to another tenant would hide this principal's rows under RLS and
  // read as "not tainted" (invariant review 2).
  await assertTxTenant(c, principal.tenantId);
  const r = await c.query<{ tainted: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM run_state WHERE tenant_id = $1 AND agent_id = $2 AND run_id = $3 AND tainted
     ) OR EXISTS (
       SELECT 1 FROM run_taint WHERE tenant_id = $1 AND agent_id = $2 AND run_id = $3
     ) OR EXISTS (
       SELECT 1 FROM principal_taint
       WHERE tenant_id = $1 AND agent_id = $2 AND tainted_at > now() - make_interval(secs => $5)
         -- The agent acting for itself counts any of its principals' taint; a user counts its own and the
         -- agent's own, so switching credentials does not clear taint, and another user stays separate (code
         -- review 30; invariant review 1).
         AND (user_key = $4 OR user_key = '' OR $4 = '')
     ) AS tainted`,
    [principal.tenantId, principal.agentId, runId, userKey(principal), windowSeconds],
  );
  return { tainted: r.rows[0]?.tainted === true };
}
