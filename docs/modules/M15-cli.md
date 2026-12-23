# M15: CLI and ops
Package: `packages/gate` (`src/cli`: the `drafthold` command; `src/ops`: migrations, provisioning, snapshots, health, the process roles), `deploy/` (Dockerfile, docker-compose.yml, example config), `docs/quickstart.md`.
Requirements: DUR-7 (one image, `serve` and `worker` roles, `all` for dev), TOOL-14 (`snapshot` and `diff` for CI), AUD-5 (`audit export` and offline verify from the CLI), HLD 5.7 ("restart from step" is refused on an executed draft), G7 (five-minute quickstart with `docker compose up`). Gate invariants 1, 2, 5, 12.
V-tests fed: none owned; the compose smoke (read, draft, approve, execute) is the quickstart check.

Branch `m15-cli`, cut after M9b (not yet committed; M15 builds on it).

## Purpose
Turn the library into something an operator runs: one command and one image that serve agents and approvers, run the executor separately, set up the database and tenants, and give CI and auditors the checks they need. A newcomer gets from `git clone` to approving a real held call in about five minutes.

## Decisions (mine, for later review)
| # | Decision | Reason |
|---|---|---|
| D1 | **One binary, `drafthold`** (also installed as `agent-drafthold`), run by Node 24 straight from TypeScript (no build step, as today). Arguments via `node:util` `parseArgs` (no new dependency). Exit codes: 0 success, 1 a check failed (drift, a broken chain, a refused restart, invalid config), 2 a usage error. Output for people on stderr, machine output (snapshots, exports, tokens) on stdout or `--out` | Small surface; scriptable in CI |
| D2 | **Config**: `--config <file>`, else `$DRAFTHOLD_CONFIG`, else `./drafthold.yaml`. `${ENV}` references resolve from the environment (core `parseConfig`). The encryption keyring comes from `GATE_ENCRYPTION_KEY` (core `keyringFromEnv`). A new optional `worker` section: `executor_id` (default: the host name), `system_database_url` (default: `database_url` with the database renamed `<name>_dbos`), `sweep_seconds` (default 30). Nothing secret is ever printed; `config check` prints the paths of errors only | 12-factor; no secrets in logs |
| D3 | **Roles (DUR-7)**: `serve` runs MCP, the UI and the API, with no executor; `worker` runs the executor, the sweeps, the reconciler and notification delivery, with no HTTP listener; `all` runs both in one process; `start` runs the role named by the config's `roles`. **Wake-ups:** after an approval or a human retry, `serve` sends `pg_notify('drafthold_exec', {tenant, draft, retry?})`; the worker `LISTEN`s and calls `enqueue`/`retry` at once. The dispatch sweep still finds anything a lost notification missed. A forged notification can only ask the executor to look at a draft, which runs only if the draft is approved (M10) or the attempt is reserved (M11) | Workers scale apart from serving, without approvals waiting for a sweep |
| D4 | **`migrate`** applies `db/migrations` itself (no `dbmate` binary in the image), in the same format and the same `schema_migrations` table as dbmate, each file in its own transaction, under a Postgres advisory lock so two processes cannot migrate at once. `migrate --status` lists applied and pending. `serve`, `worker` and `all` refuse to start while migrations are pending (with the command to run) | One image, no extra tooling; dbmate stays usable by hand |
| D5 | **Provisioning**: `tenant add <id> [--name]` (idempotent) and `tenant list`; `token agent` and `token approver` print a new token once, its SHA-256 for the config, and the YAML line to paste. Agents and approvers stay in config (M3, M8); agent rows are synced at startup as today | Tenants were left to M15 by M6; tokens never stored in clear |
| D6 | **Audit (AUD-5)**: `audit export --tenant T [--out F]` writes JSONL with the chain proof (M2 `exportAudit`); `audit verify --tenant T` checks the live chain; `audit verify --file F` checks an export offline, naming the first bad line | Auditors and CI can check without the gate |
| D7 | **Snapshots (TOOL-14)**: `snapshot --tenant T [--upstream U] [--out F]` lists each upstream's tools live and writes `{version: 1, tenant, upstreams: {id: {tool: fingerprint}}}` sorted; `diff --tenant T --snapshot F` lists live tools again and reports added, removed and changed tools per upstream, exit 1 on any difference. Read-only: it does not touch the catalog | Catches tool drift in CI before the runtime quarantine sees it |
| D8 | **`restart <draft-id> --tenant T`** (HLD 5.7): refuses any draft with a dispatched attempt or past `executing` ("it may have run; use the reconcile queue"), refuses anything not `approved`, and enqueues an approved draft that never dispatched. It never starts "from a step" | No path to a blind second send (invariant 2) |
| D9 | **Health**: `GET /healthz` (the process is up) and `GET /readyz` (the database answers; 503 otherwise), no auth, no detail beyond `{status}`. *(Review:)* pending migrations are checked at startup (D4), not on every probe | Orchestrators and compose need them |
| D10 | **Shutdown**: on SIGTERM or SIGINT, stop accepting connections, let requests in flight finish (up to 10 s), close the catalog, the executor and the pool, exit 0. A second signal exits at once | Clean rolling restarts; DBOS recovers anything cut off |
| D11 | **Logs**: one JSON line per event on stdout (`level`, `msg`, `role`, plus ids), never tokens, args or results | Containers |
| D12 | **Image and compose** (`deploy/`): a multi-stage Dockerfile on `node:24-alpine` pinned by version, production dependencies only, a non-root user, `ENTRYPOINT ["drafthold"]`. `docker-compose.yml`: `postgres:17-alpine`, a one-shot `migrate` service, `gate` running `all` on 8080, and a `demo-upstream` service (the demo tracker, shipped as `drafthold demo-upstream`), with an example config and an `.env.example`. The compose smoke script drives read, draft, approve, execute against it | G7 quickstart |

