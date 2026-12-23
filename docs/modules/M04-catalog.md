# M4: Upstream catalog
Package: `packages/gate` (`src/catalog`, migration `20261124000006_tools_listed.sql`), plus `packages/core` (`config.ts` typed `upstreams` section, two error codes) and a one-line change in `gate/src/audit/chain.ts`.
Requirements: TOOL-1 (one upstream client path for pass-through and execution), TOOL-13 (annotations map to a side-effect class; third-party annotations are hints, trust is per upstream), TOOL-14 (runtime fingerprint quarantine; the `snapshot`/`diff` CLI is M15). Gate invariants 5, 7 (fingerprint side), 8, 11, 12.
V-tests fed: V7 part (an upstream changes a description: the tool is quarantined and `tool.changed` is audited; the executor block is M10).

Branch `m04-catalog`, cut from `m03-identity` (M3 is pushed but not yet merged to `main`).

## Purpose
Connect to the operator's upstream MCP servers, list their tools, and keep a per-tenant catalog in Postgres in which every tool has a fingerprint, a namespaced name and a side-effect class. A tool whose definition changes after it was first seen is quarantined and the change is audited, so an approval can never silently execute a different tool than the one the human saw.

## Decisions (mine, for later review)
| # | Decision | Reason |
|---|---|---|
| D1 | **Fingerprint** = `sha256Hex(canonicalJson(definition))`, where `definition` is the whole tool object the upstream listed **minus `_meta`** (so `name`, `title`, `description`, `inputSchema`, `outputSchema`, `annotations`, `execution`, `icons` and any unknown field). This is a superset of the five fields in HLD 5.3 | "Changes on any field" (plan); `title` and `icons` are shown to models and people, so they can carry a rug-pull. `_meta` is per-response metadata (the SDK stamps server info into it) and would quarantine tools for no change |
| D2 | **Gated name** = `<upstream_id>__<tool_name>`. Upstream ids match `^[a-z][a-z0-9-]{0,31}$` (no `_`), so the first `__` always splits correctly. Upstream tool names must be 1 to 128 chars of `[A-Za-z0-9_.-]` (MCP tool-name rule) and the gated name at most 128 chars. A tool that breaks the rule, or whose name appears more than once in one listing with *differing* definitions, is **rejected** (identical copies count once; code review round 5): not stored and not exposed, and reported in the sync result. So is a definition Postgres `jsonb` cannot hold (a NUL character or a lone surrogate anywhere), as `invalid_definition` (found in green) | Spike S1 (Claude Code rewrites `.`); HLD 4 128-char limit; a duplicate name could shadow a reviewed tool, so neither copy is trusted |
| D3 | **Class mapping** (TOOL-13), applied in this order. Trusted upstream: `readOnlyHint:true` → `read-only`; else `openWorldHint` not `false` and a send verb in the name → `external-communication`; else `destructiveHint:true` → `destructive`; else `idempotentHint:true` → `write-idempotent`; else `write-non-idempotent`. Hints that are not booleans count as absent. Send verbs (whole words of the name, split on `_ - .`, camelCase, acronyms and digits; plural, `-es` and `-ies` forms count too; on an untrusted upstream a send verb starting a longer word counts as well, except known non-send words such as `postgres`, `posture`, `postpone`, `postmortem`, `postal`; round 13): send, post, publish, email, mail, message, notify, reply, forward, share, invite, comment, broadcast, tweet, sms | Traceability mapping. `openWorldHint` defaults to true in the MCP spec, so an absent hint does not hide a `send_email`. External communication is ranked above destructive because the taint rule (SEC-9) matches it |
| D4 | **Untrusted upstreams** (the default): hints may only make a tool *more* cautious. `readOnlyHint` and `idempotentHint` are ignored; `destructiveHint` and the external-communication rule still apply. So an untrusted upstream can never produce `read-only` or `write-idempotent` from its own annotations | Invariant 8, TOOL-13 "third-party annotations are hints". Without `read-only` or `write-idempotent` there is no class that M5 could relax to `auto` |
| D5 | **Operator override wins**: `upstreams[].tools.<name>.side_effect_class` sets the class for any trust level, including `read-only` on an untrusted upstream. The entry records where its class came from: `operator`, `annotations` or `default` | Invariant 8 "operator rules win"; M5 can show the source |
| D6 | **Sync** (`syncUpstreamTools`) runs in one tenant transaction and is the only writer of `tools`. For each listed tool: new name → insert `active`, audit `tool.changed` with `change: "added"`; same fingerprint → no write; different fingerprint → guarded update `WHERE fingerprint = <old>` that stores the new definition and fingerprint and sets `status = 'quarantined'`, plus `tool.changed` with `change: "changed"`, in the same transaction (invariant 5). The sync takes the tenant's audit lock before its first write, so concurrent syncs of one tenant run one after the other (and a first sync cannot race another into a duplicate insert); a guarded update that still touches zero rows throws `conflict` and the transaction rolls back. A stored tool missing from the listing gets `listed = false` and `change: "removed"`; it is never deleted. A removed tool listed again with the same fingerprint gets `listed = true` with its status unchanged (`change: "relisted"`). A stored tool that comes back rejected (duplicated, invalid or too large) is quarantined and unlisted at its old fingerprint, audited as `change: "rejected"` and reported in `quarantinedRejected`; it cannot be confirmed until a storable definition is listed again (review round 4) | Deleting a removed tool would let an upstream remove a tool and re-add it with a new description as a "new" tool, bypassing quarantine. New tools are trusted on first use (as toolwatch does), but audited |
| D7 | Quarantine is released only by `confirmTool(tenant, upstream, name, fingerprint, actor)`: a guarded update from `quarantined` to `active` that requires the caller's fingerprint to equal the stored one (so a person confirms the definition they saw, not a later one), audited as new event `tool.confirmed` (actor type `approver`, payload `{ upstream_id, tool, fingerprint }`). The UI or CLI that calls it is M9 and M15 | HLD 5.3 "re-confirm"; the same binding idea as approvals (invariant 7) |
| D8 | A listing that fails (connection, timeout, protocol error, page cap) changes **nothing**: no tool is marked removed. The error is `upstream_unavailable` (retryable). A listing over 1,000 tools, or a tool whose definition is over 64 KiB of canonical JSON, is `upstream_invalid` for the listing or a rejected tool respectively | Fail closed; a flaky upstream must not look like a mass removal |
| D9 | `tool.changed` payload: `{ change, upstream_id, tool, before: { fingerprint, definition } \| null, after: { fingerprint, definition } \| null }`, with `change` one of `added`, `changed`, `removed`, `relisted`, `rejected` (also carries `reason`) and `upstream_changed` (`before` equals `after`: the tool was quarantined because its upstream was repointed or newly trusted). `tool.changed` joins `policy.changed` and `config.changed` as a change event whose `before`/`after` survive bodies mode `none` (a tool schema may have a property named `args`). Tool events are appended with bodies mode `full` (code review round 5), so the audited definitions are exact; tool definitions are the upstream's public metadata, not gate secrets | AUD-3 style diff, HLD 5.3 "holding the diff" |
| D10 | **Upstream config** (typed, strict): `id`, `tenant`, `transport: http \| stdio`, `url` (http: `http` or `https`, no userinfo) or `command` + `args` + `env` (stdio), `auth: { mode: none } \| { mode: service_token, token }`, `trust: trusted \| untrusted` (default `untrusted`), `refresh_seconds` (default 300, 10 to 86,400), `tools: { <name>: { side_effect_class?, ...keys for M10/M11 } }`. Upstream ids are unique per tenant. Other auth modes (`per_agent_client_credentials`, requester tokens) are refused until their module (v0.2 / M10). Error messages name paths and never echo a token | HLD 11 example; tokens stay out of logs |
| D11 | **Client pool**: one SDK `Client` per (tenant, upstream), connected lazily with `versionNegotiation: { mode: "auto" }`, reconnected after a failure. HTTP sends only the configured service token (`Authorization: Bearer`); no caller header, cookie or agent token can reach the pool, because its API takes no caller headers at all (invariant 11, closes M3 D10). stdio spawns `command` with `args` (no shell) and an environment of only the SDK's safe default variables plus `env` from config. `listTools` always fetches fresh (`cache: "bypass"` style option, confirmed against the installed `.d.ts` in the red step), so a cached list can never hide a change | HLD 4 transports; stdio is an RCE surface, so it comes only from operator config and inherits no secrets |
| D12 | **When syncs run**: `catalog.start()` syncs every upstream at once, then every `refresh_seconds`; on the SDK's `listChanged` callback (both eras); and on demand (`catalog.refresh`). Refreshes of one upstream run one at a time, in order. The catalog owns its pool (`catalog.pool`), so the list-changed wiring lives in one place; background failures go to `onError`. `pool.callTool` maps only connection failures to `upstream_unavailable`; errors after that are thrown as the SDK raised them, for M10 to classify as `failed` or `unknown`. Note for M10: the executor should re-list the one tool at reserve time rather than trust the last sync, because a change between syncs would otherwise be missed | The table is only as fresh as the last sync |
| D13 | Upstream rows: `syncUpstreamTools` upserts the `upstreams` row from config (transport, endpoint origin or stdio command, auth mode, trust, and `config: { endpoint_hmac, kid }`, an HMAC-SHA256 of the full endpoint keyed from the encryption key by HKDF; invariant review round 7). The tenant must already exist (`config_invalid` otherwise; provisioning is M15). A change to an existing row is audited as `config.changed` with `before`/`after` (no token is ever stored). For stdio the endpoint is the command only, because its arguments may carry operator secrets. `listCatalog` takes class overrides from the config and skips upstreams no longer configured; an upstream counts as trusted only when the config and the applied row both say so (round 12), and its tools show as quarantined while the configured server differs from the applied one (code review round 12) | `tools` has a foreign key to `upstreams`; a trust change is security relevant |
| D15 | (review round 2) Listings are screened per tool before the SDK decodes them (R2-1); calls pass the catalog definition without `outputSchema` (R2-2); the endpoint column is the origin only (R2-3) | One malformed tool must not hide another's change; the gate must control every dispatch |
| D14 | Migration `20261124000006_tools_listed.sql` adds `tools.listed boolean NOT NULL DEFAULT true`. New dependencies: `@modelcontextprotocol/client` 2.4.0 (gate), `@modelcontextprotocol/server` 2.4.0 (dev, for the fake upstream). Both published 23 Oct 2026, more than 14 days ago | D6 needs "removed" separately from the quarantine status |

