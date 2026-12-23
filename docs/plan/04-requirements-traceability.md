# agent-drafthold: requirements traceability

Source: Aatra's **Agent Framework Design & Requirements Template** ([doc](https://claude.ai/artifact/7e74Skc9g1Dvf7q7KsgvRL), rev 23, read 21 Nov 2026). This file maps that doc's requirement IDs to agent-drafthold.
- agent-drafthold is a **reference implementation of the doc's "Drafts and human approval" chapter**, at the protocol layer.
- It also covers the parts of Tools, Durable execution, Security, Observability and Auditability that a proxy can own.
- Everything else (the agent loop, context, memory, evals of agent behaviour) belongs to the agent harness. agent-drafthold stays out of it.

Legend: **v0.1** = ships at launch · **v0.2** / **v0.3** = later releases · **harness** = not agent-drafthold's job (documented as such) · **n/a** = does not apply to a proxy.

## Principles the product embodies
| Doc principle | How agent-drafthold shows it |
|---|---|
| The model proposes; the harness disposes | Deterministic policy. No approve tool over MCP. No LLM in the enforcement path |
| Every side effect is idempotent or gated | The product's core rule. Default = draft. Idempotency keys injected where upstream supports them |
| Humans are a first-class step, not an exception | Drafts are durable wait states with their own timeouts (`decide_by`, `execute_within`) |
| Treat everything the model reads as untrusted | Annotations from untrusted upstreams are hints only. Run-level taint rule (SEC-9) |
| Definitions are versioned artifacts | Tool fingerprints and policy versions are recorded on every draft and audit row |
| Auditable by construction | Hash-chained, append-only audit of proposal, decision, execution and effect |

## Vocabulary (doc "Core concepts" applied)
agent-drafthold uses the doc's terms exactly. **Draft** = a proposed side effect (tool plus args) stored for review. **Approval** = a recorded human decision to execute, edit or reject. **Principal** = who a call acts for. **Run** = one agent execution.

