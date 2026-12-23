import { AsyncLocalStorage } from "node:async_hooks";
import { type GateConfig, GateError } from "@drafthold/core";
import {
  type CallToolResult,
  Client,
  type ClientOptions,
  type JSONRPCMessage,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  type StandardSchemaV1,
  StreamableHTTPClientTransport,
  type Transport,
} from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Connections } from "../connections/index.ts";
import { VERSION } from "../version.ts";
import { INVALID_TOOL_META_KEY, MAX_TOOLS_PER_UPSTREAM, RAW_TOOL_META_KEY } from "./limits.ts";
import type { UpstreamConfig } from "./store.ts";
import type { Tool } from "./types.ts";

/** A tool call sent upstream. No caller headers or tokens can be passed (M4 D11). */
export interface UpstreamCall {
  /**
   * The catalog's definition of the tool (the one that was reviewed and fingerprinted). Its name is the
   * one called, and the SDK mirrors headers from it instead of fetching a fresh, unreviewed listing.
   */
  readonly tool: Tool;
  readonly arguments: Record<string, unknown>;
  /** Sent as `_meta["ai.aatra.gate/idempotency_key"]` (idempotency injection mode `meta`, M10). */
  readonly idempotencyKey?: string;
  /** W3C trace context, sent as `_meta.traceparent` / `_meta.tracestate` (M14). */
  readonly traceparent?: string;
  readonly tracestate?: string;
  /**
   * How long to wait for the result, reset whenever the upstream reports progress (default 10 minutes).
   * The SDK's own 60 s default would cancel a slow tool part-way through its side effect (code review
   * round 9). Set it per tool in M10.
   */
  readonly timeoutMs?: number;
  /**
   * Cap on the whole call, progress or not (default 1 hour), so an upstream that sends progress forever
   * cannot keep a call pending (invariant review round 11).
   */
  readonly totalTimeoutMs?: number;
  /**
   * The sign-in the call was approved for (M20 D9). The call is not sent when the upstream has been connected
   * again since. Without it, the current sign-in is used.
   */
  readonly generation?: number;
  /** The tool only reads, so a call refused with a 401 may be sent once more with a new token (M20 D6). */
  readonly readOnly?: boolean;
}

/** One MCP client per (tenant, upstream), using only operator-configured credentials (M4 D11). */
export interface UpstreamPool {
  /**
   * A fresh listing, never served from the SDK's response cache. Throws `invalid_argument` for an
   * upstream the tenant has not configured and `upstream_unavailable` when the upstream cannot answer.
   */
  listTools(tenantId: string, upstreamId: string): Promise<Tool[]>;
  /**
   * Calls a tool. Throws `invalid_argument` for an unknown upstream and `upstream_unavailable` when no
   * connection can be made; errors after that (JSON-RPC errors, a broken stream) are thrown as the SDK
   * raised them, for the executor to classify (M10).
   */
  callTool(tenantId: string, upstreamId: string, call: UpstreamCall): Promise<CallToolResult>;
  /**
   * Makes sure the upstream's sign-in is good for a while before an approved call is claimed (M20 D6). Throws
   * `connection_required`, `connection_changed` or `upstream_unavailable`; does nothing without OAuth.
   */
  prepare(tenantId: string, upstreamId: string, generation?: number): Promise<void>;
  /** Closes every client. */
  close(): Promise<void>;
}

/** Options for `createUpstreamPool`. */
export interface UpstreamPoolOptions {
  /** Deadline for one whole listing, all pages included (code review round 5). Default 120 s. */
  readonly listTimeoutMs?: number;
  /** Called when an upstream says its tool list changed (M4 D12). */
  readonly onListChanged?: (tenantId: string, upstreamId: string) => void;
  /** Where OAuth upstreams get their tokens (M20). Without it they are unavailable. */
  readonly connections?: Connections;
}

const CLIENT_INFO = { name: "agent-drafthold", version: VERSION };