## Public interface
```ts
// packages/core/src/config.ts (additions)
export const SIDE_EFFECT_CLASSES = ["read-only", "write-idempotent", "write-non-idempotent",
  "destructive", "external-communication"] as const;
upstreams: Array<{
  id: string; tenant: string; trust: "trusted" | "untrusted"; refresh_seconds: number;
  auth: { mode: "none" } | { mode: "service_token"; token: string };
  tools: Record<string, { side_effect_class?: SideEffectClass; [k: string]: unknown }>;
} & ({ transport: "http"; url: string } | { transport: "stdio"; command: string; args: string[]; env: Record<string, string> })>;
// errors.ts: GateErrorCode adds "upstream_unavailable" | "upstream_invalid"

// packages/gate/src/catalog
export type SideEffectClass = (typeof SIDE_EFFECT_CLASSES)[number];
export type ClassSource = "operator" | "annotations" | "default";
export function toolFingerprint(tool: Tool): string;                       // D1
export function gatedToolName(upstreamId: string, toolName: string): string | null;   // D2, null if invalid
export function parseGatedToolName(name: string): { upstreamId: string; toolName: string } | null;
export function deriveSideEffectClass(input: { tool: Tool; trust: "trusted" | "untrusted";
  override?: SideEffectClass }): { sideEffectClass: SideEffectClass; source: ClassSource };   // D3 to D5

export interface CatalogTool {
  readonly tenantId: string; readonly upstreamId: string; readonly toolName: string; readonly gatedName: string;
  readonly definition: Tool; readonly fingerprint: string; readonly status: "active" | "quarantined";
  readonly listed: boolean; readonly trust: "trusted" | "untrusted";
  readonly sideEffectClass: SideEffectClass; readonly classSource: ClassSource;
}
export interface SyncResult {
  readonly added: string[]; readonly changed: string[]; readonly removed: string[]; readonly relisted: string[];
  readonly rejected: Array<{ name: string; reason: "invalid_name" | "duplicate_name" | "invalid_definition" | "too_large" }>;
  readonly quarantinedRejected: string[];   // stored tools listed again but rejected (round 4)
  readonly upstreamChanged: string[];       // quarantined because their upstream was repointed or newly trusted
  readonly stale?: true;                   // the listing started before one already applied (round 11)
}
export function syncUpstreamTools(c: PoolClient, upstream: UpstreamConfig, tools: readonly Tool[], ring: Keyring,
  opts?: { listedAt?: string /* clock_timestamp()::text when the listing started */ }): Promise<SyncResult>;
export function confirmTool(c: PoolClient, a: { tenantId: string; upstreamId: string; toolName: string;
  fingerprint: string; actorId: string }): Promise<void>;                  // conflict when not quarantined at that fingerprint
export function listCatalog(c: PoolClient, tenantId: string, config: GateConfig): Promise<CatalogTool[]>;

export interface UpstreamPool {
  listTools(tenantId: string, upstreamId: string): Promise<Tool[]>;        // always fresh
  callTool(tenantId: string, upstreamId: string, call: { tool: Tool /* the catalog definition */;
    arguments: Record<string, unknown>; idempotencyKey?: string; traceparent?: string; tracestate?: string;
    timeoutMs?: number /* 1 to 2^31-1; default 10 min, reset on progress */;
    totalTimeoutMs?: number /* default 1 h, progress or not */ }): Promise<CallToolResult>;   // _meta is built by the pool
  close(): Promise<void>;
}
export function createUpstreamPool(config: GateConfig, opts?: { listTimeoutMs?: number /* default 120 s, handshake included */;
  onListChanged?: (tenantId: string, upstreamId: string) => void }): UpstreamPool;

export interface Catalog {
  readonly pool: UpstreamPool;         // owned by the catalog; list-changed notices trigger refresh
  refresh(tenantId: string, upstreamId: string): Promise<SyncResult>;
  start(): void;                       // sync now, then every refresh_seconds
  close(): Promise<void>;              // stops timers, closes the pool (listings fail at once), then waits for syncs
}
export function createCatalog(deps: { db: Pool; keyring: Keyring; config: GateConfig;
  onError?: (tenantId: string, upstreamId: string, error: unknown) => void }): Catalog;
```