## Public interface
```ts
// packages/gate/src/cli
export function parseCli(argv: readonly string[]): Command | UsageError;
export async function runCli(argv: readonly string[], io?: CliIo): Promise<number>;   // exit code
// packages/gate/src/ops
export async function migrate(ownerUrl: string, dir: string): Promise<{ applied: string[] }>;
export async function migrationStatus(url: string, dir: string): Promise<{ applied: string[]; pending: string[] }>;
export function restartDecision(status: DraftStatus, dispatched: boolean): { action: "enqueue" } | { action: "refuse"; reason: string };
export function diffSnapshots(a: Snapshot, b: Snapshot): SnapshotDiff;
export async function startRole(role: "serve" | "worker" | "all", o: RoleOptions): Promise<Running>;
```

## Invariants
1. No CLI path sends an upstream call that may already have run; `restart` refuses executed or dispatched drafts (gate invariants 1, 2).
2. Tokens are printed once at creation and never logged; hashes only in config (gate invariant 13).
3. A wake-up notification can only cause work the executor would do anyway on its next sweep.
4. Migrations apply each file atomically and never concurrently.
5. Tenant commands act on one named tenant through the tenant transaction (gate invariant 12).

## Acceptance cases
| # | Given | When | Then | Layer |
|---|---|---|---|---|
| 1 | Arguments for each command; unknown command; missing `--tenant` | `parseCli` | the command; usage error (exit 2) naming what is missing | unit |
| 2 | Each draft status, dispatched or not | `restartDecision` | enqueue only for approved and never dispatched; every other case refused with a reason | unit |
| 3 | Two snapshots | `diffSnapshots` | added, removed and changed by fingerprint, per upstream; identical is empty | unit |
| 4 | Migration files | the parser | the up section only, in version order; a file without `migrate:up` is an error | unit |
| 5 | `token agent`, `token approver` | run | the right prefix, the SHA-256 printed matches, a pasteable YAML line | unit |
| 6 | An empty database | `migrate` twice, and two at once | all applied once; second run applies nothing; `dbmate status` agrees; concurrent runs do not collide | int |
| 7 | A pending migration | `serve` | refuses to start, naming `drafthold migrate` | int |
| 8 | `tenant add` twice; `tenant list` | run | one row; listed | int |
| 9 | `serve` and `worker` as separate processes | approve a draft through the API | the worker runs it within 5 s (wake-up); with the worker started after the approval, the sweep runs it | int |
| 10 | Audit events | `audit export`, then `audit verify --file`; a tampered line; `audit verify --tenant` | ok; exit 1 naming the line; ok | int |
| 11 | A fake upstream | `snapshot`, then `diff` unchanged; then change one tool and add one | exit 0; exit 1 listing the change and the addition | int |
| 12 | An executed draft; an approved, never dispatched one | `restart` | refused, exit 1, nothing sent; enqueued and run once | int |
| 13 | A running `serve` | `/healthz`, `/readyz`; the database stopped | 200, 200; `/readyz` 503 | int |
| 14 | A running `all` with a request in flight | SIGTERM | the request completes; exit 0 within 10 s | int |
| 15 | Valid config; config with an error and a secret | `config check` | exit 0; exit 1 with the error path and no secret in the output | int |
| 16 | `docker compose up` on a clean checkout | the smoke script | read passes, a write is drafted, approved through the API, executed once | script (run by hand and in CI) |

## Out of scope
Helm (v0.2); OIDC approver login (deferred since M9); `DBOS.recoverWorkflows` for a different dead executor (documented, not a command); metrics endpoints (M14); a published npm package and image (release, M16).

## Review log
One combined round (code review at medium plus the invariant reviewer), plus the compose smoke on the real image after every deploy change. Fixed findings got a test; the wake-up and retry-recovery tests were mutation-checked (removing either fails M15-9).