function key(tenantId: string, upstreamId: string): string {
  return `${tenantId}\0${upstreamId}`;
}

function unavailable(upstreamId: string): GateError {
  // No cause and no URL: SDK and fetch errors can quote the endpoint, which may carry secrets.
  return new GateError("upstream_unavailable", `Upstream ${upstreamId} is unavailable; try again later`, {
    expose: true,
  });
}

/** Set while a call that only reads is being sent, so that it may be sent again after a refresh. */
const mayResend = new AsyncLocalStorage<boolean>();

/** Whether a request body may be sent a second time: anything but a tool call, unless that call only reads. */
function resendable(body: unknown): boolean {
  if (mayResend.getStore() === true) return true;
  if (body === undefined || body === null) return true;
  try {
    const m = JSON.parse(String(body)) as unknown;
    return (Array.isArray(m) ? m : [m]).every((x) => (x as { method?: unknown }).method !== "tools/call");
  } catch {
    return false;
  }
}

/** How long a token must still last when a request is sent, and when an approved call is prepared (M20 D6). */
const SEND_VALID_MS = 30_000;
const PREPARE_VALID_MS = 120_000;

/** `fetch` with the upstream's OAuth token. `onRefused` hears why a request was not sent or was refused. */
function signedFetch(
  up: HttpUpstream,
  generation: number,
  connections: Connections,
  onRefused: (e: GateError) => void,
) {
  const { origin } = new URL(up.url);
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    try {
      const url = new URL(input);
      // Redirects are followed on the same origin only; the token goes nowhere else whatever the SDK does.
      if (url.origin !== origin) throw unavailable(up.id);
      const send = (token: string) => {
        const headers = new Headers(init?.headers);
        headers.set("authorization", `Bearer ${token}`);
        return fetch(url, { ...init, headers });
      };
      const token = await connections.accessToken(up.tenant, up.id, { generation, minValidMs: SEND_VALID_MS });
      let res = await send(token);
      if (res.status === 401 && resendable(init?.body)) {
        await res.body?.cancel().catch(() => {});
        const want = { generation, minValidMs: SEND_VALID_MS, refused: token };
        res = await send(await connections.accessToken(up.tenant, up.id, want));
      }
      if (res.status !== 401 && res.status !== 403) return res;
      // A refused write is over, but the next call should not meet the same dead token (review M20).
      if (res.status === 401 && !resendable(init?.body)) {
        connections
          .accessToken(up.tenant, up.id, { generation, minValidMs: SEND_VALID_MS, refused: token })
          .catch(() => {});
      }
      await res.body?.cancel().catch(() => {});
      throw new GateError("upstream_unauthorized", `Upstream ${up.id} refused the gate's sign-in`, { expose: true });
    } catch (e) {
      if (e instanceof GateError) onRefused(e);
      throw e;
    }
  };
}

type HttpUpstream = Extract<UpstreamConfig, { transport: "http" }>;

/** The transport for an upstream. Only operator config reaches it (M4 D11, gate invariant 11). */
function transportFor(up: UpstreamConfig, signed?: ReturnType<typeof signedFetch>): Transport {
  if (up.transport === "stdio") {
    // No shell; the child sees only the SDK's safe variables (PATH, HOME, ...) plus the configured env.
    return new StdioClientTransport({
      command: up.command,
      args: up.args,
      env: { ...getDefaultEnvironment(), ...up.env },
      // The child's stderr is not mixed into the gate's own output, where it could pass for gate log lines
      // (code review round 11). M14 routes it through the gate's logger, labelled.
      stderr: "ignore",
    });
  }
  const headers: Record<string, string> =
    up.auth.mode === "service_token" ? { authorization: `Bearer ${up.auth.token}` } : {};
  // Same-origin redirects only, so the service token is never sent to another host.
  return new StreamableHTTPClientTransport(new URL(up.url), {
    requestInit: { headers },
    redirectPolicy: "same-origin",
    // No auth provider is given to the SDK: with one, it would send a refused write again (M20 D6).
    ...(signed ? { fetch: signed } : {}),
  });
}