## Invariants
1. A tool's definition can change in the catalog only through a guarded update that quarantines it and writes `tool.changed` in the same transaction (gate invariant 5). Nothing un-quarantines a tool except `confirmTool` with the current fingerprint.
2. An untrusted upstream's annotations never produce `read-only` or `write-idempotent` (gate invariant 8). Only an operator override can.
3. The pool sends upstreams only operator-configured credentials; it has no input through which a caller's token or headers could pass (gate invariant 11).
4. A failed or partial listing changes nothing in the catalog.
5. Every query runs in `withTenantTx` for the upstream's tenant (gate invariant 12); a sync for tenant A never touches tenant B's rows, even with the same upstream id.
6. No service token appears in config errors, audit payloads, the `upstreams` row or thrown messages.

## Acceptance cases
| # | Given | When | Then | Layer |
|---|---|---|---|---|
| 1 | One tool definition | Its keys (top level and nested in `inputSchema`) are reordered, or `_meta` changes | The fingerprint is the same | unit |
| 2 | One tool definition | Any one of `name`, `title`, `description`, `inputSchema` (nested), `outputSchema`, `annotations`, `execution`, `icons`, or an unknown field changes | The fingerprint changes (one row per field) | unit |
| 3 | A fixed tool | Fingerprinted | Equals a literal sha256 computed outside the code (independent vector) | unit |
| 4 | Upstream `github`, tool `create_issue` | Named and parsed | `github__create_issue`; parse returns the parts; names with no `__`, an invalid id, or `gate_draft_status` parse to null; a tool named `a__b` round-trips | unit |
| 5 | Tool names that are empty, contain a space or `/`, or make the gated name 129 chars | Named | null (rejected) | unit |
| 6 | Trusted upstream | Each annotation row of D3, including precedence pairs, non-boolean hints, `openWorldHint:false` with a send verb, and camelCase `sendEmail` | The class in D3, source `annotations` (or `default` with no usable hint) | unit |
| 7 | Untrusted upstream | `readOnlyHint:true`, `idempotentHint:true`, `destructiveHint:true`, open-world send verb | `write-non-idempotent`, `write-non-idempotent`, `destructive`, `external-communication` | unit |
| 8 | Untrusted upstream, no override | **Property test** over arbitrary annotation objects and names | The class is never `read-only` or `write-idempotent` | unit |
| 9 | Operator override `read-only` on an untrusted upstream, and `destructive` on a trusted read-only tool | Derived | The override, source `operator` | unit |
| 10 | Upstream config | Valid http and stdio upstreams; then invalid: bad id, duplicate id in a tenant (same id in two tenants is fine), http url with userinfo, stdio without command, unknown auth mode, unknown class override, unknown key | Parses with defaults; each invalid one is `config_invalid` naming the path, and the token is never echoed | unit |
| 11 | An empty catalog | First sync with three tools | Three `active`, `listed` rows with fingerprints; three `tool.changed` `added` events; the upstream row exists | int |
| 12 | A synced catalog | The same listing again | No row changes and no audit event | int |
| 13 | A synced catalog | The fake upstream changes one description | That tool is `quarantined` with the new fingerprint and definition; one `tool.changed` `changed` event with before and after; other tools untouched (V7 part) | int |
| 14 | A synced catalog | A tool disappears, then reappears unchanged, then reappears changed | `listed=false` + `removed` event; `listed=true`, status unchanged; `quarantined` + `changed` event | int |
| 15 | A quarantined tool | `confirmTool` with the current fingerprint; with an older fingerprint; on an active tool | `active` + `tool.confirmed`; `conflict`; `conflict`, nothing written | int |
| 16 | The same change | Two syncs run at once | Exactly one `changed` event and one quarantine (CAS) | int |
| 17 | Tenants A and B both with upstream `github` | A syncs a change | B's rows and audit chain are unchanged | int |
| 18 | An upstream that is down, or answers a listing over the cap | Sync | `upstream_unavailable` / `upstream_invalid`, and no row or event changes | int |
| 19 | Duplicate and invalid names, an oversized tool, and a definition with a NUL or lone surrogate, in one listing | Sync | They are in `rejected`, are not stored, and the valid tools are stored; a stored tool that comes back rejected is quarantined and unlisted (`quarantinedRejected`) | int |
| 20 | An agent authenticated with its bearer token, service token configured | The pool lists and calls a tool on the fake HTTP upstream | The upstream sees `Authorization: Bearer <service token>` only; the agent token, its hash and the caller's cookie appear in no request (closes M3 D10) | int |
| 21 | A stdio upstream and a sentinel secret in the gate's environment | The pool spawns it and lists tools | Tools are listed; the child sees `env` from config and not the sentinel | int |
| 22 | A connected upstream | It sends `tools/list_changed` after changing a tool | The catalog re-syncs and quarantines the tool without a manual refresh | int |
| 23 | `listCatalog` | After syncs | Returns gated names, status, listed, trust and the derived class with its source; removed tools have `listed=false` | int |

## Out of scope
- Policy actions (`auto`/`draft`/`deny`), `on_change: draft`, hiding quarantined tools from `tools/list`: M5 and M6 read `status` and `sideEffectClass`.
- Flagging pending drafts "tool changed since draft" in the UI (M8/M9: compare `drafts.tool_fingerprint` with `tools.fingerprint`) and the executor's reserve-time check (M10).
- `snapshot`/`diff` CLI commands and syncing config into the database at startup (M15).
- The optional description tripwire (invisible Unicode, instruction-like text): HLD marks it optional; proposed for M9 (shown to approvers) unless the user wants it here.
- Upstream OAuth (`per_agent_client_credentials`, requester and approver tokens): v0.2 and M10.
- Result forwarding details (stripping upstream `serverInfo` from results): M6.

