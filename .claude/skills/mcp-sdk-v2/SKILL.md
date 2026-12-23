---
name: mcp-sdk-v2
description: How agent-drafthold uses the MCP TypeScript SDK v2 (low-level Server, Hono adapter, stateless and legacy eras, Tasks hand-rolled) and how to test with a fake upstream and a real client. Use when touching packages/gate/server, catalog, tiers, or MCP tests.
---

# MCP SDK v2

**Status: confirmed by spike S1 (`docs/spikes/S1.md`) on SDK 2.4.0.** For anything not listed below, check the installed `.d.ts` in `node_modules/@modelcontextprotocol/*/dist`; do not write SDK calls from memory.

## Decisions (fixed)
- Packages `@modelcontextprotocol/server` and `@modelcontextprotocol/client` 2.4.x (Apache-2.0, noted in NOTICE).
- Use the **low-level `Server`**, not the high-level helper: we forward arbitrary upstream tools.
- Serve both eras: 2026-07-28 stateless (capabilities in `_meta` on every request, no session id) and legacy stateless.
- Read client capabilities from **each request**, never cache per connection.
- Tasks (`io.modelcontextprotocol/tasks`) is served by our own thin layer behind `TaskTier` interface; the SDK has no server-side Tasks yet (issue #2189). Never return `input_required` for approvals.
- `_meta` keys we own use the prefix `ai.aatra.gate/`.
- **Tool names use underscores only.** Claude Code rewrites `.` to `_`, so `gate_draft_status` would surface as `gate_draft_status`. Our tools: `gate_draft_status`, `gate_draft_wait`, `gate_list_my_drafts`, `gate_withdraw_draft`, `gate_revise_draft`. Upstream tools are namespaced `<upstream>__<tool>`.
- Strip the upstream's `_meta["io.modelcontextprotocol/serverInfo"]` from results we forward.

## Testing
- **Fake upstream:** `test/fakes/upstream.ts` builds an in-process MCP server with configurable tools, annotations, latency, failures (JSON-RPC error, `isError`, dropped stream after receiving) and a call log. Tests assert on the call log to prove "upstream received nothing" or "exactly once".
- **Real client:** integration tests use the SDK client against the gate's Hono app over the in-memory or HTTP transport, not hand-written JSON-RPC, except for tests that deliberately send malformed or legacy-era requests.
- **Client matrix (V9):** recorded sessions under `test/clients/` replayed through the cassette kit.

## Confirmed API (SDK 2.4.0)
- Serve both eras: `createMcpHandler(factory, { legacy: "stateless", onerror })` returns `{ fetch, close, notify, bus }`; mount `app.all("/mcp", c => handler.fetch(c.req.raw, { authInfo }))`. The factory gets `{ era, authInfo?, requestInfo? }` and returns a fresh `Server` per request.
- `createMcpHandler` does **no** Host/Origin checks and **no** token verification. Put `hostHeaderValidationResponse` / `originValidationResponse` (or `@modelcontextprotocol/hono` middleware) and our own auth in front, and pass `authInfo`.
- `new Server(info, { capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/tasks": {} } } })`. `Server` is marked deprecated in favour of `McpServer`, but proxying arbitrary tools needs it.
- Spec handlers: `s.setRequestHandler("tools/list" | "tools/call", async (req, ctx) => ...)`. Custom methods: `s.setRequestHandler("tasks/get", { params: zodSchema }, async (params, ctx) => ...)`.
- Per-request client capabilities: `ctx.mcpReq.envelope?.[CLIENT_CAPABILITIES_META_KEY]`; caller `_meta` in `ctx.mcpReq._meta`; cancellation in `ctx.mcpReq.signal`.
- `tools/call` may return `{ resultType: "task", taskId, status, ... }`; the SDK passes it through (only for `tools/call`) and adds `content: []`. No Tasks runtime exists in the SDK; its `Task*` types are the deprecated 2025-11-25 vocabulary.
- Upstream client: `new Client(info, { versionNegotiation: { mode: "auto" } })` (default is legacy), `connect(new StreamableHTTPClientTransport(url))`, `listTools()`, `callTool({ name, arguments })`.
- Claude Code 2.1.330 in `claude -p` speaks the modern era but does **not** declare Tasks (feature flag, defaults on only for the interactive CLI; kill switch `CLAUDE_CODE_DISABLE_MCP_TASKS`). The text tier is the default.
