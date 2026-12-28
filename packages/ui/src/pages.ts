// The approval UI pages (M9b). Pure functions from plain data to escaped HTML; the gate fetches the data.
// Every interpolation goes through `html`, so agent and upstream text is always shown as text (M9 D2).
import {
  callout,
  chip,
  copyable,
  emptyState,
  type FormField,
  fieldList,
  flash,
  formControl,
  type Html,
  html,
  icon,
  kv,
  pageHead,
  pager,
  type Tone,
  tabs,
  textField,
  time,
} from "@aatra/ui";
import { brandMark } from "./brand.ts";
import { type Chrome, layout, riskChip, statusChip, type Theme } from "./components.ts";
import { dueInfo, eventSentence, riskOf, statusInfo, toolLabel } from "./text.ts";

export type { Chrome, Theme } from "./components.ts";

/** A draft as the inbox and detail pages show it. */
export interface DraftSummary {
  readonly draftId: string;
  readonly status: string;
  readonly tool: string;
  readonly agentId: string;
  readonly userId: string | null;
  readonly runId: string | null;
  readonly ruleId: string | null;
  readonly sideEffectClass: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly decideBy: string | null;
}

/** One stored revision. */
export interface RevisionView {
  readonly revision: number;
  readonly authorType: string;
  readonly authorId: string;
  readonly argsHash: string;
  readonly createdAt: string;
  readonly args: unknown;
  /** Why the author proposed it, in their words (agent text, shown escaped). */
  readonly rationale?: string | null;
}

/** One comment. */
export interface CommentView {
  readonly revision: number;
  readonly authorType: string;
  readonly authorId: string;
  readonly body: string;
  readonly createdAt: string;
}

/** One audit event in a timeline or the audit page. */
export interface EventView {
  readonly seq: number;
  readonly at: string;
  readonly event: string;
  readonly actorType: string;
  readonly actorId: string;
  readonly draftId: string | null;
  readonly payload: unknown;
}

/** One execution attempt. */
export interface AttemptView {
  readonly n: number;
  readonly status: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly executedAs: string | null;
}

/** A fixed status message after an action. */
export interface Message {
  readonly kind: "ok" | "err";
  readonly text: string;
}

/** The inbox tabs (M9b D6): each is a set of statuses. */
export const INBOX_TABS: ReadonlyArray<{
  readonly key: string;
  readonly label: string;
  readonly statuses: readonly string[] | null;
}> = [
  { key: "decide", label: "Needs decision", statuses: ["pending", "approval_lapsed", "blocked_tool_changed"] },
  { key: "changes", label: "Changes requested", statuses: ["changes_requested"] },
  { key: "progress", label: "In progress", statuses: ["approved", "executing"] },
  { key: "reconcile", label: "Needs reconcile", statuses: ["unknown"] },
  {
    key: "done",
    label: "Done",
    statuses: [
      "succeeded",
      "failed",
      "reconciled_succeeded",
      "reconciled_failed",
      "abandoned",
      "rejected",
      "withdrawn",
      "expired",
    ],
  },
  { key: "all", label: "All", statuses: null },
];

const EMPTY: Readonly<Record<string, readonly [string, string]>> = {
  decide: [
    "Nothing needs a decision",
    "When an agent makes a call that the policy holds for review, it appears here with what it will do and why.",
  ],
  changes: [
    "No drafts waiting on the agent",
    "Drafts you asked to change appear here until the agent sends a revision.",
  ],
  progress: ["Nothing running", "Approved drafts appear here while they are sent to the tool."],
  reconcile: [
    "Nothing to reconcile",
    "A draft lands here when its outcome is unknown: the call may have run. None are waiting.",
  ],
  done: ["No finished drafts yet", "Drafts that ran, failed, or were rejected, withdrawn or expired appear here."],
  all: ["No drafts yet", "When an agent's call is held for review, it appears in the inbox."],
};

const draftLink = (id: string) => `/ui/d/${encodeURIComponent(id)}`;
const qs = (o: Record<string, string | null | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v) p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : "";
};

/** The sign-in page (M9b D11). */
export function loginPage(
  o: { readonly error?: string; readonly next?: string; readonly notice?: string; readonly theme?: Theme } = {},
): Html {
  return layout({
    title: "Sign in",
    chrome: null,
    bare: true,
    ...(o.theme ? { theme: o.theme } : {}),
    body: html`<div class="auth-card card"><div class="card-body">
<div class="auth-brand">${brandMark()}<span>Drafthold</span></div>
<h1>Sign in to review agent actions</h1>
<p class="lede">Agents propose calls here. You decide what runs.</p>
${o.notice ? html`<div class="callout success flash" role="status">${icon("check")}<div><strong>${o.notice}</strong></div></div>` : null}
<form method="post" action="/ui/login" novalidate>
<input type="text" name="username" value="approver" autocomplete="username" hidden>
${o.next ? html`<input type="hidden" name="next" value="${o.next}">` : null}
<div class="field"><label class="label" for="token">Approver token</label>
<div class="input-group"><input class="input mono" id="token" type="password" name="token" autocomplete="current-password" spellcheck="false" required aria-describedby="token-hint${o.error ? " token-err" : ""}"${o.error ? html` aria-invalid="true" autofocus` : null}>
<button type="button" class="btn" data-reveal="token" aria-controls="token" aria-pressed="false" hidden>${icon("eye")}<span>Show</span></button></div>
<span class="hint" id="token-hint">It starts with <code>dha_</code>. Your operator sets it in the gate's config under <code>approvers</code>. Agent tokens do not work here.</span>
${o.error ? html`<span class="error-text" id="token-err" role="alert">${icon("alert")}${o.error}</span>` : null}</div>
<button class="btn primary block">Sign in</button></form>
<p class="auth-foot">Sessions last 8 hours. Signing out ends this one.</p>
</div></div>`,
  });
}