/** `_meta` key on the single placeholder that stands for a page over the tool cap. */
const TOO_MANY_META_KEY = "ai.aatra.gate/too_many_tools";

/** Longest delay a Node timer honours. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** True for a delay Node's timers honour as given (code review round 10). */
function validTimerMs(ms: number): boolean {
  return Number.isInteger(ms) && ms >= 1 && ms <= MAX_TIMER_MS;
}

/**
 * The `_meta` sent upstream, built only from typed fields the gate sets. There is no input through which
 * caller metadata, or a forged gate key, could reach an upstream (gate invariant 11; reviews round 10-11).
 */
function upstreamMeta(call: UpstreamCall): Record<string, string> | undefined {
  const meta: Record<string, string> = {};
  if (call.idempotencyKey !== undefined) meta["ai.aatra.gate/idempotency_key"] = call.idempotencyKey;
  if (call.traceparent !== undefined) meta.traceparent = call.traceparent;
  if (call.tracestate !== undefined) meta.tracestate = call.tracestate;
  return Object.keys(meta).length > 0 ? meta : undefined;
}

/** Default cap on a whole call, progress or not (invariant review round 11). */
const DEFAULT_CALL_TOTAL_TIMEOUT_MS = 60 * 60 * 1000;

/** Consecutive timeouts with no success in between after which a connection is retired (round 10). */
const MAX_CONSECUTIVE_TIMEOUTS = 3;

/** Default wait for a tool result: long, because a client-side timeout cancels a call mid-way (round 9). */
const DEFAULT_CALL_TIMEOUT_MS = 10 * 60 * 1000;

/** Most `tools/list` ids awaiting a reply that the screen remembers. */
const MAX_PENDING_LIST_IDS = 256;

/** The key a JSON-RPC id is matched by, as the SDK does (`Number(id)`). */
function idKey(id: string | number): string {
  return String(Number(id));
}

/**
 * Wraps a transport so that, in each `tools/list` reply, every tool is replaced by a minimal placeholder
 * that carries the original as a JSON string under `_meta[RAW_TOOL_META_KEY]`. The SDK checks whole
 * pages against its own, era-specific schema (with recursive checks that a deep enough tool overflows),
 * so any tool it dislikes would fail the listing and hide changes to every other tool. With this, the
 * SDK only ever sees placeholders, and the catalog checks each original tool itself (store.ts), one at a
 * time (review rounds 2 and 3). Exported for tests only.
 */
