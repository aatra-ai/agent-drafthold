# M6: Downstream server and pass-through
Package: `packages/gate` (`src/server`: the Hono app and `/mcp` handler, `tools/list` merge, the `tools/call` pipeline for `auto` and `deny`; `src/telemetry`: span helpers), plus a small change in `gate/src/index.ts`.
Requirements: TOOL-1 (one pipeline for every caller: policy, then execute, then audit), SEC-1 (the agent's token never reaches an upstream: server part), SEC-3/4 (every route authenticated by default), SEC-9 (taint marked after each tainting read). Gate invariants 8, 10, 11, 12, 13, 14.
V-tests fed: **V1** (a read call on a trusted upstream with `readOnlyHint` passes: one `call.passed` audit row with agent, run, user and tenant, and one CLIENT span). Also the V14 marking half (M5 built the policy half).

Branch `m06-server`, cut from `m05-policy` (committed as 647fd1f).

## Purpose
Serve MCP at `/mcp` so a real agent can connect, list the tools it may use and call them through the gate. Each call is authenticated, decided by the M5 policy engine with the run's taint, and then either passed through to the upstream and audited (`auto`) or refused with an error the agent can act on (`deny`). Drafting (`draft`, `confirm`) is M7; until then such calls are refused and never reach an upstream.

## Decisions (mine, for later review)
| # | Decision | Reason |
|---|---|---|
| D1 | **One Hono app**, built by `createGate(deps)`, mounts `/mcp` through the SDK's `createMcpHandler(factory, { legacy: "stateless" })` (both eras, spike S1). `/ui`, `/api` and `/.well-known/oauth-protected-resource` are later modules; any other path is 404. *(Changed in green:)* `createGate(deps)` returns the app; binding a port (`server.listen`, default `127.0.0.1:8080`) is left to the CLI in M15, which also builds the deps from config. Tests serve the app with `@hono/node-server` (a dev dependency). | HLD 5.1, 4; S1 confirmed the adapter |
| D2 | **Authentication in front of the SDK**: Hono middleware calls M3's `authenticate(headers)` for every `/mcp` request before the SDK sees it; failure is HTTP 401 with `WWW-Authenticate: Bearer` and a fixed message (no token, no claim echoed); `auth_unavailable` is 503. The principal goes to the SDK as `authInfo`; the factory reads it from there, never from the body or `_meta`. | SEC-3/4, gate invariant 10; S1: `createMcpHandler` does no auth |
| D3 | **Transport checks** (2026-07-28 rules): `Origin`, when present, must be an allowed origin (`server.public_url`'s origin, or loopback in local mode) else 403; `Host` is validated with the SDK's helper (allowed: `public_url`'s host, plus loopback names when `server.listen` is a loopback address); `Mcp-Method` / `Mcp-Name` headers on a modern-era request must match the JSON-RPC body or the request gets JSON-RPC error -32020. *(Green:)* the SDK 2.4 HTTP entry already does the header check, so the gate adds none; legacy-era requests carry no such headers. | HLD 4 header checks; DNS-rebinding defence for the local bind |
| D4 | **`tools/list`** for a principal: the tenant's catalog (`listCatalog`) tools that are listed, and active (quarantined ones are hidden under `on_change: hide`, shown under `on_change: draft`), ordered by gated name (deterministic); then the `gate_*` meta-tools. Tools a policy would deny for every call are **not** filtered here (that needs arguments); the call is refused instead. Each gated tool is exposed with the upstream's `name` replaced by its gated name, its `description`, `inputSchema`, `title` and `icons` as listed (the upstream's `_meta`, `outputSchema` and `execution` are dropped: the gate answers the call, and an output schema would let a client reject a forwarded result after the upstream ran), annotations set to the gate's own (`readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: true`), and the upstream's annotations under `_meta["ai.aatra.gate/upstream"]`. | HLD 4, 5.1; per-principal lists are allowed by the spec; a call can always become a draft, which is non-destructive and deduplicated |
| D5 | **`gate_*` meta-tools are listed but answer "not available yet"** until M7: `gate_draft_status`, `gate_draft_wait`, `gate_list_my_drafts`, `gate_withdraw_draft`, `gate_revise_draft`, with their final schemas and annotations (HLD 6.1). A call returns `isError: true`, `structuredContent: { error: "not_available" }`. None can approve, reject or edit (invariant 9). | The plan's case "includes `gate_*`"; listing them now fixes the contract and keeps `tools/list` stable across M7 |
| D6 | **The `tools/call` pipeline** (TOOL-1), in order: (1) parse the gated name; an unknown or uncatalogued tool is `deny` from the engine's guard. (2) In one tenant transaction (READ COMMITTED): read the run's taint (`runTaint`, window from `policy.taint_window_seconds`) and the catalog entry; build the engine input with the tool's trust, class, `classSource`, annotations, status and listed flag (M5 requirements CR17-2, CR22-2); decide. (3) Act on the decision. `run_id` comes from M3's `resolveRunId` (attribution only). | One pipeline; M5's requirements on the engine input |
| D7 | **`auto`**: call the upstream with M4's `pool.callTool` (no transaction open during the call), passing only the arguments and the gate's own `_meta` (W3C `traceparent` copied from the caller's `_meta`; nothing else of the caller's). Then, in one tenant transaction: append `call.passed` and, when `taintsRun(tool)` holds, `markRunTainted` in the same transaction (M5 requirements CR19-4, CR32-5). If that transaction fails, the agent gets an error, not the upstream's result (fail closed: an unrecorded tainting read must not let its content out; M5 IR2). The result is forwarded as the upstream returned it, minus `_meta["io.modelcontextprotocol/serverInfo"]`. | Invariant 11 (no agent token upstream; the pool takes no caller headers), SEC-9, S1 note |
| D8 | **`deny`**: no upstream call; append `call.denied`; return `isError: true` with text "This call was not run: <reason>. Policy rule <rule_id>." and `structuredContent: { denied: true, rule_id, reason, retry_allowed: false }`. The reason is the rule's operator-written `reason`, else a fixed sentence. The agent can correct its arguments or stop. | Plan: "deny returns a correctable error"; wording rule (no "guaranteed/secure/prevents") |
| D9 | **`draft` and `confirm` before M7**: refused like `deny` (no upstream call), with `structuredContent: { denied: true, reason: "needs approval, which is not available yet", rule_id, retry_allowed: false }` and audit `call.denied` with `decided: "draft"` or `"confirm"`. Global shadow's `auto` still passes (with its `shadow` record in the audit row). | Fail closed until drafts exist; never pass a call the policy holds |
| D10 | **Audit payloads** (`call.passed`, `call.denied`): `{ tool, upstream_id, decision: { action, rule_id, policy_version, shadow?, observed? }, run_id_source, tainted, args_hash, outcome?, is_error? }` (the run id is the row's `run_id` column), with the principal in the event's actor fields (agent, user, tenant). Arguments and results are **not** in the payload (they would need M7's encrypted store); only `args_hash` (sha256 of canonical args) and, for `call.passed`, `is_error` from the result. | Invariant 13; V1 asks for agent, run, user and tenant |
| D11 | **Spans** via `@opentelemetry/api` (no SDK in the package; the host installs one): a SERVER span `tools/call <gated-name>` per call (`mcp.method.name`, `gen_ai.tool.name`, `ai.aatra.gate.rule_id`, `ai.aatra.gate.outcome`), and for `auto` a CLIENT span `tools/call <upstream-tool>` (`mcp.method.name`, `gen_ai.tool.name`, `gen_ai.operation.name=execute_tool`, `ai.aatra.gate.upstream_id`, `error.type`). The caller's `_meta.traceparent`, when well formed, is the SERVER span's parent; the upstream gets the CLIENT span's `traceparent`. *(Green:)* `jsonrpc.request.id` and `mcp.protocol.version` are left out until the handler context exposes them in a confirmed way. Attribute names live in one module (`telemetry/semconv.ts`). No argument or result values on spans. Tests use `@opentelemetry/sdk-trace-base`'s in-memory exporter. | HLD 5.10; V1 asks for one CLIENT span |
| D12 | **Policy versions at startup**: `createGate` registers the policy version for every configured tenant (`registerPolicyVersion`) before serving, and compiles the policy once. A failure stops startup. | M5 D10: a decision's version must exist in `policy_versions` |
| D13 | **Errors to the agent** never carry stack traces, SQL, tokens or upstream credentials. Upstream failures on an `auto` call come back as `isError: true` with a fixed message and are audited in `call.passed` with `outcome: "upstream_error"` (classification into `failed`/`unknown` is M10's, for drafted calls). | SEC hygiene; M4 D12 note |
| D14 | New dependencies, pinned exactly, each released before 11 Nov 2026 (14 days): `hono` 4.13.17 (7 Nov), `@opentelemetry/api` 1.10.0 (20 Oct); `@modelcontextprotocol/server` 2.4.0 moves from dev to runtime. Dev: `@hono/node-server` 2.1.6 (2 Nov), `@opentelemetry/sdk-trace-base` 2.12.1 (9 Nov). | D1, D11 |

Carried from M5 and settled here: `classSource` and `status` passed in (D6); taint marked in the call's audited READ COMMITTED transaction (D7); a failed mark fails closed (D7). **Not settled here, recorded:** "one agent session must not act on two users' delegations" (M5 IR31-F3). In the stateless era there is no session: each request carries its own credential, and taint is keyed per principal, so a switch between users' delegations is visible only as two principals. M6 records the requirement for M15's agent provisioning (one delegation per agent credential) rather than enforcing it in the server.

## Public interface
```ts
// packages/gate/src/server
export interface GateDeps {
  readonly db: Pool;
  readonly config: GateConfig;
  readonly keyring: Keyring;
  readonly authenticator: Authenticator;   // M3
  readonly catalog: Catalog;               // M4 (its pool is used for calls)
  readonly policy: CompiledPolicy;         // M5
  readonly tracer?: Tracer;                // @opentelemetry/api; defaults to the global tracer
}
export interface Gate { readonly app: Hono; close(): Promise<void> }
export function createGate(deps: GateDeps): Promise<Gate>;                 // D1, D12 (registers policy versions first)
export const META_TOOLS: readonly Tool[];                                   // D5
export function refusalResult(r: { ruleId: string; reason?: string; kind: "deny" | "needs_approval" }): CallToolResult;   // D8, D9
export function metaToolUnavailableResult(name: string): CallToolResult;    // D5
export function failureResult(kind: "upstream_error" | "audit_failed"): CallToolResult;   // D7, D13

// packages/gate/src/telemetry
export const SEMCONV: { readonly MCP_METHOD: "mcp.method.name"; /* ... */ };
```

## Invariants
1. No `tools/call` reaches an upstream unless the policy decision is `auto` (gate invariant 8; D6 to D9).
2. Every `/mcp` request is authenticated before the SDK sees it; the principal comes only from the verified credential (gate invariants 10; SEC-3/4).
3. The agent's token, and any caller header or `_meta` other than `traceparent`, never reach an upstream (gate invariant 11).
4. Every call is audited exactly once: `call.passed` or `call.denied`, in the tenant's chain, with no raw arguments or results (gate invariants 12, 13).
5. A tainting read is marked in the same transaction as its `call.passed`; if that fails, the result is not returned (SEC-9; M5 requirements).
6. Every decision's policy version exists in `policy_versions` (gate invariant 7; D12).
7. Model-facing refusal text never uses "guaranteed", "secure" or "prevents", sets `retry_allowed: false`, and no `gate_*` tool can approve, reject or edit (gate invariants 9, 14).

## Acceptance cases
| # | Given | When | Then | Layer |
|---|---|---|---|---|
| 1 | A request with no or a bad `Authorization` | any `/mcp` call | HTTP 401, fixed message, SDK not reached | int |
| 2 | Two tenants with different upstreams | each lists tools | each sees only its own tenant's tools, ordered by gated name, then the `gate_*` tools | int |
| 3 | A quarantined and an unlisted tool | `tools/list` (on_change hide) | neither is listed; with on_change draft the quarantined one is | int |
| 4 | A listed tool | `tools/list` | gated name, gate annotations, upstream annotations under `_meta["ai.aatra.gate/upstream"]` | int |
| 5 | **V1**: a read tool on a trusted upstream, an `auto` rule | a real MCP client calls it | the upstream result comes back; one `call.passed` row with agent, run, user, tenant; one CLIENT span with the semconv attributes | int |
| 6 | A `deny` rule | the call | no upstream call (call log empty); `isError: true` with the rule id and reason, `retry_allowed: false`; one `call.denied` row | int |
| 7 | A `draft` or `confirm` decision | the call | refused as in case 6 (no upstream call), audit records the decided action | int |
| 8 | An unknown gated name | the call | `deny` guard; no upstream call; `call.denied` | int |
| 9 | An open-world read on an `auto` rule | the call | `call.passed` and a taint mark in one transaction; the next `send_email` in that run (and in a new run of the principal) is drafted by the taint rule, so refused (V14 marking half) | int |
| 10 | The taint mark's transaction fails (fault injected) | an open-world `auto` read | the agent gets an error, not the upstream result | int |
| 11 | The agent sends a token, custom headers and `_meta` | an `auto` call | the fake upstream sees none of them; it sees `traceparent` only | int |
| 12 | A `gate_*` meta-tool | the call | `not_available`, no draft created, nothing approved | int |
| 13 | `Mcp-Method` header disagreeing with the body; a foreign `Origin` | the request | -32020; HTTP 403 | int |
| 14 | An upstream that fails on an `auto` call | the call | `isError: true` with a fixed message; `call.passed` with `outcome: "upstream_error"`; no internals in the text | int |
| 15 | Startup | `createGate` | a policy version row per tenant exists before the first request; a decision carries it | int |
| 16 | Audit rows from cases 5 to 9 | inspect payloads | no raw argument or result values, only `args_hash` | int |
| 17 | Refusal and meta-tool texts | wording check | no forbidden words; `retry_allowed: false` | unit |

## Out of scope
Drafts, the text, Tasks and elicitation tiers, and the working `gate_*` tools (M7); decisions and approver auth (M8); the UI (M9); the executor and `failed`/`unknown` classification (M10); OAuth protected-resource metadata and `subscriptions/listen` for `toolsListChanged` (later, with M15); stdio downstream transport for local dev (M15); provisioning tenants and agents (M15).

## Review log
One combined round (code review at medium effort plus the invariant reviewer), per the user's request to keep reviews short. Fixed findings each got a test first.

- **IR1 / CR1 (important), fixed:** an error thrown before dispatch (run id, arguments, the decision transaction, a refusal's audit) reached the agent as the SDK's `error.message`, which could carry SQL or host text. `handleToolCall` now catches it and returns a fixed `unavailable` result (nothing ran); after dispatch it returns `audit_failed`. `tools/list` maps a database failure to a fixed message. Test M6-10b (a revoked grant makes the decision fail).
- **IR2 (important), fixed:** after the upstream ran, a failed audit or an upstream failure told the agent only that the result was withheld. Both texts now say the action may have run, "Do not retry it", and set `retry_allowed: false`. Test M6-10 also checks that the upstream was called. **Reasoned:** the executed call still has no `call.passed` row when its transaction fails. Writing intent before dispatch is the drafted path's guarantee (gate invariant 3, M10); for `auto` pass-through it is recorded as a v0.1 limit.
- **CR2 (important), fixed:** the Origin check compared hostnames only. It now requires `public_url`'s exact origin, or a loopback origin on the `server.listen` port in local mode. Test M6-13 (other scheme, other port, other loopback port are 403; the exact origin is 200).
- **CR3 (important), fixed:** a refusal for an `auto` decision with no catalog entry was not audited. Every refusal is now audited. No test: the engine's guard never yields that pair, so this is defensive.
- **IR3, already settled:** `startGate` was missing. The brief was updated in green to `createGate`, with the listener moved to M15.
- **IR4, IR5 (test gaps), fixed:** case 3 now covers `on_change: draft`; case 16 checks `call.denied` rows from deny, draft and guard; case 8 asserts its `call.denied` row.
- **CR nits, fixed:** an operator `reason` with a forbidden word falls back to the fixed reason (unit test); `createGate` checks that the compiled policy's version equals the registered one; unknown tool names are capped at 128 characters in the audit row and span.
- **Recorded, not fixed (Low):** meta-tool calls are not audited (M7 adds their events); case 7 tests `draft` but not `confirm` (same code path); case 13 covers `Mcp-Method` only, and the check is the SDK's; spans lack `jsonrpc.request.id` and `mcp.protocol.version` (D11); case 1 asserts the 401 but not that the SDK was skipped.

## DoD
- [x] every case has a named test
- [x] pnpm check and pnpm test:int green
- [x] both reviews clean or reasoned
- [x] no skipped tests, no TODO without an issue
- [x] exported types have TSDoc
- [x] traceability updated, V-tests present
- [x] model-facing text passes the wording rule
- [x] changeset added
