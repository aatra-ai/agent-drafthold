# agent-drafthold: high-level design

Status: draft v0.1, 21 Nov 2026. Name decided 22 Nov 2026: agent-drafthold (brand Drafthold).
Inputs:
- Aatra's [Agent Framework Design & Requirements Template](https://claude.ai/artifact/7e74Skc9g1Dvf7q7KsgvRL). The requirement IDs it defines (DRAFT-n, TOOL-n, DUR-n and so on) are mapped in `04-requirements-traceability.md`.

---

## 1. What it is, in one paragraph

agent-drafthold is a self-hosted MCP proxy. Agents connect to it as if it were an MCP server, and it connects to one or more upstream MCP servers. Reads pass through. Writes do not execute: each one becomes a **draft** stored in Postgres, and the agent gets a draft id back immediately. A human reviews the draft in a web UI, can **edit its arguments**, and approves or rejects it, minutes or days later. Approval starts a **durable DBOS workflow** that executes the call **at most once**. If the process dies mid-call, the attempt becomes **unknown**: it is never blindly retried, and a probe or a person resolves it. Every step is written to a hash-chained audit log, keyed by agent, run, user and tenant.

## 2. Design goals and non-goals

**Goals (v0.1 acceptance criteria, P1 to P5 from the research):**

| # | Goal | Measured by |
|---|---|---|
| P1 | Async drafts: a gated call returns a draft id without blocking | Verification V2 |
| P2 | Edit before approve; both argument versions are hashed and audited | V3 |
| P3 | Approved work survives crashes and resumes; the call is dispatched at most once | V5 |
| P4 | Unknown outcomes go to probe, then manual reconcile; never a blind retry | V5, V6 |
| P5 | Agent, run, user and tenant are required fields on every draft and audit row | V1 to V8 |
| G6 | Works with any MCP client, including clients with no Tasks or elicitation support | Client matrix tests |
| G7 | Five-minute quickstart: `docker compose up` with Postgres | Fresh-machine test |
| G8 | Deterministic enforcement. No LLM in the decision path | Code review rule |

**Non-goals (say so in the README):**
- Detecting prompt injection, or stopping read-side data exfiltration. Point users to complementary tools such as mcp-scan.
- Being a full MCP gateway. Routing, aggregation, registries and catalogs belong to agentgateway, Docker MCP Gateway, Obot and similar. agent-drafthold should be able to sit **behind** them.
- Exactly-once against upstreams that give no idempotency or read-back. In that case the promise is **at most once, plus a human decision on unknowns**, stated precisely in section 8.
- Approval routing across teams, working hours and escalation. Interoperate with withHuman's Agent Approval Protocol later instead.

## 3. Context diagram

```
                    ┌──────────────────────────── agent-drafthold ────────────────────────────┐
 Agent / client     │                                                                   │   Upstream MCP servers
 (Claude Code,      │  ┌────────────┐  ┌─────────┐  ┌────────┐  ┌──────────────────┐     │  (GitHub, Linear, Stripe,
  Agent SDK,   ───▶ │  │ Downstream │─▶│ AuthN + │─▶│ Policy │─▶│ pass: Upstream   │───▶ │   Stripe, Postgres ...)   
  Cursor, Codex,    │  │ MCP server │  │ identity│  │ engine │  │       client pool│     │
  custom)      ◀─── │  └────────────┘  └─────────┘  └────────┘  └──────────────────┘     │
                    │        │                          │ draft                ▲          │
                    │        │ gate_* meta-tools        ▼                      │          │
                    │        │                  ┌──────────────┐   DBOS exec   │          │
                    │        └────────────────▶ │ Draft service│──workflow ────┘          │
                    │                           └──────────────┘        │                 │
                    │                                 ▲   │             ▼                 │
 Human approver ───▶│  Approval UI + API (Hono) ──────┘   │      ┌────────────┐           │
 (browser, later    │                                     │      │ Reconciler │           │
  Slack)            │                                     ▼      └────────────┘           │
                    │        Postgres: drafts, attempts, audit chain, DBOS system tables  │
                    │        OTel exporter ─▶ any OTLP backend                            │
                    └───────────────────────────────────────────────────────────────────┘
```

## 4. Protocol decisions (from research 02)

MCP changed shape in the **2026-07-28** revision: stateless, no `initialize` handshake, no `Mcp-Session-Id`, capabilities sent in `_meta` on every request, elicitation by multi round-trip, no SSE resumability. Tasks is now the extension `io.modelcontextprotocol/tasks` at Beta stage.