Two collisions to manage:
- **MCP "Task"** (the protocol's async-call extension) is not the doc's **Task** (a human work item). Docs always say "MCP Tasks extension" for the protocol feature. agent-drafthold's grouping of drafts is called a **changeset**, not a task.
- **"Confirm" vs "draft"** follow the doc's execution policies (below), not ad hoc words.

## Execution policies and side-effect classes (TOOL contract)
agent-drafthold adopts the doc's vocabulary for policy actions and tool classes. This replaces the HLD's earlier `pass | draft | deny`.

| Doc execution policy | agent-drafthold behaviour | Agent-facing tier |
|---|---|---|
| `auto` | Forward to upstream, audit | normal result |
| `confirm` | Hold the call up to `wait` seconds for an inline decision, then fall back to a draft | URL elicitation tier, or bounded wait then draft |
| `draft` | Store the draft and return its id at once | Tasks tier or text tier |
| `deny` | Return a correctable error naming the rule | error result |

Side-effect classes, which drive the defaults:
- `read-only`
- `write-idempotent`
- `write-non-idempotent`
- `destructive`
- `external-communication`

Mapping from MCP annotations (TOOL-13):
- `readOnlyHint:true` → read-only.
- `idempotentHint:true` → write-idempotent.
- `destructiveHint:true` → destructive.
- `openWorldHint:true` plus a send or post verb → external-communication.
- No annotation → write-non-idempotent.

Annotations count only for upstreams the operator marked `trusted`. An unknown class means `draft`, never `auto` (TOOL-2).

## Requirement map

### Tools
| ID | Requirement (short) | agent-drafthold | Release |
|---|---|---|---|
| TOOL-1 | One pipeline for every caller | Every `tools/call` and every approved execution go through the same policy, validate, execute and audit path. Human-approved origin bypasses re-drafting (DRAFT-2) | v0.1 · one upstream client pool for listing and calls built in M4; the pass-through pipeline (policy, upstream, audit) built in M6; approved execution in M10 |
| TOOL-2 | Non-read-only defaults to confirm or draft | Default policy is `draft` | v0.1 · built in M5 (default `draft`; unknown class, changed, unlisted and uncatalogued tools never `auto`; property test M5-9) |
| TOOL-3 | Execute with the end user's identity | `execute_as` per upstream: `approver`, `requester` or `service`, recorded on each attempt (see DRAFT-3) | v0.1 service + requester, v0.2 approver · `executed_as: service` with its reason recorded on every attempt, built in M10; requester credentials later |
| TOOL-4 | Cap output size, offload large results | Results above `max_result_bytes` are stored, and `gate_draft_status` returns a summary and a handle | v0.2 |
| TOOL-5 | Label tool outputs untrusted | Passed through unchanged. Labelling is the harness's job. The gate tracks taint (SEC-9) | harness |
| TOOL-6 | Long-running tools as suspend and resume | Drafts are exactly this. The MCP Tasks extension is served when the client supports it | v0.1 |
| TOOL-13 | Map annotations to side-effect class; third-party annotations are hints | As above. Trust is per upstream | v0.1 · built in M4 (untrusted hints only make a tool more cautious; operator override wins; trust counts from the applied row) |
| TOOL-14 | Snapshot tool lists in CI to catch drift | Runtime fingerprint quarantine, plus `agent-drafthold snapshot` and `agent-drafthold diff` CLI commands for CI | v0.1 · runtime fingerprint quarantine, `tool.changed`/`tool.confirmed` audit and V7 catalog part built in M4; `snapshot` and `diff` built in M15 |
| TOOL-7/8/9/10/11/12 | Discovery, programmatic calls, spec-generated tools, parallel reads, SDK use, OAuth connectors | TOOL-11 is met by using the official SDK. TOOL-12: an approver connects an upstream once per tenant and its OAuth tokens are stored encrypted, built in M20 (V17); connections per user are later. The rest are harness | v0.1 (11), v0.2 (12) / harness |

### Drafts and human approval (the core chapter)
| ID | Requirement | agent-drafthold | Release |
|---|---|---|---|
| DRAFT-1 | Validate args with the tool schema at creation, every edit, and execution | Validated at creation (an invalid draft returns a correctable error to the model, with no draft stored), on every revision, and again in `reserve` against the current fingerprinted schema | v0.1 · creation and revision validation built in M7; reserve-time check in M10 |
| DRAFT-2 | Execute through the same pipeline; human-approved origin never re-drafts | `origin: human_approved` on the attempt. Permissions are re-checked | v0.1 · approvals bind revision, args hash, fingerprint and policy version (M8); executed through the reviewed definition with `origin: human_approved`, built in M10 |
| DRAFT-3 | Run with the approver's identity, or record why not | `execute_as` plus `executed_as` and `execute_as_reason` on every attempt row | v0.1 record, v0.2 approver creds |
| DRAFT-4 | Explicit executing state with a lease; reconciler for crashes | `executing` state. DBOS ownership is the lease. `unknown` goes to the reconciler | v0.1 |
| DRAFT-5 | Idempotency key from draft id and revision | `key = sha256(draft_id || revision_no)`. A retry of the same revision can never run twice. A new revision gets a new key | v0.1 · key per revision (M0 helper); a revision gets a new key by construction (M7); injected (`meta` or `arg`) at dispatch, built in M10 |
| DRAFT-6 | Accept an idempotency key on draft creation (tool-call id) | `_meta["ai.aatra.gate/tool_call_id"]` is the preferred dedupe key. The time-bucket fingerprint is only the fallback | v0.1 · tool-call id dedupe with the 10-minute fingerprint fallback built in M7 |
| DRAFT-7 | Remote calls outside DB transactions and locks | `dispatch` is a DBOS step, not a transaction. `reserve` and `record` are short transactions on either side | v0.1 |
| DRAFT-8 | Approval policies: role, thresholds, SoD, multi-approver | Argument thresholds and the SoD rule in v0.1. Approver roles and quorum in v0.2 | v0.1 / v0.2 · argument thresholds (policy re-run at decision time) and the SoD rule built in M8; unknown approval keys fail closed |
| DRAFT-9 | Expire drafts with an action: reject, remind or escalate | `on_expire: reject | remind | escalate`. v0.1 ships reject plus a reminder at 50% and 90% of `decide_by` | v0.1 / v0.2 escalate · expire in M10; reminders at 50% and 90% to the approver webhook and email built in M12 |
| DRAFT-10 | Notify the originating run of the decision and result | MCP Tasks status, `gate_draft_status` and `gate_draft_wait`, **plus a signed callback webhook** to the agent harness (SESS-7 envelope) so harnesses can resume without polling | v0.1 · signed harness callback (envelope v1) for decisions and outcomes built in M12; Tasks status in M13 |
| DRAFT-11 | One approval mechanism per surface | A docs page, "Choosing one approval layer": turn off Claude `always_ask` for gated servers, or use only agent-drafthold's `confirm`. agent-drafthold does not double-prompt | v0.1 docs |
| Draft model: revisions | Args revisioned on every edit; who changed what | New `draft_revisions` table. Revision 1 is the agent's; later ones are approver edits or **agent revisions after "request changes"** (below) | v0.1 |
| Draft model: comments and citations | Why each value was chosen | Optional `_meta["ai.aatra.gate/rationale"]` and `citations[]` on the call, shown beside each field in the UI | v0.1 rationale, v0.2 citations · M9b: the UI shows a stored rationale beside "What will run"; recording it from `_meta` on the call is not wired yet |

### Comments and collaboration
| ID | agent-drafthold | Release |
|---|---|---|
| COMM-1 | Review comments anchor to a draft revision plus a JSON pointer to the field. They are marked outdated when that field changes in a later revision | v0.2 |
| COMM-2 | **Request changes**: the reviewer leaves comments and picks the `request_changes` decision. The agent sees them via `gate_draft_status`, Tasks status or the callback, and calls `gate_revise_draft(draft_id, args, reply)`, which creates revision n+1. This is the pull-request loop | v0.1 (single comment) / v0.2 (anchored) · agent side (status shows reviewer comments, `gate_revise_draft`) built in M7; reviewer side in M8/M9 |
| COMM-3 | Citations stored as structured references | v0.2 |
| COMM-6 | Comments are append-only, with edit history | v0.1 · append-only comments (no update or delete path) built in M7 |

### Durable execution
| ID | agent-drafthold | Release |
|---|---|---|
| DUR-1/2 | Checkpoint every transition. Idempotency key per draft revision | v0.1 |
| DUR-3 | DBOS executor ownership plus recovery on restart. `recoverWorkflows` for dead executors | v0.1 · the `in_flight` attempt commits before dispatch; dispatch claims a committed guard first; crash harness at four points, built in M10 |
| DUR-4 | Every wait (decision, execution window, reconcile) is persisted with a resume trigger and an expiry action | v0.1 · schema built in M1; executing state, unknown never retried, expiry and lapse sweeps built in M10; reconcile in M11 |
| DUR-6 | Retries are aware of side effects. `retriesAllowed:false` unless the tool is idempotent. Intent record before dispatch | v0.1 · idempotency key injection modes none, meta and arg built in M10 (header later) |
| DUR-7 | **Workers run separately from request serving.** One image, two roles: `drafthold serve` and `drafthold worker`, with `drafthold all` for dev. This changes the HLD's "in-process v0.1" | v0.1 · built in M15 (`serve`, `worker`, `all`, `start`; Postgres wake-ups from serve to worker; the dispatch sweep as the backstop) |
| DUR-8 | Push wake-ups: DBOS send and recv, and Postgres LISTEN/NOTIFY for UI and status | v0.1 · lapse at reserve and by sweep, built in M10 |
| DUR-11 | Reconciler sweeps every minute for drafts stuck past expiry or `executing` past a timeout. Target: detected and resolved in under 10 minutes | v0.1 · markers, probes (found / not found / inconclusive), one same-key retry, the human reconcile queue and the stuck sweep built in M11; the queue shows attempts and the last probe outcome (M9b) |
| Recovery matrix | Filled in HLD section 9.1 | v0.1 |

### Security, multi-tenancy and governance
| ID | agent-drafthold | Release |
|---|---|---|
| SEC-1 | The agent's token is verified and never passed through. On-behalf-of user comes from the token, never from a header the caller sets | v0.1 · verification and principal built in M3 (only `authorization` is read; no token material in principals or errors; JWKS fetch carries no agent credential); end-to-end "never reaches the upstream": upstream pool part built in M4 (only configured credentials; caller metadata has no path upstream), server part in M6; protected resource metadata (RFC 9728) in M16 |
| SEC-2 | Separate credentials per upstream and for webhook signing, with a rotation runbook | v0.1 · a separate, distinct signing secret per notification target built in M12; per-upstream credentials in M4 |
| SEC-3/4 | Every route authenticated by default. Constant-time comparison for token hashes | v0.1 · constant-time token hash comparison built in M3; `/mcp` authenticated before the SDK, built in M6 |
| SEC-5 | Operator views of draft args are audited (`audit.viewed`) | v0.2 |
| SEC-6 | **Postgres row-level security on `tenant_id`** for every table, with the app filter as a second layer | v0.1 · built in M1 (forced RLS on every tenant table, SET LOCAL ROLE gate_app, app filter) |
| SEC-8/9 | **Run taint**: when a run has called any `openWorldHint` or untrusted-upstream read, a policy can force `external-communication` tools to draft (`when: run.tainted`) | v0.1 · built in M5 (rules match `run.tainted`; taint per run and per principal within a window, so a new `run_id` or a credential switch does not clear it; V14 policy part); marking taint after each read in M6 |
| SEC-12 | Field-path redaction applied **on write** to audit, logs and spans | v0.1 · audit redaction built in M2 (@drafthold/core redact); logs and spans in M14 |
| SEC-13 | Draft args and results **encrypted at rest** (AES-256-GCM envelope; key from env or KMS). Retention per data class | v0.1 encryption / v0.2 retention jobs · AES-256-GCM primitive and key rotation built in M0 |
| SEC-15/16 | Rate limits and max pending drafts per principal in v0.1. Call and spend budgets per run, user and tenant in v0.2 | v0.1 / v0.2 |

### Observability
| ID | agent-drafthold | Release |
|---|---|---|
| OBS-1/2 | `traceparent` propagated from incoming `_meta` to the upstream, and through DBOS steps. Approval and execution spans **link** to the creation span | v0.1 · built in M14 (creation context stored on the draft; `draft.decide`, `draft.execute`, `draft.reconcile` as new traces linked to it; CLIENT context sent upstream) |
| OBS-4 | Tool fingerprint and policy version on spans | v0.1 · built in M14 |
| OBS-5 | Arg and result capture: `off | redacted | full`, per tenant | v0.1 · built in M14 (`observability.capture`, per-tenant overrides, redact paths; off by default) |
| Trace shape | `execute_tool` span with side-effect class, policy applied, approval id, idempotency key. A **`wait` span** of kind `approval`, with duration and resolution | v0.1 |
| Dashboards | Approval wait time p50 and p95, expired approvals, unknown outcomes, reconcile age, drafts pending per tenant | v0.1 metrics, a Grafana JSON in `deploy/` |

### Auditability
| ID | agent-drafthold | Release |
|---|---|---|
| AUD-1 | Hash chain per tenant, no UPDATE or DELETE grants, verify endpoint | v0.1 · built in M2 (per-tenant chain, INSERT/SELECT only, verifyChain); endpoint in M8 |
| AUD-2 | **Downstream record ids**: a per-tool `result_ref_path` (for example `$.number` for a GitHub issue) is extracted into the `exec.succeeded` event, and the marker is embedded in the payload | v0.1 · payload rule built in M2; `result_ref_path` extraction into `exec.succeeded` and the attempt row built in M10 |
| AUD-3 | `policy.changed` and `config.changed` store before and after values | v0.1 · built in M2 (policy.changed and config.changed need before and after) |
| AUD-4 | Retention per event type, legal hold flag | v0.2 |
| AUD-5 | `agent-drafthold audit export --tenant` produces JSONL with the chain proof | v0.1 · export and offline verify built in M2; `audit export` and `audit verify` (live and offline) built in M15 |
| AUD-6 | Draft timeline view: proposal, revisions, comments, decision, attempts and effect, on one page | v0.1 · draft timeline (revisions, diffs, comments, decisions and audit events on one page) built in M9; attempts and effect join in M10; rebuilt in M9b (what will run, decision panel, conversation, outcome with result and attempts, activity sentences) |

### Tasks (human work items) → changesets
| ID | agent-drafthold | Release |
|---|---|---|
| TASK-1 | Drafts carry the run and agent from harness-verified identity, never from a value the model supplies | v0.1 · agent from verified credentials and attribution-only `run_id` built in M3; drafts use them in M7 |
| TASK-2/3 | **Changesets**: several drafts from one run grouped and approved together, with typed references between them (`{"$ref": "d_1.result.id"}`) resolved at execution time, and cycles rejected. Example: "create customer" then "create subscription for that customer". A PR with several commits | v0.3 |
| TASK-5 | Same as DRAFT-10 | v0.1 · MCP Tasks tier (task per draft, `tasks/get`, `tasks/cancel`) built in M13, with the text tier as default; URL elicitation deferred until approver OIDC |
| TASK-7 | agent-drafthold is the system of record for drafts and decisions. Business apps receive projections through webhooks | v0.1 |

### Evals (harness tests applied to the gate itself)
| Layer | agent-drafthold test suite |
|---|---|
| Unit (no model) | Policy, state machine and reconcile with scripted upstreams |
| Recorded replay | `packages/cassette`: real agent and upstream sessions recorded once, replayed offline (V10) |
| Contract | Snapshots of the gate's `tools/list`, meta-tool schemas, webhook envelopes and audit event schema |
| State | After each scenario, assert the upstream sandbox state, such as "exactly one issue with marker d_..." |
| Red-team | An injected agent tries to self-approve, forge `run_id`, guess draft ids, or replay a decision |

### Non-functional targets adopted
| Area | Target |
|---|---|
| Correctness | **Zero duplicate side effects per 10,000 approved writes** (V5 and V12 at scale) |
| Durability | Zero drafts lost on crash or deploy |
| Recovery | A stuck draft is detected and resolved (or queued for a human) in under 10 minutes |
| Responsiveness | Draft returned to the agent in p95 under 200 ms. Approval to dispatch in p95 under 2 s |
| Security | Zero unauthenticated or unaudited destructive endpoints |
| Operability | Workers scale independently of the API (DUR-7) |

## Out of scope (harness): LOOP-*, AGENT-*, SESS-* (except webhooks), VER-* (except fingerprints), HARN-*, most EVAL-*
These belong to the agent harness. The future `durable-agent` reference harness (deferred) would implement them, with agent-drafthold as its tool-execution and approval layer.

## Open decisions in the doc, answered for agent-drafthold
| # | Question | agent-drafthold answer |
|---|---|---|
| 1 | Durability mechanism | Durable workflow engine: DBOS Transact on Postgres |
| 6 | Approval style per surface | Both, kept distinct: `confirm` (inline, bounded) and `draft` (async review). One mechanism per surface (DRAFT-11) |
| 7 | System of record for drafts | agent-drafthold. Business apps get webhook projections |
| 8 | Identity across services | Verified agent token, plus `execute_as` per upstream with an audited on-behalf-of |
| 11 | Tool exposure to external clients | MCP server (the gate itself) |
| 14 | Retention per data class | Drafts 90 days, audit indefinitely in OSS (operator's Postgres), bodies per `store_bodies` |
| 15 | Multi-tenant isolation | Row-level security on `tenant_id` |
