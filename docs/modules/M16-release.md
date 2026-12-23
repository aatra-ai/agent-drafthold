# M16: Release gate and hardening
Package: `test/release-gate/` (the V1 to V16 suite and its runner), `packages/gate/dev/` (load and chaos driver), CI.
Requirements: the v0.1 NFRs and the release gate in docs/plan/03 (V1 to V16). Owns **V10, V11, V12**; collects every other V-test into one runnable gate.

Branch `m16-release`, cut after M14 (not yet committed; builds on M9b, M15 and M14).

## Purpose
One command tells a maintainer whether a build may be released: every V-test runs, each against its stated expectation, with the two that matter most for trust measured for real: no duplicate side effects under worker crashes at volume, and timely dispatch under load.

## Decisions (mine, for later review)
| # | Decision | Reason |
|---|---|---|
| D1 | **The gate is a tag, not a folder.** A test that proves a V carries it in its name (`V12`), wherever it lives; `pnpm release-gate` runs both suites with their coverage thresholds and prints a V-by-V table. A V with no test, or whose tests did not run or failed, fails the gate | The suite already exists, spread across modules; a manifest makes gaps visible |
| D2 | **V12 load and chaos on the real CLI**: `drafthold serve` and two `drafthold worker` processes against Postgres and a fake upstream. Phase 1: pending drafts approved at 50 per second with no faults; p95 of decision-to-dispatch (`dispatch_started_at − decided_at`) under 2 s. Phase 2: approved writes while a chaos loop SIGKILLs a random worker every few seconds and restarts it with its stable executor id; when quiet, **no draft reached the upstream more than once**. `V12_WRITES` sets the size (default 300 on every run; 10,000 for the release run). Drafts left `executing` after a kill mid-dispatch are allowed (they wait for the stuck sweep), and counted | NFR: zero duplicate side effects per 10,000 writes |
| D3 | **V10, no model keys**: the whole suite runs with no model API keys, and nothing in it calls a model. It does use the network: V11 runs `pnpm audit` and pulls the scanner *(reworded 23 Dec: it said "offline", which was never tested)* | The plan's cassette concern is about model calls; there are none |
| D4 | **V9 client matrix**: the SDK text and legacy clients and a raw Tasks client already run in M13; a real Claude Code session (headless, M15 simulation) is recorded as a JSON-RPC cassette and replayed against the gate so the matrix runs offline. Cursor and MCP Inspector stay manual checks listed in the release checklist | Real clients cannot run in CI; their traffic can |
| D5 | **V11**: gitleaks and `pnpm audit` already run (M0); the container image is scanned with a pinned scanner in CI. Fails on a finding above low that has a released fix; one without a fix is listed *(changed 28 Nov, signed off 23 Dec 2026)* | Supply chain |
| D7 | *(Found by V12:)* **`upstreams[].write_concurrency`** (1 to 32, default 1). HLD 5.7 runs one write at a time per upstream; at about 115 ms per dispatch that is roughly 9 writes per second for one upstream, so 50 approvals per second to one upstream cannot meet a 2 s p95. With N > 1, a draft is placed in one of N fixed lanes by its id, so its own execution, retry and reconcile still never overlap, while different drafts run in parallel. The default keeps the HLD behaviour; V12 phase 1 runs with 8 lanes and the release notes say the NFR assumes lanes (or several upstreams) | Throughput without giving up per-draft exclusion |
| D8 | **Evidence first** (OWASP ASI09, human-agent trust): the draft page shows what will run before the author's explanation, and the explanation says who wrote it ("Written by the agent, not checked", or the person's id) | A persuasive explanation must not come before the facts it explains; a person's edit was labelled as the agent's words |
| D9 | **Protected resource metadata** (RFC 9728): with `auth.jwt`, `/.well-known/oauth-protected-resource` (bare, and with the resource's path) names the MCP endpoint and the issuer, and the 401 carries `resource_metadata`. With static tokens only, neither: there is no authorization server to name | MCP 2026-07-28 requires it of a protected server; HLD 2 planned it and M6 deferred it |
| D10 | **Local gates**: `pnpm gates` runs every check on a clean worktree and stamps the git tree; `pnpm gates check <commit>` says whether that tree passed | Hosted CI minutes are limited while the repo is private (the same scheme aatra-os uses) |
| D6 | **Security review** with the `security-review` skill over the whole gate before release; findings fixed or recorded | Plan section 79 |

## Acceptance cases
| # | Given | When | Then | Layer |
|---|---|---|---|---|
| 1 | Tests tagged V1 to V16 | `pnpm release-gate` | every V1 to V16 maps to at least one test; the table shows each V's result; a missing or failing one fails the run | script |
| 2 | **V12 phase 1** | 50 approvals per second on two workers | p95 decision-to-dispatch under 2 s; every draft succeeded once | int (load) |
| 3 | **V12 phase 2** | `V12_WRITES` approved writes with random SIGKILLs and restarts | zero drafts with more than one upstream call; the rest succeeded or wait in `executing`/`unknown` | int (chaos) |
| 4 | **V10** | the suite with no API key | passes | script |
| 5 | **V9** cassette | replay a recorded Claude Code session | the same tier, ids and wording reach the client | int |
| 6 | **V11** image scan | CI | no finding above low that has a released fix | CI |
| 7 | A draft with an explanation | the draft page | the args come first; the explanation follows and names its author, agent or person | unit |
| 8 | JWT auth configured, or not | the well-known address and a 401 | the metadata and a challenge naming it, or neither; a `public_url` path is kept | int |
| 9 | A tool nested too deeply for the fake upstream to serialise | a catalog refresh, at any stack size | that tool is rejected, the other change is still quarantined | int |

## Out of scope
A public npm package and image publishing; Helm; Slack (v0.2).

## Session 2026-11-28 (user approved all four pending items)
- **V12 release run (case 3):** `V12_WRITES=10000`: 10,000 approved writes, 60 random worker SIGKILLs, **0 duplicates**; final 9,993 `succeeded`, 7 `unknown` (killed mid-dispatch, waiting for a person, as designed); 205 s. Phase 1 on the same run: p95 decision-to-dispatch 0.338 s at 50 approvals per second.
- **V9 cassette (case 5):** `pnpm record:v9` (vitest project `record`, never part of `test`, `test:int` or the release gate) runs real headless Claude Code 2.1.332 (Sonnet) twice through a recording proxy against `packages/gate/test/fakes/v9-gate.ts`: session 1 reads the issues (passes) and files one (held), the reviewer approves it, session 2 checks the draft. The cassette (`test/release-gate/cassettes/claude-code.json`, 8 exchanges, no Authorization header) is replayed by `v9-cassette.int.test.ts`: every response must equal the recording after mapping draft ids and timestamps. Changing one word of the wording fails it (checked). Found: Claude Code advertises the Tasks extension in `server/discover` but not on `tools/call`, so it gets the **text** tier; the test pins that. Recording cost about $0.45 in all (three wasted attempts: a blocking spawn starved the in-process proxy, then the fixture lacked a reads-pass policy; the recorder now preflights with an SDK call before spending tokens).
- **V11 image scan (case 6):** `pnpm image:scan` / CI job `image`, Grype v0.121.3 pinned by digest (not Trivy: its 0.69.4 to 0.69.6 releases and images were compromised in 2026, GHSA-69fq-xp46-6x23). The image is `docker save`d and mounted read-only (no Docker socket for the scanner). First scan: 62 findings (1 Critical zlib, 31 High), mostly npm and corepack's bundled packages plus an old Node and Alpine packages. Fixed in `deploy/Dockerfile`: base `node:24.22.3-alpine` pinned by digest (17 days old), `apk upgrade`, npm and corepack removed from the runtime stage. Now 17 findings above low, **all without a released fix** (Alpine OpenSSL 3.5.9-r1, BusyBox CVE-2025-60876). Policy as built: fixable findings above low fail; unfixed ones are listed. D5 was reworded to match (signed off 23 Dec 2026).

## Session 2026-12-23
- **MCP 2026-07-28 check**, against the published spec and the recorded Claude Code traffic. Already met: `server/discover`; `resultType` on every result; `ttlMs` 0 and `cacheScope` `private` on lists (right for a list that depends on the caller); header and body mismatch refused (-32020); Origin and audience checks; no `tasks/list`. Missing, now built: D9. Not ours: CIMD and `iss` are duties of clients and authorization servers.
- **CI failure of 25 Nov** (M4-19, 120 s timeout): the test's fake upstream overflowed its stack serialising a 5,000-level tool and never answered. Reproduced with `--stack-size=984`. The tool is now sent as JSON text; the gate passes at `--stack-size=500` too, so the gate was not at fault.

- **Patched before the tag:** `cross-spawn` 7.1.2 and `vite` 8.3.8 (overrides in `pnpm-workspace.yaml`), and the Node base image 24.24.0 (the security release of 7 Dec). Left, below the audit's `high` bar: `hono` 4.13.17 (low, AWS Lambda adapters only; the fix is younger than the 14-day rule) and `minimatch`/`glob` under testcontainers (moderate, tests only).

## Progress
- **Built:** `pnpm release-gate` (runs everything with no model API keys and prints V1 to V16; currently all 16 pass, 1,525 tests); V12 phase 1 and 2 on the real CLI (default sizes: p95 decision-to-dispatch 0.46 s at 50 approvals per second; 300 writes with 3 random worker kills, 0 duplicates, 299 succeeded, 1 `unknown` waiting for a person, as designed); `upstreams[].write_concurrency` (D7, found by V12).
- **Merged** to `main` 23 Dec 2026; released with M17 as v0.1.0.

## Review log
- **M16 diff review, 2026-12-23, one pass** (independent, over `681f9d6..da87f3f`). No double run, no run without approval, no tenant or token leak. Five important, all fixed: V12 phase 2 could pass with nothing dispatched; the local gates skipped the executor and database coverage thresholds; V10 said "offline" but only blanked keys; one upstream's lanes could take every worker slot (`workerSlots`); the metadata named a resource whose tokens a custom `audience` refuses (now not advertised). Nits fixed: escaped `public_url` paths, unknown severities and scanner exit status in the image scan, D1's missing manifest.
  - Nits left: the RFC 9728 address sits at the host root, so a reverse proxy that forwards only a `public_url` path must forward it too (not in the operator docs yet); a signing-key outage longer than the 10 min cache refuses JWTs (CR4-4, fails closed); `auth.jwt.issuer` is not checked to be an https URL; no caller stores an explanation yet, so D8 shows only once capture is built (M9b Later).
- **Security review (D6), 2026-11-28, one pass** over `main...HEAD` (packages/*/src, deploy, migrations), by an independent agent briefed with the gate invariants only (`security-review` skill could not run: no `origin/HEAD` in this clone). **No finding at 80% or more confidence with a concrete exploit.** Checked and ruled out: token handling and audience, agent/approver credential separation, UI session and CSRF, `safeNext`, Host/Origin scope, RLS and tenant filters, decide/executor TOCTOU and exactly-once, revise/withdraw states, taint evasion, SQL/HTML/SSRF, secrets in errors, spans and logs, AES-GCM and webhook HMAC, container and compose defaults. Not read line by line: catalog/store.ts, audit/chain.ts, core/config.ts, telemetry/spans.ts.
  - Low, deferred: a UI session stays valid until its 8 h expiry after the approver's token is rotated (it ends at once only when the approver is removed from config). Candidate: bind the session to the token hash.
  - Low, reasoned: a re-approval of an `approval_lapsed` or `blocked_tool_changed` draft has no decision deadline (`api/decide.ts:249`); intended, since a person is acting now.

## DoD
- [x] every case has a named test, a V tag or a script (cases 1 and 4: `scripts/release-gate.mjs`; 6: `scripts/image-scan.mjs`)
- [x] every check green on the tagged tree: `pnpm gates check <commit>`
- [x] both reviews clean or reasoned
- [x] no skipped tests, no TODO without an issue
- [x] traceability updated, V-tests present
- [x] changeset added