| Decision | Choice | Why |
|---|---|---|
| Spec era | **Dual-era.** Serve 2026-07-28 and legacy 2025 clients (`createMcpHandler(factory, { legacy: 'stateless' })`). Upstream client uses `versionNegotiation: 'auto'`, with the verdict cached per (upstream, credential hash) | Clients and servers will be mixed for at least a year |
| SDK | MCP TS SDK **v2** (`@modelcontextprotocol/server` and `/client` 2.4.x, Apache-2.0) on the **low-level `Server`**, so tools are proxied dynamically | v2 has the Hono adapter, the gateway guide and OTel. Note the Apache-2.0 dependencies in NOTICE; agent-drafthold stays MIT |
| Transports | Downstream: Streamable HTTP (main) and stdio (local dev). Upstream: Streamable HTTP and stdio spawned **only from operator config** | stdio upstreams are an RCE surface |
| Tool names | `<server-id>.<tool>` (for example `github.create_issue`), deterministic `tools/list`, per-principal tool lists | Spec allows per-principal lists. Stays under the 128-char Claude Code limit |
| Draft response | **Tiered per request** (section 6.3): Tasks, then URL elicitation (same-user mode only), then a text and structured fallback that always works | Only Claude Code (beta), Claude web, MCPJam and Glean support Tasks today |
| Annotations exposed for gated tools | `readOnlyHint:false`, `destructiveHint:false`, `idempotentHint:true` (draft creation is deduplicated). The upstream annotations go under `_meta["ai.aatra.gate/upstream"]` | Draft creation really is non-destructive and idempotent. Avoids Codex double prompts, and lets Claude Code safely retry after a dropped connection |
| Header checks | Validate `Mcp-Method`, `Mcp-Name`, `Mcp-Param-*` against the body and reject mismatches with -32020. Check `Origin`. Bind to 127.0.0.1 in local mode | 2026-07-28 transport rules |

## 5. Components

