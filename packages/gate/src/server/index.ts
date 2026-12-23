// M6: the downstream MCP server and pass-through (docs/modules/M06-server.md).
import { type DraftId, type GateConfig, GateError, type Keyring } from "@drafthold/core";
import type { CompiledPolicy } from "@drafthold/policy";
import {
  type AuthInfo,
  createMcpHandler,
  hostHeaderValidationResponse,
  ProtocolError,
  Server,
  type Tool,
} from "@modelcontextprotocol/server";
import { type Meter, type Tracer, trace } from "@opentelemetry/api";
import { Hono } from "hono";
import type { Pool } from "pg";
import { z } from "zod";
import { mountApi } from "../api/index.ts";
import { type Authenticator, mcpResource, type Principal, RUN_ID_HEADER } from "../auth/index.ts";
import type { Catalog } from "../catalog/index.ts";
import { listCatalog } from "../catalog/store.ts";
import type { CatalogTool } from "../catalog/types.ts";
import { withTenantTx } from "../db/tx.ts";
import { getMyDraft, withdrawDraft } from "../drafts/index.ts";
import type { Executor } from "../executor/index.ts";
import { registerPolicyVersion } from "../policy/store.ts";
import { gateMetrics } from "../telemetry/metrics.ts";
import { TRACER_NAME } from "../telemetry/semconv.ts";
import { draftUrl, TASKS_EXTENSION, taskExtras, taskView, wantsTasks } from "../tiers/index.ts";
import { mountUi } from "../ui/index.ts";
import { VERSION } from "../version.ts";
import { handleToolCall } from "./call.ts";
import { handleMetaTool } from "./meta.ts";
import { correctableResult, failureResult, META_TOOLS } from "./text.ts";

export {
  correctableResult,
  draftCreatedResult,
  failureResult,
  META_TOOLS,
  metaResult,
  refusalResult,
} from "./text.ts";

/** What the gate server needs (M6 public interface). */
export interface GateDeps {
  readonly db: Pool;
  readonly config: GateConfig;
  readonly keyring: Keyring;
  /** M3: verifies each request's credential. */
  readonly authenticator: Authenticator;
  /** M4: the catalog; its pool is used for pass-through calls. */
  readonly catalog: Catalog;
  /** M5: the compiled policy. */
  readonly policy: CompiledPolicy;
  /** Spans go here; defaults to the global tracer. */
  readonly tracer?: Tracer;
  /** M14 D6: metrics go here; defaults to the global meter (a no-op unless the SDK is started). */
  readonly meter?: Meter;
  /** M10: approved drafts are enqueued here. Without it approvals wait for an executor's sweep. */
  readonly executor?: Executor;
}

/** A gate ready to serve: the Hono app with `/mcp` mounted. */
export interface Gate {
  readonly app: Hono;
  /** Closes the MCP handler (not the catalog, pool or database, which the caller owns). */
  close(): Promise<void>;
}

/** The gate's own annotations on every upstream tool: a call can always become a non-destructive draft (D4). */
export const GATED_ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, idempotentHint: true } as const;
/** Where a listed tool carries the upstream's own annotations (D4). */
export const UPSTREAM_META_KEY = "ai.aatra.gate/upstream";

const META_NAMES = new Set(META_TOOLS.map((t) => t.name));
const LOOPBACK = ["127.0.0.1", "localhost", "[::1]", "::1"];

interface GateAuth {
  readonly principal: Principal;
  readonly runIdHeader: string | null;
}

function exposed(t: CatalogTool): Tool {
  // `_meta`, `outputSchema` and `execution` are the upstream's: the gate answers calls itself (D4).
  const { _meta, outputSchema: _o, execution: _e, annotations, ...rest } = t.definition;
  return {
    ...rest,
    name: t.gatedName,
    annotations: { ...GATED_ANNOTATIONS },
    _meta: { [UPSTREAM_META_KEY]: { upstream_id: t.upstreamId, tool: t.toolName, annotations: annotations ?? {} } },
  };
}

/** The Origin must be public_url's exact origin, or a loopback origin on the listen port in local mode (D3). */
function originAllowed(origin: string, config: GateConfig): boolean {
  if (origin === new URL(config.server.public_url).origin) return true;
  const m = /^(.*):(\d+)$/.exec(config.server.listen);
  if (!m?.[1] || !LOOPBACK.includes(m[1])) return false;
  return ["127.0.0.1", "localhost", "[::1]"].some((h) => origin === `http://${h}:${m[2]}`);
}

function allowedHosts(config: GateConfig): string[] {
  const hosts = [new URL(config.server.public_url).hostname];
  const listenHost = config.server.listen.replace(/:\d+$/, "");
  if (LOOPBACK.includes(listenHost)) hosts.push(...LOOPBACK);
  return hosts;
}

const RESOURCE_METADATA = "/.well-known/oauth-protected-resource";