- **R1 (code review, important), fixed:** `--help` on a subcommand ran it (`drafthold migrate --help` would migrate). `--help` anywhere now shows help. Test M15-1b.
- **R2 (code review, important), fixed:** the compose gate connected as the Postgres superuser, which skips row-level security, so tenants were not kept apart. The gate now uses `drafthold_app`, an ordinary login in `gate_app` (created by `deploy/initdb`), and only `migrate` uses the owner. The compose smoke asserts the gate's sessions are not superuser and do not bypass RLS.
- **R3 (code review, important), fixed:** the executor id defaulted to the container's host name, which changes on re-create, so DBOS could not resume a cut-off workflow. The example config pins `worker.executor_id`, and the quickstart says to keep it stable.
- **R4 (code review, important), fixed:** signal handlers were installed for every command, so one Ctrl+C did not stop `migrate` or `snapshot`. They are installed only when a role or the demo server waits.
- **R5 (both, important), fixed:** `diff` against a one-upstream snapshot reported the other upstreams as added. Snapshots record their `scope`, and `diff` compares within it. Test M15-3c.
- **R6 (invariant review, medium), fixed:** under the app login, `schema_migrations` was unreadable, so the pending-migration refusal never ran. Migration 11 grants `SELECT` to `gate_app`. Test M15-7b (app login, a migration removed).
- **R7 (invariant review, medium), fixed:** a human retry made while no worker listened was lost: the wake-up was dropped and the sweep only looks at approved drafts. The worker now starts reserved, never-dispatched retries at startup and every sweep (per-attempt workflow ids, so never twice). Covered in M15-9 (mutation-checked).
- **R8 (invariant review, medium), fixed:** `restart` said "queued" without knowing. It now waits up to 15 s and reports that the draft started (exit 0) or that it did not, with the likely reasons and that nothing was sent (exit 1).
- **R9 (invariant review), fixed:** the wake-up and restart tests passed from the 2 s sweep alone. The test worker now sweeps hourly, restart is tested on a draft approved without a wake-up, and both features were mutation-checked.
- **Nits fixed:** an explicit `--config` wins over an inherited `$DATABASE_URL` for `migrate` (M15-6b); `server.listen` must be host:port (`:8080` is refused, M15-1c); the `/readyz` timer is cleared; the drain is 8 s and compose allows 20 s to stop; the listener does not keep a connection made while closing; `tenant add` is idempotent under races; `audit verify --file` line numbers match the file; no image-wide health check (the worker has no HTTP), compose checks the gate's `/readyz`; the demo upstream gets none of the gate's secrets; the quickstart says "at most once" and explains the reconcile queue; usage errors exit 2 and token prefixes are tested (M15-1d, M15-5b).
- **Real-agent simulation (Claude Code 2.1.332 headless, Sonnet, against the compose stack; four runs, about $0.44):** an engineering assistant asked to triage issues, file a bug, email the lead and delete an old repository. Reads passed; the issue and the email were held and reported as "not created yet" with ids and links, never retried; the delete was denied by rule and the agent did not work around it; a reviewer's change request was handled from a new session; after approval each call ran once (upstream log: one `create_issue`, one `send_email`), and a new session reported the outcome. Two findings, both fixed with tests:
  - **Claude Code shows the model only `structuredContent`**, so the "NOT executed… Do not retry" text never reached it, and `result: "created"` read like the tool's own result. Every gate reply now carries its text as `message` (first key) in `structuredContent`; draft replies say `executed: false` and `draft: new|existing` (was `result: created|replay`). Test M15-17; **test changes:** M7-17, M7-4/M7-6 (`drafts.int`), V2 (field rename, now stricter).
  - **A new session could not revise a draft** without rewriting it from memory: `gate_draft_status` did not return the arguments. It now returns the current revision's `args` to the owning agent (M7 D6 scope; audit and notifications still never carry args). M7-10 asserts it.
  - Noted for later (not built): the agent pointed out that its email draft referred to an issue draft not yet approved. Drafts that depend on each other (approve in order, or update one when the other lands) are a product idea for v0.2.
- **Process note:** the unit tests for cases 1 to 5 were written right after the code, not before it; the integration cases were written first and failed for the right reason.
- **Recorded (Low):** an approval whose exec workflow ended in error (for example the reserve step exhausting its retries during a long database outage) cannot be restarted with the same workflow id; `restart` now says so truthfully, and the approval lapses and can be re-approved. Fixing it means resuming or re-keying the DBOS workflow (M10 executor), left for a follow-up. `tenant list` shows the config's tenants (RLS hides the rest by design). M4-20 (a stdio child shutdown timing test) failed once under heavy load during a full run and passed 3 of 3 alone; the catalog code is unchanged here.

## DoD
- [x] every case has a named test (case 16 is the compose smoke script, run green)
- [x] pnpm check and pnpm test:int green
- [x] both reviews clean or reasoned
- [x] no skipped tests, no TODO without an issue
- [x] exported types have TSDoc
- [x] traceability updated, V-tests present
- [x] model-facing text passes the wording rule
- [x] changeset added