/** One inbox row: the draft with what tells it apart. */
export interface InboxRow extends DraftSummary {
  /** A one-line summary of the arguments (agent text, escaped). */
  readonly summary: string | null;
  readonly annotations?: Record<string, unknown>;
}

/** The inbox (M9b D6). */
export function inboxPage(o: {
  readonly chrome: Chrome;
  readonly now: Date;
  readonly tab: string;
  readonly counts: Readonly<Record<string, number>>;
  readonly drafts: readonly InboxRow[];
  readonly filters: { readonly agent?: string; readonly tool?: string; readonly q?: string };
  readonly options: { readonly agents: readonly string[]; readonly tools: readonly string[] };
  readonly nextCursor?: string | null;
  readonly cursor?: string | null;
  readonly message?: Message;
}): Html {
  const f = o.filters;
  const filtered = Boolean(f.agent || f.tool || f.q);
  const tabKey = INBOX_TABS.some((t) => t.key === o.tab) ? o.tab : null;
  const href = (extra: Record<string, string | null | undefined>) =>
    `/ui${qs({ status: o.tab === "decide" ? null : o.tab, agent: f.agent, tool: f.tool, q: f.q, ...extra })}`;
  const [emptyTitle, emptyText] = filtered
    ? (["No drafts match these filters", "Try another agent, tool or search, or clear the filters."] as const)
    : (EMPTY[tabKey ?? "all"] ?? EMPTY.all ?? ["", ""]);
  return layout({
    title: "Inbox",
    chrome: o.chrome,
    section: "inbox",
    body: html`${pageHead({ title: "Inbox", sub: "Calls your agents made that wait for a person. Nothing here has run unless its status says so." })}
${flash(o.message)}
${tabs(
  "Draft states",
  INBOX_TABS.map((t) => ({
    href: `/ui${qs({ status: t.key === "decide" ? null : t.key, agent: f.agent, tool: f.tool, q: f.q })}`,
    label: t.label,
    count: o.counts[t.key] ?? 0,
    current: t.key === o.tab,
  })),
)}
${!tabKey ? html`<p class="small muted">Showing drafts with status <code>${o.tab}</code>.</p>` : null}
<form class="filters" method="get" action="/ui" role="search" aria-label="Filter drafts">
${o.tab !== "decide" ? html`<input type="hidden" name="status" value="${o.tab}">` : null}
<div class="field grow"><label class="label" for="q">Search</label><input class="input" id="q" name="q" type="search" value="${f.q ?? ""}" placeholder="Draft id, tool, agent, user or run" aria-describedby="q-hint"><span class="sr-only" id="q-hint">Matches the draft id, tool, agent, user or run</span></div>
<div class="field"><label class="label" for="agent">Agent</label><select class="select" id="agent" name="agent"><option value="">All agents</option>${o.options.agents.map(
      (a) => html`<option value="${a}"${a === f.agent ? html` selected` : null}>${a}</option>`,
    )}</select></div>
<div class="field"><label class="label" for="tool">Tool</label><select class="select" id="tool" name="tool"><option value="">All tools</option>${o.options.tools.map(
      (t) => html`<option value="${t}"${t === f.tool ? html` selected` : null}>${t}</option>`,
    )}</select></div>
<div class="actions"><button class="btn">Apply</button>${filtered ? html`<a class="btn ghost" href="${href({ agent: null, tool: null, q: null })}">Clear</a>` : null}</div>
</form>
${
  o.drafts.length === 0
    ? html`<div class="card">${emptyState(emptyTitle, emptyText)}</div>`
    : html`<div class="card"><ul class="list" aria-label="Drafts" data-list>${o.drafts.map((d) => inboxRow(d, o.now, o.tab))}</ul></div>
${pager({
  shown: `${o.drafts.length} draft${o.drafts.length === 1 ? "" : "s"} on this page`,
  firstHref: o.cursor ? href({ after: null }) : null,
  nextHref: o.nextCursor ? href({ after: o.nextCursor }) : null,
})}`
}
<p class="small muted">Tip: press <kbd>j</kbd> and <kbd>k</kbd> to move through the list, and <kbd>/</kbd> to search.</p>`,
  });
}

function inboxRow(d: InboxRow, now: Date, tab: string): Html {
  const t = toolLabel(d.tool);
  const risk = riskOf(d.sideEffectClass, d.annotations ?? {});
  const due = ["pending", "approval_lapsed", "blocked_tool_changed", "changes_requested"].includes(d.status)
    ? dueInfo(d.createdAt, d.decideBy, now)
    : null;
  return html`<li><a class="row" href="${draftLink(d.draftId)}">
<div><div class="row-title"><span class="tool">${t.display}</span>${t.upstream ? html`<span class="muted small">on ${t.upstream}</span>` : null}</div>
<div class="row-summary">${d.summary ?? html`<span class="muted">No text arguments</span>`}</div>
<div class="row-meta"><span>Agent ${d.agentId}</span>${d.userId ? html`<span>for ${d.userId}</span>` : null}${
    d.revision > 1 ? html`<span>revision ${String(d.revision)}</span>` : null
  }<span class="mono">${d.draftId}</span></div></div>
<div class="row-side">${tab === "decide" ? null : statusChip(d.status)}${riskChip(risk)}${
    due ? html`<span class="due tone-${due.tone}">${due.text}</span>` : null
  }<span class="muted">Created ${time(d.createdAt, now)}</span></div>
</a></li>`;
}

const PHASE: Readonly<Record<string, string>> = {
  approved: "What will run",
  executing: "What is running",
  succeeded: "What ran",
  reconciled_succeeded: "What ran",
  failed: "What was sent",
  unknown: "What was sent",
  reconciled_failed: "What was sent",
  abandoned: "What was sent",
  rejected: "What was proposed",
  withdrawn: "What was proposed",
  expired: "What was proposed",
};

