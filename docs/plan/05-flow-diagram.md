# agent-drafthold: end-to-end flow

This diagram shows one `tools/call` from the agent through to its final outcome, including the review loop, crash recovery and reconcile. The requirement IDs in labels refer to Aatra's Agent Framework Design & Requirements Template (see `04-requirements-traceability.md`). The design itself is in `02-high-level-design.md`.

Colour legend: blue = agent side, green = success path, amber = waiting for a human, red = blocked or failed, purple = unknown outcome and reconcile.

```mermaid
flowchart TD
    %% ---------- Agent side ----------
    subgraph AGENT["Agent / MCP client (Claude Code, Agent SDK, Cursor, Codex, custom)"]
        A1(["Agent calls tools/call<br/>github.create_issue {args}<br/>_meta: run_id, tool_call_id, rationale, traceparent"])
        A2["Agent receives result"]
        A3["Agent reports 'draft pending, NOT executed'<br/>to user and moves on"]
        A4["Agent polls gate_draft_status / gate_draft_wait<br/>or MCP Tasks tasks/get"]
        A5["Agent calls gate_revise_draft<br/>(draft_id, new args, reply)"]
        A6(["Agent gets final upstream result<br/>or rejection / expiry reason"])
    end

    %% ---------- Ingress ----------
    subgraph INGRESS["drafthold serve: ingress"]
        I1["Streamable HTTP or stdio<br/>validate Mcp-Method / Mcp-Name headers, Origin"]
        I2{"Bearer token valid?<br/>audience = gate URI"}
        I3["Resolve principal<br/>tenant, agent, user from token<br/>run from _meta (attribution only)<br/>SEC-1: token never passed upstream"]
        I4["Set RLS tenant (SEC-6)<br/>start SERVER span"]
        IX["401 / 403<br/>audit call.denied"]
    end

    %% ---------- Catalog ----------
    subgraph CATALOG["Catalog and fingerprint (TOOL-13, TOOL-14)"]
        C1["Look up upstream tool<br/>namespaced server.tool"]
        C2{"Fingerprint unchanged?<br/>sha256 of name, description,<br/>schemas, annotations"}
        C3["Quarantine tool<br/>audit tool.changed with diff<br/>force draft or hide"]
        C4["Derive side-effect class<br/>read-only | write-idempotent |<br/>write-non-idempotent | destructive |<br/>external-communication<br/>annotations trusted only if upstream trusted"]
    end

    %% ---------- Policy ----------
    subgraph POLICY["Policy engine (deterministic, no LLM)"]
        P1["Load run_state<br/>tainted? (SEC-9)"]
        P2{"First matching rule<br/>default = draft (TOOL-2)"}
        P3{"Shadow mode?"}
    end

    %% ---------- Auto path ----------
    subgraph AUTO["auto: pass through"]
        U1["Forward to upstream<br/>CLIENT span, traceparent in _meta"]
        U2["Mark run tainted if<br/>openWorld or untrusted read"]
        U3["audit call.passed<br/>redacted on write (SEC-12)"]
    end

    %% ---------- Deny ----------
    D1["deny: correctable error naming rule_id<br/>audit call.denied"]

    %% ---------- Draft creation ----------
    subgraph DRAFT["Draft service"]
        R1{"Args valid against<br/>inputSchema? (DRAFT-1)"}
        R2["Correctable validation error<br/>no draft stored"]
        R3{"Dedupe key seen?<br/>tool_call_id (DRAFT-6)<br/>else args fingerprint + window"}
        R4["Return existing draft<br/>audit draft.replayed"]
        R5["Insert draft + revision 1<br/>args encrypted (SEC-13)<br/>bind tool fingerprint, policy version<br/>decide_by, execute_within<br/>audit draft.created"]
        R6{"confirm policy and<br/>client can wait?"}
        R7["Hold up to wait seconds<br/>for inline decision"]
        R8{"Pick response tier<br/>from this request's capabilities"}
        T1["Tier 1: MCP Tasks<br/>resultType task, taskId = draft_id<br/>status working, never input_required"]
        T2["Tier 2: URL elicitation<br/>same-user mode only<br/>HMAC requestState"]
        T3["Tier 3: text + structuredContent<br/>status pending_approval<br/>retry_allowed false, approval_url"]
    end

    %% ---------- Human review ----------
    subgraph REVIEW["Human review (approval UI / API, separate credential)"]
        H1["Notify approvers<br/>webhook, email; Slack in v0.2"]
        H2["Approver opens draft<br/>raw args, diff between revisions,<br/>rationale, risk badges, run history"]
        H3{"Decision<br/>decision_id is idempotent"}
        H4["Edit args<br/>validate (DRAFT-1)<br/>new revision n+1"]
        H5["request_changes + comment<br/>status changes_requested"]
        H6["reject + reason"]
        H7{"SoD ok?<br/>approver is not requester (DRAFT-8)"}
        H8["approve revision n<br/>bind args hash + fingerprint"]
        E1["Sweeper: reminders at 50% and 90%<br/>of decide_by (DRAFT-9)"]
        E2["decide_by passed<br/>status expired"]
        W1["Agent withdraws<br/>gate_withdraw_draft<br/>status withdrawn"]
    end

    %% ---------- Executor ----------
    subgraph EXEC["drafthold worker: DBOS workflow exec:draft_id (DUR-7)"]
        X0["Enqueue on per-upstream partitioned queue<br/>deduplicationID = draft_id, rate limit"]
        X1{"reserve (txn)<br/>CAS approved to executing<br/>within execute_within?<br/>fingerprint still matches?"}
        X2["approval_lapsed<br/>needs re-approval"]
        X3["blocked_tool_changed<br/>needs re-confirm"]
        X4["intent (txn)<br/>attempt n: in_flight<br/>key = sha256(draft_id, revision) (DRAFT-5)<br/>executed_as recorded (DRAFT-3)"]
        X5{"dispatch step, retries off<br/>attempt row already in_flight<br/>from a crashed run?"}
        X6["Inject idempotency<br/>arg | _meta | Idempotency-Key header<br/>+ marker gate:draft_id in payload"]
        X7["Call upstream MCP tool<br/>outside any DB txn (DRAFT-7)"]
        X8{"Outcome"}
        X9["record (txn): succeeded<br/>extract downstream_ref (AUD-2)<br/>audit exec.succeeded"]
        X10["record (txn): failed<br/>JSON-RPC error or isError<br/>audit exec.failed"]
        X11["record (txn): unknown<br/>crash, broken stream,<br/>timeout after dispatch<br/>audit exec.unknown"]
    end

    CRASH(["Worker crash / deploy / kill -9"])
    RECOVER["DBOS recovery on restart<br/>resume from last checkpoint"]

    %% ---------- Reconcile ----------
    subgraph RECON["Reconciler (DUR-11, P4)"]
        Q1{"Probe configured?"}
        Q2["Run read-only probe<br/>search for marker gate:draft_id"]
        Q3{"Probe result"}
        Q4["reconciled_succeeded<br/>evidence stored"]
        Q5["Authoritative not_found<br/>retry once, same key"]
        Q6["Human reconcile queue"]
        Q7{"Operator action<br/>reason required, audited"}
        Q8["reconciled_failed / abandoned"]
        S1["Stuck sweep every minute<br/>executing past timeout to unknown<br/>under 10 min (NFR)"]
    end

    %% ---------- Notify ----------
    subgraph NOTIFY["Notify and observe"]
        N1["DBOS.setEvent status<br/>serves tasks/get and gate_draft_status"]
        N2["Signed callback webhook to agent harness<br/>versioned envelope, retries, delivery log<br/>(DRAFT-10, SESS-7)"]
        N3["Hash-chained audit per tenant (AUD-1)<br/>spans linked to creation span<br/>metrics: wait time, unknowns, expired"]
    end

    %% ================= Edges =================
    A1 --> I1 --> I2
    I2 -- no --> IX --> A2
    I2 -- yes --> I3 --> I4 --> C1 --> C2
    C2 -- changed --> C3 --> C4
    C2 -- same --> C4
    C4 --> P1 --> P2
    P2 -- auto --> U1 --> U2 --> U3 --> A2
    P2 -- deny --> D1 --> A2
    P2 -- "draft / confirm" --> P3
    P3 -- "yes: log would-draft" --> U1
    P3 -- no --> R1

    R1 -- invalid --> R2 --> A2
    R1 -- valid --> R3
    R3 -- seen --> R4 --> R8
    R3 -- new --> R5 --> H1
    R5 --> R6
    R6 -- yes --> R7
    R7 -- "decided in time" --> X0
    R7 -- "timeout: fall back" --> R8
    R6 -- no --> R8
    R8 --> T1 & T2 & T3
    T1 --> A2
    T2 --> A2
    T3 --> A2
    A2 --> A3 --> A4

    H1 --> H2 --> H3
    H3 -- edit --> H4 --> H2
    H3 -- "request changes" --> H5
    H5 --> N2
    H5 -. "status / Tasks message / callback" .-> A5
    A5 -- "revision n+1, back to pending" --> R1
    H3 -- reject --> H6 --> N1
    H3 -- approve --> H7
    H7 -- no --> H2
    H7 -- yes --> H8 --> X0
    E1 -.-> H2
    E1 --> E2 --> N1
    W1 --> N1

    X0 --> X1
    X1 -- lapsed --> X2 --> N1
    X1 -- "tool changed" --> X3 --> H2
    X1 -- ok --> X4 --> X5
    X5 -- "yes: never re-send" --> X11
    X5 -- no --> X6 --> X7 --> X8
    X8 -- ok --> X9
    X8 -- "upstream said no" --> X10
    X8 -- "no answer / stream broke" --> X11

    CRASH -.-> RECOVER
    RECOVER -. "crashed before intent" .-> X1
    RECOVER -. "crashed mid-dispatch" .-> X5

    X11 --> Q1
    Q1 -- yes --> Q2 --> Q3
    Q1 -- no --> Q6
    Q3 -- found --> Q4
    Q3 -- "not_found (authoritative)" --> Q5 --> X4
    Q3 -- inconclusive --> Q6
    Q6 --> Q7
    Q7 -- "mark succeeded" --> Q4
    Q7 -- "retry now" --> X4
    Q7 -- "mark failed / abandon" --> Q8
    S1 -.-> X11

    X9 --> N1
    X10 --> N1
    Q4 --> N1
    Q8 --> N1
    N1 --> N2 --> N3
    N1 -.-> A4
    A4 -- "terminal status" --> A6

    %% ================= Styles =================
    classDef agent fill:#dbeafe,stroke:#1d4ed8,color:#0b1b3f
    classDef ok fill:#dcfce7,stroke:#15803d,color:#052e16
    classDef wait fill:#fef3c7,stroke:#b45309,color:#3b1d02
    classDef bad fill:#fee2e2,stroke:#b91c1c,color:#3f0a0a
    classDef unknown fill:#ede9fe,stroke:#6d28d9,color:#1e0b4b
    classDef crash fill:#111827,stroke:#ef4444,color:#ffffff

    class A1,A2,A3,A4,A5,A6 agent
    class U1,U2,U3,X9,Q4,H8 ok
    class R5,R7,T1,T2,T3,H1,H2,H3,H4,H5,E1 wait
    class IX,D1,R2,H6,E2,X2,X3,X10,Q8,W1 bad
    class X11,Q1,Q2,Q3,Q5,Q6,Q7,S1 unknown
    class CRASH,RECOVER crash
```

## How to read it
1. **Ingress and policy (top).** Every call is authenticated, attributed and fingerprinted. A deterministic rule then chooses `auto`, `confirm`, `draft` or `deny`, and the default is `draft`.
2. **Draft creation.** Args are validated and deduplicated by tool-call id. The draft is stored durably **before** the agent hears anything back, using one of three response tiers. The agent is never blocked beyond a bounded `confirm` wait.
3. **Human review (amber).** A reviewer can edit, request changes (the agent revises the draft, like a pull request), reject or approve. Expiry and withdrawal end the draft cleanly.
4. **Executor (DBOS).** Four checkpointed steps: reserve, intent, dispatch, record. Dispatch runs outside any transaction, with retries off.
5. **Crash.** Recovery resumes from the last checkpoint. If the intent row already says `in_flight`, the gate **never re-sends**. The outcome becomes `unknown` instead.
6. **Reconcile (purple).** A marker probe or a person settles every unknown outcome, with evidence and a stated reason.
7. **Notify.** Every terminal state reaches the agent three ways: Tasks status, `gate_draft_status`, and a signed callback. The hash-chained audit records the whole path.
