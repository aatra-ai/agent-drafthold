// An in-process upstream MCP server over HTTP for catalog and pool tests. The tool list can be changed
// at any time, every HTTP request is recorded (method, URL, headers, body), and tool calls are logged.
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import type { Tool } from "@modelcontextprotocol/client";
import { createMcpHandler, ProtocolError, Server } from "@modelcontextprotocol/server";

/** One HTTP request the fake upstream received. */
export interface SeenRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

/** Answers a request before the MCP server sees it, or returns null to let it through. */
export type Intercept = (req: SeenRequest) => { status: number; headers: Record<string, string>; body: string } | null;

/** A running fake upstream. */
export interface FakeUpstream {
  readonly url: string;
  readonly seen: SeenRequest[];
  readonly calls: Array<{ name: string; arguments: unknown; _meta?: unknown }>;
  /** Replaces the tool list. With `notify`, also publishes `tools/list_changed`. */
  setTools(tools: Tool[], opts?: { notify?: boolean }): void;
  /**
   * Adds one tool, given as JSON text, to every `tools/list` answer, spliced in as the answer is written. For a
   * tool this server could not serialise itself: with a small stack the SDK overflows on a very deep one and
   * never answers, which would test the fake instead of the gate.
   */
  addRawTool(json: string): void;
  /** Changes the `tools/list` delay from now on. */
  setListDelay(ms: number): void;
  /** Makes `tools/list` answer with a JSON-RPC error while other methods keep working. */
  failLists(fail: boolean): void;
  /** Makes every request fail with HTTP 503 (or recover). */
  setDown(down: boolean): void;
  /** From now on, every tools/call answers with an `isError` result, a JSON-RPC error, or normally (null). */
  failCalls(mode: "isError" | "jsonrpc" | null): void;
  /** Adds this `structuredContent` to every successful tools/call result (null for none). */
  setStructured(value: Record<string, unknown> | null): void;
  /**
   * Breaks the connection on tools/call of these tools: `before` the upstream sees it (nothing happens), or
   * `after` it ran (the effect happened, the answer is lost). Both look like a broken stream to the caller.
   */
  dropCalls(mode: { before?: string[]; after?: string[]; once?: boolean }): void;
  /** Answers tools/call itself when it returns a result (e.g. a search over earlier calls); null removes it. */
  setCallHandler(
    fn: ((name: string, args: Record<string, unknown>, calls: FakeUpstream["calls"]) => unknown) | null,
  ): void;
  /** Puts a guard in front of the server, such as one that asks for a token (M20). */
  intercept(fn: Intercept | null): void;
  close(): Promise<void>;
}

/** A tool definition with a JSON-schema input, for tests. */
export function fakeTool(name: string, over: Partial<Tool> = {}): Tool {
  return { name, description: `${name} tool`, inputSchema: { type: "object", properties: {} }, ...over };
}

/** Options for `startFakeUpstream`. */
export interface FakeUpstreamOptions {
  /** Adds a SEP-2549 cache hint to `tools/list`. */
  readonly listTtlMs?: number;
  /** Ends the (single) page with `nextCursor: null`, as some servers do. */
  readonly nullCursor?: boolean;
  /** Sends this value as `nextCursor` (to test malformed cursors). */
  readonly rawCursor?: unknown;
  /** Delays every `tools/list` answer. */
  readonly listDelayMs?: number;
  /** While a call is delayed, sends `notifications/progress` this often (when the caller asked for it). */
  readonly progressEveryMs?: number;
  /** Delays every `tools/call` answer. */
  readonly callDelayMs?: number;
  /** Serves without the `tools` capability (as a misconfigured or restarting server might). */
  readonly noToolsCapability?: boolean;
  /** Answers the first `tools/call` with JSON-RPC error -32020 (header mismatch), after recording it. */
  readonly headerMismatchOnce?: boolean;
}