/** Everything the draft page shows (M9b D7). */
export interface DraftView {
  readonly chrome: Chrome;
  readonly now: Date;
  readonly draft: DraftSummary;
  readonly upstreamId: string;
  readonly annotations: Record<string, unknown>;
  /** Who set the risk: the operator's config, or the gate from the tool's definition; null when not known (#12). */
  readonly riskSource: "operator" | "gate" | null;
  readonly toolDescription: string | null;
  readonly toolChanged: boolean;
  readonly revisions: readonly RevisionView[];
  readonly comments: readonly CommentView[];
  readonly timeline: readonly EventView[];
  readonly fields: readonly FormField[];
  readonly decidable: boolean;
  /** True while pending: only then can args be edited (M8 D3). */
  readonly editable: boolean;
  /** True while the outcome is unknown: the reconcile actions are offered (M11 D6). */
  readonly reconcilable?: boolean;
  readonly decisionId: string;
  /** The upstream sign-in this page was made for, sent back with an approval (M20). */
  readonly connection?: number;
  readonly message?: Message;
  /** The message is about the edit form: open it. */
  readonly openEdit?: boolean;
  /** Execution attempts, oldest first, and the latest stored result or error. */
  readonly outcome?: { readonly attempts: readonly AttemptView[]; readonly result: unknown; readonly error: unknown };
  /** The next draft that needs a decision, offered after a decision. */
  readonly nextDraft?: string | null;
}

/** The draft page (M9b D7, D8): what will run, the decision, the conversation, the outcome and the activity. */
export function draftPage(o: DraftView): Html {
  const d = o.draft;
  const url = draftLink(d.draftId);
  const t = toolLabel(d.tool);
  const risk = riskOf(d.sideEffectClass, o.annotations);
  const st = statusInfo(d.status);
  const latest = o.revisions.at(-1);
  const prev = o.revisions.at(-2);
  // Required fields first: stored schemas lose their key order (Postgres jsonb), so this is the order that
  // still means something.
  const fields = [...o.fields.filter((f) => f.required), ...o.fields.filter((f) => !f.required)];
  const order = fields.map((f) => f.name);
  const descriptions = Object.fromEntries(
    o.fields.filter((f) => f.description).map((f) => [f.name, f.description as string]),
  );
  const due = o.decidable || d.status === "changes_requested" ? dueInfo(d.createdAt, d.decideBy, o.now) : null;
  const live = d.status === "approved" || d.status === "executing";
  const me = o.chrome.approverId;
  const next =
    o.message?.kind === "ok" && o.nextDraft
      ? html`<p><a href="${draftLink(o.nextDraft)}">Next draft needing a decision${icon("right")}</a></p>`
      : null;

  const what = html`<section class="card" aria-labelledby="what-h"><div class="card-head"><h2 id="what-h">${PHASE[d.status] ?? "What will run"}</h2>${
    latest
      ? html`<p>Revision ${String(latest.revision)}${o.revisions.length > 1 ? ` of ${o.revisions.length}` : ""} · by ${
          latest.authorType === "agent" ? `agent ${latest.authorId}` : latest.authorId === me ? "you" : latest.authorId
        } · ${time(latest.createdAt, o.now)}</p>`
      : null
  }</div><div class="card-body stack">${
    latest ? fieldList(latest.args, prev?.args, descriptions, order) : html`<p class="muted">No revision stored.</p>`
  }${prev ? html`<p class="small muted">Marked fields changed since revision ${String(prev.revision)}.</p>` : null}${
    // Evidence first (M16 D8, OWASP ASI09): the explanation comes after what will run, and says who wrote it.
    latest?.rationale
      ? html`<div class="rationale"><p class="small"><strong>Why</strong> <span class="muted">${
          latest.authorType === "agent"
            ? "Written by the agent, not checked"
            : `Written by ${latest.authorId === me ? "you" : latest.authorId}`
        }</span></p><p>${latest.rationale}</p></div>`
      : null
  }</div></section>`;

  const side = html`<div class="area-side">${
    o.decidable
      ? decisionPanel(o, url)
      : o.reconcilable
        ? reconcilePanel(o, url)
        : d.status === "changes_requested" || live
          ? statePanel(o, st, live, url)
          : null
  }
<section class="card" aria-labelledby="details-h"><div class="card-head"><h2 id="details-h">Details</h2></div><div class="card-body">${kv(
    [
      ["Status", statusChip(d.status)],
      ["Agent", d.agentId],
      ["For user", d.userId],
      ["Run", d.runId ? copyable(d.runId, "run id", 18) : null],
      ["Rule", d.ruleId ? html`<code>${d.ruleId}</code>` : null],
      [
        "Tool",
        html`<code>${d.tool}</code>${o.toolChanged ? html`<br>${chip("Changed since this draft", "danger")}` : null}`,
      ],
      ["Created", time(d.createdAt, o.now, "abs")],
      ["Decide by", time(d.decideBy, o.now, "abs")],
      ["Draft id", copyable(d.draftId, "draft id", 14)],
      ["Args hash", latest ? copyable(latest.argsHash, "args hash", 12) : null],
    ],
  )}</div></section>
<section class="card" aria-labelledby="tool-h"><div class="card-head"><h2 id="tool-h">About this tool</h2></div><div class="card-body stack">
<p>${riskChip(risk)}</p><p class="small">${risk.detail}${
    o.riskSource
      ? html` <span class="muted">${o.riskSource === "operator" ? "Set by your operator." : "Worked out by Drafthold."}</span>`
      : null
  }</p>
${risk.hints.length ? html`<ul class="small muted">${risk.hints.map((h) => html`<li>${h}</li>`)}</ul>` : null}
${
  o.toolDescription !== null
    ? html`<div><p class="small"><strong>Description from the tool server</strong> <span class="muted">(not verified)</span></p><pre class="payload">${o.toolDescription}</pre></div>`
    : null
}</div></section></div>`;

  const thread = conversation(o, me);
  const outcome = outcomeCard(o);
  const activity = html`<section class="card" aria-labelledby="activity-h"><div class="card-head"><h2 id="activity-h">Activity</h2><p><a href="/ui/audit${qs({ draft: d.draftId })}">Open in audit log</a></p></div><div class="card-body">${
    o.timeline.length
      ? html`<ol class="timeline">${o.timeline.map((e) => timelineItem(e, o.now, me))}</ol>`
      : html`<p class="muted">No activity recorded.</p>`
  }</div></section>`;

  return layout({
    title: `${t.display} · ${d.draftId}`,
    chrome: o.chrome,
    section: "inbox",
    body: html`${pageHead({
      crumbs: [
        ["Inbox", "/ui"],
        [`Draft ${d.draftId}`, null],
      ],
      title: t.display,
      eyebrow: html`${t.upstream ? `${t.upstream} · ` : ""}${d.tool}`,
      chips: html`${statusChip(d.status)}${riskChip(risk)}${due ? chip(due.text, due.tone === "neutral" ? "neutral" : due.tone, { plain: true }) : null}`,
    })}
${flash(o.message, next)}
<div class="draft-grid"><div class="area-what">${
      d.status === "pending"
        ? null
        : callout(
            st.tone,
            st.label,
            html`${st.explain}${
              live
                ? html` <span data-live data-url="${url}/state" data-status="${d.status}" data-revision="${String(d.revision)}"><span class="spinner" aria-hidden="true"></span> <a href="${url}">Refresh</a></span>`
                : null
            }`,
          )
    }${what}</div>
${side}
<div class="area-rest">${outcome}${thread}${activity}</div></div>`,
  });
}