/**
 * The gate as an OAuth protected resource (M16 D9; RFC 9728, MCP authorization): the metadata, its address
 * (the well-known part goes between the host and the resource's path) and the 401 challenge naming it. With
 * static tokens only there is no authorization server to name, so there is no metadata; nor with a custom
 * `audience`, since a client following the metadata would get a token for the resource, which is then refused.
 */
function protectedResource(config: GateConfig) {
  const realm = 'Bearer realm="agent-drafthold"';
  const { jwt } = config.auth;
  const resource = mcpResource(config.server.public_url);
  if (!jwt || (jwt.audience ?? resource) !== resource) return { challenge: realm, metadata: null, path: null };
  const { origin, pathname } = new URL(resource);
  const path = `${RESOURCE_METADATA}${pathname}`;
  return {
    challenge: `${realm}, resource_metadata="${origin}${path}"`,
    metadata: { resource, authorization_servers: [jwt.issuer], bearer_methods_supported: ["header"] },
    path,
  };
}

/** Registers each tenant's policy version (D12), then builds the app (D1). */
export async function createGate(deps: GateDeps): Promise<Gate> {
  const { config } = deps;
  const tracer = deps.tracer ?? trace.getTracer(TRACER_NAME);
  const metrics = gateMetrics(deps.meter);
  const tenants = [
    ...new Set([...config.agents.map((a) => a.tenant), ...config.upstreams.map((u) => u.tenant)]),
  ].sort();
  // Tenants are provisioned separately (M15); a missing one is a config error, not a raw foreign-key error.
  for (const t of tenants) {
    const found = await withTenantTx(deps.db, t, (c) => c.query("SELECT 1 FROM tenants WHERE id = $1", [t]));
    if (found.rowCount === 0) throw new GateError("config_invalid", `Tenant ${t} does not exist; create it first`);
  }
  // Drafts reference agents, so every configured agent needs a row (M7 D10). Existing rows are left as they are.
  for (const a of config.agents) {
    await withTenantTx(deps.db, a.tenant, (c) =>
      c.query(
        "INSERT INTO agents (tenant_id, id, name, auth_kind) VALUES ($1, $2, $3, $4) ON CONFLICT (tenant_id, id) DO NOTHING",
        [a.tenant, a.id, a.name ?? a.id, a.auth.kind],
      ),
    );
  }
  for (const t of tenants) {
    const { version } = await withTenantTx(deps.db, t, (c) => registerPolicyVersion(c, t, config, "gate-startup"));
    // Decisions carry the compiled policy's version, so it must be the one just registered (invariant 6).
    if (deps.policy.versionFor(t) !== version) {
      throw new GateError("config_invalid", `The compiled policy does not match the config for tenant ${t}`);
    }
  }
  const callDeps = {
    db: deps.db,
    config,
    keyring: deps.keyring,
    policy: deps.policy,
    pool: deps.catalog.pool,
    tracer,
    metrics,
  };
  const metaDeps = { db: deps.db, config, keyring: deps.keyring, policy: deps.policy };

  const handler = createMcpHandler(
    ({ authInfo }: { authInfo?: AuthInfo }) => {
      const auth = authInfo?.extra?.gate as GateAuth | undefined;
      // M13: the Tasks extension is offered; each request still chooses its tier from its own capabilities.
      const s = new Server({ name: "agent-drafthold", version: VERSION }, {
        capabilities: { tools: {}, extensions: { [TASKS_EXTENSION]: {} } },
      } as ConstructorParameters<typeof Server>[1]);
      s.setRequestHandler("tools/list", async () => {
        if (!auth) throw new GateError("unauthenticated", "missing credentials");
        const { tenantId } = auth.principal;
        // A database failure must not reach the agent as SQL or host text (D13).
        const all = await withTenantTx(deps.db, tenantId, (c) => listCatalog(c, tenantId, config)).catch(() => {
          throw new GateError("transaction_aborted", "The tool list is unavailable right now", { expose: true });
        });
        const visible = all
          .filter((t) => t.listed && (t.status === "active" || config.policy.on_change === "draft"))
          .sort((a, b) => (a.gatedName < b.gatedName ? -1 : a.gatedName > b.gatedName ? 1 : 0));
        return { tools: [...visible.map(exposed), ...META_TOOLS] };
      });
      s.setRequestHandler("tools/call", async (req, ctx) => {
        if (!auth) throw new GateError("unauthenticated", "missing credentials");
        const name = req.params.name;
        if (META_NAMES.has(name)) {
          // Internal errors become a fixed message, never the database's text (M6 D13).
          return handleMetaTool(
            metaDeps,
            auth.principal,
            name,
            (req.params.arguments ?? {}) as Record<string, unknown>,
            ctx.mcpReq.signal,
          ).catch((e: unknown) =>
            e instanceof GateError && e.expose
              ? correctableResult("invalid_argument", e.message)
              : failureResult("unavailable"),
          );
        }
        return handleToolCall(callDeps, {
          principal: auth.principal,
          name,
          arguments: (req.params.arguments ?? {}) as Record<string, unknown>,
          meta: req.params._meta,
          runIdHeader: auth.runIdHeader,
          tasks: wantsTasks(ctx.mcpReq.envelope),
        });
      });
      // M13 D4, D5: the hand-rolled Tasks methods (the SDK has no Tasks runtime; spike S1).
      const TaskParams = z.looseObject({ taskId: z.string() });
      s.setRequestHandler("tasks/get", { params: TaskParams }, async (params) => {
        if (!auth) throw new GateError("unauthenticated", "missing credentials");
        return taskFor(auth.principal, params.taskId, false);
      });
      s.setRequestHandler("tasks/cancel", { params: TaskParams }, async (params) => {
        if (!auth) throw new GateError("unauthenticated", "missing credentials");
        return taskFor(auth.principal, params.taskId, true);
      });
      return s;
    },
    { legacy: "stateless" },
  );

  /** The task for a draft the principal owns; with `cancel`, withdraws it first when still undecided (D5). */
  const taskFor = async (p: Principal, taskId: string, cancel: boolean) => {
    const out = await withTenantTx(deps.db, p.tenantId, async (c) => {
      if (cancel) await withdrawDraft(c, p, taskId, "cancelled by the client (tasks/cancel)");
      const d = await getMyDraft(c, p, taskId);
      return d ? { d, ...(await taskExtras(c, deps.keyring, p.tenantId, d)) } : null;
    }).catch(() => {
      // A database failure never reaches the agent as SQL or host text (M6 D13; review M13).
      throw new GateError("transaction_aborted", "The task is unavailable right now", { expose: true });
    });
    // Another agent's or user's task reads exactly like a missing one (M13 D4).
    if (!out) throw new ProtocolError(-32602, "Unknown task");
    const view = taskView(out.d, {
      url: draftUrl(config.server.public_url, out.d.id),
      now: new Date(),
      ...(out.comment ? { comment: out.comment } : {}),
      ...(out.result ? { result: out.result } : {}),
    });
    return { ...view } as Record<string, unknown>;
  };

  const hosts = allowedHosts(config);
  const app = new Hono();
  const { challenge, metadata, path } = protectedResource(config);
  // Public by design: it holds only the gate's own address and its issuer.
  // The router matches decoded paths, so a public_url path with an escaped character is registered decoded.
  if (metadata) for (const p of [RESOURCE_METADATA, decodeURI(path)]) app.get(p, (c) => c.json(metadata));
  app.all("/mcp", async (c) => {
    const req = c.req.raw;
    const bad = hostHeaderValidationResponse(req, hosts);
    if (bad) return bad;
    const origin = req.headers.get("origin");
    if (origin !== null && !originAllowed(origin, config)) return c.json({ error: "origin not allowed" }, 403);
    let principal: Principal;
    try {
      principal = await deps.authenticator.authenticate(req.headers);
    } catch (e) {
      const unavailable = e instanceof GateError && e.code === "auth_unavailable";
      return c.json(
        { error: unavailable ? "authentication is unavailable, retry later" : "unauthenticated" },
        unavailable ? 503 : 401,
        unavailable ? {} : { "WWW-Authenticate": challenge },
      );
    }
    const gate: GateAuth = { principal, runIdHeader: req.headers.get(RUN_ID_HEADER) };
    // The token stays out of authInfo: nothing past this point needs it (gate invariant 11).
    const authInfo: AuthInfo = { token: "", clientId: principal.agentId, scopes: [], extra: { gate } };
    return handler.fetch(req, { authInfo });
  });
  // The decision API (M8): approver credentials only.
  const onApproved = deps.executor
    ? (t: string, id: DraftId) => {
        // Best effort: the executor's dispatch sweep enqueues anything missed here (M10 D2).
        void deps.executor?.enqueue(t, id).catch(() => {});
      }
    : undefined;
  const onRetry = deps.executor
    ? (t: string, id: DraftId, n: number) => {
        // Best effort; a retry that was not started is left in_flight and found by the stuck sweep (M11 D7).
        void deps.executor?.retry(t, id, n).catch(() => {});
      }
    : undefined;
  mountApi(app, {
    db: deps.db,
    config,
    keyring: deps.keyring,
    policy: deps.policy,
    tracer,
    metrics,
    ...(onApproved ? { onApproved } : {}),
    ...(onRetry ? { onRetry } : {}),
  });
  // The approval UI (M9): approver sessions only.
  mountUi(app, {
    connections: deps.catalog.connections,
    // A new sign-in shows the upstream's tools at once; a failure waits for the next regular listing.
    onConnected: (t, u) => void deps.catalog.refresh(t, u).catch(() => {}),
    db: deps.db,
    config,
    keyring: deps.keyring,
    policy: deps.policy,
    tracer,
    metrics,
    ...(onApproved ? { onApproved } : {}),
    ...(onRetry ? { onRetry } : {}),
  });
  return { app, close: () => handler.close() };
}
