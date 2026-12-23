import { createHmac, hkdfSync } from "node:crypto";
import { canonicalJson, type GateConfig, GateError, type Json, type Keyring, sha256Hex } from "@drafthold/core";
import { isSpecType } from "@modelcontextprotocol/client";
import type { PoolClient } from "pg";
import { appendAudit, lockAuditChain } from "../audit/chain.ts";
import { assertTenantId } from "../db/tx.ts";
import { deriveSideEffectClass } from "./classify.ts";
import { toolDefinition } from "./fingerprint.ts";
import {
  INVALID_TOOL_META_KEY,
  MAX_TOOL_DEFINITION_BYTES,
  MAX_TOOL_NESTING,
  MAX_TOOLS_PER_UPSTREAM,
} from "./limits.ts";
import { gatedToolName } from "./names.ts";
import type { CatalogTool, RejectReason, SyncResult, Tool } from "./types.ts";

/** One configured upstream. */
export type UpstreamConfig = GateConfig["upstreams"][number];

const ACTOR = { actorType: "system", actorId: "catalog" } as const;

/** Tool events are audited without secret-word redaction: definitions are public metadata (round 5). */
const TOOL_BODIES = { mode: "full" } as const;

interface StoredTool {
  name: string;
  fingerprint: string;
  status: "active" | "quarantined";
  listed: boolean;
  definition: Tool;
}

interface ValidTool {
  name: string;
  definition: Tool;
  fingerprint: string;
}

// Postgres jsonb cannot hold NUL or a lone surrogate; such a definition is refused, not half-stored.
const LONE_SURROGATE = /\p{Cs}/u;

function storableString(s: string): boolean {
  return !s.includes("\u0000") && !LONE_SURROGATE.test(s);
}

function storable(v: unknown): boolean {
  if (typeof v === "string") return storableString(v);
  if (Array.isArray(v)) return v.every(storable);
  if (v !== null && typeof v === "object") {
    return Object.entries(v).every(([k, x]) => storableString(k) && storable(x));
  }
  return true;
}

/** Code-unit order, so results and audit events come out the same on every platform and locale. */
function byString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** True when `v` nests deeper than `max`, found without recursion. */
function tooDeep(v: unknown, max: number): boolean {
  const stack: Array<[unknown, number]> = [[v, 0]];
  while (stack.length > 0) {
    const [x, d] = stack.pop() as [unknown, number];
    if (x === null || typeof x !== "object") continue;
    if (d >= max) return true;
    for (const child of Object.values(x)) stack.push([child, d + 1]);
  }
  return false;
}

function nameOf(t: unknown): string | undefined {
  if (t === null || typeof t !== "object" || Array.isArray(t)) return undefined;
  const n = (t as { name?: unknown }).name;
  return typeof n === "string" ? n : undefined;
}

/**
 * Checks one listed entry on its own (M4 D2, D8; review rounds 1 to 3). Anything that throws while being
 * checked (a value JSON cannot carry, nesting deep enough to overflow a recursive check) makes this entry
 * invalid, never the whole listing.
 */
function check(t: unknown): { ok: true; tool: ValidTool } | { ok: false; reason: RejectReason } {
  try {
    const tool = t as Tool;
    // `_meta` is not part of the definition (D1), so its depth never rejects a tool.
    if (tooDeep(toolDefinition(tool), MAX_TOOL_NESTING)) return { ok: false, reason: "invalid_definition" };
    if (tool._meta?.[INVALID_TOOL_META_KEY] === true || !isSpecType.Tool(t))
      return { ok: false, reason: "invalid_definition" };
    const definition = toolDefinition(tool);
    if (!storable(definition)) return { ok: false, reason: "invalid_definition" };
    const canonical = canonicalJson(definition as unknown as Json);
    if (Buffer.byteLength(canonical) > MAX_TOOL_DEFINITION_BYTES) return { ok: false, reason: "too_large" };
    return { ok: true, tool: { name: tool.name, definition, fingerprint: sha256Hex(canonical) } };
  } catch {
    return { ok: false, reason: "invalid_definition" };
  }
}

