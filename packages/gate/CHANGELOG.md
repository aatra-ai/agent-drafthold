# @drafthold/gate

## 0.2.0

### Minor Changes

- 1dfc2d6: A tool that its server changed can be accepted again: the Changed tools page shows what is different since it was last accepted, and an approver accepts exactly that version.
- 68e64f2: M20: upstreams that need an OAuth sign-in. Set `auth: { mode: oauth, scopes: [...] }` and an approver connects the server on the new Connections page. The gate stores the sign-in encrypted and renews it. An approved write is never sent again after a 401 or 403, and a new sign-in cancels approvals that have not run. Run `drafthold migrate`: there is one new migration.

### Patch Changes

- 8beab8d: M18: the JSON, hashing, redaction, UI and audit-format code that other Aatra tools need now lives in `@aatra/core`, `@aatra/ui` and `@aatra/audit-format`. No change in behaviour.
- Updated dependencies [1dfc2d6]
- Updated dependencies [8beab8d]
- Updated dependencies [68e64f2]
  - @drafthold/ui@0.2.0
  - @aatra/audit-format@0.1.0
  - @drafthold/core@0.2.0
  - @drafthold/policy@0.1.1

## 0.1.0

### Minor Changes

- 7af8b48: M1: Postgres schema (dbmate) with forced row-level security per tenant and a `gate_app` runtime role, the draft state machine enforced in TypeScript and by a trigger (approval binding, database-stamped decisions, lapse window), and typed repositories with guarded compare-and-set transitions, encrypted revisions, per-agent dedupe and decision ids.
- ce19ee8: M10: the executor. Approved drafts run through a DBOS workflow (reserve and intent committed first, a guarded dispatch with no retries, record), one write at a time per upstream, with the revision's idempotency key injected (`meta` or `arg`). A crash at any point either finishes the call once or ends `unknown`, never a second send. Changed tools block, lapsed approvals lapse, undecided drafts expire, and `gate_draft_status` returns the upstream's result once the draft has run.
- 7715260: M11: the reconciler. A draft whose outcome is unknown is checked with the upstream: the gate embeds a marker in the call and a per-tool probe searches for it. Found becomes `reconciled_succeeded`; an authoritative "not found" allows one retry with the same idempotency key; anything else goes to the human reconcile queue (API and UI: mark succeeded or failed, retry, abandon, each with a reason and audited). A sweep flags attempts stuck in flight, safely even if the old worker comes back.
- 1221a36: M12: notifications. Approvers get a signed webhook and an email for each new draft, with reminders at 50% and 90% of the decision window; each agent's harness gets a signed callback (envelope v1) for every decision and outcome, so it can resume without polling. Notifications are built from the audit chain, sent once per event and target with retries on a backoff schedule, and listed in a delivery log at `GET /api/notifications`.
- 3189224: M13: response tiers. A client that declares MCP Tasks gets each held call as a task (`tasks/get` follows the draft through approval to the upstream result, never `input_required`; `tasks/cancel` withdraws an undecided draft); every other client keeps the text reply. Ships an Agent Skill (`skills/agent-drafthold/SKILL.md`) that teaches agents what a draft means and how to follow it.
- 3ae6b22: M14: observability. Calls continue the agent's trace; the draft stores its creation span, and approvals, executions and reconcile probes are new traces linked back to it, with the CLIENT span's context sent to the upstream. Spans carry tenant, draft, approver, decision, tool fingerprint and policy version. Metrics: calls by outcome, decisions per tool, time to decision, executions, and gauges for pending and unknown drafts and the oldest unknown one. Argument and result capture is off by default; `observability.capture` (with per-tenant overrides and redact paths) turns on `redacted` or `full`. The CLI exports traces and metrics over OTLP/HTTP when `OTEL_EXPORTER_OTLP_ENDPOINT` is set, and nothing otherwise.
- 681f9d6: M15: the `drafthold` CLI and the Docker quickstart. One image runs as `serve` (MCP, UI, API), `worker` (executor, sweeps, reconciler, notifications) or `all`; serve wakes the worker through Postgres the moment something is approved. Operator commands: `migrate` (dbmate-compatible, no binary needed), `tenant add|list`, `token agent|approver`, `config check`, `audit export|verify`, `snapshot` and `diff` for tool drift in CI, and `restart`, which refuses any draft that may have run. `/healthz` and `/readyz`, graceful shutdown, JSON logs. `deploy/` has a Dockerfile, a compose stack with Postgres and a demo upstream, and `quickstart.sh`; a compose smoke drives read, draft, approve and execute end to end. Config gains an optional `worker` section.
- da87f3f: M16: release gate and hardening. `upstreams[].write_concurrency`; a smaller, pinned and scanned container image; OAuth protected resource metadata (RFC 9728) at `/.well-known/oauth-protected-resource`, named in the 401 challenge, when `auth.jwt` is set; the draft page shows what will run before the author's explanation, and says who wrote it.
- M17: a new look. Orange marks only the action that waits for you, agents' words are violet, and Drafthold has a logo. The gate reports its real version to MCP clients, to upstreams and in telemetry.
- 7af8b48: M2: per-tenant hash-chained audit log (append-only, verify in place, JSONL export with a chain proof and offline verify), audited state transitions in one transaction, and field-path redaction in `@drafthold/core` with normalised default secret keys.
- 425739b: M3: agent identity. Static per-agent bearer tokens (stored as SHA-256 hashes, compared in constant time) and JWTs verified against a JWKS (issuer, canonical audience, required expiry, asymmetric algorithms only, optional `typ` and tenant claim). `resolveRunId` resolves the run id for attribution only. Typed `agents` and `auth.jwt` config sections, `isTenantId` in core, and `run_state` keyed per agent.
- ad9b1b7: M4: upstream catalog. Typed `upstreams` config (http and stdio, service token, trust, refresh, class overrides). A client pool per tenant and upstream that sends only operator credentials, screens every `tools/list` reply tool by tool, and bounds listings and calls with deadlines. Tool fingerprints over the whole definition, `<upstream>__<tool>` names, side-effect classes from annotations (untrusted hints only make a tool more cautious), and a catalog in Postgres that quarantines changed tools, audits `tool.changed` and `tool.confirmed`, and is kept in step by a refresh service. Migration `20261124000006_tools_listed.sql`.
- 647fd1f: M5: policy engine. A new `@drafthold/policy` package compiles operator rules (YAML, first match, default `draft`) into decisions of `auto`, `confirm`, `draft` or `deny`, each naming its rule and the tenant's policy version. Rules match on upstream, tool, side-effect class, trust, annotations (relaxing nothing on untrusted upstreams), principal, run taint and argument predicates (`==`, `!=`, `<`, `>`, `in`, `matches` with RE2, bounded by per-match and per-call budgets; anything unevaluable fails closed). Guards keep unknown-class, changed, unlisted and uncatalogued tools from `auto`; per-rule and global shadow modes observe without loosening. `packages/core` adds the typed `policies` and `policy` config with strict load-time checks. `packages/gate` adds per-tenant policy versions audited as `policy.changed`, and run and principal taint (migration `20261124000007_run_taint.sql`).
- da091df: M6: downstream MCP server and pass-through. `createGate` serves `/mcp` (both MCP eras) behind authentication and Host and Origin checks. `tools/list` returns the tenant's catalog plus the `gate_*` meta-tools, which answer "not available" until M7. `tools/call` runs the policy engine with the run's taint: `auto` calls the upstream and audits `call.passed` together with the taint mark; `deny`, and `draft`/`confirm` until M7, are refused without an upstream call and audited as `call.denied`. Spans go through `@opentelemetry/api`.
- e464845: M7: drafts and the text tier. A `draft` or `confirm` decision now stores a durable, encrypted draft with its audit event and replies that it has NOT been executed, with the draft id, approval link and `retry_allowed: false`. Arguments are validated against the tool's schema first; retries dedupe by tool-call id (or a 10-minute fingerprint). The `gate_*` tools work for the calling agent and user: status (with reviewer comments), wait, list, withdraw and revise (validated and re-decided by policy). New `drafts` config section for the decision and execution windows.
- 7ed059f: M8: decision API. Approvers (new `approvers` config, `dha_` bearer tokens that can never equal an agent's) list and read their tenant's drafts and approve, reject or request changes through `/api/drafts`. Each decision id is applied exactly once. An approval binds the revision, args hash, tool fingerprint and policy version; policy runs again on the final args; an approver edit becomes a new revision; separation of duties fails closed; approval requirements the gate cannot apply block approval. Migration 8 lets an approver's edit be approved in one guarded step.
- ec0031c: M9: approval UI at `/ui`. Approvers sign in with their token (signed, HttpOnly, SameSite=Strict session cookie) and get an inbox, a draft page (risk badges, every revision with its args, hash and diff, comments, a timeline of audit events) with Approve as shown, Edit and approve (a form generated from the tool's schema), Request changes and Reject, plus audit (with chain verification) and reconcile pages. No JavaScript, strict CSP, CSRF tokens on every POST, and every agent or upstream string is escaped.
- 91904ca: M9b: approval UI rebuild. A design system with contrast-tested light and dark tokens, a component set, and every page rebuilt for WCAG 2.2 AA (checked by axe-core in CI): an inbox with state tabs, counts, filters and paging; a draft page that leads with what will run and one decision panel; the outcome with the tool's result and attempts; plain-language risk and activity; a reconcile queue with the last probe outcome; a filterable, paged audit log; sign-in that returns you to the page you asked for; a light, dark or system theme. One first-party script enhances pages that all work without it (CSP `script-src 'self'`).

### Patch Changes

- Updated dependencies [19c8e8e]
- Updated dependencies [7715260]
- Updated dependencies [1221a36]
- Updated dependencies [3ae6b22]
- Updated dependencies [681f9d6]
- Updated dependencies [da87f3f]
- Updated dependencies
- Updated dependencies [7af8b48]
- Updated dependencies [425739b]
- Updated dependencies [ad9b1b7]
- Updated dependencies [647fd1f]
- Updated dependencies [e464845]
- Updated dependencies [7ed059f]
- Updated dependencies [ec0031c]
- Updated dependencies [91904ca]
  - @drafthold/core@0.1.0
  - @drafthold/ui@0.1.0
  - @drafthold/policy@0.1.0
