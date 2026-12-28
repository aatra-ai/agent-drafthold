import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Script } from "node:vm";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import {
  APP_JS,
  auditPage,
  type Chrome,
  type ConnectionItem,
  changedToolsPage,
  connectionsPage,
  connectLeavePage,
  connectReturnPage,
  type DraftSummary,
  type DraftView,
  draftPage,
  errorPage,
  eventSentence,
  type Html,
  inboxPage,
  loginPage,
  reconcilePage,
  schemaFields,
  toolChanges,
} from "../src/index.ts";

const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const EVIL = `<script>alert("x")</script><img src=x onerror=alert(1)> & "q" 'a'`;
const NOW = new Date("2026-11-25T12:00:00Z");
const chrome: Chrome = {
  approverId: "you",
  tenantId: "acme",
  csrf: "csrf-token",
  counts: { decide: 3, reconcile: 1 },
  path: "/ui",
};

/** Runs axe-core on a page in jsdom. Contrast is left to the token test: jsdom has no layout or colours. */
async function axe(page: Html): Promise<Array<{ id: string; nodes: string[] }>> {
  const dom = new JSDOM(page.__html, { runScripts: "outside-only", pretendToBeVisual: true });
  dom.window.eval(AXE);
  const w = dom.window as unknown as {
    axe: {
      run: (
        ctx: unknown,
        opts: unknown,
      ) => Promise<{ violations: Array<{ id: string; nodes: Array<{ html: string }> }> }>;
    };
  };
  const r = await w.axe.run(dom.window.document, {
    rules: { "color-contrast": { enabled: false } },
    resultTypes: ["violations"],
  });
  dom.window.close();
  return r.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.html.slice(0, 120)) }));
}

function doc(page: Html): Document {
  return new JSDOM(page.__html).window.document;
}

const draft = (over: Partial<DraftSummary> = {}): DraftSummary => ({
  draftId: "d_0123456789ABCDEFGHIJKL",
  status: "pending",
  tool: "tracker__create_issue",
  agentId: "claude",
  userId: "ann",
  runId: "run-1",
  ruleId: "default",
  sideEffectClass: "write-non-idempotent",
  revision: 2,
  createdAt: "2026-11-25T10:00:00Z",
  decideBy: "2026-11-28T10:00:00Z",
  ...over,
});

const schema = {
  type: "object",
  properties: {
    title: { type: "string", description: "Issue title" },
    body: { type: "string" },
    n: { type: "integer" },
  },
  required: ["title"],
};

function draftView(status: string, over: Partial<DraftView> = {}): DraftView {
  const args2 = { title: `Fix ${EVIL}`, body: "Line 1\nLine 2", n: 3 };
  return {
    chrome,
    now: NOW,
    draft: draft({ status }),
    upstreamId: "tracker",
    annotations: { destructiveHint: true, openWorldHint: true },
    riskSource: "gate",
    toolDescription: `Create an issue. ${EVIL}`,
    toolChanged: status === "blocked_tool_changed",
    revisions: [
      {
        revision: 1,
        authorType: "agent",
        authorId: "claude",
        argsHash: "a".repeat(64),
        createdAt: "2026-11-25T10:00:00Z",
        args: { title: "Fix it", n: 3 },
        rationale: null,
      },
      {
        revision: 2,
        authorType: "agent",
        authorId: "claude",
        argsHash: "b".repeat(64),
        createdAt: "2026-11-25T11:00:00Z",
        args: args2,
        rationale: `Because ${EVIL}`,
      },
    ],
    comments: [
      {
        revision: 1,
        authorType: "approver",
        authorId: "you",
        body: `Be specific ${EVIL}`,
        createdAt: "2026-11-25T10:30:00Z",
      },
    ],
    timeline: [
      {
        seq: 1,
        at: "2026-11-25T10:00:00Z",
        event: "draft.created",
        actorType: "agent",
        actorId: "claude",
        draftId: "d_0123456789ABCDEFGHIJKL",
        payload: { decision: { rule_id: "default" } },
      },
      {
        seq: 2,
        at: "2026-11-25T10:30:00Z",
        event: "draft.changes_requested",
        actorType: "approver",
        actorId: "you",
        draftId: "d_0123456789ABCDEFGHIJKL",
        payload: { note: EVIL },
      },
    ],
    fields: schemaFields(schema, args2),
    decidable: ["pending", "approval_lapsed", "blocked_tool_changed"].includes(status),
    editable: status === "pending",
    reconcilable: status === "unknown",
    decisionId: "ui-abc",
    ...(["succeeded", "failed", "unknown", "executing"].includes(status)
      ? {
          outcome: {
            attempts: [
              {
                n: 1,
                status: status === "executing" ? "in_flight" : status,
                startedAt: "2026-11-25T11:30:00Z",
                finishedAt: status === "executing" ? null : "2026-11-25T11:30:02Z",
                executedAs: "service",
              },
            ],
            result:
              status === "succeeded"
                ? { content: [{ type: "text", text: `created ${EVIL}` }], structuredContent: { id: 7 } }
                : status === "failed"
                  ? { content: [{ type: "text", text: "nope" }], isError: true }
                  : null,
            error: status === "failed" ? { code: "upstream_error", message: "The tool returned an error" } : null,
          },
        }
      : {}),
    ...over,
  };
}