/** Splits a listing into tools that may be stored and rejected ones, each sorted by name. */
function screen(
  upstreamId: string,
  tools: readonly unknown[],
): { valid: ValidTool[]; rejected: SyncResult["rejected"] } {
  const rejected = new Map<string, RejectReason>();
  const nameless: Array<{ name: string; reason: RejectReason }> = [];
  const byName = new Map<string, unknown[]>();
  for (const [i, t] of tools.entries()) {
    const name = nameOf(t);
    if (name === undefined) {
      // Each nameless entry is reported on its own, by position, in a list of its own so no tool name can
      // overwrite it (code review rounds 7 and 8).
      nameless.push({ name: `(entry ${i})`, reason: "invalid_definition" });
      continue;
    }
    const list = byName.get(name);
    if (list) list.push(t);
    else byName.set(name, [t]);
  }
  const valid: ValidTool[] = [];
  for (const [name, copies] of byName) {
    if (gatedToolName(upstreamId, name) === null) {
      rejected.set(name, "invalid_name");
      continue;
    }
    const checked = copies.map(check);
    const first = checked[0];
    if (!first?.ok) {
      rejected.set(name, first ? first.reason : "invalid_definition");
      continue;
    }
    // Identical copies (paging that repeats an entry) count once. Copies that differ could shadow the
    // reviewed tool, so then no copy is used (D2; code review round 5).
    if (checked.some((c) => !c.ok || c.tool.fingerprint !== first.tool.fingerprint)) {
      rejected.set(name, "duplicate_name");
      continue;
    }
    valid.push(first.tool);
  }
  valid.sort((a, b) => byString(a.name, b.name));
  const out = [...rejected].map(([name, reason]) => ({ name, reason }));
  out.sort((a, b) => byString(a.name, b.name));
  return { valid, rejected: [...nameless, ...out] };
}

/**
 * HMAC key for endpoint digests, derived from an encryption key (HKDF-SHA256). A keyed digest cannot be
 * brute-forced offline from the database or the audit log, even when the endpoint holds a weak secret
 * (invariant review round 7).
 */
function endpointKey(key: Uint8Array): Uint8Array {
  return new Uint8Array(hkdfSync("sha256", key, new Uint8Array(0), "agent-drafthold/endpoint-digest", 32));
}

/** Keyed digest of the full endpoint (URL, or command, args and env); code review round 6. */
function endpointDigest(u: UpstreamConfig, key: Uint8Array): string {
  const full = u.transport === "stdio" ? { command: u.command, args: u.args, env: u.env } : { url: u.url };
  return createHmac("sha256", endpointKey(key))
    .update(canonicalJson(full as unknown as Json))
    .digest("hex");
}

type UpstreamRow = {
  transport: string;
  endpoint: string;
  auth_mode: string;
  trust: string;
  config: { endpoint_hmac: string; kid: string };
};

/**
 * The program a stdio upstream runs: the command plus its first argument that is not a flag, so `npx
 * @vendor/fs-mcp` and `npx @other/fs-mcp` differ (invariant review round 13). Flags, which may carry
 * secrets (`--key=...`), are never included.
 */
function stdioProgram(u: Extract<UpstreamConfig, { transport: "stdio" }>): string {
  const first = u.args.find((a) => !a.startsWith("-"));
  return first === undefined ? u.command : `${u.command} ${first}`;
}

/** The server an upstream config points at, as stored: transport plus origin (http) or program (stdio). */
function upstreamServer(u: UpstreamConfig): { transport: string; endpoint: string } {
  return { transport: u.transport, endpoint: u.transport === "stdio" ? stdioProgram(u) : new URL(u.url).origin };
}