function hidden(o: DraftView): Html {
  return html`<input type="hidden" name="csrf" value="${o.chrome.csrf}"><input type="hidden" name="decision_id" value="${o.decisionId}"><input type="hidden" name="revision" value="${String(o.draft.revision)}">${o.connection === undefined ? null : html`<input type="hidden" name="connection" value="${String(o.connection)}">`}`;
}

function decisionPanel(o: DraftView, url: string): Html {
  const d = o.draft;
  const h = hidden(o);
  const why =
    d.status === "approval_lapsed"
      ? callout("warning", "The earlier approval lapsed", "It did not start in time. Approving again runs it now.")
      : d.status === "blocked_tool_changed"
        ? callout(
            "danger",
            "The tool changed after this draft was made",
            "Check the tool description and the arguments. Approving runs it with the tool as it is now.",
          )
        : null;
  return html`<section class="card decide" aria-labelledby="decide-h"><div class="card-body">
<h2 id="decide-h">Your decision</h2>
<p class="small muted">You are deciding on revision ${String(d.revision)}, exactly as shown. Nothing has run yet, and nothing runs until you approve.</p>
${why ? html`<div class="stack">${why}</div>` : null}
<form method="post" action="${url}/decision" class="stack">${h}<input type="hidden" name="decision" value="approve">
${textField({ id: "reason-a", name: "reason", label: "Note for the record", optional: true })}
<button class="btn primary block">${icon("check")}Approve revision ${String(d.revision)}</button></form>
<div class="alt-actions"><p class="label-row">Other actions</p>
${
  o.editable
    ? html`<details class="action" name="decide"${o.openEdit ? html` open` : null}><summary>${icon("edit")}Edit, then approve</summary>
<form method="post" action="${url}/decision" class="stack">${h}<input type="hidden" name="decision" value="approve"><input type="hidden" name="mode" value="edit">
<p class="small muted">Your edits become a new revision, and your approval binds that revision. The agent sees the change.</p>
${[...o.fields.filter((f) => f.required), ...o.fields.filter((f) => !f.required)].map((f) => formControl(f))}
${textField({ id: "reason-e", name: "reason", label: "Why you changed it", optional: true })}
<button class="btn primary block">${icon("check")}Save and approve</button></form></details>`
    : null
}
<details class="action" name="decide"><summary>${icon("message")}Request changes</summary>
<form method="post" action="${url}/decision" class="stack">${h}<input type="hidden" name="decision" value="request_changes">
${textField({ id: "comment", name: "comment", label: "What should the agent change?", multiline: true, required: true, hint: "The agent sees this comment and can send a new revision. Nothing runs." })}
<button class="btn block">${icon("message")}Send request</button></form></details>
<details class="action danger" name="decide"><summary>${icon("x")}Reject</summary>
<form method="post" action="${url}/decision" class="stack" data-confirm="Reject this draft? It will not run, and the agent is told it was rejected.">${h}<input type="hidden" name="decision" value="reject">
${textField({ id: "reason-r", name: "reason", label: "Reason", optional: true, hint: "Recorded in the audit log." })}
<button class="btn danger block">${icon("x")}Reject draft</button></form></details>
</div></div></section>`;
}

const RECONCILE_ACTIONS: ReadonlyArray<readonly [string, string, string]> = [
  ["mark_succeeded", "It ran", "Record that it took effect. Nothing is sent."],
  ["mark_failed", "It did not run", "Record that it did not take effect. Nothing is sent."],
  [
    "retry",
    "Send it again",
    "Send it once more with the same idempotency key. Do this only after checking it did not run.",
  ],
  ["abandon", "Stop tracking it", "Close it without confirming. It may have run."],
];

function reconcilePanel(o: DraftView, url: string): Html {
  return html`<section class="card decide" aria-labelledby="rec-h"><div class="card-body">
<h2 id="rec-h">Record what happened</h2>
<p class="small muted">Check the tool or its system for this call, then record the outcome. A reason is required.</p>
<form method="post" action="${url}/reconcile" class="stack"><input type="hidden" name="csrf" value="${o.chrome.csrf}"><input type="hidden" name="decision_id" value="${o.decisionId}">
<fieldset><legend>What happened?</legend><div class="choices">${RECONCILE_ACTIONS.map(
    ([v, label, text], i) =>
      html`<label class="choice"><input type="radio" name="action" value="${v}"${i === 0 ? html` checked` : null}><span><strong>${label}</strong><span>${text}</span></span></label>`,
  )}</div></fieldset>
${textField({ id: "r-evidence", name: "evidence_url", label: "Evidence link", optional: true, type: "url", hint: "A link to the record in the tool, for example the created issue." })}
${textField({ id: "r-reason", name: "reason", label: "Reason", required: true, multiline: true, hint: "What you checked and what you found. Recorded in the audit log." })}
<button class="btn primary block">Record outcome</button></form></div></section>`;
}

