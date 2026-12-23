# agent-drafthold: module build plan (TDD)

Draft, 21 Nov 2026. This turns the first weekly plan into 17 modules, each built with the same loop. Requirement IDs refer to `04-requirements-traceability.md`; V-numbers refer to the release gate in `03`.

## 1. Where we are and what is next

Design is done (research, HLD, traceability, flow diagram). Nothing is built. The next steps, in order:

| # | Step | Time | Blocks |
|---|---|---|---|
| 1 | **Answer D1 to D8** in `../README.md` (mainly D1 build, D2 name, D3 DBOS, D4 SDK v2) | 1 sitting | Everything |
| 2 | **Week 0 go/no-go**: ActionProxy hands-on and email, name and trademark search | 3 days, in parallel with 3 and 4 | Public repo |
| 3 | **Set up the dev kit** (section 4): install the skills, reviewer agent and hooks | 2 hours | M0 |
| 4 | **Spikes S1 and S2** (section 3): SDK v2 proxy plus Tasks, DBOS crash behaviour | 2 days | M6, M10, M13 |
| 5 | **M0 to M16**, one at a time, with the loop in section 2 | 8 weeks | Launch |

The repo can start private under a placeholder name (`gate` package scope local only). Rename before the first public commit.

## 2. The module loop

Every module goes through the same nine steps. A module is not started until the previous one is **Done**.

```
 1 Brief ──▶ 2 Red ──▶ 3 Green ──▶ 4 Refactor ──▶ 5 Test gate
                                                     │
 9 Done ◀── 8 Integration ◀── 7 Revise ◀── 6 Review ◀┘
              (red → green)       │
                                  └── loops back to 5 until review is clean
```