/** The `upstreams` row for a config entry. The service token is never part of it (M4 D13). */
function upstreamRow(u: UpstreamConfig, ring: Keyring): UpstreamRow {
  // Only parts that cannot hold secrets: for http the origin (hosted servers put keys in the path or the
  // query; invariant review F4, review round 2), for stdio the program: command plus first non-flag argument
  // (round 13; flags may carry secrets and are never stored).
  const endpoint = upstreamServer(u).endpoint;
  return {
    transport: u.transport,
    endpoint,
    auth_mode: u.auth.mode,
    trust: u.trust,
    config: { endpoint_hmac: endpointDigest(u, ring.primary.key), kid: ring.primary.kid },
  };
}

/**
 * True when the stored row describes the same upstream as the config. The stored digest is recomputed
 * under the key that made it (by `kid`), so a key rotation alone is not a change, and an endpoint change
 * made in the same deploy is still seen (invariant review round 8). A digest under a key this gate does
 * not hold cannot be compared and counts as a change.
 */
function sameUpstream(have: UpstreamRow, want: UpstreamRow, u: UpstreamConfig, ring: Keyring): boolean {
  if (have.auth_mode !== want.auth_mode || have.trust !== want.trust) return false;
  return sameEndpoint(have, want, u, ring);
}

/** True when the stored row points at the same server or program (transport, endpoint, keyed digest). */
function sameEndpoint(have: UpstreamRow, want: UpstreamRow, u: UpstreamConfig, ring: Keyring): boolean {
  if (have.transport !== want.transport || have.endpoint !== want.endpoint) return false;
  const kid = have.config?.kid;
  const key = kid === ring.primary.kid ? ring.primary.key : kid === undefined ? undefined : ring.others.get(kid);
  return key !== undefined && endpointDigest(u, key) === have.config.endpoint_hmac;
}