function statePanel(
  o: DraftView,
  st: { label: string; tone: Tone; explain: string },
  live: boolean,
  url: string,
): Html {
  const d = o.draft;
  const nextStep =
    d.status === "changes_requested"
      ? "Waiting for the agent to send a new revision. You can decide again when it does."
      : live
        ? "This page updates when it finishes."
        : "No decision is needed.";
  return html`<section class="card" aria-labelledby="state-h"><div class="card-body stack">
<h2 id="state-h">${st.label}</h2><p>${st.explain}</p><p class="small muted">${nextStep}</p>${
    live ? html`<p><a class="btn sm" href="${url}">${icon("reconcile")}Refresh</a></p>` : null
  }</div></section>`;
}

function conversation(o: DraftView, me: string): Html | null {
  type Item = { at: string; html: Html };
  const items: Item[] = [];
  o.revisions.forEach((r, i) => {
    const who = r.authorType === "agent" ? `Agent ${r.authorId}` : r.authorId === me ? "You" : r.authorId;
    const prev = o.revisions[i - 1];
    items.push({
      at: r.createdAt,
      html: html`<li><span class="avatar${r.authorType === "agent" ? " agent" : ""}" aria-hidden="true">${(r.authorId[0] ?? "?").toUpperCase()}</span><div class="bubble">
<p class="who"><strong>${who}</strong> ${i === 0 ? "proposed the call" : html`sent revision ${String(r.revision)}`} · ${time(r.createdAt, o.now)} · args hash ${copyable(r.argsHash, `revision ${r.revision} args hash`, 10)}</p>
${r.rationale ? html`<p>${r.rationale}</p>` : null}
<details class="disclosure"><summary>${i === 0 ? "Show the arguments" : "Show what changed"}</summary>${fieldList(
        r.args,
        prev?.args,
        {},
        [...o.fields.filter((f) => f.required), ...o.fields.filter((f) => !f.required)].map((f) => f.name),
      )}</details></div></li>`,
    });
  });
  for (const m of o.comments) {
    const who = m.authorType === "agent" ? `Agent ${m.authorId}` : m.authorId === me ? "You" : m.authorId;
    items.push({
      at: m.createdAt,
      html: html`<li><span class="avatar${m.authorType === "agent" ? " agent" : ""}" aria-hidden="true">${(m.authorId[0] ?? "?").toUpperCase()}</span><div class="bubble">
<p class="who"><strong>${who}</strong> commented on revision ${String(m.revision)} · ${time(m.createdAt, o.now)}</p><p>${m.body}</p></div></li>`,
    });
  }
  if (items.length <= 1) return null;
  items.sort((a, b) => a.at.localeCompare(b.at));
  return html`<section class="card" aria-labelledby="conv-h"><div class="card-head"><h2 id="conv-h">Conversation</h2><p>${String(o.revisions.length)} revision${o.revisions.length === 1 ? "" : "s"}, ${String(o.comments.length)} comment${o.comments.length === 1 ? "" : "s"}</p></div><div class="card-body"><ol class="thread">${items.map((x) => x.html)}</ol></div></section>`;
}

function resultBody(result: unknown): Html {
  if (!result || typeof result !== "object") return html`<p class="muted">The tool returned no content.</p>`;
  const r = result as { content?: unknown; structuredContent?: unknown; isError?: unknown };
  const blocks = Array.isArray(r.content) ? (r.content as Array<Record<string, unknown>>) : [];
  return html`${blocks.length === 0 ? html`<p class="muted">The tool returned no text.</p>` : null}${blocks.map((b) =>
    b.type === "text" && typeof b.text === "string"
      ? html`<div class="result-text">${b.text}</div>`
      : html`<p class="muted small">${typeof b.type === "string" ? b.type : "Other"} content, not shown here.</p>`,
  )}${
    r.structuredContent !== undefined
      ? html`<details class="disclosure"><summary>Structured result</summary><pre class="payload">${JSON.stringify(r.structuredContent, null, 2)}</pre></details>`
      : null
  }`;
}

function outcomeCard(o: DraftView): Html | null {
  const x = o.outcome;
  if (!x || x.attempts.length === 0) return null;
  const d = o.draft;
  const isErr = Boolean(
    x.result && typeof x.result === "object" && (x.result as { isError?: unknown }).isError === true,
  );
  const err = x.error && typeof x.error === "object" ? (x.error as { code?: unknown; message?: unknown }) : null;
  const head =
    d.status === "failed"
      ? callout(
          "danger",
          isErr ? "The tool returned an error" : "It could not be completed",
          err && typeof err.message === "string" ? err.message : null,
        )
      : d.status === "unknown"
        ? callout(
            "danger",
            "The outcome is unknown",
            "The call may have reached the tool. Check the tool before recording an outcome; sending it again blindly could do it twice.",
          )
        : null;
  return html`<section class="card" aria-labelledby="outcome-h"><div class="card-head"><h2 id="outcome-h">Outcome</h2><p>${String(x.attempts.length)} attempt${x.attempts.length === 1 ? "" : "s"}</p></div><div class="card-body stack">
${head}
${x.result !== null && x.result !== undefined ? html`<div><p class="small"><strong>What the tool returned</strong></p>${resultBody(x.result)}</div>` : null}
${err && typeof err.code === "string" ? html`<p class="small muted">Error code <code>${err.code}</code></p>` : null}
<div class="table-wrap"><table class="table"><caption>Attempts</caption><thead><tr><th scope="col">#</th><th scope="col">Started</th><th scope="col">Finished</th><th scope="col">Result</th><th scope="col">Ran as</th></tr></thead><tbody>${x.attempts.map(
    (a) =>
      html`<tr><td>${String(a.n)}</td><td>${time(a.startedAt, o.now, "abs")}</td><td>${time(a.finishedAt, o.now, "abs")}</td><td>${chip(
        a.status === "in_flight"
          ? "In flight"
          : a.status === "succeeded"
            ? "Succeeded"
            : a.status === "failed"
              ? "Failed"
              : "Unknown",
        a.status === "succeeded" ? "success" : a.status === "in_flight" ? "info" : "danger",
      )}</td><td>${a.executedAs ?? html`<span class="muted">—</span>`}</td></tr>`,
  )}</tbody></table></div></div></section>`;
}

