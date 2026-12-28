# How to run agent-drafthold

New here? Start with the [Quickstart](quickstart.md), then [Put your own tool behind Drafthold](your-own-tool.md).

This guide covers every way to run the gate, from a five-minute Docker quickstart to a split production deployment. It also shows, with diagrams, how agents, people, the gate and your MCP servers interact.

- [1. What runs where](#1-what-runs-where)
- [2. Quickstart with Docker](#2-quickstart-with-docker)
- [3. Connect an agent](#3-connect-an-agent)
- [4. Approve, edit, request changes, reject](#4-approve-edit-request-changes-reject)
- [5. Sequence diagrams](#5-sequence-diagrams)
- [6. Running for real](#6-running-for-real)
- [7. Configuration reference (short)](#7-configuration-reference-short)
- [8. Operations](#8-operations)
- [9. Development](#9-development)
- [10. Troubleshooting](#10-troubleshooting)
- [11. Testing guide](#11-testing-guide)

---

## 1. What runs where

```mermaid
flowchart LR
  subgraph Agents
    A1["Claude Code / Cursor / any MCP client"]
  end
  subgraph People
    P1["Approver (browser)"]
    P2["Approver tooling (HTTP API)"]
  end
  subgraph Gate["agent-drafthold (one image)"]
    S["drafthold serve<br/>/mcp · /ui · /api · /healthz · /readyz"]
    W["drafthold worker<br/>executor · sweeps · reconciler · notifications"]
  end
  DB[("Postgres<br/>drafts, audit chain, RLS")]
  DBOS[("Postgres <db>_dbos<br/>durable workflows")]
  U1["Upstream MCP server(s)<br/>GitHub, tracker, email, ..."]
  O["OTLP collector (optional)"]
  N["Webhooks / email (optional)"]

  A1 -- "MCP over HTTP + agent token" --> S
  P1 -- "session cookie" --> S
  P2 -- "approver token" --> S
  S -- "reads pass through" --> U1
  S <--> DB
  S -- "pg_notify wake-up" --> W
  W <--> DB
  W <--> DBOS
  W -- "approved writes, at most once" --> U1
  W --> N
  S -. traces/metrics .-> O
  W -. traces/metrics .-> O
```

| Piece | What it does |
|---|---|
| `drafthold serve` | MCP endpoint for agents (`/mcp`), approval UI (`/ui`), decision API (`/api`), health checks. Decides each call with the policy: pass, deny, or hold as a draft. No executor. |
| `drafthold worker` | Runs approved drafts through a durable DBOS workflow (reserve, dispatch once, record), expires and lapses drafts, reconciles unknown outcomes, sends notifications. No HTTP. |
| `drafthold all` | Both in one process. Used by the quickstart and small setups. |
| Postgres | Drafts, revisions (arguments encrypted), decisions, attempts, the hash-chained audit log. Row-level security keeps tenants apart. |
| `<db>_dbos` | DBOS's own database for workflow checkpoints (created automatically). |

A call's path, in one sentence: **reads pass through; writes become drafts; a person decides; an approved draft is sent to the upstream at most once; anything uncertain waits for a person and is never resent blindly.**

---

## 2. Quickstart with Docker

You need Docker (with Compose) and `openssl`.

```sh
git clone https://github.com/aatra-ai/agent-drafthold && cd agent-drafthold
deploy/quickstart.sh
docker compose -f deploy/docker-compose.yml up --build
```

`deploy/quickstart.sh` writes `deploy/.env` and prints two tokens **once** (the gate stores only their SHA-256):

| Token | Prefix | Used by |
|---|---|---|
| Agent token | `dh_` | your MCP client, as `Authorization: Bearer ...` |
| Approver token | `dha_` | you, to sign in at `/ui` or call `/api` |

Compose then starts, in order:

```mermaid
sequenceDiagram
  autonumber
  participant C as docker compose
  participant PG as postgres
  participant M as migrate (drafthold migrate)
  participant T as tenant (drafthold tenant add demo)
  participant D as demo-upstream
  participant G as gate (drafthold all)
  C->>PG: start, run deploy/initdb (creates login drafthold_app, member of gate_app; creates drafthold_dbos)
  PG-->>C: healthy
  C->>M: run as owner (postgres)
  M->>PG: apply migrations under an advisory lock
  M-->>C: exit 0
  C->>T: run as drafthold_app
  T->>PG: insert tenant "demo" (idempotent)
  T-->>C: exit 0
  C->>D: start demo tracker MCP server on :8091
  C->>G: start, connect as drafthold_app
  G->>PG: refuse to start if migrations are pending
  G->>D: list tools, store fingerprints
  G-->>C: /readyz 200 (healthy)
```

The gate listens on <http://localhost:8080>. **Use `localhost`, not `127.0.0.1`**: the gate checks the `Host` header against its public URL (DNS-rebinding protection).

Useful variations:

```sh
DRAFTHOLD_PORT=8090 docker compose -f deploy/docker-compose.yml up -d --build   # another port (set PUBLIC_URL in deploy/.env to match)
docker compose -f deploy/docker-compose.yml logs -f gate                         # JSON logs
docker compose -f deploy/docker-compose.yml down                                 # stop
docker compose -f deploy/docker-compose.yml down -v                              # stop and delete the database
pnpm smoke:compose                                                               # automated end-to-end check of the stack
```

To start over with new tokens: `docker compose ... down -v`, delete `deploy/.env`, run `deploy/quickstart.sh` again.

---

## 3. Connect an agent

Claude Code:

```sh
claude mcp add --transport http drafthold http://localhost:8080/mcp \
  --header "Authorization: Bearer <agent token>"
```

Any MCP client that speaks Streamable HTTP works the same way (URL `http://localhost:8080/mcp`, the agent token as a bearer header). The gate serves both the 2026-07-28 protocol and 2025-era clients.

What the agent sees:

| Upstream tool | Gate tool name | Example |
|---|---|---|
| `create_issue` on upstream `tracker` | `tracker__create_issue` | held as a draft |
| `list_issues` | `tracker__list_issues` | passes through (read-only, trusted) |
| `delete_repo` | `tracker__delete_repo` | denied by rule `no-deletes` |

Plus the gate's own tools:

| Tool | Purpose |
|---|---|
| `gate_draft_status(draft_id)` | Status, current arguments, reviewer comments, and the upstream result once it ran |
| `gate_draft_wait(draft_id, max_seconds ≤ 50)` | Waits for a change of status |
| `gate_list_my_drafts(status?)` | The agent's own drafts |
| `gate_revise_draft(draft_id, args, reply)` | Answers a change request with a new revision |
| `gate_withdraw_draft(draft_id, reason)` | Withdraws an undecided draft |

A held call's reply (Claude Code shows the model only `structuredContent`, so the wording is there too):

```json
{
  "message": "Draft d_... created. This action has NOT been executed. A human must approve it: http://localhost:8080/ui/d/d_... . Check with gate_draft_status {\"draft_id\":\"d_...\"}. Do not retry this call.",
  "draft_id": "d_...",
  "status": "pending_approval",
  "executed": false,
  "retry_allowed": false,
  "approval_url": "http://localhost:8080/ui/d/d_...",
  "decide_by": "2026-11-28T15:05:11.146Z",
  "tool": "tracker__create_issue",
  "draft": "new"
}
```

Clients that declare MCP Tasks get the same draft as a task (`tasks/get`, `tasks/cancel`). The shipped Agent Skill (`packages/gate/skills/agent-drafthold/SKILL.md`) teaches any agent what a draft means.

---

## 4. Approve, edit, request changes, reject

**In the browser:** open <http://localhost:8080/ui>, sign in with the approver token.

- **Inbox** (`/ui`): tabs Needs decision, Changes requested, In progress, Needs reconcile, Done, All; filters; `j`/`k` to move, `/` to search.
- **Draft page** (`/ui/d/<id>`): *What will run* (fields, with changes marked), the decision panel (Approve; Edit, then approve; Request changes; Reject), the conversation, the outcome (what the tool returned) and the activity.
- **Reconcile** (`/ui/reconcile`): drafts whose outcome is unknown; record what happened (it ran, it did not, send again with the same key, stop tracking).
- **Audit log** (`/ui/audit`): every event, with a live check of the hash chain.

**Over HTTP** (approver token):

```sh
curl -X POST http://localhost:8080/api/drafts/<id>/decision \
  -H "authorization: Bearer <approver token>" -H "content-type: application/json" \
  -d '{"decision":"approve","revision":1,"decision_id":"any-unique-id"}'
# decision: approve | reject | request_changes (needs "comment"); approve may carry "args_final" (an edit)
```

`decision_id` makes a decision exactly once: repeating the same request returns the stored decision.

---

## 5. Sequence diagrams

### 5.1 A read passes through

```mermaid
sequenceDiagram
  autonumber
  actor Ag as Agent (MCP client)
  participant S as serve (/mcp)
  participant P as Policy
  participant DB as Postgres
  participant U as Upstream
  Ag->>S: tools/call tracker__list_issues (Bearer agent token, _meta.traceparent)
  S->>S: authenticate, resolve tenant, agent, run, user
  S->>DB: catalog (reviewed tool definition), run taint
  S->>P: evaluate(tool, args, run) → auto (rule reads-pass)
  S->>U: tools/call list_issues (_meta.traceparent of the CLIENT span)
  U-->>S: result
  S->>DB: audit call.passed (one transaction; taint the run if the source is untrusted)
  S-->>Ag: result (upstream server info stripped)
```

### 5.2 A write is held, approved, and runs once

```mermaid
sequenceDiagram
  autonumber
  actor Ag as Agent
  participant S as serve
  participant DB as Postgres
  actor R as Approver
  participant W as worker (DBOS)
  participant U as Upstream
  Ag->>S: tools/call tracker__create_issue {title}
  S->>S: validate args against the tool schema, evaluate policy → draft
  S->>DB: insert draft + revision 1 (args encrypted) + audit draft.created (one transaction)
  S-->>Ag: "NOT executed", draft_id, approval_url, retry_allowed:false
  Note over Ag: The agent reports the draft and carries on. It never retries the call.
  R->>S: open /ui/d/<id>, Approve revision 1 (CSRF, session)
  S->>DB: lock audit chain, then the draft row; CAS pending → approved; decision row; audit draft.approved
  S-->>W: pg_notify drafthold_exec {tenant, draft}
  W->>DB: reserve: CAS approved → executing, attempt 1 in_flight, idempotency key (checkpointed)
  W->>DB: dispatch guard: set dispatch_started_at once (only if NULL)
  W->>U: tools/call create_issue (the approved revision's args, idempotency key, traceparent)
  U-->>W: result
  W->>DB: record: attempt succeeded, result encrypted, draft → succeeded, audit exec.succeeded
  W-->>R: (notification webhook/email, if configured)
  Ag->>S: gate_draft_status(draft_id)
  S-->>Ag: "approved and executed (succeeded)", result
```

If no worker is listening when the approval is made, the notification is lost but nothing else is: the worker's dispatch sweep finds every approved draft (at start and every `worker.sweep_seconds`).

### 5.3 Request changes and revise

```mermaid
sequenceDiagram
  autonumber
  actor Ag as Agent (any session)
  participant S as serve
  participant DB as Postgres
  actor R as Approver
  R->>S: Request changes (comment required)
  S->>DB: pending → changes_requested, comment on revision 1, audit
  Ag->>S: gate_list_my_drafts / gate_draft_status
  S-->>Ag: changes_requested, the comment, the current args
  Ag->>S: gate_revise_draft(draft_id, args, reply)
  S->>S: validate args, evaluate policy again (a revision cannot dodge a deny)
  S->>DB: revision 2 + agent reply, changes_requested → pending, audit draft.revised
  R->>S: Approve revision 2 (binds exactly revision 2's args hash)
```

### 5.4 Crash in the middle of sending: unknown, then reconcile

```mermaid
sequenceDiagram
  autonumber
  participant W1 as worker (killed)
  participant W2 as worker (restarted, same executor_id)
  participant DB as Postgres
  participant U as Upstream
  actor R as Approver
  W1->>DB: dispatch guard claimed (dispatch_started_at set)
  W1->>U: tools/call create_issue
  Note over W1: SIGKILL before the result is recorded
  W2->>DB: DBOS recovers the workflow; the dispatch step finds the guard already claimed
  W2->>DB: record attempt unknown (crash_detected), draft → unknown. Nothing is resent.
  alt the tool has a probe (and a marker in the call)
    W2->>U: probe, e.g. search for the marker
    U-->>W2: found → reconciled_succeeded / not found (authoritative) → one retry with the same key
  else no probe
    R->>S: /ui/reconcile: It ran / It did not run / Send again (same key) / Stop tracking, with a reason
  end
```

`drafthold restart <draft-id>` refuses any draft that may have run; it only starts an approved draft that never dispatched.

### 5.5 Decision states

```mermaid
stateDiagram-v2
  [*] --> pending: draft created
  pending --> changes_requested: request changes
  changes_requested --> pending: agent revises
  pending --> approved: approve (optionally edited)
  pending --> rejected
  pending --> withdrawn: agent withdraws
  pending --> expired: decide_by passed
  approved --> executing: reserve
  approved --> approval_lapsed: execute_within passed
  approved --> blocked_tool_changed: tool fingerprint changed
  approval_lapsed --> approved: approve again
  blocked_tool_changed --> approved: approve again
  executing --> succeeded
  executing --> failed
  executing --> unknown: outcome lost
  unknown --> reconciled_succeeded
  unknown --> reconciled_failed
  unknown --> executing: one retry, same key
  unknown --> abandoned
```

### 5.6 Traces (when OTLP export is on)

```mermaid
flowchart LR
  subgraph T1["Trace 1 (agent's request)"]
    A["SERVER tools/call tracker__create_issue<br/>draft.id, rule, policy.version, fingerprint"]
  end
  subgraph T2["Trace 2 (days later)"]
    B["INTERNAL draft.decide<br/>approver.id, decision"]
  end
  subgraph T3["Trace 3"]
    C["INTERNAL draft.execute<br/>attempt, outcome"] --> C2["CLIENT tools/call create_issue<br/>traceparent sent upstream"]
  end
  B -. link .-> A
  C -. link .-> A
```

---

## 6. Running for real

### Roles and scaling

```sh
drafthold serve  --config /etc/drafthold.yaml   # scale for traffic; behind a load balancer
drafthold worker --config /etc/drafthold.yaml   # scale for throughput; one stable worker.executor_id each
drafthold all    --config /etc/drafthold.yaml   # small setups
drafthold start  --config /etc/drafthold.yaml   # the role named by `roles:` in the config
```

Give **each worker its own stable `worker.executor_id`** (for example the StatefulSet pod name): after a restart DBOS resumes that worker's unfinished workflows by this id.

### Database logins

| Login | Used by | Needs |
|---|---|---|
| Owner (e.g. `postgres`) | `drafthold migrate` only | creates tables, the `gate_app` role |
| App login (e.g. `drafthold_app`) | `serve`, `worker`, `tenant add`, `audit`, `restart` | member of `gate_app`; **not** a superuser and not `BYPASSRLS` (row-level security keeps tenants apart); owner of `<db>_dbos` or allowed to create it |

`deploy/initdb/01-app-login.sh` shows the setup.

### Upgrade sequence

```mermaid
sequenceDiagram
  autonumber
  participant Op as Operator
  participant M as drafthold migrate (owner)
  participant S as serve (new version)
  participant W as worker (new version)
  Op->>M: run once per release (advisory lock: safe if two start)
  M-->>Op: Applied N migrations / up to date
  Op->>W: roll workers (SIGTERM: finish in flight, 8 s drain; same executor_id)
  Op->>S: roll serve (refuses to start while a migration is pending)
```

### Environment

| Variable | Purpose |
|---|---|
| `DRAFTHOLD_CONFIG` | Config file (default `./drafthold.yaml`; `--config` wins) |
| `GATE_ENCRYPTION_KEY` | 32 bytes, base64: encrypts arguments and results at rest. `GATE_ENCRYPTION_KEYS_OLD` (comma-separated) for rotation |
| `DATABASE_URL` and any `${VAR}` the config references | Interpolated into the config |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Turns on OTLP/HTTP export of traces and metrics (`OTEL_SERVICE_NAME`, `OTEL_METRIC_EXPORT_INTERVAL` also apply) |

### Health

- `GET /healthz`: the process is up.
- `GET /readyz`: the database answers (503 otherwise).
- Shutdown: SIGTERM stops accepting, waits up to 8 s for requests in flight, then releases everything; a second signal exits at once. Give containers a stop grace period above 8 s (compose uses 20 s).

---

## 7. Configuration reference (short)

```yaml
server:
  public_url: https://gate.example.com     # approval links; Host header check
  listen: 0.0.0.0:8080
database_url: ${DATABASE_URL}
roles: all                                 # for `drafthold start`

agents:
  - { id: claude, tenant: acme, auth: { kind: bearer, token_hash: "${AGENT_TOKEN_HASH}" } }
approvers:
  - { id: ann, tenant: acme, user_id: ann, auth: { kind: bearer, token_hash: "${APPROVER_TOKEN_HASH}" } }

upstreams:
  - id: gh
    tenant: acme
    transport: http                        # or stdio (command, args, env)
    url: https://mcp.example.com/mcp
    auth: { mode: none }                    # or service_token (a fixed token), or oauth (an approver signs in)
    trust: trusted                          # untrusted sources taint the run
    write_concurrency: 1                    # 1 = one write at a time (default); up to 32 lanes, each with its own worker slot
    tools:
      create_issue:
        marker: { path: body, format: "\n\n<!-- gate:{draft_id} -->" }
        probe: { tool: search_issues, args: { q: "gate:{draft_id}" }, match: "$.items[0]", authoritative: true }

policies:                                   # first match wins; no match = draft
  - { id: no-deletes, match: { tool: gh__delete_* }, action: deny, reason: Deleting is not allowed for agents }
  - { id: reads, match: { annotations: { readOnlyHint: true }, upstream_trust: trusted }, action: auto }
  - { id: no-email-after-web-read, match: { side_effect_class: external-communication, run: { tainted: true } }, action: draft }

drafts: { decide_by_seconds: 259200, execute_within_seconds: 900 }
reconcile: { stuck_after_seconds: 900 }
worker: { executor_id: worker-1, sweep_seconds: 30 }
notify: []                                  # approver webhook / email; agents[].callback for the agent's harness
observability:
  capture: off                              # off | redacted | full (arguments and results on spans)
  tenants: { acme: { capture: redacted } }
```

Check a file without starting anything: `drafthold config check --config drafthold.yaml` (prints error paths, never values).

A deny `reason` that contains "guaranteed", "secure" or "prevents" is not shown to agents; they get a standard reason instead. `config check` and the startup log warn about it.

---

## 8. Operations

| Command | Use |
|---|---|
| `drafthold migrate [--status]` | Apply or list migrations (owner login) |
| `drafthold tenant add <id> [--name]` · `tenant list` | Create a tenant; list the config's tenants and whether each exists |
| `drafthold token agent` · `token approver` | New token (shown once) and the hash line for the config |
| `drafthold config check` | Validate the config |
| `drafthold audit export --tenant <t> [--out f]` | JSONL of the audit chain with its proof |
| `drafthold audit verify --file f` · `--tenant <t>` | Check an export offline, or the live chain |
| `drafthold snapshot --tenant <t> [--upstream u] --out tools.json` | Record tool fingerprints (commit it) |
| `drafthold diff --tenant <t> --snapshot tools.json` | Exit 1 if an upstream's tools changed (run in CI) |
| `drafthold restart <draft-id> --tenant <t>` | Start an approved draft that never dispatched; refuses anything that may have run |
| `drafthold demo-upstream [--port 8091]` | The demo issue tracker, for trying the gate |

Metrics (OTLP): `drafthold.calls{outcome}`, `drafthold.decisions{decision,upstream,tool}`, `drafthold.decision.duration`, `drafthold.executions{status}`, `drafthold.drafts.pending{tenant}`, `drafthold.drafts.unknown{tenant}`, `drafthold.reconcile.oldest_age{tenant}`.

---

## 9. Development

Prerequisites: Node 24, pnpm 11, Docker (tests start Postgres with testcontainers).

```sh
pnpm install
pnpm check                 # typecheck, lint, unit tests with coverage
pnpm test:int              # integration tests (Postgres in Docker)
pnpm test:int:cov          # integration coverage (executor needs 100% branches)
pnpm release-gate          # V1 to V17, with no model API keys
V12_WRITES=10000 pnpm vitest run --project int test/release-gate/v12-load-chaos.int.test.ts   # full chaos run
pnpm smoke:compose         # build the image and drive the compose stack end to end
pnpm demo                  # local gate on 127.0.0.1:8080 with a demo upstream (dev only)
pnpm demo:try              # act as the agent against the demo
pnpm demo:decide           # approve demo drafts from the command line
```

Module briefs and the build plan: `docs/modules/`, `docs/plan/`. Status: `docs/modules/STATUS.md`.

### Testing with a real agent (headless Claude Code)

```sh
cat > mcp.json <<'EOF'
{ "mcpServers": { "drafthold": { "type": "http", "url": "http://localhost:8080/mcp",
  "headers": { "Authorization": "Bearer <agent token>" } } } }
EOF
claude -p "Look at the open issues, file a bug about ..., then email the lead a summary." \
  --mcp-config mcp.json --strict-mcp-config --allowedTools "mcp__drafthold__*" \
  --model sonnet --output-format stream-json --verbose > run.jsonl
```

Then decide in the UI and run the agent again in a new session ("check your drafts and handle the feedback").

---

## 10. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| The agent is told a server is not signed in | An approver connects it at `/ui/connections`; see [the guide](your-own-tool.md#tools-that-need-an-oauth-sign-in) |
| `Invalid Host` / 403 from `/mcp` | Use the host in `server.public_url` (for example `localhost`, not `127.0.0.1`) |
| "Cross-site request refused" on sign-in | The page and `public_url` origins differ; open the UI at the public URL |
| `serve` refuses: migrations pending | Run `drafthold migrate` as the owner |
| "Tenant X does not exist" at startup | `drafthold tenant add X` |
| A tool shows as quarantined / calls denied "tool changed" | The tool or its server changed. Review it on the **Changed tools** page (`/ui/tools`) and accept it |
| An approved draft does not run | Is a worker running? It also picks up approvals on its next sweep. `drafthold restart <id>` reports whether it started |
| A draft stays `unknown` | It may have run; check the upstream and record the outcome in `/ui/reconcile`. It is never resent blindly |
| 50 approvals/s to one upstream are slow | One write at a time per upstream by default; raise `write_concurrency` for that upstream |
| Nothing reaches the collector | Set `OTEL_EXPORTER_OTLP_ENDPOINT` for the gate process |

---

## 11. Testing guide

### 11.1 Test layers

```mermaid
flowchart TB
  U["Unit (Vitest)<br/>packages/*/test/**/*.test.ts<br/>no network, no Docker, fast"] --> I
  I["Integration (Vitest + testcontainers Postgres 17)<br/>packages/*/test/**/*.int.test.ts, test/**/*.int.test.ts<br/>fresh database per file from a migrated template; in-memory fake upstream"] --> C
  C["Crash and chaos<br/>child-process workers killed with SIGKILL at named fault points (V5, V16)<br/>real CLI processes under random kills (V12)"] --> R
  R["Release gate<br/>pnpm release-gate: V1 to V17, no model API keys"] --> E
  E["End to end, by hand or script<br/>pnpm smoke:compose (Docker image), browser checks, a real agent (headless Claude Code)"]
```

| Layer | Command | Runs | Notes |
|---|---|---|---|
| Unit | `pnpm test` (`pnpm test:cov` with coverage) | every change | Coverage: lines 90%, branches 85%; `state/` and `executor/` need 100% branches |
| Changed only | `pnpm check:changed` | before stopping work | typecheck + lint + unit tests touched by the change |
| Full local gate | `pnpm check` | before a commit | typecheck, Biome lint, unit tests with coverage |
| Integration | `pnpm test:int` | before a commit | needs Docker; about a minute |
| Integration coverage | `pnpm test:int:cov` | before a merge | database, network and executor code is measured here |
| Release gate | `pnpm release-gate` | before a release | prints a V1 to V17 table; fails if any V has no passing test |
| Compose smoke | `pnpm smoke:compose` | after Docker or deploy changes | builds the image, brings the stack up on port 18080, drives read → draft → approve → execute, checks the gate's database login is not a superuser, tears down |

### 11.2 Running a subset

```sh
pnpm vitest run --project unit packages/ui                                   # one package
pnpm vitest run --project int packages/gate/test/ui/ui.int.test.ts            # one file
pnpm vitest run --project int packages/gate/test/cli -t "M15-9"               # one case by name
pnpm vitest run --project int test/release-gate                               # all release-gate files
V12_PENDING=1000 V12_WRITES=10000 pnpm vitest run --project int test/release-gate/v12-load-chaos.int.test.ts --silent=false
```

`--silent=false` shows the measurements V12 prints (p95, kills, final statuses, duplicates).

### 11.3 Where tests live and how they are named

| Area | Location |
|---|---|
| Core (config, crypto, ids, redaction) | `packages/core/test/` |
| Policy engine | `packages/policy/test/` |
| UI rendering, accessibility (axe-core in jsdom), design tokens | `packages/ui/test/` |
| Gate: auth, catalog, server, drafts, API, UI routes, executor, reconcile, notify, tiers, CLI, telemetry | `packages/gate/test/<area>/` |
| Crash harness | `packages/gate/test/crash/` (worker child process + fault points) |
| Release gate V-tests | `test/release-gate/`, plus V-tagged tests in module folders |
| Helpers | `packages/gate/test/setup/db.ts` (`createTestDb`), `fakes/upstream.ts` (`startFakeUpstream`, `fakeTool`), `server/harness.ts` (`startTestGate` with in-memory spans and metrics), `fakes/agent.ts` (`connectAgent`) |

Each test is named after the module brief's acceptance case: `Mxx-<n>: <behaviour>` (for example `M15-9`), review additions as `Mxx-<n> (review): ...`, and release cases carry their V tag (`V12 phase 2: ...`). The release-gate runner finds V-tests by that tag in the full test name.

### 11.4 Writing a test

1. Add the case to the module's brief (`docs/modules/Mxx-*.md`), then write the failing test first, named after it.
2. Integration tests get their own database: `const db = await createTestDb()`; seed a tenant with `seedBareTenant(db.app, "acme")`; drop it in `afterAll`.
3. Assert behaviour as the app role (`db.app`); use the owner pool (`db.owner`) only for setup and inspection. Draft statuses change only through legal transitions (`transitionDraft`); the database refuses anything else.
4. Upstreams are fakes: `startFakeUpstream([fakeTool("create_issue", {...})])` records every call (`up.calls`, including `_meta`), and can delay, fail, drop connections (`dropCalls`) or answer with a handler (`setCallHandler`).
5. Spans and metrics: `startTestGate(...)` returns `gate.exporter` (finished spans) and `gate.metrics()` (collected metrics).
6. Prove a test guards something: briefly break the code it covers and confirm the test fails (mutation check), then restore it.
7. Never weaken or skip a test to get green; if one is wrong, change it and say why in the brief's review log.

### 11.5 Crash and chaos testing

- **V5 and V16** (`packages/gate/test/crash/`): a worker child process is killed with SIGKILL at named fault points (`in_reserve_after_commit`, `after_reserve`, `in_dispatch_after_send`, `after_dispatch_before_record`, set through the environment), then restarted with the same executor id. The test checks the final status and the number of upstream calls (never more than one).
- **V12** (`test/release-gate/v12-load-chaos.int.test.ts`): `drafthold serve` and two `drafthold worker` processes. Phase 1 approves drafts at 50 per second and checks p95 decision-to-dispatch under 2 s (the test upstream uses `write_concurrency: 8`). Phase 2 approves writes while a random worker is killed and restarted every 1.5 to 3 s, and checks that no draft reached the upstream more than once. A draft killed mid-dispatch may end `unknown`: that is correct (it waits for a person).

### 11.6 Testing the UI

- Automated: `packages/ui/test/pages.test.ts` renders every page in each state and runs axe-core (zero violations), checks escaping of hostile text, one `h1`, landmarks, `aria-describedby` targets; `design.test.ts` checks every colour pair for WCAG contrast in light and dark; `packages/gate/test/ui/*.int.test.ts` drive the routes with real cookies, CSRF and forms.
- By hand: `pnpm demo`, sign in at <http://127.0.0.1:8080/ui> with `approverToken` from `packages/gate/.demo/connect.json`, and check desktop (1440 px), tablet (768 px) and phone (390 px) widths in light and dark (the theme switch is in the account menu), keyboard only (Tab, `j`/`k`, `/`), and with JavaScript off (every page and action still works).

### 11.7 Testing with a real agent

Use the compose stack (section 2) and headless Claude Code (section 9). A useful script:

1. Ask the agent to read, then make two writes (an issue and an email) and a delete. Expect: the read passes, both writes are drafts reported as **not executed** with ids and links and never retried, the delete is denied by rule.
2. In the UI, request changes on one draft. Start a **new** agent session: "check your drafts and handle the feedback". Expect: it finds the comment and the current arguments and sends revision 2.
3. Approve both. Check the upstream received each call exactly once (`docker compose ... logs demo-upstream`), and a new agent session reports the outcome.

Use `--model sonnet` and a handful of runs; each run costs a few cents.

### 11.8 When a test fails

| Symptom | Likely cause |
|---|---|
| Many integration tests fail at once | Docker is not running, or the testcontainers Postgres could not start |
| `Cannot find package '@modelcontextprotocol/client'` in `test/` | The repo root does not resolve gate dependencies; import through a helper in `packages/gate/test/` |
| "draft status change X -> Y is not allowed" | Use legal transitions (`transitionDraft`) instead of raw updates |
| "draft identity, request and wait fields cannot change" | Those columns are immutable by trigger; a test that must change them disables `drafts_guard` briefly and re-enables it in `finally` |
| A timing test fails only under load | Rerun it alone; if it passes repeatedly and the code is unchanged, record it as flaky in the brief rather than loosening it |
| `Invalid Host` in an end-to-end script | Use the public URL's host (`localhost`) |