/** Brings the upstream row in line; returns the tools it quarantined for review (sorted). */
async function upsertUpstream(c: PoolClient, u: UpstreamConfig, ring: Keyring): Promise<string[]> {
  // Tenants are provisioned elsewhere (M15 config sync); a missing one is a config error, not a raw
  // foreign-key failure (code review round 6).
  const tenant = await c.query("SELECT 1 FROM tenants WHERE id = $1", [u.tenant]);
  if (tenant.rowCount !== 1) {
    throw new GateError(
      "config_invalid",
      `Upstream ${u.id} names tenant ${u.tenant}, which does not exist; create the tenant first`,
    );
  }
  const want = upstreamRow(u, ring);
  const cur = await c.query<UpstreamRow>(
    "SELECT transport, endpoint, auth_mode, trust, config FROM upstreams WHERE tenant_id = $1 AND id = $2 FOR UPDATE",
    [u.tenant, u.id],
  );
  const have = cur.rows[0];
  if (!have) {
    await c.query(
      `INSERT INTO upstreams (tenant_id, id, transport, endpoint, auth_mode, trust, config)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [u.tenant, u.id, want.transport, want.endpoint, want.auth_mode, want.trust, JSON.stringify(want.config)],
    );
    return [];
  }
  if (sameUpstream(have, want, u, ring)) {
    // Same upstream, but its digest is under an older key: re-key it quietly, so the old key can be
    // retired later without every upstream looking changed (invariant review round 9). Not audited: the
    // configuration did not change.
    if (have.config.kid !== want.config.kid) {
      await c.query("UPDATE upstreams SET config = $3::jsonb WHERE tenant_id = $1 AND id = $2", [
        u.tenant,
        u.id,
        JSON.stringify(want.config),
      ]);
    }
    return [];
  }
  await c.query(
    `UPDATE upstreams SET transport = $3, endpoint = $4, auth_mode = $5, trust = $6, config = $7::jsonb
     WHERE tenant_id = $1 AND id = $2`,
    [u.tenant, u.id, want.transport, want.endpoint, want.auth_mode, want.trust, JSON.stringify(want.config)],
  );
  await appendAudit(c, {
    tenantId: u.tenant,
    event: "config.changed",
    ...ACTOR,
    payload: { upstream_id: u.id, before: have as unknown as Json, after: want as unknown as Json },
  });
  // A different server or program, or an upstream newly trusted (so its hints start to relax classes):
  // its active tools have not been reviewed in that light, so they are quarantined for review in the same
  // transaction (code review round 11). Becoming untrusted only makes classes more cautious.
  const newlyTrusted = have.trust === "untrusted" && want.trust === "trusted";
  // Another server or program means a different transport or stored origin/command. A path, args, env or
  // query change on the same one (often a rotated secret) is audited above but does not quarantine
  // (invariant review round 12).
  const repointed = have.transport !== want.transport || have.endpoint !== want.endpoint;
  if (!newlyTrusted && !repointed) return [];
  const q = await c.query<{ name: string; fingerprint: string; definition: Json }>(
    `UPDATE tools SET status = 'quarantined', last_changed = now()
     WHERE tenant_id = $1 AND upstream_id = $2 AND status = 'active'
     RETURNING name, fingerprint, definition`,
    [u.tenant, u.id],
  );
  const quarantined = [...q.rows].sort((a, b) => byString(a.name, b.name));
  for (const t of quarantined) {
    const same = { fingerprint: t.fingerprint, definition: t.definition };
    await appendAudit(
      c,
      {
        tenantId: u.tenant,
        event: "tool.changed",
        ...ACTOR,
        payload: { change: "upstream_changed", upstream_id: u.id, tool: t.name, before: same, after: same },
      },
      TOOL_BODIES,
    );
  }
  return quarantined.map((t) => t.name);
}

/** A guarded update must touch exactly one row; anything else means another writer got there first. */
function expectOne(rowCount: number | null, what: string): void {
  if (rowCount !== 1) throw new GateError("conflict", `The catalog changed while ${what}; retry the sync`);
}

/**
 * Brings the tenant's catalog for one upstream in line with a fresh listing (M4 D6). Run inside
 * `withTenantTx` for `upstream.tenant`. New tools are stored active; a tool whose fingerprint changed is
 * quarantined with its new definition; a tool no longer listed is marked unlisted, never deleted. Each
 * change is audited as `tool.changed` in the same transaction, after the tenant's audit lock is taken, so
 * concurrent syncs of one tenant run one after the other (gate invariant 5).
 */
export async function syncUpstreamTools(
  c: PoolClient,
  upstream: UpstreamConfig,
  tools: readonly Tool[],
  ring: Keyring,
  opts: { listedAt?: string } = {},
): Promise<SyncResult> {
  const tenantId = upstream.tenant;
  assertTenantId(tenantId);
  if (tools.length > MAX_TOOLS_PER_UPSTREAM) {
    throw new GateError(
      "upstream_invalid",
      `Upstream ${upstream.id} listed more than ${MAX_TOOLS_PER_UPSTREAM} tools; the catalog was not changed`,
    );
  }
  const { valid, rejected } = screen(upstream.id, tools);

  await lockAuditChain(c, tenantId);
  // A listing that started before one already applied (from another process) is skipped, so an older
  // definition never overwrites a newer one (code review round 11). Times are from the database clock.
  // Compared in SQL as timestamptz text, so microseconds are kept (a JS Date would drop them; round 12).
  if (opts.listedAt) {
    const last = await c.query<{ stale: boolean }>(
      "SELECT coalesce(last_listing_at > $3::timestamptz, false) AS stale FROM upstreams WHERE tenant_id = $1 AND id = $2",
      [tenantId, upstream.id, opts.listedAt],
    );
    if (last.rows[0]?.stale) {
      return {
        added: [],
        changed: [],
        removed: [],
        relisted: [],
        rejected: [],
        quarantinedRejected: [],
        upstreamChanged: [],
        stale: true,
      };
    }
  }
  const upstreamChanged = await upsertUpstream(c, upstream, ring);
  if (opts.listedAt) {
    await c.query("UPDATE upstreams SET last_listing_at = $3::timestamptz WHERE tenant_id = $1 AND id = $2", [
      tenantId,
      upstream.id,
      opts.listedAt,
    ]);
  }
  const cur = await c.query<StoredTool>(
    `SELECT name, fingerprint, status, listed, definition FROM tools
     WHERE tenant_id = $1 AND upstream_id = $2 ORDER BY name FOR UPDATE`,
    [tenantId, upstream.id],
  );
  const stored = new Map(cur.rows.map((r) => [r.name, r]));
  const result: SyncResult = {
    added: [],
    changed: [],
    removed: [],
    relisted: [],
    rejected,
    quarantinedRejected: [],
    upstreamChanged,
  };
  // Tool definitions are the upstream's public metadata, not secrets: they are audited whole, so a change
  // inside a property named `api_key` or a `required: ["token", ...]` list stays reviewable (code review
  // round 5).
  const audit = (change: string, tool: string, before: StoredTool | ValidTool | null, after: ValidTool | null) =>
    appendAudit(
      c,
      {
        tenantId,
        event: "tool.changed",
        ...ACTOR,
        payload: {
          change,
          upstream_id: upstream.id,
          tool,
          before: before && { fingerprint: before.fingerprint, definition: before.definition as unknown as Json },
          after: after && { fingerprint: after.fingerprint, definition: after.definition as unknown as Json },
        },
      },
      TOOL_BODIES,
    );
  const key = [tenantId, upstream.id];

  for (const t of valid) {
    const old = stored.get(t.name);
    if (!old) {
      await c.query(
        `INSERT INTO tools (tenant_id, upstream_id, name, fingerprint, definition, status, listed)
         VALUES ($1, $2, $3, $4, $5::jsonb, 'active', true)`,
        [...key, t.name, t.fingerprint, JSON.stringify(t.definition)],
      );
      await audit("added", t.name, null, t);
      result.added.push(t.name);
    } else if (old.fingerprint !== t.fingerprint) {
      // Quarantine keeps the new definition, so the executor sees the changed fingerprint (invariant 7).
      const r = await c.query(
        `UPDATE tools SET fingerprint = $4, definition = $5::jsonb, status = 'quarantined', listed = true,
           last_changed = now()
         WHERE tenant_id = $1 AND upstream_id = $2 AND name = $3 AND fingerprint = $6`,
        [...key, t.name, t.fingerprint, JSON.stringify(t.definition), old.fingerprint],
      );
      expectOne(r.rowCount, "quarantining a changed tool");
      await audit("changed", t.name, old, t);
      result.changed.push(t.name);
    } else if (!old.listed) {
      const r = await c.query(
        `UPDATE tools SET listed = true
         WHERE tenant_id = $1 AND upstream_id = $2 AND name = $3 AND fingerprint = $4 AND NOT listed`,
        [...key, t.name, t.fingerprint],
      );
      expectOne(r.rowCount, "relisting a tool");
      await audit("relisted", t.name, null, t);
      result.relisted.push(t.name);
    }
  }

  // A stored tool listed again under its name but rejected (invalid, too large, or duplicated) has
  // changed in a way that cannot be stored. It is quarantined and unlisted, never silently kept at its
  // old fingerprint (review round 4).
  const rejectedNames = new Set(rejected.map((r) => r.name));
  for (const r of rejected) {
    const old = stored.get(r.name);
    if (!old || (old.status === "quarantined" && !old.listed)) continue;
    const u = await c.query(
      `UPDATE tools SET status = 'quarantined', listed = false, last_changed = now()
       WHERE tenant_id = $1 AND upstream_id = $2 AND name = $3 AND fingerprint = $4
         AND (status <> 'quarantined' OR listed)`,
      [...key, r.name, old.fingerprint],
    );
    expectOne(u.rowCount, "quarantining a rejected tool");
    await appendAudit(
      c,
      {
        tenantId,
        event: "tool.changed",
        ...ACTOR,
        payload: {
          change: "rejected",
          upstream_id: upstream.id,
          tool: r.name,
          reason: r.reason,
          before: { fingerprint: old.fingerprint, definition: old.definition as unknown as Json },
          after: null,
        },
      },
      TOOL_BODIES,
    );
    result.quarantinedRejected.push(r.name);
  }

  const listedNow = new Set(valid.map((t) => t.name));
  // Code-unit order, not the database collation, so results and the audit chain match everywhere.
  for (const old of [...cur.rows].sort((a, b) => byString(a.name, b.name))) {
    if (!old.listed || listedNow.has(old.name) || rejectedNames.has(old.name)) continue;
    const r = await c.query(
      `UPDATE tools SET listed = false
       WHERE tenant_id = $1 AND upstream_id = $2 AND name = $3 AND fingerprint = $4 AND listed`,
      [...key, old.name, old.fingerprint],
    );
    expectOne(r.rowCount, "marking a tool removed");
    await audit("removed", old.name, old, null);
    result.removed.push(old.name);
  }
  return result;
}

/**
 * Releases a quarantined tool, only at the fingerprint the person reviewed (M4 D7), and audits it as
 * `tool.confirmed`. Throws `conflict` (nothing written) when the tool is not quarantined at that
 * fingerprint: unknown, already active, changed again since it was reviewed, or unlisted (its live
 * definition was never stored, so the stored one is not what the upstream serves; code review round 4).
 */
export async function confirmTool(
  c: PoolClient,
  a: { tenantId: string; upstreamId: string; toolName: string; fingerprint: string; actorId: string },
): Promise<void> {
  assertTenantId(a.tenantId);
  await lockAuditChain(c, a.tenantId);
  const r = await c.query(
    `UPDATE tools SET status = 'active', last_changed = now()
     WHERE tenant_id = $1 AND upstream_id = $2 AND name = $3 AND fingerprint = $4 AND status = 'quarantined'
       AND listed`,
    [a.tenantId, a.upstreamId, a.toolName, a.fingerprint],
  );
  if (r.rowCount !== 1) {
    throw new GateError(
      "conflict",
      "The tool is not quarantined at that fingerprint (it changed, was confirmed, or its upstream change is not synced yet); reload it and review again",
      {
        expose: true,
      },
    );
  }
  await appendAudit(
    c,
    {
      tenantId: a.tenantId,
      event: "tool.confirmed",
      actorType: "approver",
      actorId: a.actorId,
      payload: { upstream_id: a.upstreamId, tool: a.toolName, fingerprint: a.fingerprint },
    },
    TOOL_BODIES,
  );
}

/** A tool held back until a person accepts it, with what changed since it was last accepted. */
export interface HeldTool {
  readonly upstreamId: string;
  readonly toolName: string;
  readonly gatedName: string;
  readonly fingerprint: string;
  /** The definition last in use; null when the audit log no longer has it. */
  readonly before: Json | null;
  readonly now: Json;
  /** The server's address or trust setting changed, so its tools are held whatever their definitions say. */
  readonly serverChanged: boolean;
}

/**
 * The listed tools that `confirmTool` can release. "Before" is the definition a person or the first
 * listing accepted, not the previous one: a server that changes a tool in small steps must not hide the sum.
 */
export async function heldTools(c: PoolClient, tenantId: string, config: GateConfig): Promise<HeldTool[]> {
  assertTenantId(tenantId);
  const ids = config.upstreams.filter((u) => u.tenant === tenantId).map((u) => u.id);
  const r = await c.query<{ upstream_id: string; name: string; fingerprint: string; definition: Json }>(
    `SELECT upstream_id, name, fingerprint, definition FROM tools
      WHERE tenant_id = $1 AND upstream_id = ANY($2::text[]) AND status = 'quarantined' AND listed`,
    [tenantId, ids],
  );
  if (r.rows.length === 0) return [];
  type Side = { fingerprint: string; definition: Json } | null;
  const log = await c.query<{
    event: string;
    payload: { change?: string; upstream_id: string; tool: string; fingerprint?: string; before?: Side; after?: Side };
  }>(
    `SELECT event, payload FROM audit_events
      WHERE tenant_id = $1 AND event IN ('tool.changed', 'tool.confirmed') AND payload->>'tool' = ANY($2::text[])
      ORDER BY chain_seq`,
    [tenantId, r.rows.map((x) => x.name)],
  );
  const held = r.rows.map((t): HeldTool => {
    const seen = new Map<string, Json>();
    let accepted: string | undefined;
    let serverChanged = false;
    for (const { event, payload: p } of log.rows) {
      if (p.upstream_id !== t.upstream_id || p.tool !== t.name) continue;
      for (const side of [p.before, p.after]) if (side) seen.set(side.fingerprint, side.definition);
      if (event === "tool.confirmed") {
        accepted = p.fingerprint;
        serverChanged = false;
      } else if (p.change === "added") accepted = p.after?.fingerprint;
      else if (p.change === "upstream_changed") serverChanged = true;
    }
    return {
      upstreamId: t.upstream_id,
      toolName: t.name,
      gatedName: gatedToolName(t.upstream_id, t.name) ?? t.name,
      fingerprint: t.fingerprint,
      before: accepted === undefined ? null : (seen.get(accepted) ?? null),
      now: t.definition,
      serverChanged,
    };
  });
  return held.sort((a, b) => byString(a.gatedName, b.gatedName));
}

/**
 * The tenant's catalog, sorted by gated name, for upstreams still in `config` (M4 D3 to D5). Class overrides
 * come from the config. An upstream counts as trusted only when both the config and the applied row say so
 * (round 12), and a tool shows as quarantined while the configured server differs from the applied one
 * (code review round 12). The class is derived on each read.
 */
export async function listCatalog(c: PoolClient, tenantId: string, config: GateConfig): Promise<CatalogTool[]> {
  assertTenantId(tenantId);
  const upstreams = new Map(config.upstreams.filter((u) => u.tenant === tenantId).map((u) => [u.id, u]));
  const r = await c.query<
    StoredTool & { upstream_id: string; stored_trust: string; stored_transport: string; stored_endpoint: string }
  >(
    `SELECT t.upstream_id, t.name, t.fingerprint, t.status, t.listed, t.definition, u.trust AS stored_trust,
            u.transport AS stored_transport, u.endpoint AS stored_endpoint
     FROM tools t JOIN upstreams u ON u.tenant_id = t.tenant_id AND u.id = t.upstream_id
     WHERE t.tenant_id = $1`,
    [tenantId],
  );
  const out: CatalogTool[] = [];
  for (const row of r.rows) {
    const up = upstreams.get(row.upstream_id);
    const gatedName = up && gatedToolName(up.id, row.name);
    if (!up || !gatedName) continue;
    const override = up.tools[row.name]?.side_effect_class;
    // Trusted only when both the config and the applied row say so: a trust flip counts from the sync that
    // applied it (and quarantined the tools for review), not from the config edit (invariant review round 12).
    const trust = up.trust === "trusted" && row.stored_trust === "trusted" ? "trusted" : "untrusted";
    // Until a sync applies a repoint (and quarantines for review), the configured server is one nobody
    // reviewed these tools against: they show as quarantined (code review round 12).
    const configured = upstreamServer(up);
    const status =
      row.stored_transport !== configured.transport || row.stored_endpoint !== configured.endpoint
        ? "quarantined"
        : row.status;
    const cls = deriveSideEffectClass({
      tool: row.definition,
      trust,
      ...(override === undefined ? {} : { override }),
    });
    out.push(
      Object.freeze({
        tenantId,
        upstreamId: up.id,
        toolName: row.name,
        gatedName,
        definition: row.definition,
        fingerprint: row.fingerprint,
        status,
        listed: row.listed,
        trust,
        sideEffectClass: cls.sideEffectClass,
        classSource: cls.source,
      }),
    );
  }
  out.sort((a, b) => byString(a.gatedName, b.gatedName));
  return out;
}
