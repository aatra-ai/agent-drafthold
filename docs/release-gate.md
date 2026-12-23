# Release gate

The scenarios that must pass before each release. `pnpm release-gate` runs them; the tests are in `test/release-gate`.

| ID | Scenario | Expected |
|---|---|---|
| V1 | Read call on a trusted upstream with `readOnlyHint` | Passes. 1 `call.passed` audit row with agent, run, user and tenant. 1 CLIENT span |
| V2 | Write call | Draft returned in under 200 ms with `retry_allowed:false`. Upstream receives nothing |
| V3 | Approver edits `amount` 500 → 50 and approves | Upstream receives `amount: 50` exactly once. Audit has the original and final hashes and the approver id |
| V4 | Same decision POSTed 3 times (double-click and webhook retry) | One execution. The other two return the existing decision |
| V5 | `kill -9` the gate (a) after approve but before dispatch, (b) during dispatch, (c) after dispatch but before record. Restart | (a) Executes once on restart. (b) Ends `unknown`, never re-sent, then reconciled by probe (GitHub marker search) to `reconciled_succeeded`. (c) Ends `succeeded`, because DBOS checkpointed the dispatch output (spike S2) |
| V6 | Same as V5(b) on a tool with no probe | Lands in the human reconcile queue. "Mark succeeded" is audited with a reason |
| V7 | Upstream changes a tool description after approval | Execution blocked (`blocked_tool_changed`). The tool is quarantined. Re-confirm is needed |
| V8 | Draft not decided by `decide_by` | `expired`. `gate_draft_status` says so. A Tasks client sees `completed` + `isError` |
| V9 | Clients: Claude Code (Tasks tier), Claude Agent SDK (text tier), Cursor (text tier), MCP Inspector, a legacy 2025-era client | Each gets the correct tier and can reach the final result |
| V10 | `ANTHROPIC_API_KEY= pnpm test` | Passes with no model API keys, on recorded cassettes |
| V11 | gitleaks / trufflehog on the repo, `pnpm audit`, image scan | Zero findings above low |
| V12 | Load: 1,000 pending drafts, 50 approvals/s on 2 workers; then 10,000 approved writes with random worker kills | p95 decision-to-dispatch under 2 s. **Zero duplicate side effects per 10,000 writes** (design doc NFR) |
| V13 | Reviewer picks request changes with a comment; the agent calls `gate_revise_draft`; the reviewer approves revision 2 | Upstream receives revision 2 only. The idempotency key derives from (draft, rev 2). The callback webhook fired twice (changes_requested, succeeded) |
| V14 | A run reads an untrusted web page, then calls a `send_email` tool on a trusted upstream | Drafted by the taint rule, even though the tool is otherwise `auto` |
| V15 | Tenant A's approver token queries tenant B's draft via the API and directly in SQL as the app role | Denied by the app check and by RLS |
| V16 | A worker is killed while a draft is `executing` with no checkpoint | The sweep flags it within 10 minutes |
| V17 | An upstream that needs a sign-in refuses the token of an approved write; or is connected again after an approval | The write reaches it once and is `failed`; the earlier approval never runs |