| Step | What happens | Output | Skill / tool |
|---|---|---|---|
| 1. Brief | Write `docs/modules/Mxx-<name>.md`: purpose, public interface (types only), invariants, requirement IDs, V-tests it feeds, out of scope. List the acceptance cases as a numbered table | Brief, reviewed in 10 minutes | `module-cycle`, `mattpocock-skills:domain-modeling` for M1, M7, M10 |
| 2. Red | Turn every acceptance case into a failing unit test. Tests name the case number. Stub only types and signatures. Stop for review | Failing tests, compiling | `mattpocock-skills:tdd` |
| 3. Green | Smallest code that passes, one test at a time | Passing unit tests | `mattpocock-skills:tdd` |
| 4. Refactor | Clean up with tests green. No new behaviour | Same tests, cleaner code | `simplify` |
| 5. Test gate | `pnpm check` = typecheck, Biome, unit tests, coverage (line 90%, branch 85% for the module; 100% branch on state transitions and executor), plus property tests where listed | Green gate | hook runs it |
| 6. Review | Two independent reviews of the diff: `code-review` (correctness) and the `invariant-reviewer` agent (the gate's non-negotiables, given only the diff and `gate-invariants`, not my reasoning) | Findings list | `code-review`, `.claude/agents/invariant-reviewer.md` |
| 7. Revise | Fix every confirmed finding with a test that fails first. Rejected findings get a one-line reason in the brief. Back to step 5 | Clean review | `mattpocock-skills:diagnosing-bugs` when a fix is unclear |
| 8. Integration | Write the module's integration tests against real Postgres (testcontainers) and the fake upstream MCP server. Red first, then green. Add the module's V-tests to `test/release-gate/` | Integration suite green | `pg-testing`, `mcp-sdk-v2`, `dbos-executor` |
| 9. Done | DoD checklist below ticked, traceability rows marked built, changeset added. You review, commit and merge | Module ready for your merge | `module-cycle` |

**Definition of Done (every module):**
- [ ] Every acceptance case in the brief has a test, and the test is named after it
- [ ] `pnpm check` and `pnpm test:int` green in CI
- [ ] Both reviews clean, or each open finding has a written reason
- [ ] No `TODO` without an issue link; no skipped tests
- [ ] Public types exported from the package index, with TSDoc on each
- [ ] `04-requirements-traceability.md` rows updated; V-tests listed in the brief exist (even if later modules complete them)
- [ ] Model-facing text (if any) passes the wording rule (HLD 6.2)
- [ ] A changeset entry

## 3. Spikes (before M0, throwaway code)

**Both done, 22 Nov 2026: go.** Results in the repo: `docs/spikes/S1.md` and `docs/spikes/S2.md`. Main changes: tool names use underscores (`gate_draft_status`); the text tier is the default because headless Claude Code does not declare Tasks; DBOS re-runs an in-progress step after a crash, so the dispatch guard write is essential; pin DBOS 5.4.0.

| Spike | Question | Exit |
|---|---|---|
| S1 MCP SDK v2 | Can a low-level `Server` on the Hono adapter proxy one upstream tool, serve the 2026-07-28 stateless era and the legacy era, and return a hand-rolled Tasks reply that Claude Code polls to completion? | 150 lines and a notes file `docs/spikes/S1.md` recording the exact imports, handler names and test transport. Decides whether Tasks ships in v0.1 |
| S2 DBOS 5.6 | Kill the process inside a `runStep` with `retriesAllowed:false`. On recovery, does the step re-run, and does our "read own attempt row first" check see `in_flight`? How do `registerQueue` with `partitionConcurrency: 1` and enqueue deduplication behave? Can DBOS launch and shut down cleanly per test file? | `docs/spikes/S2.md` with the exact API calls (from the installed `.d.ts`, not memory) and a crash script reused by M10 |

Both notes files feed the `mcp-sdk-v2` and `dbos-executor` skills, which are updated before M6 and M10.

## 4. Dev kit setup (before M0)

Prepared in `../dev-kit/`. M0 copies it into the repo's `.claude/`, and copies `design/` into the repo as `docs/plan/` (the skills cite those paths).

**Existing skills to use (already installed):**

| Skill | Used in |
|---|---|
| `mattpocock-skills:tdd` | Steps 2 to 4 of every module |
| `mattpocock-skills:domain-modeling` | Briefs for M1 (schema), M7 (drafts), M10 (executor) |
| `mattpocock-skills:codebase-design` | M0 package boundaries |
| `code-review` | Step 6 |
| `simplify` | Step 4 |
| `mattpocock-skills:diagnosing-bugs` | Step 7 and flaky crash tests |
| `mattpocock-skills:writing-for-agents` | Writing the shipped Agent Skill (M13) |
| `security-review` | M3, M8, M16 |

**New project skills (in `dev-kit/.claude/skills/`):**

| Skill | What it holds |
|---|---|
| `module-cycle` | The loop above, the brief template, the DoD, and the no-commit rule |
| `gate-invariants` | The 14 rules the code must never break (never re-send an `in_flight` attempt, CAS plus audit in one transaction, default `draft`, no approve tool over MCP, and so on). Read by the reviewer |
| `pg-testing` | Testcontainers Postgres, dbmate in tests, per-test isolation, RLS and role tests |
| `mcp-sdk-v2` | How we use the SDK, the in-memory fake upstream, client-side test harness. API details filled in from spike S1 |
| `dbos-executor` | Workflow and step rules, crash-test harness, queue and dedupe usage. API details filled in from spike S2 |

**New agent:** `invariant-reviewer` (read-only tools) reviews a diff against `gate-invariants` and the module brief, and reports only violations it can point to by line.

**Hooks (`dev-kit/.claude/settings.json`):** after each edit to a `.ts` file, run Biome on that file. At the end of each turn, run `pnpm -s check:changed` (typecheck plus unit tests for changed packages) and report failures back.

## 5. Modules

Order follows dependencies. Each row lists the acceptance cases that become the first red tests; the brief expands them.

| # | Module (package) | Requirements | Unit tests (red first) | Integration tests | V-tests | Week |
|---|---|---|---|---|---|---|
| **M0** | Scaffold and core utils (`gate/core`): monorepo, CI, canonical JSON, sha256 helpers, `d_` ids, AES-256-GCM, typed config (Zod), error types | SEC-13 | Canonical JSON is key-order independent and stable for numbers and Unicode; id is `d_` + 22 base62; encrypt/decrypt round trip, tamper fails; config rejects unknown keys | CI runs on a clean runner | V11 scaffold | 1 |
| **M1** | Schema and repositories (`gate/db`): dbmate migrations for HLD section 10, RLS, roles, typed repos, the state machine as one transition table with guarded CAS | SEC-6, DUR-4 | Transition table: every allowed edge passes, every other edge is refused (generated from the HLD 9 diagram) | Migrations up and down; CAS under 20 concurrent writers lets exactly one win; RLS denies cross-tenant reads as the app role | V15 | 1 |
| **M2** | Audit chain (`gate/audit`) | AUD-1, AUD-2, AUD-3, AUD-5, SEC-12 | Hash = sha256(prev ‖ canonical row); redaction by field path; verify finds a changed byte | Concurrent appends keep one chain per tenant; app role cannot UPDATE or DELETE; export | V1 audit part | 1 |
| **M3** | Identity (`gate/auth`): static tokens, JWT via JWKS, principal, `run_id` | SEC-1, TASK-1 | Token hash compare is constant time; audience check; principal fields from each source; `run_id` never used for authz | JWKS rotation with a local JWKS server; agent token never sent upstream | — | 1 |
| **M4** | Upstream catalog (`gate/catalog`): client pool, namespacing, fingerprints, quarantine, side-effect class derivation | TOOL-1, TOOL-13, TOOL-14 | Fingerprint changes on any field and not on key order; class mapping from annotations; untrusted upstream never yields `auto` | Fake upstream changes a description, tool is quarantined and `tool.changed` is audited | V7 part | 1 |
| **M5** | Policy engine (`packages/policy`): YAML rules, predicates, first match, shadow, taint | TOOL-2, SEC-9 | Table tests per rule form; default is `draft`; unknown class never `auto`; shadow returns pass plus would-draft; **property test**: no input makes a `destructive` tool `auto` without an explicit operator rule | Policy version recorded on every decision | V14 part | 2 |
| **M6** | Downstream server and pass-through (`gate/server`): Hono `/mcp`, `tools/list` merge, `auto` and `deny` paths | TOOL-1 | `tools/list` filtered per principal and includes `gate_*`; deny returns a correctable error | Real MCP client → gate → fake upstream read; one `call.passed` row and one CLIENT span | **V1** | 1 to 2 |
| **M7** | Draft service and text tier (`gate/drafts`): validation, dedupe, revisions, `gate_*` meta-tools | DRAFT-1, DRAFT-5, DRAFT-6, COMM-2, COMM-6 | Invalid args store nothing; dedupe key precedence; idempotency key = sha256(draft ‖ rev); text reply passes the wording rule and has `retry_allowed:false` | Write call returns draft in under 200 ms, upstream sees nothing; retry returns `replay`; withdraw and revise work only in allowed states | **V2**, V13 part | 2 |
| **M8** | Decision API (`gate/api`): decide endpoint, `decision_id`, SoD, request changes, approver auth | DRAFT-2, DRAFT-3, DRAFT-4, DRAFT-8 | Approval binds (draft, args_final_hash, fingerprint, policy version); edited args validated; SoD rule | Same decision POSTed 3 times gives one decision; tenant A approver cannot touch tenant B | **V4**, V15 | 3 |
| **M9** | Approval UI (`packages/ui`): inbox, detail, schema form, diff, revisions, reconcile queue, audit search | DRAFT-7, COMM-1, AUD-6 | Form generation from `inputSchema`; diff renderer; escaping of all agent text | Playwright: edit 500 → 50, approve, see both hashes; request changes flow | V3 UI part, V13 | 3 |
| **M10** | Executor (`gate/executor`, DBOS): reserve, intent, dispatch, record, idempotency injection, queues, expiry sweep, lapse | DUR-1, DUR-3, DUR-4, DUR-6, DUR-8, DRAFT-5, TOOL-3 | Dispatch with an existing `in_flight` attempt returns `unknown` without calling; injection modes arg, meta, header, none; error mapping to `failed` vs `unknown` | Crash harness kills the worker at points a, b, c, 100 runs each; lapse and tool-change blocks; expiry sweep CAS | **V3, V5, V7, V8** | 4 |
| **M11** | Reconciler (`gate/reconcile`): markers, probes, human queue, stuck sweep | DUR-11 | Marker embedding per recipe; probe outcome table (found, authoritative not_found, inconclusive) | GitHub-shaped fake upstream probe resolves V5(b); no-probe tool lands in queue; sweep flags stuck run | **V5 b/c, V6, V16** | 5 |
| **M12** | Notify (`gate/notify`): approver webhook and email, reminders, harness callback | DRAFT-9, DRAFT-10, SESS-7, SEC-2 | Signature, envelope version, backoff schedule, reminder times at 50% and 90% | Local webhook receiver gets each event once per transition; delivery log | V13 webhook part | 3 to 5 |
| **M13** | Response tiers (`gate/tiers`): Tasks, URL elicitation, shipped Agent Skill | COMM-2, TASK-5 | Tier selection from per-request capabilities; Tasks status mapping (never `input_required`); `requestState` HMAC and single use | Claude Code Tasks client recording, Agent SDK text client, legacy client | **V9** | 5 |
| **M14** | Observability (`gate/otel`) | OBS-1, OBS-4, OBS-5 | Attribute names from one module; span links, not one long trace | In-memory exporter sees SERVER, CLIENT and linked exec spans | V1 span part | 5 |
| **M15** | CLI and ops (`gate/cli`): `serve`, `worker`, `all`, `audit verify`, `snapshot`/`diff`, export, docker compose | DUR-7, TOOL-14, AUD-5 | Arg parsing; refusing "restart from step" on executed drafts | `docker compose up` smoke: read, draft, approve, execute | quickstart | 5 to 6 |
| **M16** | Release gate and hardening: cassettes, load and chaos, security, examples, SPEC conformance | NFRs | — | Offline cassette run; 10,000 writes with random worker kills; gitleaks, audit, image scan | **V10, V11, V12**, full V1 to V16 | 6 |

Rules for the table:
- M5 and M2 are pure enough to start in parallel with M1 if two people are working.
- A V-test is owned by the module in bold and finished there. Earlier modules add the parts they can.
- From M10 on, every PR runs the crash harness on a 10-run smoke; nightly CI runs the full 100.

## 6. Test layers

| Layer | Tool | Runs | Rule |
|---|---|---|---|
| Unit | Vitest, fast-check for properties | Every edit (hook) and every PR | No network, no Docker, under 10 s per package |
| Integration | Vitest + testcontainers Postgres 17 + in-memory fake upstream MCP server | Every PR | Each test file gets a fresh database from a migrated template |
| Crash and chaos | Child-process worker, `SIGKILL` at named points via an env-controlled fault hook | PR (10 runs), nightly (100 runs) | Fault hooks compile out of production builds |
| E2E | Playwright for the UI; recorded client sessions for V9 | PR for UI changes, nightly otherwise | |
| Release gate | `test/release-gate/V01..V16` | Before every release tag | All must pass |

## 7. Repo conventions set in M0
- **Claude never commits or pushes.** The user reviews and commits after each step. Suggested messages: `test(Mxx): red ...`, `feat(Mxx): ...`, `refactor(Mxx): ...`, `fix(Mxx): review finding ...`.
- One branch per module, `mxx-<name>`, created by you. You merge to `main` at Done.
- Versions pinned to releases at least two weeks old (`minimumReleaseAge`), as in other Aatra repos.
- No real upstream credentials in tests. Live-upstream tests run only under `GATE_LIVE=1`.