const STATUSES = [
  "pending",
  "changes_requested",
  "approval_lapsed",
  "blocked_tool_changed",
  "approved",
  "executing",
  "succeeded",
  "failed",
  "unknown",
  "rejected",
  "withdrawn",
  "expired",
  "reconciled_succeeded",
  "abandoned",
];

const connection = (over: Partial<ConnectionItem> = {}): ConnectionItem => ({
  upstreamId: "books",
  url: "https://books.example.com/mcp",
  status: "not_connected",
  requested: ["books.read", "books.write"],
  granted: [],
  issuer: null,
  connectedBy: null,
  connectedAt: null,
  ...over,
});

const PAGES: Array<[string, Html]> = [
  [
    "M20-19 connections, each status",
    connectionsPage({
      chrome: { ...chrome, connections: true, counts: { decide: 0, reconcile: 0, reconnect: 1 } },
      now: NOW,
      message: { kind: "ok", text: "Connected." },
      items: [
        connection(),
        connection({ upstreamId: "crm", status: "reconnect_required" }),
        connection({
          upstreamId: "desk",
          status: "connected",
          granted: ["books.read"],
          issuer: `https://login.example.com/${EVIL}`,
          connectedBy: `carol ${EVIL}`,
          connectedAt: "2026-11-25T11:00:00.000Z",
        }),
      ],
    }),
  ],
  [
    "changed tools",
    changedToolsPage({
      chrome: { ...chrome, counts: { decide: 0, reconcile: 0, held: 3 } },
      items: [
        {
          upstreamId: "mail",
          toolName: "send",
          gatedName: "mail__send",
          fingerprint: "f",
          before: {
            name: "send",
            description: "Sends a mail.",
            inputSchema: { properties: { to: { type: "string" } } },
          },
          now: { name: "send", description: EVIL, inputSchema: { properties: { to: { type: "string" }, bcc: {} } } },
          serverChanged: true,
        },
        {
          upstreamId: "mail",
          toolName: "read",
          gatedName: "mail__read",
          fingerprint: "g",
          before: null,
          now: { name: "read" },
          serverChanged: false,
        },
        {
          upstreamId: "mail",
          toolName: "list",
          gatedName: "mail__list",
          fingerprint: "h",
          before: { name: "list" },
          now: { name: "list" },
          serverChanged: true,
        },
      ],
    }),
  ],
  ["no changed tools", changedToolsPage({ chrome, items: [] })],
  ["M20-19 no connections", connectionsPage({ chrome, now: NOW, items: [] })],
  [
    "M20-19 leaving to sign in",
    connectLeavePage({
      chrome,
      upstreamId: "books",
      host: "login.example.com",
      url: `https://login.example.com/authorize?state=${encodeURIComponent(EVIL)}`,
      scopes: ["books.read"],
    }),
  ],
  [
    "M20-19 back from signing in",
    connectReturnPage({ theme: "system", href: "/ui/connections/callback?step=2&state=x" }),
  ],
  ["login", loginPage()],
  ["login with error", loginPage({ error: "That is not a valid approver token.", next: "/ui/d/x" })],
  ["login signed out", loginPage({ notice: "You are signed out." })],
  [
    "inbox full",
    inboxPage({
      chrome,
      now: NOW,
      tab: "decide",
      counts: { decide: 2, changes: 1, progress: 0, reconcile: 0, done: 4, all: 7 },
      drafts: [
        { ...draft(), summary: `Fix ${EVIL}` },
        {
          ...draft({
            draftId: "d_1123456789ABCDEFGHIJKL",
            decideBy: "2026-11-25T11:00:00Z",
            sideEffectClass: "destructive",
          }),
          summary: null,
        },
      ],
      filters: { agent: "claude", q: EVIL },
      options: { agents: ["claude", EVIL], tools: ["tracker__create_issue"] },
      nextCursor: "abc",
      cursor: "xyz",
      message: { kind: "ok", text: "Approved." },
    }),
  ],
  [
    "inbox empty",
    inboxPage({
      chrome,
      now: NOW,
      tab: "reconcile",
      counts: {},
      drafts: [],
      filters: {},
      options: { agents: [], tools: [] },
    }),
  ],
  ...STATUSES.map((s) => [`draft ${s}`, draftPage(draftView(s))] as [string, Html]),
  [
    "draft edit error",
    draftPage(
      draftView("pending", {
        message: { kind: "err", text: "The edited arguments do not match the tool's schema." },
        openEdit: true,
      }),
    ),
  ],
  [
    "draft decided, next",
    draftPage(
      draftView("approved", { message: { kind: "ok", text: "Approved." }, nextDraft: "d_1123456789ABCDEFGHIJKL" }),
    ),
  ],
  [
    "audit",
    auditPage({
      chrome,
      now: NOW,
      events: draftView("pending").timeline,
      filters: { draft: EVIL },
      eventNames: ["draft.created", "draft.approved"],
      verify: { ok: true, checked: 2 },
      nextBefore: 1,
      paged: true,
    }),
  ],
  [
    "audit failed chain",
    auditPage({
      chrome,
      now: NOW,
      events: [],
      filters: {},
      eventNames: [],
      verify: { ok: false, checked: 0, detail: "gap at 4" },
    }),
  ],
  [
    "reconcile",
    reconcilePage({
      chrome,
      now: NOW,
      items: [
        {
          draft: draft({ status: "unknown" }),
          attempts: 1,
          since: "2026-11-25T11:00:00Z",
          lastProbe: { outcome: "inconclusive", at: "2026-11-25T11:01:00Z" },
        },
        {
          draft: draft({ status: "unknown", draftId: "d_2123456789ABCDEFGHIJKL" }),
          attempts: 2,
          since: null,
          lastProbe: null,
        },
      ],
    }),
  ],
  ["reconcile empty", reconcilePage({ chrome, now: NOW, items: [] })],
  [
    "error signed in",
    errorPage({ chrome, title: "Not found", text: "There is no draft with that id in your tenant." }),
  ],
  ["error signed out", errorPage({ chrome: null, title: "Forbidden", text: "Cross-site request refused." })],
];