const EVENT_TONE: Readonly<Record<string, Tone>> = {
  "draft.approved": "success",
  "exec.succeeded": "success",
  "draft.rejected": "danger",
  "exec.failed": "danger",
  "exec.unknown": "danger",
  "draft.changes_requested": "warning",
  "draft.blocked_tool_changed": "danger",
  "draft.created": "info",
  "draft.revised": "info",
  "reconcile.resolved": "success",
};

function timelineItem(e: EventView, now: Date, me: string): Html {
  return html`<li><span class="dot ${EVENT_TONE[e.event] ?? ""}" aria-hidden="true"></span><p>${eventSentence(e, me)}</p><p class="when">${time(e.at, now)}</p>
<details class="disclosure"><summary>Event details</summary><p class="small"><code>${e.event}</code> · #${String(e.seq)}</p><pre class="payload">${JSON.stringify(e.payload, null, 2)}</pre></details></li>`;
}

/** The audit log (M9b D10). */
export function auditPage(o: {
  readonly chrome: Chrome;
  readonly now: Date;
  readonly events: readonly EventView[];
  readonly filters: { readonly draft?: string; readonly event?: string; readonly actor?: string };
  readonly eventNames: readonly string[];
  readonly verify: { readonly ok: boolean; readonly checked: number; readonly detail?: string };
  readonly nextBefore?: number | null;
  readonly paged?: boolean;
}): Html {
  const f = o.filters;
  const filtered = Boolean(f.draft || f.event || f.actor);
  const href = (extra: Record<string, string | null | undefined>) =>
    `/ui/audit${qs({ draft: f.draft, event: f.event, actor: f.actor, ...extra })}`;
  return layout({
    title: "Audit log",
    chrome: o.chrome,
    section: "audit",
    body: html`${pageHead({ title: "Audit log", sub: "Every call, decision and outcome, in order. Each event is chained to the one before it, so a removed or altered event shows up in the check below." })}
${
  o.verify.ok
    ? callout(
        "success",
        `Chain verified: ${o.verify.checked} events, no gap or change.`,
        "Checked when this page loaded.",
      )
    : callout(
        "danger",
        `Chain check FAILED: ${o.verify.detail ?? "mismatch"}`,
        "An event is missing or was changed. Tell your operator.",
      )
}
<form class="filters" method="get" action="/ui/audit" role="search" aria-label="Filter events">
<div class="field grow"><label class="label" for="draft">Draft id</label><input class="input mono" id="draft" name="draft" type="text" value="${f.draft ?? ""}" spellcheck="false"></div>
<div class="field"><label class="label" for="event">Event</label><select class="select" id="event" name="event"><option value="">All events</option>${o.eventNames.map(
      (n) => html`<option value="${n}"${n === f.event ? html` selected` : null}>${n}</option>`,
    )}</select></div>
<div class="field"><label class="label" for="actor">Actor</label><input class="input" id="actor" name="actor" type="text" value="${f.actor ?? ""}" placeholder="Agent, approver or worker id" aria-describedby="actor-hint"><span class="sr-only" id="actor-hint">An agent, approver or worker id</span></div>
<div class="actions"><button class="btn">Apply</button>${filtered ? html`<a class="btn ghost" href="/ui/audit">Clear</a>` : null}</div></form>
${
  o.events.length === 0
    ? html`<div class="card">${emptyState(filtered ? "No events match these filters" : "No events yet", filtered ? "Try another draft, event or actor." : "Events appear as agents make calls.", null, "audit")}</div>`
    : html`<div class="card"><ol class="events" aria-label="Events, newest first">${o.events.map(
        (
          e,
        ) => html`<li><span class="seq">#${String(e.seq)}</span><div><p class="sentence">${eventSentence(e, o.chrome.approverId)}</p>
<p class="small muted"><code>${e.event}</code>${e.draftId ? html` · <a href="${draftLink(e.draftId)}" class="mono">${e.draftId}</a>` : null}</p>
<details class="disclosure"><summary>Payload</summary><pre class="payload">${JSON.stringify(e.payload, null, 2)}</pre></details></div>
<span class="meta">${time(e.at, o.now)}</span></li>`,
      )}</ol></div>
${pager({
  shown: `${o.events.length} event${o.events.length === 1 ? "" : "s"} on this page`,
  firstHref: o.paged ? href({ before: null }) : null,
  nextHref: o.nextBefore ? href({ before: String(o.nextBefore) }) : null,
})}`
}`,
  });
}

/** One draft in the reconcile queue. */
export interface ReconcileItem {
  readonly draft: DraftSummary;
  readonly attempts: number;
  readonly since: string | null;
  readonly lastProbe: { readonly outcome: string; readonly at: string } | null;
}

const PROBE: Readonly<Record<string, string>> = {
  found: "The check found it ran",
  not_found: "The check found it did not run",
  inconclusive: "The check could not tell",
};

