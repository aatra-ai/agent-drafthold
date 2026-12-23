// A gate served over HTTP on 127.0.0.1 with an in-memory span exporter, and a real SDK client to talk to it.
import type { AddressInfo } from "node:net";
import type { GateConfig } from "@drafthold/core";
import { compilePolicy } from "@drafthold/policy";
import { serve } from "@hono/node-server";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { MeterProvider, MetricReader, type ResourceMetrics } from "@opentelemetry/sdk-metrics";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import type { JWTVerifyGetKey } from "jose";
import type pg from "pg";
import {
  type Catalog,
  createAuthenticator,
  createCatalog,
  createExecutor,
  type DeliverDeps,
  type Executor,
} from "../../src/index.ts";
import { createGate, type Gate } from "../../src/server/index.ts";
import { RING } from "../db/fixtures.ts";

/** A served test gate. */
export interface TestGate {
  readonly url: string;
  readonly gate: Gate;
  readonly catalog: Catalog;
  readonly exporter: InMemorySpanExporter;
  /** Collects the gate's metrics now (M14). */
  metrics(): Promise<ResourceMetrics>;
  /** The executor, when started with `opts.executor`. */
  readonly executor?: Executor;
  /** A connected SDK client sending these headers on every request. */
  connect(headers: Record<string, string>): Promise<Client>;
  close(): Promise<void>;
}

/** Options for `startTestGate`. */
export interface TestGateOptions {
  /** Also start an executor (M10) wired to approvals; DBOS uses `<database>_dbos` next to `ownerUrl`. */
  readonly executor?: { readonly ownerUrl: string; readonly executorId?: string; readonly notify?: DeliverDeps };
}

/** Syncs every configured upstream, builds the gate and serves it on an ephemeral port. */
export async function startTestGate(
  db: pg.Pool,
  config: GateConfig,
  jwks?: JWTVerifyGetKey,
  opts: TestGateOptions = {},
): Promise<TestGate> {
  const exporter = new InMemorySpanExporter();
  const tracer = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }).getTracer("test");
  const reader = new TestMetricReader();
  const meter = new MeterProvider({ readers: [reader] }).getMeter("test");
  const catalog = createCatalog({ db, keyring: RING, config });
  for (const u of config.upstreams) {
    // An upstream that needs a sign-in cannot be listed before someone connects it (M20).
    const listed = catalog.refresh(u.tenant, u.id);
    await (u.auth.mode === "oauth" ? listed.catch(() => {}) : listed);
  }
  let executor: Executor | undefined;
  if (opts.executor) {
    const sys = new URL(opts.executor.ownerUrl);
    sys.pathname = `${sys.pathname.replace(/^\//, "")}_dbos`.replace(/^/, "/");
    executor = await createExecutor({
      db,
      config,
      keyring: RING,
      catalog,
      systemDatabaseUrl: sys.toString(),
      executorId: opts.executor.executorId ?? "test-executor",
      sweepEveryMs: 3_600_000,
      tracer,
      meter,
      ...(opts.executor.notify ? { notify: opts.executor.notify } : {}),
    });
  }
  const gate = await createGate({
    db,
    config,
    keyring: RING,
    authenticator: createAuthenticator(config, jwks ? { jwks } : {}),
    catalog,
    policy: compilePolicy(config),
    tracer,
    meter,
    ...(executor ? { executor } : {}),
  });
  const server = serve({ fetch: gate.app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((r) => server.once("listening", () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  const clients: Client[] = [];
  return {
    url,
    gate,
    catalog,
    exporter,
    metrics: async () => (await reader.collect()).resourceMetrics,
    ...(executor ? { executor } : {}),
    async connect(headers) {
      const c = new Client({ name: "test-client", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
      await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
      clients.push(c);
      return c;
    },
    async close() {
      for (const c of clients) await c.close().catch(() => {});
      await new Promise<void>((r) => server.close(() => r()));
      await gate.close();
      await executor?.close();
      await catalog.close();
    },
  };
}

/** A metric reader the tests collect from on demand. */
class TestMetricReader extends MetricReader {
  protected async onShutdown(): Promise<void> {}
  protected async onForceFlush(): Promise<void> {}
}