## Test changes to existing tests (all reasoned, none weakened)
- `packages/core/test/config.test.ts` "upstreams are loosely typed" (`id: github, transport: http` only) becomes a full valid upstream, because `upstreams` is now strict (D10). The env-interpolation tests that use made-up keys under `upstreams` keep their purpose: interpolation runs before the schema, so they still get `config_env_missing`; if one starts failing on the schema instead, it moves to a section that is still loose (`policies`). Done: M0-19 "keeps later-module sections with their extra fields" now uses `policies`; the env tests were unaffected.
- `packages/gate/test/setup/db.ts`: the test-database pools ignore Postgres error 57P01 (admin shutdown) **only while the database is being dropped**. `DROP DATABASE ... WITH (FORCE)` could terminate a pooled connection that was still closing, which surfaced as an unhandled error in whichever test file was running (seen intermittently in M1 and M2 files once the suite grew). Any other pool error still throws.
- `packages/gate/test/audit/chain.int.test.ts`: one new test (D9), nothing changed.

## Green notes
- Twelve mutations of the safeguards were each caught by a test: untrusted `readOnlyHint` or `idempotentHint` honoured, `_meta` fingerprinted, a change not quarantined, duplicates kept, `confirmTool` ignoring the fingerprint, no audit lock before the first write (caught by concurrent first syncs), the service token dropped, the SDK list cache used (caught with a 60 s cache hint from the fake), stdio inheriting the gate's environment, list-changed not wired, and `tool.changed` not kept as a change event.
- Coverage: `src/catalog` 98% lines, 91% branches (store, pool and service are measured by `pnpm test:int:cov`, like `db` and `audit`).

## Review log
### Round 1 (invariant reviewer F1 to F5; code review CR-1 to CR-9, of which CR-1 to CR-3 repeat F2, F1, F3)
Every finding was confirmed and fixed with a test that failed first; each fix was also checked by removing it (mutation) and seeing its test fail.
- **F1 / CR-2** A non-finite number (`1e400` parses to `Infinity`) in one tool made `canonicalJson` throw and aborted the whole sync, so other changed tools escaped quarantine. Now that tool is rejected as `invalid_definition` (D2).
- **F2 / CR-1** An untrusted upstream could leave `external-communication` with `openWorldHint:false`. `openWorldHint` now counts only on trusted upstreams (D3, D4, gate invariant 8).
- **F3 / CR-3** A failed listing closed the client shared with tool calls, aborting a call in flight (an `unknown` outcome in M10). Clients are now retired, not closed: new work gets a new connection, and the old one closes when its in-flight requests settle. Errors the upstream answered with (JSON-RPC) keep the connection.
- **CR-4** `callTool` never replaced a broken client. Transport errors in any pool request now retire the client (same mechanism).
- **F4** A secret in an upstream URL query (`?api_key=`) would be stored in `upstreams.endpoint` and audited in `config.changed`. The row now keeps origin and path only (D13).
- **CR-5** The service token could be sent over plain `http` to any host. With a token, http is allowed only for loopback hosts, as for `jwks_uri` (D10). Plain http without credentials stays allowed (for example a compose network).
- **CR-6** Refreshes queued without limit behind a slow upstream. Now at most one follow-up sync waits behind the running one, and all requests made meanwhile share it (D12).
- **CR-7** `SMSSend` and `APIPost` were not split into words, so the send verb was missed. Acronym boundaries are now split (D3).
- **CR-8** An upstream without the `tools` capability made the SDK return an empty list, which would mark every tool removed. That is now `upstream_unavailable` (D8, invariant 4).
- **CR-9 (nit)** `start()` twice, or after `close()`, added timers. It is now a no-op then.
- **F5** The over-cap test now also checks that no audit event was written.

