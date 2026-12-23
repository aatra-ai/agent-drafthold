// M20: OAuth connections to upstream MCP servers (docs/modules/M20-upstream-oauth.md). The SDK speaks the protocol;
// this file decides who may connect, keeps the tokens encrypted, and makes sure one refresh runs at a time.
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type DraftId,
  decryptJson,
  type Encrypted,
  encryptJson,
  type GateConfig,
  GateError,
  type Json,
  type Keyring,
} from "@drafthold/core";
import {
  type AuthorizationServerMetadata,
  checkResourceAllowed,
  discoverOAuthServerInfo,
  exchangeAuthorization,
  extractWWWAuthenticateParams,
  type OAuthClientInformationMixed,
  OAuthError,
  type OAuthTokens,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from "@modelcontextprotocol/client";
import type { Pool, PoolClient } from "pg";
import { appendAudit, lockAuditChain, transitionDraftAudited } from "../audit/chain.ts";
import { getDraft } from "../db/repos.ts";
import { withTenantTx } from "../db/tx.ts";
import { assertAllowed, guardedFetch, OutboundError, type Reach, reachFor } from "./outbound.ts";

export { guardedFetch, OutboundError, type Reach, reachOf } from "./outbound.ts";

/** Whether the gate can call an OAuth upstream now. */
export type ConnectionStatus = "not_connected" | "connected" | "reconnect_required";

/** A connection as the Connections page shows it. Never a token. */
export interface ConnectionView {
  readonly upstreamId: string;
  readonly url: string;
  readonly status: ConnectionStatus;
  readonly generation: number;
  readonly requested: readonly string[];
  readonly granted: readonly string[];
  readonly issuer: string | null;
  readonly connectedBy: string | null;
  readonly connectedAt: string | null;
}

/** What a caller of an OAuth upstream needs from its token. */
export interface TokenRequest {
  /** The sign-in the caller means; another one since then gives `connection_changed` (D9). */
  readonly generation: number;
  /** The token must last at least this long. */
  readonly minValidMs: number;
  /** A token the upstream just refused with a 401. */
  readonly refused?: string;
}

/** The gate's OAuth connections. */
export interface Connections {
  /** Whether this upstream signs in with OAuth. */
  uses(tenantId: string, upstreamId: string): boolean;
  list(tenantId: string): Promise<ConnectionView[]>;
  /** The current sign-in's number. Throws `connection_required` when there is none. */
  generation(tenantId: string, upstreamId: string): Promise<number>;
  /** Starts a sign-in for an approver; returns where to send them (D4). */
  start(tenantId: string, upstreamId: string, approverId: string): Promise<URL>;
  /** Finishes the sign-in that this approver started (D10). Returns the upstream id. */
  finish(
    tenantId: string,
    approverId: string,
    callback: { readonly state: string; readonly code: string | null; readonly iss?: string },
  ): Promise<string>;
  disconnect(tenantId: string, upstreamId: string, approverId: string): Promise<void>;
  /** An access token, refreshed first if needed (D7). */
  accessToken(tenantId: string, upstreamId: string, want: TokenRequest): Promise<string>;
}

/** Dependencies of `createConnections`. */
export interface ConnectionDeps {
  readonly db: Pool;
  readonly keyring: Keyring;
  readonly config: GateConfig;
}

/** How to talk to the sign-in server: found when connecting, kept for refreshes. */
interface SignInServer {
  readonly url: string;
  readonly metadata: AuthorizationServerMetadata;
  readonly resource: string | null;
}
interface RegisteredClient {
  readonly issuer: string;
  readonly redirectUri: string;
  readonly scopes: string;
  readonly info: OAuthClientInformationMixed;
}
interface Grant {
  /** The upstream address the sign-in was made for: its tokens go nowhere else (review M20). */
  readonly upstream: string;
  readonly server: SignInServer;
  readonly client: OAuthClientInformationMixed;
  readonly tokens: OAuthTokens;
}
interface Flow {
  readonly upstream: string;
  readonly server: SignInServer;
  readonly client: OAuthClientInformationMixed;
  readonly verifier: string;
}
interface Row {
  status: ConnectionStatus;
  generation: number;
  grant_enc: Encrypted | null;
  /** Milliseconds, by the database clock. */
  valid_ms: number;
  age_ms: number;
  leased: boolean;
}

const FLOW_MINUTES = 10;
/** Well over the longest refresh (one request of `TOKEN_TIMEOUT_MS`), so a live one is not overtaken. */
const LEASE_SECONDS = 30;
const TOKEN_TIMEOUT_MS = 10_000;
const METADATA_TIMEOUT_MS = 5_000;
/** D13: the life of a token whose server does not say. */
const DEFAULT_LIFE_SECONDS = 15 * 60;
/** D13: a token refused this soon after it was issued is not worth another refresh. */
const FRESH_MS = 60_000;
/** During an outage of the sign-in server, a token with this much life left is still used (review M20). */
const OUTAGE_VALID_MS = 35_000;
/** The longest a caller waits for another process's refresh. */
const WAIT_MS = (LEASE_SECONDS + 5) * 1000;
/** Answers that mean the grant or the client is gone, not that the server is having a bad moment (D8). */
const LOST_GRANT = new Set(["invalid_grant", "invalid_client", "unauthorized_client"]);
const LOST_CLIENT = new Set(["invalid_client", "unauthorized_client"]);

const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const expose = { expose: true } as const;
const notConnected = (id: string): GateError =>
  new GateError("connection_required", `Upstream ${id} is not connected; an approver must connect it`, expose);
const changed = (id: string): GateError =>
  new GateError("connection_changed", `Upstream ${id} was connected again since; nothing was sent`, expose);
const refusedBy = (id: string): GateError =>
  new GateError("upstream_unauthorized", `Upstream ${id} refused the gate's sign-in`, expose);
const unavailable = (id: string): GateError =>
  new GateError("upstream_unavailable", `Upstream ${id}'s sign-in server is unavailable; try again later`, expose);
/** Only our own words reach a page: a sign-in server's text could say anything. */
const signInFailed = (e: unknown): GateError => {
  if (e instanceof GateError) return e;
  const why = e instanceof OutboundError ? e.message : e instanceof OAuthError ? "The sign-in server refused" : null;
  return new GateError("upstream_unavailable", why ?? "The sign-in server's answer could not be used", expose);
};

/** Creates the connection service. */
export function createConnections(deps: ConnectionDeps): Connections {
  const { db, keyring, config } = deps;
  const redirectUri = `${config.server.public_url.replace(/\/+$/, "")}/ui/connections/callback`;
  const upstreams = config.upstreams.flatMap((u) =>
    u.transport === "http" && u.auth.mode === "oauth" ? [{ ...u, auth: u.auth }] : [],
  );
  const find = (tenantId: string, upstreamId: string) => {
    const up = upstreams.find((u) => u.tenant === tenantId && u.id === upstreamId);
    if (!up) throw new GateError("invalid_argument", "That upstream does not use a sign-in", expose);
    return up;
  };
  const reachOfUpstream = (up: ReturnType<typeof find>) => reachFor(new URL(up.url), up.auth.allow_private_network);
  const aad = (kind: "grant" | "client" | "flow", tenantId: string, id: string) =>
    `connection:${kind}:${tenantId}:${id}`;
  const seal = (value: unknown, a: string): string =>
    // Through JSON once, so optional fields that are undefined do not count as invalid values.
    JSON.stringify(encryptJson(keyring, JSON.parse(JSON.stringify(value)) as Json, a));

  /** Finds the sign-in server the way the MCP authorization spec says, starting from the upstream's own answer. */
  async function discover(url: string, reach: Reach): Promise<SignInServer> {
    const fetchFn = guardedFetch(reach, METADATA_TIMEOUT_MS);
    // The 401 may name the metadata's address, which need not be the usual one.
    const probe = await fetchFn(url, { headers: { accept: "text/event-stream" } }).catch(() => null);
    const { resourceMetadataUrl } = probe?.status === 401 ? extractWWWAuthenticateParams(probe) : {};
    const found = await discoverOAuthServerInfo(url, {
      fetchFn,
      ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
    });
    const metadata = found.authorizationServerMetadata;
    if (!metadata) throw new OutboundError("The upstream does not say where to sign in");
    for (const e of [metadata.authorization_endpoint, metadata.token_endpoint, metadata.registration_endpoint]) {
      if (e) assertAllowed(new URL(e), reach);
    }
    const resource = found.resourceMetadata?.resource ?? null;
    if (resource !== null && !checkResourceAllowed({ requestedResource: url, configuredResource: resource })) {
      throw new OutboundError("The upstream's sign-in is for another address");
    }
    return { url: found.authorizationServerUrl, metadata, resource };
  }

  /** The registered client, or null when its key is no longer held: the gate then registers again. */
  function readClient(enc: Encrypted, a: string): RegisteredClient | null {
    try {
      return decryptJson(keyring, enc, a) as unknown as RegisteredClient;
    } catch {
      return null;
    }
  }

  async function clientFor(
    up: ReturnType<typeof find>,
    server: SignInServer,
    reach: Reach,
  ): Promise<OAuthClientInformationMixed> {
    const { client, scopes } = up.auth;
    if (client) return { client_id: client.id, ...(client.secret ? { client_secret: client.secret } : {}) };
    const a = aad("client", up.tenant, up.id);
    const { issuer } = server.metadata;
    const saved = await withTenantTx(db, up.tenant, (c) =>
      c.query<{ client_enc: Encrypted | null }>(
        "SELECT client_enc FROM upstream_connections WHERE tenant_id = $1 AND upstream_id = $2",
        [up.tenant, up.id],
      ),
    );
    const enc = saved.rows[0]?.client_enc;
    const known = enc ? readClient(enc, a) : null;
    if (known) {
      const ends = (known.info as { client_secret_expires_at?: number }).client_secret_expires_at ?? 0;
      const live = ends === 0 || ends * 1000 > Date.now() + FLOW_MINUTES * 60_000;
      const same = known.issuer === issuer && known.redirectUri === redirectUri && known.scopes === scopes.join(" ");
      if (live && same) return known.info;
    }
    if (!server.metadata.registration_endpoint) {
      throw new GateError(
        "upstream_unavailable",
        "The sign-in server does not let the gate register itself. Register an application there and set auth.client",
        expose,
      );
    }
    const info = await registerClient(server.url, {
      metadata: server.metadata,
      clientMetadata: {
        client_name: "Drafthold",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        // Servers may allow a redirect to this computer only for a native application.
        application_type: reachFor(new URL(redirectUri), false) === "loopback" ? "native" : "web",
        scope: scopes.join(" "),
      },
      fetchFn: guardedFetch(reach, TOKEN_TIMEOUT_MS),
    });
    const registered: RegisteredClient = { issuer, redirectUri, scopes: scopes.join(" "), info };
    await withTenantTx(db, up.tenant, (c) =>
      c.query(
        `INSERT INTO upstream_connections (tenant_id, upstream_id, status, client_enc) VALUES ($1, $2, 'not_connected', $3)
         ON CONFLICT (tenant_id, upstream_id) DO UPDATE SET client_enc = EXCLUDED.client_enc`,
        [up.tenant, up.id, seal(registered, a)],
      ),
    );
    return info;
  }

  /**
   * An approval was for the account that was connected then, so approvals that have not started are undone (D9).
   * One that is already being sent carries its generation and is stopped by `accessToken`.
   */
  async function lapseApproved(c: PoolClient, tenantId: string, upstreamId: string, approverId: string): Promise<void> {
    const r = await c.query<{ id: DraftId }>(
      "SELECT id FROM drafts WHERE tenant_id = $1 AND upstream_id = $2 AND status = 'approved' ORDER BY id FOR UPDATE",
      [tenantId, upstreamId],
    );
    for (const { id } of r.rows) {
      const d = await getDraft(c, tenantId, id);
      await transitionDraftAudited(
        c,
        { tenantId, draftId: id, from: "approved", to: "approval_lapsed" },
        {
          actorType: "approver",
          actorId: approverId,
          agentId: d?.agentId ?? null,
          userId: d?.userId ?? null,
          runId: d?.runId ?? null,
          event: "draft.lapsed",
          payload: { draft_id: id, from: "approved", reason: "connection_changed" },
        },
      );
    }
  }

  const forgetClient = (tenantId: string, upstreamId: string) =>
    withTenantTx(db, tenantId, (c) =>
      c.query("UPDATE upstream_connections SET client_enc = NULL WHERE tenant_id = $1 AND upstream_id = $2", [
        tenantId,
        upstreamId,
      ]),
    );

  /** Stores a new grant's tokens; shared by a sign-in and a refresh. */
  const life = (t: OAuthTokens): number =>
    Math.max(0, Math.min(t.expires_in ?? DEFAULT_LIFE_SECONDS, 10 * 365 * 86_400));

  /** The grant is gone: say so once, in the audit log and to the approvers (D8). Does nothing if it was replaced. */
  async function lose(tenantId: string, upstreamId: string, generation: number, grant: Encrypted, code: string) {
    await withTenantTx(db, tenantId, async (c) => {
      await lockAuditChain(c, tenantId);
      const r = await c.query(
        `UPDATE upstream_connections SET status = 'reconnect_required', grant_enc = NULL, lease_id = NULL, lease_until = NULL,
                client_enc = CASE WHEN $5 THEN NULL ELSE client_enc END
          WHERE tenant_id = $1 AND upstream_id = $2 AND generation = $3 AND status = 'connected' AND grant_enc = $4::jsonb`,
        [tenantId, upstreamId, generation, JSON.stringify(grant), LOST_CLIENT.has(code)],
      );
      if (r.rowCount !== 1) return;
      await appendAudit(c, {
        tenantId,
        event: "connection.reconnect_required",
        actorType: "system",
        actorId: "gate",
        payload: { upstream_id: upstreamId, generation, reason: code },
      });
    });
  }

  /** Runs the refresh this process holds the lease for. */
  async function refresh(
    tenantId: string,
    upstreamId: string,
    generation: number,
    lease: string,
    grant: Grant,
    sealed: Encrypted,
  ): Promise<void> {
    const { server, client, tokens } = grant;
    let next: OAuthTokens;
    try {
      const reach = reachOfUpstream(find(tenantId, upstreamId));
      next = await refreshAuthorization(server.url, {
        metadata: server.metadata,
        clientInformation: client,
        refreshToken: tokens.refresh_token as string,
        ...(server.resource ? { resource: server.resource } : {}),
        fetchFn: guardedFetch(reach, TOKEN_TIMEOUT_MS),
      });
    } catch (e) {
      if (e instanceof OAuthError && LOST_GRANT.has(e.code)) {
        await lose(tenantId, upstreamId, generation, sealed, e.code);
        return;
      }
      // An outage: keep the connection, give the lease back, and let a later call try again (D8).
      await withTenantTx(db, tenantId, (c) =>
        c.query(
          "UPDATE upstream_connections SET lease_id = NULL, lease_until = NULL WHERE tenant_id = $1 AND upstream_id = $2 AND lease_id = $3",
          [tenantId, upstreamId, lease],
        ),
      );
      throw unavailable(upstreamId);
    }
    const saved: Grant = { ...grant, tokens: { ...next, refresh_token: next.refresh_token ?? tokens.refresh_token } };
    await withTenantTx(db, tenantId, async (c) => {
      await lockAuditChain(c, tenantId);
      // Only if this is still the grant that was refreshed: a newer sign-in wins (D7). A lease that ran out
      // meanwhile does not matter; the old refresh token is used up, so throwing the new one away would lose both.
      const r = await c.query(
        `UPDATE upstream_connections SET grant_enc = $5, issued_at = clock_timestamp(), lease_id = NULL, lease_until = NULL,
                expires_at = clock_timestamp() + make_interval(secs => $6)
          WHERE tenant_id = $1 AND upstream_id = $2 AND generation = $3 AND grant_enc = $4::jsonb AND status = 'connected'`,
        [
          tenantId,
          upstreamId,
          generation,
          JSON.stringify(sealed),
          seal(saved, aad("grant", tenantId, upstreamId)),
          life(next),
        ],
      );
      if (r.rowCount !== 1) return;
      await appendAudit(c, {
        tenantId,
        event: "connection.refreshed",
        actorType: "system",
        actorId: "gate",
        payload: { upstream_id: upstreamId, generation },
      });
    });
  }

  const read = (c: PoolClient, tenantId: string, upstreamId: string) =>
    c.query<Row>(
      `SELECT status, generation, grant_enc,
              (extract(epoch FROM expires_at - clock_timestamp()) * 1000)::float8 AS valid_ms,
              (extract(epoch FROM clock_timestamp() - issued_at) * 1000)::float8 AS age_ms,
              coalesce(lease_until > clock_timestamp(), false) AS leased
         FROM upstream_connections WHERE tenant_id = $1 AND upstream_id = $2 FOR UPDATE`,
      [tenantId, upstreamId],
    );

  return {
    uses: (tenantId, upstreamId) => upstreams.some((u) => u.tenant === tenantId && u.id === upstreamId),

    async list(tenantId) {
      const mine = upstreams.filter((u) => u.tenant === tenantId);
      if (mine.length === 0) return [];
      const r = await withTenantTx(db, tenantId, (c) =>
        c.query<{
          upstream_id: string;
          status: ConnectionStatus;
          generation: number;
          scopes: string[];
          issuer: string | null;
          connected_by: string | null;
          connected_at: Date | null;
        }>(
          "SELECT upstream_id, status, generation, scopes, issuer, connected_by, connected_at FROM upstream_connections WHERE tenant_id = $1",
          [tenantId],
        ),
      );
      return mine.map((u) => {
        const x = r.rows.find((row) => row.upstream_id === u.id);
        return {
          upstreamId: u.id,
          // The origin only: hosted servers put keys in the path or the query.
          url: new URL(u.url).origin,
          status: x?.status ?? "not_connected",
          generation: x?.generation ?? 0,
          requested: u.auth.scopes,
          granted: x?.scopes ?? [],
          issuer: x?.issuer ?? null,
          connectedBy: x?.connected_by ?? null,
          connectedAt: x?.connected_at?.toISOString() ?? null,
        };
      });
    },

    async generation(tenantId, upstreamId) {
      find(tenantId, upstreamId);
      const r = await withTenantTx(db, tenantId, (c) =>
        c.query<{ generation: number }>(
          "SELECT generation FROM upstream_connections WHERE tenant_id = $1 AND upstream_id = $2 AND status = 'connected'",
          [tenantId, upstreamId],
        ),
      );
      const g = r.rows[0]?.generation;
      if (g === undefined) throw notConnected(upstreamId);
      return g;
    },

    async start(tenantId, upstreamId, approverId) {
      const up = find(tenantId, upstreamId);
      try {
        const reach = reachOfUpstream(up);
        const server = await discover(up.url, reach);
        const client = await clientFor(up, server, reach);
        const state = randomBytes(32).toString("base64url");
        const { authorizationUrl, codeVerifier } = await startAuthorization(server.url, {
          metadata: server.metadata,
          clientInformation: client,
          redirectUrl: redirectUri,
          scope: up.auth.scopes.join(" "),
          state,
          ...(server.resource ? { resource: server.resource } : {}),
        });
        const flow: Flow = { upstream: up.url, server, client, verifier: codeVerifier };
        const hash = sha256(state);
        await withTenantTx(db, tenantId, async (c) => {
          await lockAuditChain(c, tenantId);
          await c.query("DELETE FROM upstream_auth_flows WHERE tenant_id = $1 AND expires_at < clock_timestamp()", [
            tenantId,
          ]);
          await c.query(
            `INSERT INTO upstream_auth_flows (state_hash, tenant_id, upstream_id, approver_id, flow_enc, expires_at)
             VALUES ($1, $2, $3, $4, $5, clock_timestamp() + make_interval(mins => $6))`,
            [hash, tenantId, upstreamId, approverId, seal(flow, aad("flow", tenantId, hash)), FLOW_MINUTES],
          );
          await appendAudit(c, {
            tenantId,
            event: "connection.started",
            actorType: "approver",
            actorId: approverId,
            payload: { upstream_id: upstreamId, issuer: server.metadata.issuer, scopes: [...up.auth.scopes] },
          });
        });
        return authorizationUrl;
      } catch (e) {
        throw signInFailed(e);
      }
    },

    async finish(tenantId, approverId, { state, code, iss }) {
      const hash = sha256(state);
      // Taken out before anything else, so a state works once, only for the approver who started it.
      const r = await withTenantTx(db, tenantId, (c) =>
        c.query<{ upstream_id: string; flow_enc: Encrypted }>(
          `DELETE FROM upstream_auth_flows
            WHERE state_hash = $1 AND tenant_id = $2 AND approver_id = $3 AND expires_at > clock_timestamp()
            RETURNING upstream_id, flow_enc`,
          [hash, tenantId, approverId],
        ),
      );
      const row = r.rows[0];
      if (!row)
        throw new GateError("invalid_argument", "This sign-in has expired or was already used. Start again", expose);
      const up = find(tenantId, row.upstream_id);
      if (code === null) throw new GateError("invalid_argument", "The sign-in was cancelled or refused", expose);
      const { upstream, server, client, verifier } = decryptJson(
        keyring,
        row.flow_enc,
        aad("flow", tenantId, hash),
      ) as unknown as Flow;
      if (upstream !== up.url) {
        throw new GateError("invalid_argument", "The upstream's address was changed meanwhile. Start again", expose);
      }
      let tokens: OAuthTokens;
      try {
        const reach = reachOfUpstream(up);
        tokens = await exchangeAuthorization(server.url, {
          metadata: server.metadata,
          clientInformation: client,
          authorizationCode: code,
          ...(iss !== undefined ? { iss } : {}),
          codeVerifier: verifier,
          redirectUri,
          ...(server.resource ? { resource: server.resource } : {}),
          fetchFn: guardedFetch(reach, TOKEN_TIMEOUT_MS),
        });
      } catch (e) {
        // A server that has forgotten the gate's registration: register again next time.
        if (e instanceof OAuthError && LOST_CLIENT.has(e.code)) await forgetClient(tenantId, up.id);
        throw signInFailed(e);
      }
      const grant: Grant = { upstream, server, client, tokens };
      const scopes = tokens.scope?.split(" ").filter((s) => s !== "") ?? [...up.auth.scopes];
      await withTenantTx(db, tenantId, async (c) => {
        await lockAuditChain(c, tenantId);
        const saved = await c.query<{ generation: number }>(
          `INSERT INTO upstream_connections AS u (tenant_id, upstream_id, status, generation, grant_enc, issuer, scopes, issued_at, expires_at, connected_by, connected_at)
           VALUES ($1, $2, 'connected', 1, $3, $4, $5, clock_timestamp(), clock_timestamp() + make_interval(secs => $6), $7, clock_timestamp())
           ON CONFLICT (tenant_id, upstream_id) DO UPDATE SET status = 'connected', generation = u.generation + 1,
             grant_enc = EXCLUDED.grant_enc, issuer = EXCLUDED.issuer, scopes = EXCLUDED.scopes, issued_at = EXCLUDED.issued_at,
             expires_at = EXCLUDED.expires_at, connected_by = EXCLUDED.connected_by, connected_at = EXCLUDED.connected_at,
             lease_id = NULL, lease_until = NULL
           RETURNING generation`,
          [
            tenantId,
            up.id,
            seal(grant, aad("grant", tenantId, up.id)),
            server.metadata.issuer,
            scopes,
            life(tokens),
            approverId,
          ],
        );
        await lapseApproved(c, tenantId, up.id, approverId);
        await appendAudit(c, {
          tenantId,
          event: "connection.connected",
          actorType: "approver",
          actorId: approverId,
          payload: {
            upstream_id: up.id,
            issuer: server.metadata.issuer,
            scopes,
            generation: saved.rows[0]?.generation ?? null,
          },
        });
      });
      return up.id;
    },

    async disconnect(tenantId, upstreamId, approverId) {
      find(tenantId, upstreamId);
      await withTenantTx(db, tenantId, async (c) => {
        await lockAuditChain(c, tenantId);
        const r = await c.query<{ generation: number }>(
          `UPDATE upstream_connections SET status = 'not_connected', generation = generation + 1, grant_enc = NULL, client_enc = NULL, scopes = '{}',
                  lease_id = NULL, lease_until = NULL
            WHERE tenant_id = $1 AND upstream_id = $2 AND status <> 'not_connected' RETURNING generation`,
          [tenantId, upstreamId],
        );
        if (r.rowCount !== 1) return;
        await lapseApproved(c, tenantId, upstreamId, approverId);
        await appendAudit(c, {
          tenantId,
          event: "connection.disconnected",
          actorType: "approver",
          actorId: approverId,
          payload: { upstream_id: upstreamId, generation: r.rows[0]?.generation ?? null },
        });
      });
    },

    async accessToken(tenantId, upstreamId, want) {
      const up = find(tenantId, upstreamId);
      const deadline = Date.now() + WAIT_MS;
      let tried = false;
      for (;;) {
        const lease = randomBytes(16).toString("hex");
        const readAt = Date.now();
        // One short transaction decides; no connection is held while a sign-in server is asked (D7).
        const step = await withTenantTx(db, tenantId, async (c) => {
          const row = (await read(c, tenantId, upstreamId)).rows[0];
          if (row?.status !== "connected" || row.grant_enc === null) throw notConnected(upstreamId);
          if (row.generation !== want.generation) throw changed(upstreamId);
          const sealed = row.grant_enc;
          let grant: Grant;
          try {
            grant = decryptJson(keyring, sealed, aad("grant", tenantId, upstreamId)) as unknown as Grant;
          } catch {
            return { lost: "unreadable", sealed };
          }
          // The operator pointed this upstream at another address: its tokens are not for that server.
          if (grant.upstream !== up.url) return { lost: "upstream_changed", sealed };
          const token = grant.tokens.access_token;
          const refused = want.refused === token;
          if (!refused && row.valid_ms >= want.minValidMs) return { token };
          if (refused && (tried || row.age_ms < FRESH_MS)) throw refusedBy(upstreamId);
          // One refresh per call: a server whose tokens are short-lived gives what it gives.
          if (tried) {
            if (row.valid_ms > 0) return { token };
            throw unavailable(upstreamId);
          }
          if (grant.tokens.refresh_token === undefined) {
            // It cannot be renewed: use what is left of it, then ask for a new sign-in.
            if (!refused && row.valid_ms > 5_000) return { token };
            return { lost: refused ? "refused" : "expired", sealed };
          }
          if (row.leased) return { wait: true };
          await c.query(
            `UPDATE upstream_connections SET lease_id = $3, lease_until = clock_timestamp() + make_interval(secs => $4)
              WHERE tenant_id = $1 AND upstream_id = $2`,
            [tenantId, upstreamId, lease, LEASE_SECONDS],
          );
          return { grant, sealed, spare: refused ? 0 : row.valid_ms };
        });
        if (step.token !== undefined) return step.token;
        if (step.lost !== undefined) {
          await lose(tenantId, upstreamId, want.generation, step.sealed, step.lost);
          throw notConnected(upstreamId);
        }
        if (step.grant !== undefined) {
          tried = true;
          try {
            await refresh(tenantId, upstreamId, want.generation, lease, step.grant, step.sealed);
          } catch (e) {
            if (step.spare - (Date.now() - readAt) > OUTAGE_VALID_MS) return step.grant.tokens.access_token;
            throw e;
          }
        } else if (Date.now() > deadline) {
          throw new GateError(
            "upstream_unavailable",
            `Upstream ${upstreamId}'s sign-in is busy; try again later`,
            expose,
          );
        } else await sleep(100 + Math.random() * 100);
      }
    },
  };
}