/** The reconcile queue (M9b D9). */
export function reconcilePage(o: {
  readonly chrome: Chrome;
  readonly now: Date;
  readonly items: readonly ReconcileItem[];
}): Html {
  return layout({
    title: "Reconcile",
    chrome: o.chrome,
    section: "reconcile",
    body: html`${pageHead({ title: "Reconcile", sub: "Approved calls whose outcome is unknown: they may have run. The gate never sends one again without a check. Open each, check the tool, and record what happened." })}
${
  o.items.length === 0
    ? html`<div class="card">${emptyState("Nothing to reconcile", "Every approved call has a known outcome. If one becomes unknown, it appears here.", null, "check")}</div>`
    : html`<div class="card"><ul class="list" aria-label="Drafts to reconcile">${o.items.map((x) => {
        const t = toolLabel(x.draft.tool);
        return html`<li><a class="row" href="${draftLink(x.draft.draftId)}"><div><div class="row-title"><span class="tool">${t.display}</span>${t.upstream ? html`<span class="muted small">on ${t.upstream}</span>` : null}</div>
<div class="row-meta"><span>Agent ${x.draft.agentId}</span><span>${String(x.attempts)} attempt${x.attempts === 1 ? "" : "s"}</span><span class="mono">${x.draft.draftId}</span></div>
<p class="small">${x.lastProbe ? html`${PROBE[x.lastProbe.outcome] ?? x.lastProbe.outcome} · ${time(x.lastProbe.at, o.now)}` : html`<span class="muted">No automatic check has run yet. If the tool has one, it runs shortly after the outcome became unknown.</span>`}</p></div>
<div class="row-side">${statusChip(x.draft.status)}<span class="muted">Unknown since ${time(x.since, o.now)}</span></div></a></li>`;
      })}</ul></div>`
}`,
  });
}

/** An upstream that signs in with OAuth, as the Connections page shows it (M20). Never a token. */
export interface ConnectionItem {
  readonly upstreamId: string;
  readonly url: string;
  readonly status: "not_connected" | "connected" | "reconnect_required";
  readonly requested: readonly string[];
  readonly granted: readonly string[];
  readonly issuer: string | null;
  readonly connectedBy: string | null;
  readonly connectedAt: string | null;
}

const CONNECTION: Readonly<Record<ConnectionItem["status"], { label: string; tone: Tone; explain: string }>> = {
  connected: {
    label: "Connected",
    tone: "success",
    explain:
      "The gate is signed in and renews the sign-in by itself. If its tools are still refused, connect it again.",
  },
  not_connected: {
    label: "Not connected",
    tone: "warning",
    explain: "Its tools do not run until someone connects it.",
  },
  reconnect_required: {
    label: "Connect again",
    tone: "danger",
    explain: "The sign-in ended or was withdrawn, so its tools do not run. Connect it again.",
  },
};

const scopeList = (scopes: readonly string[]): Html | null =>
  scopes.length === 0 ? null : html`${scopes.map((s, i) => html`${i > 0 ? " " : null}<code>${s}</code>`)}`;

/** The Connections page (M20 D4): which servers the gate is signed in to, and by whom. */
export function connectionsPage(o: {
  readonly chrome: Chrome;
  readonly now: Date;
  readonly items: readonly ConnectionItem[];
  readonly message?: Message | undefined;
}): Html {
  const form = (x: ConnectionItem, action: string, button: Html, confirm?: string) =>
    html`<form method="post" action="/ui/connections/${x.upstreamId}/${action}"${confirm ? html` data-confirm="${confirm}"` : null}><input type="hidden" name="csrf" value="${o.chrome.csrf}">${button}</form>`;
  return layout({
    title: "Connections",
    chrome: o.chrome,
    section: "connections",
    body: html`${pageHead({ title: "Connections", sub: "Tool servers that need a sign-in. One sign-in is shared by every agent of this tenant. Agents never see it and cannot start one." })}
${flash(o.message)}
${
  o.items.length === 0
    ? html`<div class="card">${emptyState("No server needs a sign-in", "Servers set up with auth mode oauth appear here.", null, "link")}</div>`
    : html`<div class="stack">${o.items.map((x) => {
        const s = CONNECTION[x.status];
        const missing = x.status === "connected" ? x.requested.filter((r) => !x.granted.includes(r)) : [];
        return html`<section class="card connection" aria-labelledby="c-${x.upstreamId}"><div class="card-head"><h2 id="c-${x.upstreamId}">${x.upstreamId}</h2>${chip(s.label, s.tone)}</div><div class="card-body stack">
<p>${s.explain}</p>
${kv([
  ["Server", html`<span class="mono">${x.url}</span>`],
  ["Access asked for", scopeList(x.requested)],
  ...(x.status === "connected"
    ? ([
        ["Access given", scopeList(x.granted)],
        ["Signed in at", x.issuer],
        ["Connected by", html`${x.connectedBy} · ${time(x.connectedAt, o.now)}`],
      ] as const)
    : []),
])}
${missing.length > 0 ? callout("warning", "Some of the access was not given", html`Tools that need it will fail: ${scopeList(missing)}`) : null}
<div class="row-flex">${form(x, "connect", html`<button class="btn${x.status === "connected" ? "" : " primary"}">${x.status === "not_connected" ? "Connect" : "Connect again"}</button>`)}${
          x.status === "not_connected"
            ? null
            : form(
                x,
                "disconnect",
                html`<button class="btn">Disconnect</button>`,
                `Disconnect ${x.upstreamId}? Its tools stop working for every agent, and approvals that have not run are undone.`,
              )
        }</div>
${x.status === "connected" ? html`<p class="small muted">Connecting again or disconnecting undoes approvals for this server that have not run yet. Disconnecting deletes the gate's copy of the sign-in; to withdraw the access itself, use the account's own settings.</p>` : null}</div></section>`;
      })}</div>`
}`,
  });
}