### 5.1 Downstream MCP server
- One Hono app hosts `/mcp`, the approval UI `/ui`, the approval API `/api`, and `/.well-known/oauth-protected-resource`.
- Handles `tools/list` (merged upstream catalog plus `gate_*` meta-tools, filtered per principal), `tools/call`, `tasks/get|list|cancel` (Tasks extension, served by agent-drafthold itself because the SDK has no server-side Tasks yet, issue #2189), and `subscriptions/listen` for `toolsListChanged`.
- Reads client capabilities **on every request**. `clientInfo` is used only for display and logs.

### 5.2 Identity and authentication
- agent-drafthold is its **own OAuth 2.1 resource server**. It publishes RFC 9728 metadata, validates that the token's audience is the gate's canonical URI, and **never forwards the agent's token upstream** (the spec forbids token passthrough).
- **Principal** = `{ tenant_id, agent_id, user_id?, run_id? }`.
  - `agent_id` comes from the token (`client_id` or `azp`; `sub` for client credentials).
  - `user_id` comes from the token `sub` when a user delegated access.
  - `run_id` comes from `_meta["ai.aatra.gate/run_id"]`, otherwise a header, otherwise generated per conversation key. It is attribution only, never authorization.
  - `tenant_id` comes from a token claim, or the agent's configured tenant.
- Auth modes by release:
  - **v0.1:** static per-agent bearer tokens (hashed in the database), plus generic JWT validation via JWKS.
  - **v0.2:** the MCP client credentials extension (private_key_jwt preferred) for headless agents, and CIMD for interactive clients.
  - **Later:** enterprise-managed authorization (ID-JAG) as an `ee/` module.
  - **stdio mode:** identity comes from local config or environment.
- Approvers authenticate separately, with a different credential type. v0.1 uses an OIDC login (any IdP) or a local admin password, with an optional passkey step-up for approval. **No approve tool is ever exposed over MCP**, so the agent cannot approve itself.

### 5.3 Upstream catalog and tool fingerprinting
- `upstreams` come from config: id, transport, URL or command, auth mode, trust level (`untrusted` by default) and a per-tool overrides file.
- On connect and on `listChanged`, each tool gets a **fingerprint**: `sha256(canonical_json({name, description, inputSchema, outputSchema, annotations}))`.
- A changed fingerprint does three things:
  1. The tool is **quarantined**: it is hidden, or forced to `draft` when policy says `on_change: draft`.
  2. An audit event `tool.changed` is written, holding the diff.
  3. Pending drafts for that tool are flagged "tool changed since draft", and approving them needs explicit re-confirmation.
- This is the toolwatch idea, built in, and it defends against rug-pull between approval and execution: the approval is bound to the fingerprint.
- Optional tripwire: strip invisible Unicode from descriptions and flag instruction-like text (`ignore previous`, `<IMPORTANT>`).

### 5.4 Policy engine
- Input: `{ principal, upstream, tool, fingerprint, side_effect_class, args, run_state }`. Output, using the design doc's execution policies: `auto | confirm | draft | deny`, plus the `rule_id` that matched and a reason.
- `confirm` holds the call for up to `wait` seconds for an inline decision, then falls back to `draft`.
- Side-effect classes come from the design doc: `read-only`, `write-idempotent`, `write-non-idempotent`, `destructive`, `external-communication`. They are derived from annotations, and the mapping is in `04-requirements-traceability.md`.
- **The default is `draft`.** Upstream annotations can relax a tool to `auto` **only** when the operator marked that upstream `trusted`. An unknown class is never `auto`. Operator rules always win.
- **Run taint (SEC-9).** The gate records, per `run_id` and per principal within a time window (so a new `run_id` does not clear it), whether the run has read from an `openWorldHint` tool or an untrusted upstream. Rules can match `run.tainted: true`, for example to force every `external-communication` tool to draft after the agent has read an email or a web page.
- v0.1 rule language: YAML, matched top-down, first match wins.
  - Match on server, tool glob and principal attributes, plus simple argument predicates (`amount > 1000`, `repo in [...]`, `query matches '^select'`; paths are relative to the call's arguments).
  - Optional SQL-aware classifier for SQL tools: parse, and fail closed to `draft` if parsing fails.
- **Shadow mode:** global `policy.mode: shadow` passes draft and confirm decisions through as `auto` and records what *would* have happened, but only for a read-only tool or a trusted tool that states both `destructiveHint: false` and `openWorldHint: false`; never for a destructive, external-communication or unknown-class tool, a deny, an uncertain match or a tainted run. A per-rule `mode: shadow` only observes: it records what that rule would have done, and the call is still decided by the enforced rules. This is the adoption path.
- Later: a pluggable PDP interface (Cedar first, then OPA or AuthZEN), behind the same input and output contract.
- Policy files are versioned. Every decision records `policy_version` and `rule_id`.

### 5.5 Draft service
- **Validation at creation (DRAFT-1).** Args are checked against the tool's `inputSchema`. An invalid call returns a correctable error to the model and stores no draft.
- **Creation dedupe (DRAFT-6).** The preferred key is the caller's tool-call id from `_meta["ai.aatra.gate/tool_call_id"]`. Otherwise it falls back to `fingerprint_key = sha256(principal, upstream, tool, canonical_args_hash, dedupe_bucket)`.
  - `dedupe_bucket` is the MRTR `requestState` when one is present; otherwise a 10-minute window.
  - A client retry after a dropped stream returns the **same** draft (result `replay`). The same key with different args is impossible by construction, since the args are part of the key.
- Draft lifetime has **two separate clocks** (copied from withHuman): `decide_by` (default 72h, configurable per rule) and `execute_within` after approval (default 15 min).
- The draft stores the upstream tool fingerprint, policy version, args (original), args hash, principal fields, the approval URL token, and the agent-facing tier used.
- Pending drafts are **rows, not running workflows**. No long in-memory waits, and no reliance on the DBOS `suspend` feature (Enterprise). Expiry is a DBOS **scheduled workflow** that sweeps every minute, with a guarded CAS `pending → expired`.

### 5.6 Approval UI and API
- Server-rendered Hono pages plus small islands; no SPA build for v0.1.
- Views:
  - **Inbox**: filter by tenant, agent, tool and age.
  - **Draft detail**:
    - The tool and server, with the upstream annotations shown as risk badges.
    - Remediation metadata per tool (`exact_revert`, `compensating_action` or `not_reversible`).
    - A JSON Schema form generated from `inputSchema` for editing, plus a raw JSON editor.
    - A **diff** between the original and edited args.
    - Agent and run context, with the last N calls in the run read from audit.
  - **Reconcile queue.**
  - **Audit search** with a chain verify button.
- Revisions: args are **revisioned** (DRAFT model).
  - Revision 1 is the agent's proposal.
  - An approver edit creates revision n+1.
  - The approval is for one specific revision.
- **Request changes, the pull-request loop (COMM-2).** Besides approve and reject, the reviewer can choose `request_changes` with a comment, anchored in v0.2 to a JSON pointer.
  - The agent learns of it from `gate_draft_status`, the Tasks status message or the callback webhook.
  - The agent replies by calling `gate_revise_draft(draft_id, args, reply)`, which creates a new revision for review.
  - The agent may attach a rationale and citations to any call (`_meta["ai.aatra.gate/rationale"]`), and the UI shows them beside the fields.
- `POST /api/drafts/:id/decision` takes `{ decision: approve|reject|request_changes, revision, args_final?, comment?, reason, decision_id }`.
  - `decision_id` is an idempotency key, so double-clicks and retried webhooks are exactly-once.
  - Edited args are validated against `inputSchema` (JSON Schema 2020-12) before acceptance.
  - Approval is bound to `(draft_id, args_final_hash, tool_fingerprint, policy_version)`.
- Separation of duties: v0.1 has `require_approver_not_requester` (an agent's own user cannot approve when policy says so). Quorum and approver groups come in v0.2. Under quorum, **an edit resets the votes and the editor cannot also approve** (unclaimed by competitors).
- Notifications go two ways:
  - **To approvers:** v0.1 sends a webhook (signed, retried) and email over SMTP, with reminders at 50% and 90% of `decide_by` (DRAFT-9). v0.2 adds Slack interactive approvals and escalation.
  - **Back to the agent's harness (DRAFT-10):** a signed callback webhook. It uses a versioned envelope, retries with backoff, and keeps a delivery log (SESS-7). It fires on `changes_requested`, `approved`, `rejected`, `expired`, `succeeded`, `failed` and `unknown`, so a harness can resume a run without polling.

### 5.7 Executor (DBOS)
- Approval starts workflow `exec:<draft_id>` on a **per-upstream partitioned queue**. The partition key is the target resource or principal, with `partitionConcurrency: 1` and a rate limit per upstream (for example GitHub serial writes at least 1 second apart), and `deduplicationID = draft_id`.
- Steps:
  1. **reserve** (transaction):
     - CAS `approved → executing`.
     - Verify `now <= approved_at + execute_within`.
     - Verify the current tool fingerprint equals the approved one; if not, set `blocked_tool_changed`.
  2. **intent** (transaction): insert `attempt { draft_id, n, idempotency_key, status: in_flight, started_at, executor_id }`.
  3. **dispatch** (step, `retriesAllowed: false` unless the tool is policy-marked idempotent or carries a provider key):
     - Read its own attempt row first.
     - If the row is already `in_flight` from a previous execution of this step (the process died mid-call), **do not call**; return `unknown`.
     - Otherwise inject idempotency (section 7), call upstream, and return the `CallToolResult`.
  4. **record** (transaction):
     - The attempt becomes `succeeded` or `failed` (JSON-RPC error, or `isError:true`, kept verbatim), or `unknown` (stream broken, timeout after dispatch, crash detected).
     - The draft status follows.
     - Write the audit event and `DBOS.setEvent("status")`.
  5. **notify**: webhook, plus a resource update for subscribed clients.
  6. On `unknown`, start `reconcile:<draft_id>:<n>`.
- **Identity of execution (TOOL-3, DRAFT-3).** `execute_as` is set per upstream:
  - `service`: the gate's own credential.
  - `requester`: the end user's stored upstream OAuth token.
  - `approver`: the approver's token. Requires the approver to have linked that upstream (v0.2).
  Each attempt records `executed_as` and, when it is not `approver`, the configured reason.
- **Process split (DUR-7).** One image runs in two roles. `drafthold serve` handles MCP, the UI and the API. `drafthold worker` runs the DBOS executor, the sweepers and the reconciler. `drafthold all` runs both for local dev. They scale independently.
- Recovery: a stable executor ID per worker, standard DBOS recovery on restart, and `DBOS.recoverWorkflows` documented for dead executors. **Conductor is optional and never required.**
- Never use "restart from step" on an executed draft without reconcile; the CLI refuses it.

### 5.8 Reconciler
- Per-tool config:
  `probe: { tool, args_template, match: jsonpath, authoritative: bool }`.
- Probe outcomes:
  - **found**: the draft becomes `reconciled_succeeded`, with the evidence stored.
  - **not_found** with an authoritative probe: one retry is allowed, as attempt n+1 with the same idempotency key.
  - **inconclusive**, or no probe configured: the draft goes to the **human reconcile queue**.
- Human actions are "mark succeeded" (with an evidence link), "mark failed", "retry now" (needs a reason) and "abandon". Each is audited with actor and reason.
- Markers make probes authoritative: the gate embeds `gate:<draft_id>` where the API allows. Examples: a GitHub issue or comment body footer, Slack `metadata`, Stripe `metadata`, Linear description footer, or a configurable `args_marker_path`.

### 5.9 Audit log
- Table `audit_events(seq bigserial, at, tenant_id, agent_id, run_id, user_id, actor_type, actor_id, event, draft_id, payload jsonb, prev_hash, hash)`.
- `hash = sha256(prev_hash || canonical(event row))`, per tenant chain.
- The app role has INSERT and SELECT only (no UPDATE or DELETE grant).
- `GET /api/audit/verify` walks the chain.
- Events:
  - `call.passed`, `call.denied`, `draft.created`, `draft.replayed`
  - `draft.edited`, `draft.approved`, `draft.rejected`, `draft.expired`, `draft.withdrawn`
  - `exec.started`, `exec.succeeded`, `exec.failed`, `exec.unknown`
  - `reconcile.probe`, `reconcile.resolved`
  - `tool.changed`, `policy.changed`
- Argument and result bodies are stored redacted by default (field-path redaction rules). A `store_bodies: full` option is for teams that need it.
- Retention beyond 30 days and SIEM streaming are future `ee/` features. In OSS, the data simply stays in their Postgres.

### 5.10 Observability
- Spans:
  - SERVER span `tools/call <gate-tool>`.
  - CLIENT span `tools/call <upstream-tool>`, with `mcp.method.name`, `gen_ai.tool.name`, `gen_ai.operation.name=execute_tool`, `jsonrpc.request.id`, `mcp.protocol.version` and `error.type`.
  - Custom attributes `ai.aatra.gate.draft.id`, `.draft.status`, `.approver.id`, `.outcome`.
- Approval and execution spans **link** to the creation span; they do not extend one trace for days.
- Propagate `traceparent` from the incoming `_meta` to the upstream `_meta`.
- Metrics:
  - drafts pending
  - time-to-decision (p50, p95)
  - approval rate per tool
  - unknown-outcome count
  - reconcile age
- The semconv attribute names live in one module. Both conventions are still Development status.

## 6. Agent-facing contract

### 6.1 Meta-tools (all `readOnlyHint: true`)
| Tool | Purpose |
|---|---|
| `gate_draft_status(draft_id)` | Status. Once executed, `structuredContent.result` holds the upstream `CallToolResult` verbatim |
| `gate_draft_wait(draft_id, max_seconds ≤ 50)` | Bounded long-poll that stays under typical client tool timeouts |
| `gate_list_my_drafts(status?)` | Scoped to the caller's principal |
| `gate_withdraw_draft(draft_id, reason)` | Allowed only while pending (not read-only; annotated accordingly) |
| `gate_revise_draft(draft_id, args, reply)` | Answers a `changes_requested` review with a new revision. Validated against the schema. Not read-only |

Draft ids are high-entropy state handles (`d_` + 22 base62 characters). They expire, and every call is authorized against the principal.

### 6.2 Wording rule
The model-facing text must make it impossible to read a draft as success. It must say "NOT executed yet", give the draft id and the approval link, say how to check, and say "do not retry this call". It sets `retry_allowed: false` in the structured content. This was copied from mcp-human-approval-gate.

### 6.3 Response tiers for a gated `tools/call`
1. **Tasks**, used when the request's capabilities include `io.modelcontextprotocol/tasks`. Create the draft durably **before** responding. Return `resultType: "task"`, `taskId = draft_id`, `status: "working"`, `statusMessage: "Awaiting approval: <url>"`, `ttlMs` = time to `decide_by`, and `pollIntervalMs: 5000`.
   - `tasks/get` reads the DBOS status event.
   - Approved and executed: the task is `completed` with the upstream result.
   - Rejected or expired: the task is `completed` with `isError:true` and the reason. `failed` is never used for these, because it is reserved for JSON-RPC errors.
   - `tasks/cancel` withdraws the draft while it is pending; after approval it is a logged no-op.
   - **The approval is never put in `input_required`**, because Claude Code cancels those in non-interactive runs, and the approver is often not the agent's user.
2. **URL elicitation**, used only when `elicitation.url` is declared **and** the operator enabled `same_user_approval`, which is typical for local dev. Return `InputRequiredResult` with the draft editor URL and an HMAC-protected `requestState` holding `{draft_id, principal, digest, exp}`.
   - On retry, return the result if executed, or another `InputRequiredResult` if still pending.
   - `requestState` is single use, and the browser user must match the principal.
3. **Text and structured fallback**, the default and always available. Return a normal `CallToolResult`, `isError:false`. Example:

```json
{
  "content": [{ "type": "text", "text": "Draft d_7Hq2Lx9 created. This action has NOT been executed. A human must approve it: https://gate.example.com/ui/d/d_7Hq2Lx9 . Check with gate_draft_status {\"draft_id\":\"d_7Hq2Lx9\"}. Do not retry this call." }],
  "structuredContent": {
    "draft_id": "d_7Hq2Lx9", "status": "pending_approval", "retry_allowed": false,
    "approval_url": "https://gate.example.com/ui/d/d_7Hq2Lx9",
    "decide_by": "2026-11-24T10:00:00Z", "tool": "github.create_issue"
  }
}
```

Ship an **Agent Skill** (`SKILL.md`) and a system-prompt snippet. They teach the agent to stop, report the draft id to the user, and resume later with `gate_draft_status`.

## 7. Idempotency injection
Per-tool config `idempotency: { mode: header | arg | meta | none, field?, key_template? }`:
- **arg**: write the key into an argument the upstream server maps to a provider key, for example a Stripe MCP `idempotency_key` arg or a Shopify `@idempotent` key.
- **meta**: put `_meta["ai.aatra.gate/idempotency_key"]` on the upstream call, for servers that honour it. Aatra's own servers will, and we will propose it upstream through a SEP.
- **header**: for HTTP upstreams fronting REST, set `Idempotency-Key` (IETF draft -09 semantics).
- **none**: GitHub and Slack have no documented key, so rely on markers (5.8) plus probes.

The key is `sha256(draft_id || revision_no)` (DRAFT-5). It stays stable across every retry of the approved revision, so the same revision can never run twice. It changes only when a new revision is approved.

## 8. The guarantee, stated precisely (README copy)

> **Every approved draft is dispatched to the upstream at most once by agent-drafthold.** If agent-drafthold cannot prove whether a dispatch took effect (crash mid-call, broken stream, timeout), the draft becomes `unknown`. It is never re-sent until a probe or a person settles it. Where the upstream supports idempotency keys or a read-back probe, this gives **exactly-once effects**. Otherwise you get **at most once plus an explicit, audited human decision**. agent-drafthold does not undo effects, does not inspect what the upstream did beyond its response, and does not protect against an upstream that ignores idempotency keys.

## 9. State machine

```
            ┌──────────── withdrawn (agent, while pending)
            │
created ─▶ pending ──reject──▶ rejected
            │  └──decide_by passes──▶ expired
            │
          approve (args_final, hashes, fingerprint bound)
            ▼
         approved ──execute_within passes──▶ approval_lapsed
            │  └──tool fingerprint changed──▶ blocked_tool_changed ──re-confirm──▶ approved
            ▼
         executing ──▶ succeeded
            │      └─▶ failed            (upstream said no: JSON-RPC error or isError)
            ▼
         unknown ──probe found──▶ reconciled_succeeded
            │   └──probe authoritative not_found──▶ executing (attempt n+1, same key)
            └──human──▶ reconciled_succeeded | reconciled_failed | executing (retry, reason required) | abandoned
```
Every transition is a guarded CAS update plus an audit event in the same transaction. A `pending` draft can also move to `changes_requested`, then back to `pending` at a new revision after `gate_revise_draft`.

### 9.1 Recovery matrix (from the design doc's template)
| Failure | Expected behaviour |
|---|---|
| Worker crash after approve, before dispatch | DBOS recovers the workflow, `reserve` is already checkpointed, and the dispatch happens once |
| Worker crash mid-dispatch, or after dispatch but before record | The intent row is `in_flight`, so the recovered step does not call again. The draft becomes `unknown`, goes to probe, then to a human if needed |
| Upstream timeout or broken stream after dispatch | `unknown`, never retried blindly |
| Upstream returns a JSON-RPC error or `isError` | `failed`, with the reason shown to the approver and returned to the agent |
| Human never decides | `on_expire` runs: reminders at 50% and 90%, then `expired` (or `escalate` in v0.2) |
| Approved but `execute_within` passes (worker backlog) | `approval_lapsed`, needs re-approval |
| Tool definition changes between approval and dispatch | `blocked_tool_changed`, needs re-confirmation |
| Duplicate decision POST, or a duplicate enqueue | `decision_id` is unique and `deduplicationID = draft_id`, so it is discarded |
| Deploy during a long wait | Nothing lost. A pending draft is a row, and the workflow starts only at approval |
| Executing past the timeout with no record | The reconciler sweep (every minute) flags it within 10 minutes |

## 10. Data model (Postgres, dbmate migrations)

| Table | Key columns |
|---|---|
| `tenants` | id, name |
| `agents` | id, tenant_id, name, auth_kind, token_hash / client_id, default_policy_set |
| `upstreams` | id, tenant_id, transport, endpoint, auth_mode, trust, config jsonb |
| `tools` | upstream_id, name, fingerprint, definition jsonb, status (active, quarantined), first_seen, last_changed |
| `policy_versions` | id, sha, body, created_by, created_at |
| `drafts` | id, tenant_id, agent_id, run_id, user_id, upstream_id, tool, side_effect_class, tool_fingerprint, policy_version, rule_id, current_revision, approved_revision, status, tier, decide_by, execute_within, created_at, decided_at, decided_by, decision_reason, dedupe_key (unique), callback_url |
| `draft_revisions` | draft_id, revision_no, author_type (agent, approver), author_id, args_enc (encrypted), args_hash, rationale, citations jsonb, created_at |
| `draft_comments` | id, draft_id, revision_no, json_pointer, author_type, author_id, body, created_at (append-only; edits are new rows) |
| `decisions` | id (decision_id, unique), draft_id, revision_no, actor_id, decision (approve, reject, request_changes), args_hash, at |
| `attempts` | draft_id, n, revision_no, idempotency_key, origin (human_approved), executed_as, execute_as_reason, status, executor_id, started_at, finished_at, response_enc, error jsonb, downstream_ref |
| `run_state` | tenant_id, run_id, agent_id, tainted, first_seen, last_seen |
| `reconciliations` | draft_id, attempt_n, method (probe, human), outcome, evidence jsonb, actor_id, reason |
| `audit_events` | see 5.9 |
| DBOS system tables | in the `dbos` schema, managed by DBOS |

Indexes: `drafts(tenant_id, status, created_at)`, `drafts(agent_id, run_id)`, and a partial index on `drafts(decide_by) where status = 'pending'`.

Isolation and protection:
- **Row-level security (SEC-6).** Every table has `tenant_id` and an RLS policy on `current_setting('gate.tenant_id')`, with the app filter as a second layer.
- **Encryption at rest (SEC-13).** Args and results are encrypted with AES-256-GCM using a data key from `GATE_ENCRYPTION_KEY` or a KMS. Hashes are computed on the canonical plaintext.

## 11. Configuration example (`gate.yaml`)

Some settings below belong to later modules and are not accepted yet: the per-agent client credentials auth mode, and the per-tool `idempotency`, `marker`, `probe` and `remediation` keys.

```yaml
server:
  public_url: https://gate.example.com
  listen: 0.0.0.0:8080
database_url: ${DATABASE_URL}

agents:
  - id: support-bot
    tenant: acme
    auth: { kind: bearer, token_hash: ${SUPPORT_BOT_TOKEN_HASH} }

upstreams:
  - id: github
    tenant: acme
    transport: http
    url: https://api.githubcopilot.com/mcp/
    auth: { mode: service_token, token: "${GITHUB_TOKEN}" }
    trust: untrusted
    tools:
      create_issue:
        idempotency: { mode: none }
        marker: { path: body, format: "\n\n<!-- gate:{draft_id} -->" }
        probe: { tool: search_issues, args: { q: "\"gate:{draft_id}\" in:body" }, match: "$.items[0]", authoritative: true }
        remediation: compensating_action
  - id: billing
    tenant: acme
    transport: http
    url: http://billing-mcp:3000/mcp
    auth: { mode: per_agent_client_credentials }
    trust: trusted
    tools:
      # Classed by the operator, so class rules treat it as certain (M5 D5).
      create_refund: { side_effect_class: write-non-idempotent }

policies:
  # Globs are case-sensitive and literal, so a name glob such as "*__delete_*" misses deleteFile; key a deny
  # on the class instead. On a trusted upstream it is certain only for an operator-set class or the tool's own
  # hints; an unannotated write tool matches it uncertainly and is denied, so class such tools in config (as
  # create_refund is above) or have the server state destructiveHint: false. Untrusted upstreams are left to
  # the draft default.
  - id: no-destructive
    match: { side_effect_class: destructive, upstream_trust: trusted }
    action: deny
  - id: reads-pass
    match: { annotations: { readOnlyHint: true }, upstream_trust: trusted }
    action: auto
  - id: no-exfil-after-untrusted-read
    match: { side_effect_class: external-communication, run: { tainted: true } }
    action: draft
  - id: big-refunds
    match: { tool: "billing__create_refund", args: "amount > 10000" }
    action: draft
    approval: { decide_by: 24h, require_approver_not_requester: true }
  # No match: draft (rule id `default`, which is reserved).
```

## 12. Deployment
- **Local:** `npx agent-drafthold dev` runs on 127.0.0.1 with embedded config and needs a `DATABASE_URL`. `docker compose up` brings up the gate and `postgres:17`.
- **Self-host:** one container image (distroless Node 22, signed with provenance), Postgres 15 or later (Neon, RDS, Supabase or local), with a Helm chart in v0.2.
- **Horizontal scale:** stateless HTTP tier. Every instance runs the DBOS executor with a unique executor ID, and coordination goes through Postgres. Pending drafts cost a database row, not memory.
- **Behind a gateway:** a documented setup with agentgateway or Docker MCP Gateway in front for routing and auth, with agent-drafthold as one upstream per protected server.
- **Not in v0.1:** Cloudflare Workers (DBOS needs Node and Postgres). A Workers adapter is possible later via Hyperdrive. Revisit.

## 13. Threat model (summary)

| Threat | Control |
|---|---|
| Agent approves its own draft | No approve path over MCP. Approver uses a separate credential type. SoD rule |
| Prompt-injected agent floods drafts | Per-principal rate limit and max pending drafts. Drafts are cheap rows. Inbox grouping |
| Approver tricked by a misleading draft | Show raw args and the diff, upstream annotations, and the tool fingerprint change warning. Never render model-written markdown as HTML |
| Rug-pull: tool definition changes after approval | Approval bound to the fingerprint. Executor re-checks it in `reserve` |
| Replay of an approval | `decision_id` is unique. CAS on status. `execute_within` window |
| Token passthrough / confused deputy | Gate is its own resource server. Upstream credentials are the gate's own. Full confused-deputy mitigations for fronted OAuth |
| Draft-id guessing or hijack | 128-bit ids, principal-scoped lookups, expiry |
| Audit tampering | Hash chain, no UPDATE or DELETE grants, verify endpoint. Optional signed checkpoints in `ee/` |
| stdio command injection | Commands only from operator config, never from requests. Logged spawns |
| Secrets in args or results | Field-path redaction by default. Bodies are opt-in |
| Supply chain | Minimal deps, lockfile, `minimumReleaseAge`, npm provenance, signed images, SECURITY.md |

## 14. Repository layout

```
agent-drafthold/
  packages/
    gate/            # server: downstream MCP, policy, drafts, executor, reconciler, audit
    ui/              # Hono server-rendered approval UI
    policy/          # rule engine + PDP interface (Cedar adapter later)
    cassette/        # internal: record/replay test kit (former agent-cassette), unpublished
    sdk/             # tiny client helpers: draft status polling, Agent Skill text
  examples/
    claude-agent-sdk-github/
    claude-code-local/
    billing-refunds/
  skills/agent-drafthold/SKILL.md
  spec/SPEC.md       # "Agent write approval" spec + conformance tests
  deploy/            # docker-compose.yml, Dockerfile, helm/ (v0.2)
  ee/                # empty placeholder with LICENSE note; nothing until demand
```
Tooling: pnpm workspaces, TypeScript 5.9, Vitest, Zod 4, dbmate, Biome, changesets, GitHub Actions with OIDC publish to npm and the MCP Registry.

## 15. Open technical questions
1. Should Tasks be served by hand now, or should we wait for SDK issue #2189? Recommendation: hand-roll a thin layer behind an interface, then swap it out later.
2. Is `_meta` idempotency worth a SEP? It would add credibility. Draft it after v0.1.
3. ~~Should the executor live in-process or as a separate worker process?~~ Decided: a separate `worker` role, per DUR-7 (section 5.7).
4. Interceptors (SEP-2624) and the `requires_review` action-metadata extension may become the standard way to advertise "this call becomes a reviewed draft". Track them and adopt early.
5. Interop with withHuman's AAP for routing (v0.3 or later).