### Round 2 (invariant reviewer R2-1 to R2-4; code review CR2-1 to CR2-6, of which CR2-1 to CR2-3 repeat R2-4, R2-3, R2-2)
- **R2-1** The SDK checks a whole `tools/list` page against the spec by method name (whatever result schema is passed), so one malformed tool (`readOnlyHint: "yes"`, no `inputSchema`) still failed the listing and hid changes to other tools; the round-1 F1 fix only covered tools that passed the SDK. Fixed at the transport: the pool wraps each transport so that, in a `tools/list` reply, a tool that fails `isSpecType.Tool` is replaced by a placeholder marked `_meta["ai.aatra.gate/invalid_tool"]`, which the catalog rejects as `invalid_definition`. Pages are read with raw `tools/list` requests (manual cursor walk, at most 64 pages, then `upstream_invalid`), never the SDK cache. The SDK keeps the raw result, so unknown fields reach the fingerprint (D1 holds at runtime; the reviewer's concern that `z.object` strips them does not apply to the raw path). Tests: a malformed tool beside a changed one over the wire; a vendor field kept.
- **R2-2 / CR2-3** `pool.callTool` did not pass the reviewed definition, so on a `-32020` header mismatch the SDK re-listed and re-sent the call (a second dispatch), and could check output against an unreviewed listing and throw after the upstream ran. `UpstreamCall` now carries `tool` (the catalog definition), passed as `toolDefinition` without `outputSchema`, so the SDK neither re-sends nor runs an output check that could hide a side effect. Output validation, if wanted, is M10's after the result is recorded.
- **R2-3 / CR2-2** Hosted servers put keys in the URL path too. The `upstreams.endpoint` column now holds the origin only (D13).
- **R2-4 / CR2-1** `close()` during a connect leaked that connection (and a stdio child). `connect()` closes the client and throws when the pool closed meanwhile; `use()` re-checks after waiting. Test: close during a stdio connect stops the child. Mutation note: removing either guard alone is not caught, because each covers the other for "nothing is sent" and the stdio child exits by itself in this setup; both stay.
- **CR2-4** A request could wait for a connection that was retired meanwhile and then run on a closed client. `use()` now takes a fresh connection when the one it waited for is retired. No deterministic test (the race window is one await); fixed by construction.
- **CR2-5 (nit)** A connection that closed by itself stayed in the pool's set. `onclose` now retires it and drops it when idle.
- **CR2-6 (nit)** Removed tools came out in database collation order. They are now sorted in code-unit order (test with `B_tool` and `a_tool`).
- Test change: M4-11 expects the endpoint `https://example.test` (origin only), following R2-3.

### Round 3 (invariant reviewer R3-1 to R3-5; code review CR3-1 to CR3-5)
- **R3-1, R3-2, CR3-1** The round-2 screen was still beatable, in three ways. A tool nested about 3,000 levels deep made `isSpecType.Tool` overflow the stack. A tool can pass the era-neutral check but fail the modern-era page check, for example `inputSchema.$schema: 1`. And a server request reusing a `tools/list` id used up the screening of the real reply. Per-case patches would never end, so the approach changed. The transport wrapper now replaces **every** tool in a `tools/list` reply with a minimal placeholder carrying the original as JSON text under `_meta["ai.aatra.gate/raw_tool"]`. The SDK only ever checks placeholders; the pool unwraps; the catalog checks each original inside try/catch (`check()` in store.ts), so which tools are accepted no longer depends on the SDK version or era. Only responses (no `method`, with `result` or `error`) are matched to our ids. Tests: wire-level cases for a non-boolean hint, a missing `inputSchema`, 5,000-level nesting and `$schema: 1`, each beside a changed tool, plus unit tests of the wrapper (including a colliding ping). Mutations caught: no wrapper, no try/catch, id-only matching.
- **CR3-3** The pool read every page with no running count, and spread pages into one call. It now counts while reading and throws `upstream_invalid` past 1,000 tools.
- **CR3-4 (nit)** A stdio upstream accepted a service token that is never sent. Its `auth` must be `{ mode: none }`.
- **CR3-5 (nit)** `send2slack` was not split at the digit. Letter-digit boundaries are now split.
- **R3-5** The upstream ids `gate` and `gate-*` are reserved, so no upstream tool can look like a gate built-in (`gate__...`).
- **CR3-2, rejected with reason:** "an unannotated tool should be `destructive`, since the spec defaults `destructiveHint` to true". The traceability mapping (TOOL-13) deliberately says "No annotation → write-non-idempotent". Both classes default to `draft` (invariant 8), and treating every unannotated tool as `destructive` would empty the class of meaning for rules and approver badges. Flagged for the user's review as a possible requirement change.
- **R3-3, deferred to M10 (required there):** two gate processes can commit an older listing after a newer one, because the listing happens outside the lock and the queue is per process. Quarantine is never bypassed, but the catalog can hold a stale definition until the next refresh. M10 **must** re-list the tool at reserve time and compare fingerprints (D12 note, now a requirement).
- **R3-4, deferred to M15:** trust and per-tool class overrides take effect from config at once, and are audited only when a sync succeeds (overrides never). The config-to-database sync in M15 must audit every trust and override change as `config.changed`.
- **Note for M10 (from R3):** `pool.callTool` still runs the SDK's `CallToolResult` shape check, which can throw after the upstream ran the call. M10 must classify any error from `callTool` other than a JSON-RPC error (`ProtocolError` from the server) as `unknown`, never `failed`.

### Round 4 (invariant reviewer R4-1 to R4-4)
- **R4-1** A deeply nested *unknown* field (kept by D1, not walked by the schema check) passed `check()` and then overflowed the recursive audit redaction, aborting the sync. Definitions deeper than 64 levels are now `invalid_definition`, found by an iterative walk before anything recursive (schema check, canonical JSON, redaction, Postgres `jsonb`) touches them. Test: a 2,500-level unknown field beside a changed tool.
- **R4-2** A stored tool listed again but rejected (invalid, too large, or duplicated) was only marked removed, keeping `active` at its old fingerprint, so a fingerprint check in M10 would still match. It is now quarantined and unlisted, with `tool.changed` `change: "rejected"` (`reason`, `before`, `after: null`), and reported in `quarantinedRejected` (CR4-2). The earlier test "a stored tool that becomes a duplicate is treated as removed" is replaced by this stronger one. **M10 requirement:** block when the tool is `quarantined` or `listed = false`, as well as on a fingerprint mismatch.
- **R4-3** A reply whose id came back as a string (`"5"`) skipped screening, though the SDK still accepts it, and every tool then looked invalid (a mass "removal"). Ids are compared as strings, and an entry without the wrapper's key now fails the listing (`upstream_invalid`) instead of being read as an invalid tool.
- **R4-4** The wrapper's `JSON.stringify` turned `1e400` (parsed to `Infinity`) into `null`, so a change between two non-finite values was invisible. A non-finite number now makes that entry unrecoverable (`invalid_definition`). Placeholders keep the tool's real name, so such an entry still matches its stored tool (and R4-2 quarantines it).

### Round 4, code review (CR4-1 to CR4-4; four further findings matched R4-1, R4-2, R4-4 and the name loss, already fixed)
- **CR4-1** A tool quarantined because its new definition was rejected kept its old fingerprint, so `confirmTool` at that fingerprint made it `active` while the upstream served the unreviewed definition. `confirmTool` now also requires `listed`. Test added; mutation caught.
- **CR4-2 (nit)** `changed` mixed rejected quarantines (no new fingerprint) with real changes. They now have their own field, `quarantinedRejected`.
- **CR4-3 (nit)** The nesting cap counted `_meta`, so deep vendor metadata could reject and quarantine tools whose definition did not change. The cap now applies to the definition only. Test added; mutation caught.
- **CR4-4 (nit)** The brief lagged the code: D6, D9, case 19 and the interface are updated.
- Test fix: the in-flight-call test waited a fixed 50 ms before taking the upstream down and failed once under coverage load. It now waits until the upstream has received the call.

### Round 5 (invariant reviewer: no High or Medium findings; three Low)
- **L1** A `_meta` deep enough to overflow `JSON.stringify` still made the wrapper mark the tool unrecoverable, so a tool could be quarantined with no definition change (against D1). The wrapper now drops the upstream's `_meta` before encoding (it is never used). Unit test with 5,000 levels.
- **L2** The SDK matches a reply to request 5 by `Number(id)`, so `"05"` counts; the wrapper matched by string. Ids are now matched by number too, and the fail-closed branch (an entry without the screening key fails the listing as `upstream_invalid`) has a unit test.
- **L3** The R4-2 entry above said rejected quarantines were counted in `changed`; corrected to `quarantinedRejected`.

### Round 5, code review (CR5-1 to CR5-5)
- **CR5-1** Identical copies of one tool in a listing (paging that repeats an entry) were rejected as `duplicate_name`, and through R4-2 a tool nobody changed was quarantined. Copies with the same fingerprint now count once; only differing copies are rejected (D2). Test added; mutation caught.
- **CR5-2** `onclose` was installed after the handshake, so a connection that dropped during it could be handed out, and `callTool` then threw a raw "not connected" error for a call never sent. `onclose` is now installed first, a connection retired during the handshake is refused, and `SdkError` `NotConnected` from a call maps to `upstream_unavailable`. No deterministic test: the window is the handshake itself; fixed by construction.
- **CR5-3 (nit)** The audit copies of tool definitions were redacted beyond D9 (the flat header-list rule turned `required: ["token", "repo"]` into `["token", "[REDACTED]"]`). Tool definitions are the upstream's public metadata, so `tool.changed` and `tool.confirmed` are now appended with bodies mode `full` (no secret-word matching). D9 updated. Test added; mutation caught.
- **CR5-4 (nit)** `close()` did not stop a stdio child stuck in its handshake: the SDK's `client.close()` does nothing until the handshake ends. The pool now keeps transports that are mid-handshake and closes them directly. Test with a child that never answers; it failed (hung) before the fix.
- **CR5-5 (nit)** A listing had no overall deadline (up to 64 pages at 60 s each). One `AbortSignal` now covers the whole listing (`listTimeoutMs`, default 120 s), and running out is `upstream_unavailable`. Test added; mutation caught.
- Test change: the round-2 "close during a stdio connect" test now accepts that the child may be stopped before it writes its pid file; it still fails if a child is left running.

### Round 6 (invariant reviewer: no High or Medium findings; three Low)
- **L1** The SDK throws a plain `Error("Not connected")` (not an `SdkError`) for a call on a client without a transport, so CR5-2's mapping missed it. `isNotSent()` now recognises both forms; unit test with a real unconnected `Client`. Either way the error failed safe (M10 would treat it as `unknown`).
- **L2** The listing deadline started only after the handshake, so a stuck upstream could delay it by about two minutes. The deadline now starts before connecting and covers the handshake; test with a stdio child that never answers.
- **L3** The brief lagged the code in D2 (identical copies) and the interface (`callTool` takes `tool`; `listTimeoutMs`). Corrected, as is the `INVALID_TOOL_META_KEY` comment (the wrapper drops upstream `_meta`, so an upstream cannot set it).

### Round 6, code review (CR6-1 to CR6-4)
- **CR6-1** A sync for a tenant with no `tenants` row failed with a raw foreign-key error on every refresh. The sync now checks first and throws `config_invalid` naming the tenant. Provisioning tenants from config is M15's (with the agent sync); until then the operator creates them.
- **CR6-2 (nit)** `nextCursor: null`, which some servers send on the last page, failed every listing. It now means the last page.
- **CR6-3 (nit)** Pointing an upstream at another server on the same host, or changing a stdio upstream's args or env, left the row unchanged and unaudited. `upstreams.config` now holds `endpoint_sha256`, a digest of the full endpoint (URL, or command, args and env), compared on every sync, so such a change is audited as `config.changed` without storing the secret-bearing parts. The tools themselves are still governed by their fingerprints.
- **CR6-4 (nit)** `parseGatedToolName` accepted the reserved id `gate`. Config and names now share one rule, `isUpstreamId` in `@drafthold/core`.
All four were tested first and each fix's removal is caught by its test.

### Round 7 (invariant reviewer: no High or Medium findings; one Low)
- **L-1** The round-6 endpoint digest was a plain SHA-256, so a weak secret in an endpoint (a six-digit path key, a dictionary password in a stdio `env`) could be recovered offline from the row or the audit log. It is now an HMAC-SHA256 under a key derived by HKDF from the primary encryption key, stored with that key's `kid` (`config: { endpoint_hmac, kid }`). The catalog therefore takes the keyring (`createCatalog({ db, keyring, config })`, `syncUpstreamTools(..., ring)`). A rotation alone writes no `config.changed` (the stored digest is checked under its own `kid`; round 8), and unchanged rows are re-keyed quietly (round 9); during a rolling rotation, replicas holding both keys may re-key rows back and forth until all are rolled (CR9-3). Tests: no plain digest is stored, and the same endpoint under another key gives another digest (a mutation to a fixed key is caught).

### Round 7, code review (CR7-1 to CR7-6)
- **CR7-1** The unkeyed endpoint digest; the same finding as invariant L-1, fixed there.
- **CR7-2 (nit)** Any error other than a JSON-RPC answer retired the shared connection, including refusals of a listing's content (`upstream_invalid`) and result-shape checks, so a stdio child was respawned on every refresh of such an upstream. Only errors that may mean a broken connection retire it now. Test (over-cap listing twice, no reconnect); mutation caught.
- **CR7-3 (nit)** `nextCursor: ""` was followed as a cursor until the 64-page cap. An empty cursor now means the last page. Unit test.
- **CR7-4 (nit)** Plural and third-person forms of send words (`messages_create`, `add_comments`, `replies`) were missed. They now count (the word itself is tried first, so `sms` is unaffected). D3 extended. Tests; mutation caught.
- **CR7-5 (nit)** Ids of `tools/list` requests that never got a reply stayed in the screen's set. The set is now capped at 256, dropping the oldest. Fixed by construction; no test.
- **CR7-6 (nit)** Nameless entries were merged under one empty name. Each is reported by position as `(entry <i>)`, which no valid tool name can collide with. Test; mutation caught.

### Round 8 (invariant reviewer: three Low; code review: two important, two nits, one shared)
- **R8-1 / CR8-2** `-es` forms (`publishes`, `SMSes`) were not send words. An `-es` rule is added, and the name is also split without acronym boundaries, so `SMSes` is seen as one plural word. Tests; mutations caught.
- **R8-2** An unrecoverable entry whose name was not a string still got the name `""` and was merged under it. The marker now carries no name, so it is reported by position. Unit test; mutation caught.
- **R8-3** After a key rotation the stored digest was compared with one made under the new key, so a rotation always looked like a change, and an endpoint change made in the same deploy looked like a rotation. The stored digest is now recomputed under the key named by its `kid` (primary or an older key in the keyring); a rotation alone writes nothing, and a real change is still audited. A digest under a key the gate does not hold counts as a change. Operators rolling a new key should give every replica both keys (the new one as an "old" key first). Test covers rotation alone, a replica rolling back, and rotation plus a path change; mutation caught.
- **CR8-1** `nextCursor: null` still failed **over the wire**: the SDK checks the raw reply against its schema before the pool's loose schema runs, so the round-6 fix only worked in the unit test. The screen now removes a null or empty `nextCursor` before the SDK sees the reply. Wire-level test with the fake upstream; it fails without the fix.
- **CR8-3 (nit)** A page over the tool cap was fully encoded before the cap applied. The screen now replaces such a page with a single marker before encoding anything, and the listing fails as `upstream_invalid`. A byte cap on HTTP replies is left to M16 hardening. Unit test; mutation caught.
- **CR8-4 (nit)** A tool literally named `(entry 0)` could overwrite a nameless entry's report. Nameless entries are now kept in a separate list. Test; mutation caught.

### Round 9 (invariant reviewer: one Medium, one Low)
- **R9-1 (Medium, a regression from CR8-1)** The round-8 screen removed *any* `nextCursor` that was not a non-empty string, so a malformed cursor (`5`, `true`, an object) made the page look like the last one, and tools on later pages were marked removed: the "flaky upstream looks like a mass removal" case D8 rules out. Only `null` and `""` are removed now; anything else reaches the SDK's check and fails the listing. Wire-level tests for three malformed cursors; they failed before the fix.
- **R9-2 (Low)** A row whose digest still matched under an older key was never re-keyed, so retiring that key later would audit every upstream as changed. Such a row is now re-keyed under the primary quietly (no `config.changed`: the configuration did not change). Test extended to retire the old key; it failed before the fix.

### Round 9, code review (CR9-1 to CR9-5)
- **CR9-1** A client-side timeout (the SDK's, or the listing deadline's abort) retired a healthy shared connection; with a slow first handshake an upstream could never be listed. Timeouts no longer retire a connection; a real breakage closes the transport and `onclose` handles it. Tests (deadline miss and call timeout, no reconnect).
- **CR9-2** Every `callTool` used the SDK's 60 s default, which cancels a slow tool part-way through its side effect. `UpstreamCall.timeoutMs` (default 10 minutes, reset on progress) is passed through. **M10 requirement:** set it per tool, and treat a timeout as `unknown`. Test; it failed before the fix.
- **CR9-3 (nit), rejected with reason:** during a rolling key rotation, replicas holding both keys re-key rows back and forth. The churn is bounded to the rollout window and writes no audit events when every replica holds both keys; the alternative (re-key only after retirement) brings back R9-2's spurious audit. Documented in D13.
- **CR9-4 (nit)** `catalog.close()` could wait out listings to their deadline (minutes). It now closes the pool first, so listings fail at once, and queued syncs do not start after close. Test; it failed before the fix.
- **CR9-5 (nit)** A class override for a tool name that cannot exist (`"delete repo"`) was silently ignored. Override keys must follow the MCP tool-name rule (D10). Test; it failed before the fix.

### Round 10 (invariant reviewer: one Medium, two Low, one nit)
- **R10-1 (Medium)** CR9-2's "reset on progress" never happened: the SDK requests progress, and resets the timeout on it, only when an `onprogress` handler is given. A no-op handler is now passed. Test: a call that runs 900 ms with progress every 100 ms survives a 400 ms timeout; it failed before the fix. Test change: the fake upstream leaves the SDK-added `progressToken` out of its call log, since it is transport plumbing, not part of the call.
- **R10-2 (Low)** `timeoutMs` of 0, a negative, NaN, Infinity or more than 2^31-1 fired after about 1 ms, cancelling every call just after sending it. Such values are now `invalid_argument` and nothing is sent. Tests for all five.
- **R10-3 (Low)** Since CR9-1, a stdio child that stays alive but hangs was never replaced. A connection is now retired after three timeouts in a row with no success in between. Test; it failed before the fix.
- **R10-4 (nit)** The interface (`timeoutMs`) and `close()` order in the brief and the TSDoc were updated.
- **Note for M10/M15:** `catalog.close()` closes the shared pool, so calls still in flight would end as `unknown`; graceful shutdown must drain calls before closing the catalog.

### Round 10, code review (four nits; its strongest finding matched R10-1, already fixed)
- **CR10-1** `listTimeoutMs` had the same Node timer problem as `timeoutMs`. It is now checked when the pool is created (`invalid_argument`). Tests for five bad values.
- **CR10-2** The timeout count reset only on success, so a responsive upstream that sometimes answered with errors could have its connection retired. Any answer from the upstream (a JSON-RPC error included) now resets it. Test; it failed before the fix.
- **CR10-3** `UpstreamCall._meta` was passed upstream unchanged, an opening for caller metadata if a later module forwarded an agent's `_meta`. Only the gate's own `ai.aatra.gate/*` keys and W3C `traceparent`/`tracestate` are accepted; anything else is `invalid_argument` and nothing is sent (gate invariant 11). Test.
- **CR10-4** The TSDoc blocks for `screenToolLists` and `unwrapTool` were not attached to them; moved.

### Round 11 (invariant reviewer: no High or Medium; two Low, two nits)
- **R11-1 (Low)** Since R10-1 the timeout limited only the gap between progress notifications, so an upstream sending progress forever kept a call pending (and a retired connection open). A total cap is now passed as `maxTotalTimeout` (`UpstreamCall.totalTimeoutMs`, default 1 hour, validated like `timeoutMs`). Test (progress every 50 ms, total 500 ms); mutation caught.
- **R11-2 (Low)** The CR10-3 allow-list checked key names only, so a forwarded agent `_meta` could still carry a forged `ai.aatra.gate/idempotency_key`. `UpstreamCall` no longer has `_meta`: it takes typed fields the gate sets (`idempotencyKey`, `traceparent`, `tracestate`) and the pool builds `_meta` itself, so caller metadata has no path upstream (gate invariant 11). Tests rewritten to the typed fields (the earlier `_meta` tests would no longer compile); a raw `_meta` slipped in at runtime is not sent (mutation caught).
- **R11-N1** SDK errors raised after the upstream answered (`InvalidResult`, `UnsupportedResultType`, `CapabilityNotSupported`, `InputRequiredRoundsExceeded`) now count as answers: they neither retire the connection nor count as timeouts, and they reset the timeout count. Fixed by construction.
- **R11-N2, accepted:** a listing whose deadline passes during a slow first handshake counts as one timeout though nothing was sent. It is bounded (three in a row) and self-correcting; not changed.
- **Notes for M10:** the SDK's `input_required` auto-fulfilment stays on (up to 10 continuation legs the server asks for, each echoing its `requestState`); M10's at-most-once reasoning must account for it or turn it off. `isServerAnswer` relies on `outputSchema` staying stripped from calls (R2-2), so a client-side `ProtocolError` can only arise before sending.

### Round 11, code review (one important, four nits; one nit matched R11-1, already fixed)
- **CR11-1 (important)** Two processes could apply listings out of order: an older listing, fetched outside the lock, could overwrite a newer one, and a reviewer could then confirm a definition the upstream no longer served. (Round 3 had deferred this to M10 as R3-3; it is now fixed here, and M10's reserve-time re-list remains as defence in depth.) Each refresh takes its start time from the database clock (`clock_timestamp()`) before listing; `upstreams.last_listing_at` (migration 6) records the latest applied, and a listing that started earlier returns `{ stale: true }` and changes nothing. Test; mutation caught.
- **CR11-2 (nit)** Send verbs run into the next word (`sendemail`, `postmessage`) were missed. On an untrusted upstream a send verb at the start of a longer word now counts; a false match only makes the tool more cautious. Trusted upstreams keep whole-word matching. Tests; mutation caught.
- **CR11-4 (nit, safety gap)** Pointing an upstream id at another server or program, or making it trusted, left its stored tools active (and a trust flip would relax their classes at once). In the same transaction as the `config.changed`, that upstream's active tools are now quarantined, each audited as `tool.changed` `change: "upstream_changed"`, so a person reviews them against the new server or trust. Becoming untrusted does not quarantine. Tests; mutations caught.
- **CR11-5 (nit)** A stdio child's stderr was inherited into the gate's own output, where it could pass for gate log lines. It is now discarded; M14 routes it through the gate's logger, labelled.

### Round 12 (invariant reviewer: one Medium, four Low, one nit)
- **R12-1 (Medium)** `listCatalog` took trust from the config, so after a trust flip it relaxed classes before any sync had quarantined the tools (and indefinitely if the upstream was down). An upstream now counts as trusted only when both the config and the applied `upstreams` row say so; the flip takes effect with the sync that applies it and quarantines the tools for review. Test; mutation caught.
- **R12-2 (Low)** The round-11 prefix rule moved destructive tools to `external-communication` (`post` starts `postgres_drop_database`), so operator rules aimed at `destructive` stopped matching. A prefix-only match no longer applies when the tool says `destructiveHint: true`. D3 updated. Test; mutation caught.
- **R12-3 (Low)** Repoint detection used the full-endpoint digest, so rotating a secret in a URL path or query, or in a stdio upstream's args or env, quarantined every tool, and an upstream not re-keyed before an old key was retired did too. Quarantine now needs a changed transport or stored origin/command (or a trust flip); other endpoint changes are audited as `config.changed` only. Test (path change: audited, not quarantined); mutation caught. Accepted, documented: during a rolling deploy that changes an upstream's origin or trust, replicas on old and new config each apply their view, so tools may be quarantined again after a confirmation until the rollout ends; roll such changes out at once, or confirm after the rollout.
- **R12-4 (Low)** The listing start time lost its microseconds in a JS `Date`, so two listings started in the same millisecond could be misordered. It is now carried as `clock_timestamp()::text` and compared in SQL as `timestamptz`. Test with two times 0.4 ms apart; mutation (millisecond truncation) caught.
- **R12-5 (test quality)** The total-timeout test now asserts the SDK's `REQUEST_TIMEOUT` and that exactly one `tools/call` reached the upstream.
- **R12-6 (nit)** D3 and D9 updated (prefix rule, `upstream_changed`).

### Round 12, code review (one important, four nits; two matched R12-1 and R12-4, already fixed)
- **CR12-1 (important, endpoint half)** After an upstream was repointed in config, its tools stayed active (and calls went to the new server) until a listing succeeded. `listCatalog` now shows a tool as quarantined while the configured server (transport plus origin or command) differs from the applied row; the sync that applies the repoint quarantines it for real. The trust half was R12-1. Test; mutation caught.
- **CR12-2 (nit), already accepted:** replicas on old and new config flapping during a rolling deploy; see R12-3.
- **CR12-4 (nit)** Tools quarantined because their upstream changed were not in the `SyncResult`. They are now in `upstreamChanged`. Test; mutation caught.
- **CR12-5 (nit)** `confirmTool` did not update `last_changed`. It does now. Test; mutation caught.

### Round 13 (invariant reviewer: two Low, one nit)
- **R13-1 (Low)** stdio upstreams usually run through a launcher (`npx`, `uvx`, `docker`), so storing only the command meant swapping the package in `args` was not a repoint. For stdio the stored program is now the command plus its first non-flag argument (`npx @vendor/fs-mcp`); flags, which may carry secrets, are never stored. Another package is a repoint (quarantined); a flag change is audited only. Test; mutation caught. Test change: the round-6 stdio-args test asserted the old package name never appeared in the audit, which no longer holds by design; it now checks that a changed secret flag is audited without exposing either value.
- **R13-2 (Low)** The round-12 exemption let an untrusted upstream's `destructiveHint` lower `sendemail` out of `external-communication`, against D4. The exemption is gone; instead, words that only start like a send verb (`postgres…`, `posture`, `postpone`, `postmortem`, `postal`) are excluded from the prefix rule. `postgres_drop_database` stays destructive, `postgresql_execute` stays `write-non-idempotent`, and `sendemail` with `destructiveHint: true` stays `external-communication`. Tests; mutation caught. D3 updated.
- **R13-3 (nit)** D13 and the `listCatalog` TSDoc now describe trust from the applied row and the repoint display.

### Round 13, code review, and review conclusion
- CR13-1 and CR13-2 (destructiveHint lowering a send compound; stdio launcher repoint) reviewed the code before the round-13 edits and match R13-2 and R13-1, already fixed.
- **CR13-4 (nit)** Each listing page still had the SDK's 60 s per-request default inside the 120 s listing deadline. Each page request now gets the time left before the deadline. Fixed by construction (a 60 s page cannot be tested in reasonable time).
- **CR13-6 (nit)** The `conflict` from `confirmTool` while a repoint is not yet synced gave no reason. The message now names that case. Callers (M9, M15) should check `listCatalog` status first.
- **CR13-5 (nit), rejected with reason:** on trusted upstreams, run-together names (`sendemail`) are not matched. Trusted upstreams are relied on for their annotations (D4), the name rule there is whole-word by design (D3), and the operator override covers exceptions.
- **CR13-3 / CR12-2 / R12-3, accepted with reason (for the user's review):** processes running different upstream configs at once (a rolling deploy) each apply their own view, so a repoint or trust change can re-quarantine tools until the rollout ends. It fails closed (more quarantine, never less). Ordering configs needs an operator-set config version, which is a design decision for M15 and the user; until then, roll such changes out at once or confirm after the rollout.

**Conclusion:** thirteen rounds of each review. The last rounds found only Low findings and nits, mostly in code added by earlier fixes, plus repeats of already-reasoned items. Every finding is fixed (with a test, and for most a mutation that the test catches) or has a written reason above. The DoD item "both reviews clean or reasoned" is met.

**Open for the user:** (1) whether an unannotated tool should be `destructive` (CR3-2); (2) whether to add a config version to stop rolling-deploy re-quarantine (CR13-3).

**Requirements handed to later modules:** M5 taint must not be resettable by a new `run_id` (from M3); M10 must re-list the tool at reserve time and block on `quarantined` or `listed = false` (R3-3, R4-2), set `timeoutMs`/`totalTimeoutMs` per tool and treat timeouts and non-JSON-RPC call errors as `unknown` (R3, CR9-2), account for the SDK's `input_required` continuation legs (R11), and keep `outputSchema` stripped from calls (R2-2); M10/M15 must drain calls before `catalog.close()` (R10); M14 routes stdio stderr through the logger (CR11-5); M15 provisions tenants and audits trust and override changes from config (CR6-1, R3-4); M16 adds a byte cap on HTTP replies (CR8-3).

## DoD
- [x] every case has a named test (M4-1 to M4-23, plus review tests)
- [x] pnpm check and pnpm test:int green (459 unit; 660 in the unit+int coverage run; catalog 96% lines, 91% branches)
- [x] both reviews clean or reasoned (13 rounds each; see the conclusion above)
- [x] no skipped tests, no TODO without an issue
- [x] exported types have TSDoc
- [x] traceability updated (TOOL-1, TOOL-13, TOOL-14, SEC-1), V-tests present (`test/release-gate/v7-tool-change.int.test.ts`)
- [x] model-facing text passes the wording rule (M4 has no model-facing text)
- [x] changeset added (`.changeset/m4-catalog.md`)