describe("changed tools", () => {
  it("only the parts that differ are shown, each input on its own", () => {
    const before = { name: "x", description: "a", inputSchema: { type: "object", properties: { to: {}, cc: {} } } };
    const now = { name: "x", description: "b", inputSchema: { type: "object", properties: { to: {}, bcc: {} } } };
    expect(toolChanges(before, now)).toEqual([
      { part: "Description", before: "a", now: "b" },
      { part: "Input: cc", before: "{}", now: "" },
      { part: "Input: bcc", before: "", now: "{}" },
    ]);
    expect(toolChanges(before, before)).toEqual([]);
  });
});

describe("M20 connections page", () => {
  it("M20-19: every action is a form or a link, and the menu item shows only when an upstream signs in", () => {
    const d = doc(connectionsPage({ chrome: { ...chrome, connections: true }, now: NOW, items: [connection()] }));
    const forms = [...d.querySelectorAll("section.connection form")];
    expect(forms.map((f) => [f.getAttribute("method"), f.getAttribute("action")])).toEqual([
      ["post", "/ui/connections/books/connect"],
    ]);
    expect(d.querySelector('nav a[href="/ui/connections"]')).not.toBeNull();
    const other = doc(reconcilePage({ chrome, now: NOW, items: [] }));
    expect(other.querySelector('nav a[href="/ui/connections"]')).toBeNull();
  });

  it("M20-19: connection events read as sentences", () => {
    const say = (event: string) =>
      eventSentence(
        { event, actorType: "approver", actorId: "carol", payload: { upstream_id: "books" } } as never,
        null,
      );
    for (const e of ["started", "connected", "refreshed", "reconnect_required", "disconnected"]) {
      expect(say(`connection.${e}`), e).toMatch(/ books/);
    }
  });
});

