import { type GateConfig, parseConfig } from "@drafthold/core";
import type pg from "pg";
import { insertTenant, withTenantTx } from "../../src/index.ts";

/** A config with the given upstream entries (YAML list items, already indented by two spaces). */
export function configWith(upstreams: string[], env: Record<string, string> = {}): GateConfig {
  const yaml = `server:\n  public_url: https://gate.example.com\ndatabase_url: postgres://h/db\n${upstreams.length ? `upstreams:\n${upstreams.join("")}` : ""}`;
  return parseConfig(yaml, env);
}

/** One http upstream entry for `configWith`. */
export function httpUpstream(
  o: { id?: string; tenant?: string; url?: string; trust?: string; token?: string; extra?: string } = {},
): string {
  const auth = o.token ? `{ mode: service_token, token: "${o.token}" }` : "{ mode: none }";
  return `  - id: ${o.id ?? "github"}
    tenant: ${o.tenant ?? "acme"}
    transport: http
    url: ${o.url ?? "https://example.test/mcp"}
    auth: ${auth}
    trust: ${o.trust ?? "untrusted"}
${o.extra ?? ""}`;
}

/** Creates a tenant row (no agents, no upstreams). */
export async function seedBareTenant(app: pg.Pool, tenantId: string): Promise<void> {
  await withTenantTx(app, tenantId, (c) => insertTenant(c, { id: tenantId, name: tenantId.toUpperCase() }));
}

/** The tenant's audit events of one kind, oldest first. */
export async function events(app: pg.Pool, tenantId: string, event: string): Promise<Array<Record<string, unknown>>> {
  return withTenantTx(app, tenantId, async (c) => {
    const r = await c.query<{ payload: Record<string, unknown> }>(
      "SELECT payload FROM audit_events WHERE tenant_id = $1 AND event = $2 ORDER BY chain_seq",
      [tenantId, event],
    );
    return r.rows.map((x) => x.payload);
  });
}

/** The tenant's stored tools for one upstream, by name. */
export async function toolRows(
  app: pg.Pool,
  tenantId: string,
  upstreamId = "github",
): Promise<Map<string, { fingerprint: string; status: string; listed: boolean; definition: unknown }>> {
  return withTenantTx(app, tenantId, async (c) => {
    const r = await c.query<{
      name: string;
      fingerprint: string;
      status: string;
      listed: boolean;
      definition: unknown;
    }>("SELECT name, fingerprint, status, listed, definition FROM tools WHERE tenant_id = $1 AND upstream_id = $2", [
      tenantId,
      upstreamId,
    ]);
    return new Map(r.rows.map((x) => [x.name, x]));
  });
}

/** Count of all audit events for the tenant. */
export async function auditCount(app: pg.Pool, tenantId: string): Promise<number> {
  return withTenantTx(app, tenantId, async (c) => {
    const r = await c.query<{ n: string }>("SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1", [tenantId]);
    return Number(r.rows[0]?.n);
  });
}