/** The last step before leaving for the sign-in server: says where, so the approver can tell a wrong one (M20 D11). */
export function connectLeavePage(o: {
  readonly chrome: Chrome;
  readonly upstreamId: string;
  readonly host: string;
  readonly url: string;
  readonly scopes: readonly string[];
}): Html {
  return layout({
    title: `Connect ${o.upstreamId}`,
    chrome: o.chrome,
    section: "connections",
    body: html`${pageHead({
      title: `Connect ${o.upstreamId}`,
      crumbs: [
        ["Connections", "/ui/connections"],
        [o.upstreamId, null],
      ],
    })}
<div class="card"><div class="card-body stack"><p>You are about to sign in at</p><p class="signin-host"><strong>${o.host}</strong></p>
<p>Check that this is where you expect to sign in. The account you use there is the one that every approved call will run as.</p>
${kv([["Access asked for", scopeList(o.scopes)]])}
<div class="row-flex"><a class="btn primary" href="${o.url}" rel="noreferrer">Continue to ${o.host}</a><a class="btn" href="/ui/connections">Cancel</a></div></div></div>`,
  });
}

/** Shown when the browser comes back from another site without the session cookie; one more step sends it (D10). */
export function connectReturnPage(o: { readonly theme: Theme; readonly href: string }): Html {
  return layout({
    title: "Finishing the sign-in",
    chrome: null,
    theme: o.theme,
    body: html`<div class="card"><div class="empty">${icon("link")}<h1>Finishing the sign-in</h1><p>If nothing happens, continue below.</p><a class="btn primary" href="${o.href}">Continue</a></div></div>`,
  });
}

/** A tool held back because it changed, as the Changed tools page shows it. */
export interface ChangedTool {
  readonly upstreamId: string;
  readonly toolName: string;
  readonly gatedName: string;
  readonly fingerprint: string;
  readonly before: unknown;
  readonly now: unknown;
  readonly serverChanged: boolean;
}

const asRecord = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** What differs between two tool definitions, one entry per part a person can judge on its own. */
export function toolChanges(before: unknown, now: unknown): Array<{ part: string; before: string; now: string }> {
  const parts = (def: unknown): Map<string, unknown> => {
    const out = new Map<string, unknown>();
    for (const [k, v] of Object.entries(asRecord(def))) {
      if (k !== "inputSchema") {
        out.set(k === "description" ? "Description" : k, v);
        continue;
      }
      const { properties, ...rest } = asRecord(v);
      out.set("Input rules", rest);
      for (const [name, schema] of Object.entries(asRecord(properties))) out.set(`Input: ${name}`, schema);
    }
    return out;
  };
  const show = (v: unknown): string => (v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v, null, 2));
  const [a, b] = [parts(before), parts(now)];
  return [...new Set([...a.keys(), ...b.keys()])]
    .map((part) => ({ part, before: show(a.get(part)), now: show(b.get(part)) }))
    .filter((x) => x.before !== x.now);
}

/** The Changed tools page: what a tool server changed, and accepting it. */
export function changedToolsPage(o: {
  readonly chrome: Chrome;
  readonly items: readonly ChangedTool[];
  readonly message?: Message | undefined;
}): Html {
  const side = (label: string, value: string) =>
    html`<div><p class="small"><strong>${label}</strong></p>${value === "" ? html`<p class="muted">Not there</p>` : html`<pre class="payload" tabindex="0" aria-label="${label}">${value}</pre>`}</div>`;
  return layout({
    title: "Changed tools",
    chrome: o.chrome,
    section: "tools",
    body: html`${pageHead({ title: "Changed tools", sub: "A tool server changed these tools after they were accepted. Agents cannot use them until you accept the change. The text below comes from the tool server and is not verified." })}
${flash(o.message)}
${
  o.items.length === 0
    ? html`<div class="card">${emptyState("Nothing to review", "When a tool server changes a tool, it waits here.", null, "check")}</div>`
    : html`<div class="stack">${o.items.map((t, i) => {
        const changes = t.before === null ? [] : toolChanges(t.before, t.now);
        return html`<section class="card" aria-labelledby="t-${String(i)}"><div class="card-head"><h2 id="t-${String(i)}">${t.gatedName}</h2>${chip("Held back", "danger")}</div><div class="card-body stack">
${t.serverChanged ? callout("warning", "The server behind this tool changed", "Its address, its program or its trust setting is different in the configuration. Check that this was you.") : null}
${
  t.before === null
    ? html`<p>The earlier version is not on record. This is the tool now:</p>${side("Now", JSON.stringify(t.now, null, 2))}`
    : changes.length === 0
      ? html`<p>The tool itself is the same as when it was accepted.</p>`
      : changes.map(
          (x) => html`<h3>${x.part}</h3><div class="compare">${side("Before", x.before)}${side("Now", x.now)}</div>`,
        )
}
<form method="post" action="/ui/tools/accept"><input type="hidden" name="csrf" value="${o.chrome.csrf}"><input type="hidden" name="upstream" value="${t.upstreamId}"><input type="hidden" name="tool" value="${t.toolName}"><input type="hidden" name="fingerprint" value="${t.fingerprint}"><button class="btn primary">Accept ${t.gatedName}</button></form>
<p class="small muted">Your rules decide its calls again after that. If you do not trust the change, leave it here and it stays blocked.</p></div></section>`;
      })}</div>`
}`,
  });
}

/** An error or notice page (M9b D12); the text is fixed, never from the request. */
export function errorPage(o: {
  readonly chrome: Chrome | null;
  readonly theme?: Theme;
  readonly title: string;
  readonly text: string;
  readonly action?: { readonly href: string; readonly label: string };
}): Html {
  const action =
    o.action ?? (o.chrome ? { href: "/ui", label: "Go to the inbox" } : { href: "/ui/login", label: "Sign in" });
  const body = html`<div class="card"><div class="empty">${icon("alert")}<h1>${o.title}</h1><p>${o.text}</p><a class="btn primary" href="${action.href}">${action.label}</a></div></div>`;
  return layout({ title: o.title, chrome: o.chrome, ...(o.theme ? { theme: o.theme } : {}), body });
}

/** The old name for the error page (M9). */
export function messagePage(o: {
  readonly chrome: Chrome | null;
  readonly title: string;
  readonly text: string;
}): Html {
  return errorPage(o);
}