/** Starts a fake upstream on 127.0.0.1 with the given tools. */
export async function startFakeUpstream(initial: Tool[], opts: FakeUpstreamOptions = {}): Promise<FakeUpstream> {
  let tools = initial;
  let down = false;
  let listsFail = false;
  let callFail: "isError" | "jsonrpc" | null = null;
  let structured: Record<string, unknown> | null = null;
  let dropBefore = new Set<string>();
  let dropAfter = new Set<string>();
  let dropOnce = false;
  let callHandler: ((name: string, args: Record<string, unknown>, c: FakeUpstream["calls"]) => unknown) | null = null;
  let listDelayMs = opts.listDelayMs ?? 0;
  let rawTool: string | null = null;
  let guard: Intercept | null = null;
  const seen: SeenRequest[] = [];
  const calls: FakeUpstream["calls"] = [];
  const handler = createMcpHandler(() => {
    const s = new Server(
      { name: "fake-upstream", version: "1.0.0" },
      { capabilities: opts.noToolsCapability ? {} : { tools: { listChanged: true } } },
    );
    if (opts.noToolsCapability) return s;
    s.setRequestHandler("tools/list", async () => {
      if (listsFail) throw new Error("listing failed");
      if (listDelayMs) await new Promise((r) => setTimeout(r, listDelayMs));
      if (opts.nullCursor) return { tools, nextCursor: null } as unknown as { tools: Tool[] };
      if (opts.rawCursor !== undefined) return { tools, nextCursor: opts.rawCursor } as unknown as { tools: Tool[] };
      return opts.listTtlMs === undefined ? { tools } : { tools, ttlMs: opts.listTtlMs, cacheScope: "public" as const };
    });
    s.setRequestHandler("tools/call", async (req, ctx) => {
      const token = (req.params._meta as { progressToken?: string | number } | undefined)?.progressToken;
      if (opts.callDelayMs && opts.progressEveryMs && token !== undefined) {
        const until = Date.now() + opts.callDelayMs;
        for (let n = 1; Date.now() < until; n++) {
          await new Promise((r) => setTimeout(r, opts.progressEveryMs));
          await ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken: token, progress: n } });
        }
      } else if (opts.callDelayMs) await new Promise((r) => setTimeout(r, opts.callDelayMs));
      if (opts.headerMismatchOnce && calls.length === 0) {
        calls.push({ name: req.params.name, arguments: req.params.arguments });
        throw new ProtocolError(-32020, "header mismatch");
      }
      // The SDK adds progressToken itself (the pool asks for progress); it is not part of the call.
      const { progressToken: _token, ...meta } = (req.params._meta ?? {}) as Record<string, unknown>;
      calls.push({
        name: req.params.name,
        arguments: req.params.arguments,
        ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
      });
      if (callHandler) {
        const custom = callHandler(req.params.name, (req.params.arguments ?? {}) as Record<string, unknown>, calls);
        if (custom !== undefined) return custom as { content: [] };
      }
      if (callFail === "jsonrpc") throw new ProtocolError(-32602, "rejected by the fake upstream");
      if (callFail === "isError") return { content: [{ type: "text", text: "refused" }], isError: true };
      return {
        content: [{ type: "text", text: `called ${req.params.name}` }],
        ...(structured ? { structuredContent: structured } : {}),
      };
    });
    return s;
  });

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
    const stopped = guard?.(seen.at(-1) as SeenRequest);
    if (stopped) {
      res.writeHead(stopped.status, stopped.headers).end(stopped.body);
      return;
    }
    if (down) {
      res.writeHead(503).end();
      return;
    }
    const callName = /"method":"tools\/call"/.test(body) ? (/"name":"([^"]+)"/.exec(body)?.[1] ?? "") : "";
    if (callName && dropBefore.has(callName)) {
      if (dropOnce) dropBefore.delete(callName);
      res.socket?.destroy();
      return;
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers.set(k, v);
      else if (Array.isArray(v)) for (const x of v) headers.append(k, x);
    }
    const request = new Request(`http://127.0.0.1${req.url ?? "/"}`, {
      method: req.method ?? "GET",
      headers,
      ...(req.method === "GET" || req.method === "HEAD" ? {} : { body }),
    });
    const response = await handler.fetch(request);
    if (callName && dropAfter.has(callName)) {
      if (dropOnce) dropAfter.delete(callName);
      await response.text().catch(() => "");
      res.socket?.destroy();
      return;
    }
    if (rawTool !== null && /"method":"tools\/list"/.test(body)) {
      const text = (await response.text()).replace('"tools":[', () => `"tools":[${rawTool},`);
      const { "content-length": _length, ...rest } = Object.fromEntries(response.headers.entries());
      res.writeHead(response.status, rest).end(text);
      return;
    }
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    if (!response.body) {
      res.end();
      return;
    }
    // Stream (subscriptions/listen keeps an SSE stream open).
    const reader = response.body.getReader();
    req.on("close", () => void reader.cancel().catch(() => {}));
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
      }
    } catch {
      // Client went away.
    }
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    seen,
    calls,
    setTools(next, opts = {}) {
      tools = next;
      if (opts.notify) handler.notify.toolsChanged();
    },
    addRawTool(json) {
      rawTool = json;
    },
    setListDelay(ms) {
      listDelayMs = ms;
    },
    failLists(f) {
      listsFail = f;
    },
    failCalls(mode) {
      callFail = mode;
    },
    setStructured(value) {
      structured = value;
    },
    dropCalls(mode) {
      dropBefore = new Set(mode.before ?? []);
      dropAfter = new Set(mode.after ?? []);
      dropOnce = mode.once === true;
    },
    setCallHandler(fn) {
      callHandler = fn;
    },
    intercept(fn) {
      guard = fn;
    },
    setDown(d) {
      down = d;
    },
    async close() {
      await handler.close();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