export function screenToolLists(inner: Transport): Transport {
  const listIds = new Set<string>();
  const screen = (msg: JSONRPCMessage): JSONRPCMessage => {
    const m = msg as { id?: string | number; method?: unknown; result?: { tools?: unknown }; error?: unknown };
    // Only a response (result or error, no method) answers our request; a request from the server may
    // reuse the same id (code review round 3).
    const isResponse = m.method === undefined && (m.result !== undefined || m.error !== undefined);
    // Ids are matched the way the SDK matches them, by number: it accepts "5" and "05" as the answer to
    // request 5 (review rounds 4 and 5).
    if (!isResponse || m.id === undefined || !listIds.has(idKey(m.id))) return msg;
    listIds.delete(idKey(m.id));
    const tools = m.result?.tools;
    if (!Array.isArray(tools)) return msg;
    // The SDK checks the reply before the pool sees it: a null or empty last-page cursor would fail that
    // check, so it is removed here (code review round 8).
    const { nextCursor, ...rest } = m.result as { nextCursor?: unknown; [k: string]: unknown };
    // Only null and "" are removed; any other non-string value is passed on, so the listing still fails
    // instead of ending early and making later pages look removed (invariant review round 9).
    const result = nextCursor === null || nextCursor === "" ? rest : { ...rest, nextCursor };
    // An oversized page is refused before any entry is encoded (code review round 8).
    if (tools.length > MAX_TOOLS_PER_UPSTREAM) {
      const refused = [{ name: "", inputSchema: { type: "object" }, _meta: { [TOO_MANY_META_KEY]: true } }];
      return { ...m, result: { ...result, tools: refused } } as unknown as JSONRPCMessage;
    }
    const screened = tools.map((t: unknown) => {
      // The upstream's `_meta` is never used (D1), so it is dropped before encoding; a deep one could
      // otherwise make the tool unrecoverable (invariant review round 5).
      const entry =
        t !== null && typeof t === "object" && !Array.isArray(t)
          ? Object.fromEntries(Object.entries(t).filter(([k]) => k !== "_meta"))
          : t;
      let raw: string | null = null;
      try {
        // A non-finite number would silently become null, hiding a change; such a tool is unrecoverable
        // instead (review round 4). Too deep to serialise is unrecoverable too.
        raw =
          JSON.stringify(entry, (_k, v: unknown) => {
            if (typeof v === "number" && !Number.isFinite(v)) throw new Error("non-finite number");
            return v;
          }) ?? null;
      } catch {
        raw = null;
      }
      const name = t !== null && typeof t === "object" ? (t as { name?: unknown }).name : undefined;
      // The real name is kept, so an unrecoverable entry still matches its stored tool.
      return {
        name: typeof name === "string" ? name : "",
        inputSchema: { type: "object" },
        _meta: { [RAW_TOOL_META_KEY]: raw },
      };
    });
    return { ...m, result: { ...result, tools: screened } } as unknown as JSONRPCMessage;
  };
  return new Proxy(inner, {
    get(target, prop) {
      if (prop === "send") {
        return (message: JSONRPCMessage, options?: unknown) => {
          const r = message as { method?: unknown; id?: string | number };
          if (r.method === "tools/list" && r.id !== undefined) {
            listIds.add(idKey(r.id));
            // Ids of requests that never got a reply (aborted, timed out) are dropped oldest first, so
            // the set stays small on a long-lived connection (code review round 7).
            if (listIds.size > MAX_PENDING_LIST_IDS) {
              const oldest = listIds.values().next().value;
              if (oldest !== undefined) listIds.delete(oldest);
            }
          }
          return (target.send as (m: JSONRPCMessage, o?: unknown) => Promise<void>)(message, options);
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
    set(target, prop, value) {
      if (prop === "onmessage" && typeof value === "function") {
        target.onmessage = (message: JSONRPCMessage, extra?: unknown) =>
          (value as (m: JSONRPCMessage, e?: unknown) => void)(screen(message), extra);
        return true;
      }
      return Reflect.set(target, prop, value, target);
    },
  });
}

/** Most `tools/list` pages read before the listing is refused as `upstream_invalid` (M4 D8). */
const MAX_LIST_PAGES = 64;

interface RawPage {
  tools: unknown[];
  nextCursor?: string;
}

// The SDK checks a whole `tools/list` page against the spec in one go, so one malformed tool would fail
// the listing and hide changes to every other tool. Pages are read with this loose schema instead, and
// each tool is checked on its own by the catalog (review round 2). Unknown fields are kept, so they count
// in the fingerprint (D1).
/** Exported for tests only. */
export const LOOSE_PAGE: StandardSchemaV1<unknown, RawPage> = {
  "~standard": {
    version: 1,
    vendor: "agent-drafthold",
    validate(value) {
      if (value === null || typeof value !== "object" || !Array.isArray((value as { tools?: unknown }).tools)) {
        return { issues: [{ message: "tools/list result has no tools array" }] };
      }
      const v = value as { tools: unknown[]; nextCursor?: unknown };
      // null is sent by some servers on the last page; it means the same as no cursor (code review round 6).
      if (v.nextCursor != null && typeof v.nextCursor !== "string") {
        return { issues: [{ message: "nextCursor is not a string" }] };
      }
      // An empty cursor also means the last page (code review round 7).
      return {
        value:
          typeof v.nextCursor === "string" && v.nextCursor !== ""
            ? { tools: v.tools, nextCursor: v.nextCursor }
            : { tools: v.tools },
      };
    },
  },
};

/** A connected client and how many requests are using it. */
interface Conn {
  readonly client: Client;
  inFlight: number;
  /** Timeouts in a row with no successful request in between. */
  timeouts: number;
  /** Set when the pool stopped handing it out; it closes once `inFlight` reaches zero. */
  retired: boolean;
}

/**
 * The original tool from a placeholder, or an invalid-tool marker when it cannot be recovered. Throws
 * `upstream_invalid` for a reply that was not screened or a page over the tool cap. Exported for tests only.
 */
export function unwrapTool(placeholder: unknown): unknown {
  const p = placeholder as { name?: unknown; _meta?: Record<string, unknown> } | null;
  // Every entry of a reply we screened carries the key; one without it means the reply was not
  // screened, so the listing cannot be trusted at all (review round 4).
  if (p?._meta?.[TOO_MANY_META_KEY] === true) {
    throw new GateError(
      "upstream_invalid",
      `A tools/list page held more than ${MAX_TOOLS_PER_UPSTREAM} tools; the catalog was not changed`,
    );
  }
  if (p === null || typeof p !== "object" || !p._meta || !Object.hasOwn(p._meta, RAW_TOOL_META_KEY)) {
    throw new GateError("upstream_invalid", "A tools/list reply could not be screened; the catalog was not changed");
  }
  const raw = p._meta[RAW_TOOL_META_KEY];
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      // Fall through to the marker.
    }
  }
  // An empty placeholder name means the original had no string name: the marker then has none either, so
  // the catalog reports it by position instead of merging it under "" (invariant review round 8).
  const marker = { inputSchema: { type: "object" }, _meta: { [INVALID_TOOL_META_KEY]: true } };
  return typeof p.name === "string" && p.name !== "" ? { name: p.name, ...marker } : marker;
}

function withoutOutputSchema(tool: Tool): Tool {
  const { outputSchema: _ignored, ...rest } = tool;
  return rest as Tool;
}

/**
 * True for an error that means the request was never sent: the SDK's `NotConnected`, or the plain
 * `Error("Not connected")` its protocol layer throws for a client without a transport (invariant review
 * round 6). Exported for tests only.
 */
export function isNotSent(e: unknown): boolean {
  if (e instanceof SdkError) return e.code === SdkErrorCode.NotConnected;
  return e instanceof Error && !(e instanceof ProtocolError) && e.message === "Not connected";
}

/**
 * True for an error that may mean the connection is broken, so it is retired. Errors the upstream answered
 * with, refusals of a listing's content (GateError) and result-shape checks keep it (code review round 7).
 */
function breaksConnection(e: unknown): boolean {
  if (isServerAnswer(e) || e instanceof GateError) return false;
  // A timeout (the SDK's, or our own deadline's abort) says nothing about the connection itself; a real
  // breakage closes the transport and is handled by onclose (code review round 9).
  return !(e instanceof SdkError && e.code === SdkErrorCode.RequestTimeout);
}

// SDK errors raised after the upstream answered (a malformed or unsupported result, an input request the
// gate cannot fulfil): the connection itself is fine (invariant review round 11).
const ANSWERED_SDK_CODES: ReadonlySet<string> = new Set([
  SdkErrorCode.InvalidResult,
  SdkErrorCode.UnsupportedResultType,
  SdkErrorCode.CapabilityNotSupported,
  SdkErrorCode.InputRequiredRoundsExceeded,
]);

/** True for an error that follows an answer from the upstream: the connection itself is fine. */
function isServerAnswer(e: unknown): boolean {
  return e instanceof ProtocolError || (e instanceof SdkError && ANSWERED_SDK_CODES.has(e.code));
}

/**
 * Creates the pool. Nothing connects until first use. After a transport failure (or a closed
 * connection) the client is retired: new work gets a new connection, and the old one is closed only once
 * the requests still using it have settled, so a failed listing never aborts a call in flight (invariant
 * review F3; code review CR-4).
 */
export function createUpstreamPool(config: GateConfig, opts: UpstreamPoolOptions = {}): UpstreamPool {
  const upstreams = new Map(config.upstreams.map((u) => [key(u.tenant, u.id), u]));
  const conns = new Map<string, Promise<Conn>>();
  const listTimeoutMs = opts.listTimeoutMs ?? 120_000;
  if (!validTimerMs(listTimeoutMs)) {
    throw new GateError("invalid_argument", `listTimeoutMs must be a whole number from 1 to ${MAX_TIMER_MS}`, {
      expose: true,
    });
  }
  const all = new Set<Conn>();
  // Transports still in their handshake. close() closes these directly: the SDK's client.close() does
  // nothing until the handshake has finished (code review round 5).
  const connecting = new Set<Transport>();
  let closed = false;

  function find(tenantId: string, upstreamId: string): UpstreamConfig {
    const up = upstreams.get(key(tenantId, upstreamId));
    if (!up)
      throw new GateError("invalid_argument", "That upstream is not configured for this tenant", { expose: true });
    return up;
  }

  function retire(k: string, p: Promise<Conn>, conn: Conn): void {
    if (conns.get(k) === p) conns.delete(k);
    conn.retired = true;
    if (conn.inFlight === 0) {
      all.delete(conn);
      void conn.client.close().catch(() => {});
    }
  }

  async function connect(up: UpstreamConfig, k: string, generation?: number): Promise<Conn> {
    const onListChanged = opts.onListChanged;
    const options: ClientOptions = {
      versionNegotiation: { mode: "auto" },
      ...(onListChanged
        ? { listChanged: { tools: { autoRefresh: false, onChanged: () => onListChanged(up.tenant, up.id) } } }
        : {}),
    };
    const client = new Client(CLIENT_INFO, options);
    const conn: Conn = { client, inFlight: 0, timeouts: 0, retired: false };
    // Installed before connecting, so a close during the handshake retires the connection too; a closed
    // connection (upstream restart, stdio child exit) is never handed out again (code review rounds 2, 5).
    client.onclose = () => {
      const cur = conns.get(k);
      void cur?.then(
        (c) => {
          if (c === conn && conns.get(k) === cur) conns.delete(k);
        },
        () => {},
      );
      conn.retired = true;
      if (conn.inFlight === 0) all.delete(conn);
    };
    let refused: GateError | undefined;
    const signed =
      generation !== undefined && opts.connections && up.transport === "http"
        ? signedFetch(up, generation, opts.connections, (e) => {
            refused = e;
          })
        : undefined;
    const transport = screenToolLists(transportFor(up, signed));
    connecting.add(transport);
    try {
      await client.connect(transport);
    } catch {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
      throw refused ?? unavailable(up.id);
    } finally {
      connecting.delete(transport);
    }
    if (closed || conn.retired) {
      // The pool closed, or the connection dropped, while it was being made: nothing may use it.
      await client.close().catch(() => {});
      throw unavailable(up.id);
    }
    all.add(conn);
    return conn;
  }

  /** The sign-in to use for an OAuth upstream; undefined for any other (M20). */
  async function signInOf(up: UpstreamConfig, wanted?: number): Promise<number | undefined> {
    if (up.auth.mode !== "oauth") return undefined;
    if (!opts.connections) throw unavailable(up.id);
    return wanted ?? opts.connections.generation(up.tenant, up.id);
  }

  /** Runs `fn` on the upstream's connection, connecting first if needed. */
  async function use<T>(up: UpstreamConfig, fn: (client: Client) => Promise<T>, wanted?: number): Promise<T> {
    const base = key(up.tenant, up.id);
    let generation: number | undefined;
    try {
      generation = await signInOf(up, wanted);
    } catch (e) {
      // Disconnected: nothing opened with the old sign-in stays open (review M20).
      for (const [other, old] of conns) {
        if (other.startsWith(`${base}\0`))
          void old.then(
            (c) => retire(other, old, c),
            () => {},
          );
      }
      throw e;
    }
    // A connection belongs to one sign-in: the upstream's session may too (M20 D9).
    const k = generation === undefined ? base : `${base}\0${generation}`;
    if (generation !== undefined) {
      for (const [other, old] of conns) {
        const was = other.startsWith(`${base}\0`) ? Number(other.slice(base.length + 1)) : generation;
        if (was < generation)
          void old.then(
            (c) => retire(other, old, c),
            () => {},
          );
      }
    }
    let p: Promise<Conn>;
    let conn: Conn;
    // A connection can be retired while a request waits for it; such a request takes a fresh one, so
    // it never runs on a closed client (code review round 2).
    for (;;) {
      if (closed) throw unavailable(up.id);
      const existing = conns.get(k);
      if (existing) {
        p = existing;
      } else {
        const created = connect(up, k, generation);
        p = created;
        conns.set(k, created);
        // A failed connect is forgotten, so the next use tries again.
        created.catch(() => {
          if (conns.get(k) === created) conns.delete(k);
        });
      }
      conn = await p;
      if (closed) throw unavailable(up.id);
      if (!conn.retired) break;
      if (conns.get(k) === p) conns.delete(k);
    }
    conn.inFlight++;
    try {
      const result = await fn(conn.client);
      conn.timeouts = 0;
      return result;
    } catch (e) {
      // A timeout keeps the connection, unless several in a row show a hung upstream whose pipe is still
      // open, so onclose never fires (invariant review round 10).
      const timedOut = e instanceof SdkError && e.code === SdkErrorCode.RequestTimeout;
      if (timedOut) conn.timeouts++;
      // An answer, even an error, proves the upstream is alive (code review round 10).
      else if (isServerAnswer(e)) conn.timeouts = 0;
      if (breaksConnection(e) || (timedOut && conn.timeouts >= MAX_CONSECUTIVE_TIMEOUTS)) retire(k, p, conn);
      throw e;
    } finally {
      conn.inFlight--;
      if (conn.retired && conn.inFlight === 0 && all.delete(conn)) void conn.client.close().catch(() => {});
    }
  }

  /**
   * `use()` for calls: "not connected" means the request was never sent, so it is `upstream_unavailable`
   * like any other failure to connect (code review round 5). Other errors pass through for M10.
   */
  async function useMapped<T>(up: UpstreamConfig, fn: (client: Client) => Promise<T>, wanted?: number): Promise<T> {
    try {
      return await use(up, fn, wanted);
    } catch (e) {
      if (isNotSent(e)) throw unavailable(up.id);
      throw e;
    }
  }

  return {
    async prepare(tenantId, upstreamId, wanted) {
      const up = find(tenantId, upstreamId);
      const generation = await signInOf(up, wanted);
      if (generation === undefined) return;
      await opts.connections?.accessToken(tenantId, upstreamId, { generation, minValidMs: PREPARE_VALID_MS });
    },
    async listTools(tenantId, upstreamId) {
      const up = find(tenantId, upstreamId);
      try {
        // One deadline for the whole listing, handshake and all pages included (code review round 5,
        // invariant review round 6).
        const signal = AbortSignal.timeout(listTimeoutMs);
        const deadline = Date.now() + listTimeoutMs;
        const expired = new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("listing deadline passed")), { once: true });
        });
        expired.catch(() => {});
        const listing = use(up, async (client) => {
          // Without the tools capability the SDK answers with an empty list, which would look like every
          // tool was removed (code review CR-8).
          if (!client.getServerCapabilities()?.tools) throw unavailable(up.id);
          const tools: unknown[] = [];
          let cursor: string | undefined;
          for (let page = 0; ; page++) {
            if (page === MAX_LIST_PAGES) {
              throw new GateError(
                "upstream_invalid",
                `Upstream ${up.id} returned more than ${MAX_LIST_PAGES} pages of tools; the catalog was not changed`,
              );
            }
            // A raw request: never the SDK's response cache, and no whole-page spec check.
            const r = await client.request(
              { method: "tools/list", params: cursor === undefined ? {} : { cursor } },
              LOOSE_PAGE,
              // The SDK's per-request default (60 s) must not cut a page short of the listing deadline
              // (code review round 13): each page gets the time left.
              { signal, timeout: Math.max(1, deadline - Date.now()) },
            );
            // Counted while reading, without spreading a possibly huge page into one call (review round 3).
            for (const t of r.tools) tools.push(t);
            if (tools.length > MAX_TOOLS_PER_UPSTREAM) {
              throw new GateError(
                "upstream_invalid",
                `Upstream ${up.id} listed more than ${MAX_TOOLS_PER_UPSTREAM} tools; the catalog was not changed`,
              );
            }
            cursor = r.nextCursor;
            if (cursor === undefined) break;
          }
          // Unwrap the originals; each is checked by the catalog (store.ts), tool by tool.
          return tools.map(unwrapTool) as Tool[];
        });
        // A listing that loses the race keeps running in the background; its result is dropped.
        listing.catch(() => {});
        return await Promise.race([listing, expired]);
      } catch (e) {
        if (e instanceof GateError) throw e;
        throw unavailable(up.id);
      }
    },
    async callTool(tenantId, upstreamId, call) {
      const up = find(tenantId, upstreamId);
      // Node fires a timer of 0, a negative, NaN, Infinity or more than 2^31-1 ms after about 1 ms, which
      // would cancel every call just after sending it (invariant review round 10).
      for (const [field, t] of [
        ["timeoutMs", call.timeoutMs],
        ["totalTimeoutMs", call.totalTimeoutMs],
      ] as const) {
        if (t !== undefined && !validTimerMs(t)) {
          throw new GateError("invalid_argument", `${field} must be a whole number from 1 to ${MAX_TIMER_MS}`, {
            expose: true,
          });
        }
      }
      const meta = upstreamMeta(call);
      const run = () =>
        useMapped(
          up,
          async (client) =>
            (await client.callTool(
              {
                name: call.tool.name,
                arguments: call.arguments,
                ...(meta ? { _meta: meta } : {}),
              },
              // The reviewed definition, so the SDK neither re-lists and re-sends after a header mismatch nor
              // checks the result against a fresh listing. Without `outputSchema`: an output check could only
              // throw after the upstream ran the call, which would hide a side effect (review round 2).
              {
                toolDefinition: withoutOutputSchema(call.tool),
                timeout: call.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
                resetTimeoutOnProgress: true,
                maxTotalTimeout: call.totalTimeoutMs ?? DEFAULT_CALL_TOTAL_TIMEOUT_MS,
                // The SDK asks for progress, and resets the timeout on it, only when a handler is given
                // (invariant review round 10).
                onprogress: () => {},
              },
            )) as CallToolResult,
          call.generation,
        );
      return mayResend.run(call.readOnly === true, run);
    },
    async close() {
      closed = true;
      conns.clear();
      const open = [...all].map((c) => c.client);
      const handshaking = [...connecting];
      all.clear();
      connecting.clear();
      await Promise.all([
        ...open.map((c) => c.close().catch(() => {})),
        ...handshaking.map((t) => t.close().catch(() => {})),
      ]);
    },
  };
}