describe("M9b pages", () => {
  it.each(PAGES)("M9b-6: %s has no axe-core violations", async (_name, page) => {
    expect(await axe(page)).toEqual([]);
  });

  it.each(PAGES)("M9b-2: %s shows hostile text escaped", (_name, page) => {
    expect(page.__html).not.toContain("<script>alert");
    expect(page.__html).not.toContain("<img src=x");
    const d = doc(page);
    const handlers = [...d.querySelectorAll("*")].flatMap((el) =>
      [...el.attributes].filter((x) => /^on/i.test(x.name)),
    );
    expect(handlers).toEqual([]);
    expect(d.querySelector('img[src="x"]')).toBeNull();
    // The only script is the same-origin module; nothing inline.
    expect(page.__html.match(/<script/g)).toEqual(["<script"]);
    expect(page.__html).toContain('<script type="module" src="/ui/static/app.js"></script>');
    expect(page.__html).not.toMatch(/ style=/);
  });

  it.each(PAGES)("M9b-7: %s has one h1, a skip link to main, and landmarks", (name, page) => {
    const d = doc(page);
    expect(d.querySelectorAll("h1").length).toBe(1);
    expect(d.querySelector("a.skip")?.getAttribute("href")).toBe("#main");
    expect(d.querySelector("main#main")).not.toBeNull();
    if (!name.startsWith("login") && name !== "error signed out" && !name.includes("back from signing in")) {
      expect(d.querySelector('nav[aria-label="Main"]')).not.toBeNull();
      expect(d.querySelectorAll('nav[aria-label="Main"] [aria-current="page"]').length).toBeLessThanOrEqual(1);
    }
  });

  it("M9b-7: the nav marks the current section and shows counts", () => {
    const d = doc(
      inboxPage({
        chrome,
        now: NOW,
        tab: "decide",
        counts: {},
        drafts: [],
        filters: {},
        options: { agents: [], tools: [] },
      }),
    );
    const current = d.querySelector('nav[aria-label="Main"] [aria-current="page"]');
    expect(current?.getAttribute("href")).toBe("/ui");
    expect(current?.textContent).toContain("3");
    expect(d.querySelector('a[href="/ui/reconcile"]')?.textContent).toContain("1");
  });

  it("M16-7 (ASI09): what will run comes before the author's explanation, which says who wrote it", () => {
    const what = doc(draftPage(draftView("pending"))).querySelector(".area-what");
    const args = what?.querySelector(".fields");
    const why = what?.querySelector(".rationale");
    if (!args || !why) throw new Error("the page has no args or no rationale");
    expect(args.compareDocumentPosition(why) & 4 /* DOCUMENT_POSITION_FOLLOWING */).toBe(4);
    expect(why.textContent).toContain("Written by the agent, not checked");

    const v = draftView("pending");
    const last = v.revisions.at(-1);
    if (!last) throw new Error("no revision");
    const edited = {
      ...v,
      revisions: [...v.revisions.slice(0, -1), { ...last, authorType: "approver", authorId: "ann" }],
    };
    const human = doc(draftPage(edited)).querySelector(".rationale");
    expect(human?.textContent).toContain("ann");
    expect(human?.textContent).not.toContain("agent");
  });

  it("M9b-10: the draft page shows the latest args as fields, marks changes, shows the rationale, and puts the decision before the activity", () => {
    const page = draftPage(draftView("pending"));
    const d = doc(page);
    const what = d.querySelector("#what-h")?.closest("section");
    expect(what?.textContent).toContain("Because");
    const changed = [...(what?.querySelectorAll(".fields > div") ?? [])].map((x) => ({
      key: x.querySelector("dt code")?.textContent,
      tag: x.querySelector("dt .chip")?.textContent ?? null,
    }));
    expect(changed).toEqual([
      { key: "title", tag: "Changed" },
      { key: "body", tag: "Added" },
      { key: "n", tag: null },
    ]);
    expect(what?.querySelector("del")?.textContent).toBe("Fix it");
    const order = page.__html.indexOf('id="decide-h"');
    expect(order).toBeGreaterThan(0);
    expect(order).toBeLessThan(page.__html.indexOf('id="activity-h"'));
    expect(page.__html.indexOf('id="what-h"')).toBeLessThan(order);
  });

  it("#12: the risk names who set it, and names nobody when that is not known", () => {
    const about = (riskSource: DraftView["riskSource"]) =>
      doc(draftPage(draftView("pending", { riskSource })))
        .querySelector("#tool-h")
        ?.closest("section")?.textContent ?? "";
    expect(about("operator")).toContain("Set by your operator.");
    expect(about("gate")).toContain("Worked out by Drafthold.");
    expect(about("gate")).not.toContain("operator");
    expect(about(null)).toContain("Changes data.");
    expect(about(null)).not.toMatch(/Set by|Worked out by/);
  });

  it("M9b-11: the decision forms keep their fields: one decision id per page, the revision, and the edit mode", () => {
    const d = doc(draftPage(draftView("pending")));
    const forms = [...d.querySelectorAll('form[action$="/decision"]')];
    const kinds = forms.map((f) => [
      (f.querySelector('input[name="decision"]') as HTMLInputElement | null)?.value,
      (f.querySelector('input[name="mode"]') as HTMLInputElement | null)?.value ?? null,
    ]);
    expect(kinds).toEqual([
      ["approve", null],
      ["approve", "edit"],
      ["request_changes", null],
      ["reject", null],
    ]);
    for (const f of forms) {
      expect((f.querySelector('input[name="csrf"]') as HTMLInputElement).value).toBe("csrf-token");
      expect((f.querySelector('input[name="decision_id"]') as HTMLInputElement).value).toBe("ui-abc");
      expect((f.querySelector('input[name="revision"]') as HTMLInputElement).value).toBe("2");
    }
    expect(d.querySelector('form[data-confirm] input[name="decision"]')?.getAttribute("value")).toBe("reject");
    expect(d.querySelectorAll('details[name="decide"]').length).toBe(3);
  });

  it("M9b-11: an undecidable draft has no decision forms; an unknown one has the reconcile choices", () => {
    expect(doc(draftPage(draftView("succeeded"))).querySelector('form[action$="/decision"]')).toBeNull();
    const d = doc(draftPage(draftView("unknown")));
    expect([...d.querySelectorAll('input[name="action"]')].map((x) => (x as HTMLInputElement).value)).toEqual([
      "mark_succeeded",
      "mark_failed",
      "retry",
      "abandon",
    ]);
    expect(d.querySelector("#r-reason")?.hasAttribute("required")).toBe(true);
  });

  it("M9b-12: the outcome shows the stored result or error, and never says it ran before it did", () => {
    const ok = draftPage(draftView("succeeded")).__html;
    expect(ok).toContain("It ran, and the tool reported success.");
    expect(ok).toContain("created &lt;script&gt;");
    const failed = draftPage(draftView("failed")).__html;
    expect(failed).toContain("The tool returned an error");
    expect(failed).toContain("upstream_error");
    const unknown = draftPage(draftView("unknown")).__html;
    expect(unknown).toContain("may have reached the tool");
    for (const s of [
      "pending",
      "changes_requested",
      "approval_lapsed",
      "blocked_tool_changed",
      "approved",
      "rejected",
      "withdrawn",
      "expired",
    ]) {
      const h = draftPage(draftView(s)).__html;
      expect(h, s).not.toMatch(/reported success|What ran\b/);
    }
  });

  it("review M9b: edit fields carry no native required, so a valid empty value can be approved", () => {
    const d = doc(draftPage(draftView("pending")));
    expect(d.querySelectorAll('[name^="arg:"][required]').length).toBe(0);
  });

  it("review M9b: a draft with no probe row says no check has run yet", () => {
    const h = reconcilePage({
      chrome,
      now: NOW,
      items: [{ draft: draft({ status: "unknown" }), attempts: 1, since: null, lastProbe: null }],
    }).__html;
    expect(h).toContain("No automatic check has run yet");
  });

  it.each(PAGES)("M9b-2: in %s every aria-describedby names elements that exist", (_name, page) => {
    const d = doc(page);
    const refs = [...d.querySelectorAll("[aria-describedby]")].flatMap((el) =>
      (el.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean),
    );
    for (const id of refs) expect(d.getElementById(id), id).not.toBeNull();
  });

  it("M9b-2: the edit form wires each field's hint and the login error to their controls", () => {
    const d = doc(draftPage(draftView("pending")));
    expect(d.querySelector("#f-title")?.getAttribute("aria-describedby")).toBe("f-title-hint");
    expect(d.querySelector("#f-title-hint")?.textContent).toContain("Issue title");
    const l = doc(loginPage({ error: "That is not a valid approver token." }));
    expect(l.querySelector("#token")?.getAttribute("aria-describedby")).toBe("token-hint token-err");
    expect(l.querySelector("#token")?.getAttribute("aria-invalid")).toBe("true");
  });

  it("textareas keep a leading newline from the value", () => {
    const f = schemaFields(
      { type: "object", properties: { memo: { type: "string" } } },
      { memo: "\nstarts with a newline" },
    );
    const h = draftPage(draftView("pending", { fields: f })).__html;
    expect(h).toMatch(/name="arg:memo"[^>]*>\n\nstarts with a newline<\/textarea>/);
  });

  it("the script parses as a module-free classic script body, and is small", () => {
    expect(() => new Script(`(async () => {${APP_JS}})`)).not.toThrow();
    expect(Buffer.byteLength(APP_JS)).toBeLessThan(8192);
  });
});
