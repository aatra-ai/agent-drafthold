import { createHash } from "node:crypto";
import { type DraftId, parseConfig } from "@drafthold/core";
import type { Client } from "@modelcontextprotocol/client";
import { JSDOM } from "jsdom";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DraftStatus, transitionDraft, withTenantTx } from "../../src/index.ts";
import { safeNext } from "../../src/ui/index.ts";
import { TOKEN_BOT, TOKEN_OPS } from "../auth/helpers.ts";
import { seedBareTenant } from "../catalog/helpers.ts";
import { type FakeUpstream, fakeTool, startFakeUpstream } from "../fakes/upstream.ts";
import { startTestGate, type TestGate } from "../server/harness.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const ANN = ["dha", "annRebuildApproverToken0123456789abcdefgh"].join("_");
const GUS = ["dha", "gusRebuildApproverToken0123456789abcdefgh"].join("_");

let db: TestDb;
let acme: FakeUpstream;
let globex: FakeUpstream;
let gate: TestGate;
let base: string;
let bot: Client;
let gbot: Client;

class Browser {
  cookies = new Map<string, string>();
  async req(method: string, path: string, form?: Record<string, string>, headers: Record<string, string> = {}) {
    const res = await fetch(`${base}${path}`, {
      method,
      redirect: "manual",
      headers: {
        ...(this.cookies.size ? { cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
        ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
        ...headers,
      },
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
    });
    for (const set of res.headers.getSetCookie()) {
      const [kv] = set.split(";");
      const [k, ...v] = (kv ?? "").split("=");
      if (k) {
        if (/Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(set)) this.cookies.delete(k);
        else this.cookies.set(k, v.join("="));
      }
    }
    return { status: res.status, location: res.headers.get("location"), headers: res.headers, text: await res.text() };
  }
  login(token: string, next?: string) {
    return this.req("POST", "/ui/login", { token, ...(next ? { next } : {}) });
  }
  async page(path: string) {
    const r = await this.req("GET", path);
    return { ...r, doc: new JSDOM(r.text).window.document };
  }
}

async function draft(c: Client, name: string, args: Record<string, unknown>): Promise<DraftId> {
  const r = await c.callTool({ name, arguments: args });
  const id = (r.structuredContent as { draft_id?: string } | undefined)?.draft_id;
  if (!id) throw new Error(JSON.stringify(r));
  return id as DraftId;
}

const PATHS: Record<string, DraftStatus[]> = {
  changes_requested: ["changes_requested"],
  rejected: ["rejected"],
  approved: ["approved"],
  executing: ["approved", "executing"],
  succeeded: ["approved", "executing", "succeeded"],
  failed: ["approved", "executing", "failed"],
  unknown: ["approved", "executing", "unknown"],
};

/** Moves a pending draft to a status along legal transitions (the database enforces them). */
async function setStatus(id: DraftId, status: string) {
  let from: DraftStatus = "pending";
  for (const to of PATHS[status] ?? []) {
    await withTenantTx(db.app, "acme", (c) =>
      transitionDraft(c, {
        tenantId: "acme",
        draftId: id,
        from,
        to,
        ...(to === "approved"
          ? { set: { decidedBy: "ann", policyVersion: "pv_test", approvedRevision: 1 } }
          : to === "changes_requested" || to === "rejected"
            ? { set: { decidedBy: "ann" } }
            : {}),
      }),
    );
    from = to;
  }
}
const csrfOf = (doc: Document) => (doc.querySelector('input[name="csrf"]') as HTMLInputElement | null)?.value ?? "";

beforeAll(async () => {
  db = await createTestDb();
  acme = await startFakeUpstream([
    fakeTool("create_issue", {
      description: "Create an issue.",
      inputSchema: {
        type: "object",
        properties: { title: { type: "string", description: "Short title" }, body: { type: "string" } },
        required: ["title"],
      },
    }),
    fakeTool("send_email", {
      inputSchema: { type: "object", properties: { to: { type: "string" }, subject: { type: "string" } } },
    }),
  ]);
  globex = await startFakeUpstream([fakeTool("create_issue")]);
  await seedBareTenant(db.app, "acme");
  await seedBareTenant(db.app, "globex");
  gate = await startTestGate(
    db.app,
    parseConfig(
      `server:
  public_url: https://gate.example.com
database_url: postgres://h/db
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${sha(TOKEN_BOT)}" } }
  - { id: gbot, tenant: globex, auth: { kind: bearer, token_hash: "${sha(TOKEN_OPS)}" } }
approvers:
  - { id: ann, tenant: acme, user_id: ann, auth: { kind: bearer, token_hash: "${sha(ANN)}" } }
  - { id: gus, tenant: globex, user_id: gus, auth: { kind: bearer, token_hash: "${sha(GUS)}" } }
upstreams:
  - { id: gh, tenant: acme, transport: http, url: "${acme.url}", auth: { mode: none }, trust: trusted, tools: { send_email: { side_effect_class: external-communication } } }
  - { id: gx, tenant: globex, transport: http, url: "${globex.url}", auth: { mode: none }, trust: trusted }
`,
      {},
    ),
  );
  base = gate.url.replace(/\/mcp$/, "");
  bot = await gate.connect({ authorization: `Bearer ${TOKEN_BOT}` });
  gbot = await gate.connect({ authorization: `Bearer ${TOKEN_OPS}` });
});

afterAll(async () => {
  await gate?.close();
  await acme?.close();
  await globex?.close();
  await db?.drop();
});

describe("M9b approval UI rebuild", () => {
  it("M9b-8: tabs hold the right statuses, with tenant-only counts", async () => {
    const ids = {
      pending: await draft(bot, "gh__create_issue", { title: "tab pending" }),
      changes: await draft(bot, "gh__create_issue", { title: "tab changes" }),
      progress: await draft(bot, "gh__create_issue", { title: "tab progress" }),
      reconcile: await draft(bot, "gh__create_issue", { title: "tab reconcile" }),
      done: await draft(bot, "gh__create_issue", { title: "tab done" }),
    };
    await setStatus(ids.changes, "changes_requested");
    await setStatus(ids.progress, "executing");
    await setStatus(ids.reconcile, "unknown");
    await setStatus(ids.done, "rejected");
    await draft(gbot, "gx__create_issue", { title: "other tenant" });
    const b = new Browser();
    await b.login(ANN);
    const tabs: Record<string, string> = {
      decide: ids.pending,
      changes: ids.changes,
      progress: ids.progress,
      reconcile: ids.reconcile,
      done: ids.done,
    };
    for (const [tab, mine] of Object.entries(tabs)) {
      const p = await b.page(tab === "decide" ? "/ui" : `/ui?status=${tab}`);
      expect(p.status, tab).toBe(200);
      const listed = [...p.doc.querySelectorAll("a.row")].map((a) => a.getAttribute("href"));
      expect(listed, tab).toContain(`/ui/d/${mine}`);
      for (const other of Object.values(tabs).filter((x) => x !== mine))
        expect(listed, tab).not.toContain(`/ui/d/${other}`);
    }
    const all = await b.page("/ui?status=all");
    const counts = Object.fromEntries(
      [...all.doc.querySelectorAll('nav[aria-label="Draft states"] a')].map((a) => [
        a.firstChild?.textContent?.trim(),
        Number(a.querySelector(".count")?.textContent),
      ]),
    );
    const total = Number(
      (await db.owner.query("SELECT count(*) AS n FROM drafts WHERE tenant_id = 'acme'")).rows[0]?.n,
    );
    expect(counts.All).toBe(total);
    expect(counts["Needs reconcile"]).toBe(1);
    expect(all.text).not.toContain("other tenant");
    // The nav counts come from this tenant only, too.
    expect(all.doc.querySelector('a[href="/ui/reconcile"] .count')?.textContent).toBe("1");
  });

  it("M9b-9: 50 per page, the pager reaches every draft, and filters combine", async () => {
    const made: string[] = [];
    for (let i = 0; i < 61; i++)
      made.push(await draft(bot, "gh__send_email", { to: `p${i}@x.test`, subject: `page ${i}` }));
    const b = new Browser();
    await b.login(ANN);
    const seen = new Set<string>();
    let path: string | null = "/ui?tool=gh__send_email";
    let pages = 0;
    while (path) {
      const p = await b.page(path);
      const rows = [...p.doc.querySelectorAll("a.row")].map((a) => a.getAttribute("href")?.slice(6) ?? "");
      expect(rows.length).toBeLessThanOrEqual(50);
      for (const r of rows) {
        expect(seen.has(r), "no repeats across pages").toBe(false);
        seen.add(r);
      }
      path = p.doc.querySelector('a[rel="next"]')?.getAttribute("href") ?? null;
      pages++;
    }
    expect(pages).toBe(2);
    for (const id of made) expect(seen.has(id)).toBe(true);
    const one = await b.page(`/ui?tool=gh__send_email&agent=bot&q=${made[7]}`);
    expect([...one.doc.querySelectorAll("a.row")].map((a) => a.getAttribute("href"))).toEqual([`/ui/d/${made[7]}`]);
    // The text search also matches the agent and the tool, not only ids.
    const byAgentText = await b.page("/ui?q=bot&tool=gh__send_email");
    expect(byAgentText.doc.querySelectorAll("a.row").length).toBe(50);
    const byToolText = await b.page("/ui?q=send_email");
    expect(byToolText.doc.querySelectorAll("a.row").length).toBe(50);
    const none = await b.page("/ui?agent=nobody");
    expect(none.doc.querySelector("a.row")).toBeNull();
    expect(none.text).toContain("No drafts match these filters");
    // A forged cursor is ignored (first page), never an error.
    expect((await b.req("GET", "/ui?after=not-a-cursor")).status).toBe(200);
    // The summary shows the subject, not just the tool.
    expect((await b.page("/ui?tool=gh__send_email")).text).toContain("page 0");
  });

  it("M9b-10: the page shows the latest args as fields with changes marked and the rationale; decision before activity", async () => {
    const id = await draft(bot, "gh__create_issue", { title: "first" });
    await setStatus(id, "changes_requested");
    const rev = await bot.callTool({
      name: "gate_revise_draft",
      arguments: { draft_id: id, args: { title: "second", body: "steps" }, reply: "more detail" },
    });
    expect(rev.isError).not.toBe(true);
    await db.owner.query("UPDATE draft_revisions SET rationale = $2 WHERE draft_id = $1 AND revision_no = 2", [
      id,
      "<b>Because</b> the user asked",
    ]);
    const b = new Browser();
    await b.login(ANN);
    const p = await b.page(`/ui/d/${id}`);
    const what = p.doc.querySelector("#what-h")?.closest("section");
    const fields = [...(what?.querySelectorAll(".fields > div") ?? [])].map((x) => [
      x.querySelector("dt code")?.textContent,
      x.querySelector("dt .chip")?.textContent ?? null,
    ]);
    expect(fields).toEqual([
      ["title", "Changed"],
      ["body", "Added"],
    ]);
    expect(what?.querySelector(".rationale")?.textContent).toContain("<b>Because</b> the user asked");
    expect(p.text.indexOf('id="decide-h"')).toBeLessThan(p.text.indexOf('id="activity-h"'));
    expect(p.doc.querySelector("h1")?.textContent).toBe("Create issue");
  });

  it("M9b-11: the new forms make the same M8 decisions", async () => {
    const b = new Browser();
    await b.login(ANN);
    const decideWith = async (id: string, decision: string, extra: Record<string, string> = {}, edit = false) => {
      const p = await b.page(`/ui/d/${id}`);
      const form = [...p.doc.querySelectorAll('form[action$="/decision"]')].find(
        (f) =>
          (f.querySelector('input[name="decision"]') as HTMLInputElement).value === decision &&
          Boolean(f.querySelector('input[name="mode"]')) === edit,
      ) as HTMLFormElement;
      const data: Record<string, string> = {};
      for (const el of [...form.querySelectorAll("input, textarea, select")] as HTMLInputElement[])
        if (el.name) data[el.name] = el.value.replace(/^\n/, "");
      return b.req("POST", `/ui/d/${id}/decision`, { ...data, ...extra });
    };
    const a = await draft(bot, "gh__create_issue", { title: "approve me" });
    expect((await decideWith(a, "approve")).location).toBe(`/ui/d/${a}?m=approve`);
    const e = await draft(bot, "gh__create_issue", { title: "edit me" });
    expect((await decideWith(e, "approve", { "arg:title": "edited" }, true)).location).toBe(`/ui/d/${e}?m=approve`);
    const c = await draft(bot, "gh__create_issue", { title: "change me" });
    expect((await decideWith(c, "request_changes", { comment: "why?" })).location).toBe(`/ui/d/${c}?m=request_changes`);
    const r = await draft(bot, "gh__create_issue", { title: "reject me" });
    expect((await decideWith(r, "reject")).location).toBe(`/ui/d/${r}?m=reject`);
    const st = await db.owner.query<{ id: string; status: string; current_revision: number }>(
      "SELECT id, status, current_revision FROM drafts WHERE id = ANY($1)",
      [[a, e, c, r]],
    );
    const by = Object.fromEntries(st.rows.map((x) => [x.id, x]));
    expect(by[a]?.status).toBe("approved");
    expect(by[e]).toMatchObject({ status: "approved", current_revision: 2 });
    expect(by[c]?.status).toBe("changes_requested");
    expect(by[r]?.status).toBe("rejected");
    // After a decision the page offers the next draft that needs one.
    const after = await b.page(`/ui/d/${r}?m=reject`);
    expect(after.text).toContain("Next draft needing a decision");
  });

  it("M9b-12: succeeded, failed and unknown drafts show the stored outcome; nothing says it ran before it did", async () => {
    const ok = await draft(bot, "gh__create_issue", { title: "outcome ok" });
    const bad = await draft(bot, "gh__create_issue", { title: "outcome bad" });
    const unk = await draft(bot, "gh__create_issue", { title: "outcome unknown" });
    for (const [id, st] of [
      [ok, "succeeded"],
      [bad, "failed"],
      [unk, "unknown"],
    ] as const) {
      await db.owner.query(
        `INSERT INTO attempts (tenant_id, draft_id, n, revision_no, idempotency_key, origin, status, finished_at, error)
         VALUES ('acme', $1, 1, 1, $2, 'human_approved', $3, CASE WHEN $3 = 'unknown' THEN NULL ELSE now() END, $4)`,
        [
          id,
          sha(id),
          st,
          st === "failed" ? JSON.stringify({ code: "upstream_error", message: "Refused by the tool" }) : null,
        ],
      );
      await setStatus(id, st);
    }
    const b = new Browser();
    await b.login(ANN);
    const okPage = await b.page(`/ui/d/${ok}`);
    expect(okPage.text).toContain("It ran, and the tool reported success.");
    expect(okPage.doc.querySelector('form[action$="/decision"]')).toBeNull();
    const badPage = await b.page(`/ui/d/${bad}`);
    expect(badPage.text).toContain("Refused by the tool");
    expect(badPage.text).toContain("upstream_error");
    const unkPage = await b.page(`/ui/d/${unk}`);
    expect(unkPage.text).toContain("may have reached the tool");
    expect(unkPage.doc.querySelectorAll('input[name="action"]').length).toBe(4);
    const pending = await b.page(`/ui/d/${await draft(bot, "gh__create_issue", { title: "outcome none" })}`);
    expect(pending.doc.querySelector("#outcome-h")).toBeNull();
    expect(pending.text).toContain("Nothing has run");
  });

  it("M9b-13: the state endpoint gives status and revision with a session only, tenant-scoped", async () => {
    const id = await draft(bot, "gh__create_issue", { title: "state" });
    const theirs = await draft(gbot, "gx__create_issue", { title: "state theirs" });
    const b = new Browser();
    await b.login(ANN);
    const r = await b.req("GET", `/ui/d/${id}/state`);
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toEqual({ status: "pending", revision: 1 });
    expect((await b.req("GET", `/ui/d/${theirs}/state`)).status).toBe(404);
    // Review M9b: an expired session gets a 401 the script can act on, not a redirect to HTML.
    const anon = await new Browser().req("GET", `/ui/d/${id}/state`);
    expect(anon.status).toBe(401);
    expect(JSON.parse(anon.text)).toEqual({ error: "unauthenticated" });
  });

  it("M9b-14: sign-in returns to the page you asked for, and only within /ui", async () => {
    const id = await draft(bot, "gh__create_issue", { title: "next" });
    const anon = new Browser();
    const first = await anon.req("GET", `/ui/d/${id}`);
    expect(first.location).toBe(`/ui/login?next=${encodeURIComponent(`/ui/d/${id}`)}`);
    const form = await anon.page(first.location as string);
    expect((form.doc.querySelector('input[name="next"]') as HTMLInputElement).value).toBe(`/ui/d/${id}`);
    expect((await new Browser().login(ANN, `/ui/d/${id}`)).location).toBe(`/ui/d/${id}`);
    for (const bad of [
      "https://evil.example/ui",
      "//evil.example/ui",
      "/ui\\@evil",
      "/uix",
      "javascript:alert(1)",
      "/ui/../admin",
    ]) {
      expect((await new Browser().login(ANN, bad)).location, bad).toBe(bad === "/ui/../admin" ? "/ui" : "/ui");
    }
    expect(safeNext("/ui/audit?draft=x")).toBe("/ui/audit?draft=x");
    expect(safeNext("/ui/%2F%2Fevil")).toBe("/ui/%2F%2Fevil");
    // A failed sign-in keeps where you were going.
    const failed = await new Browser().login("dha_wrong", `/ui/d/${id}`);
    expect(failed.status).toBe(401);
    expect(failed.text).toContain(`value="/ui/d/${id}"`);
  });

  it("M9b-15: the theme switch sets a cookie behind CSRF; pages render the theme; System clears it", async () => {
    const b = new Browser();
    await b.login(ANN);
    const p = await b.page("/ui/audit");
    const csrf = csrfOf(p.doc);
    expect((await b.req("POST", "/ui/theme", { theme: "dark", back: "/ui/audit" })).status).toBe(403);
    const set = await b.req("POST", "/ui/theme", { csrf, theme: "dark", back: "/ui/audit" });
    expect(set.location).toBe("/ui/audit");
    expect((await b.page("/ui")).doc.documentElement.getAttribute("data-theme")).toBe("dark");
    expect((await b.page("/ui")).doc.querySelector('button[value="dark"]')?.getAttribute("aria-pressed")).toBe("true");
    expect((await b.req("POST", "/ui/theme", { csrf, theme: "system", back: "https://evil.example" })).location).toBe(
      "/ui",
    );
    expect((await b.page("/ui")).doc.documentElement.hasAttribute("data-theme")).toBe(false);
  });

  it("M9b-16: CSP allows only same-origin script, never inline; the static files are served", async () => {
    const b = new Browser();
    await b.login(ANN);
    const r = await b.req("GET", "/ui");
    const csp = r.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
    expect(r.headers.get("referrer-policy")).toBe("same-origin");
    expect(r.headers.get("x-frame-options")).toBe("DENY");
    const js = await b.req("GET", "/ui/static/app.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toMatch(/text\/javascript/);
    const icon = await b.req("GET", "/ui/static/favicon.svg");
    expect(icon.headers.get("content-type")).toMatch(/image\/svg\+xml/);
    expect(r.text).not.toMatch(/<script(?![^>]*src="\/ui\/static\/app\.js")/);
  });

  it("M9b-17: the reconcile queue shows attempts and the last probe outcome", async () => {
    const id = await draft(bot, "gh__create_issue", { title: "probe me" });
    await db.owner.query(
      `INSERT INTO attempts (tenant_id, draft_id, n, revision_no, idempotency_key, origin, status, finished_at)
       VALUES ('acme', $1, 1, 1, $2, 'human_approved', 'unknown', now())`,
      [id, sha(`p${id}`)],
    );
    await db.owner.query(
      `INSERT INTO reconciliations (tenant_id, draft_id, attempt_n, method, outcome, at) VALUES
       ('acme', $1, 1, 'probe', 'not_found', now() - interval '5 minutes'),
       ('acme', $1, 1, 'probe', 'inconclusive', now())`,
      [id],
    );
    await setStatus(id, "unknown");
    const b = new Browser();
    await b.login(ANN);
    const p = await b.page("/ui/reconcile");
    const row = [...p.doc.querySelectorAll("a.row")].find((a) => a.getAttribute("href") === `/ui/d/${id}`);
    expect(row?.textContent).toContain("1 attempt");
    expect(row?.textContent).toContain("The check could not tell");
    expect(row?.querySelectorAll("time[datetime]").length).toBe(2);
  });

  it("M9b-18: the audit log filters by event and actor, and pages", async () => {
    const b = new Browser();
    await b.login(ANN);
    const byEvent = await b.page("/ui/audit?event=draft.created");
    const codes = [...byEvent.doc.querySelectorAll(".events code")].map((c) => c.textContent);
    expect(codes.length).toBeGreaterThan(0);
    expect(new Set(codes)).toEqual(new Set(["draft.created"]));
    expect(byEvent.text).toContain("Chain verified");
    const byActor = await b.page("/ui/audit?actor=ann");
    const sentences = [...byActor.doc.querySelectorAll(".events .sentence")].map((x) => x.textContent ?? "");
    expect(sentences.length).toBeGreaterThan(0);
    for (const x of sentences) expect(x).toMatch(/^You /);
    const unknownEvent = await b.page("/ui/audit?event=not.an.event");
    expect(unknownEvent.doc.querySelector(".events")).toBeNull();
    const first = await b.page("/ui/audit");
    const next = first.doc.querySelector('a[rel="next"]')?.getAttribute("href");
    expect(next).toMatch(/before=\d+/);
    const second = await b.page(next as string);
    const firstSeqs = [...first.doc.querySelectorAll(".events .seq")].map((s) => s.textContent);
    const secondSeqs = [...second.doc.querySelectorAll(".events .seq")].map((s) => s.textContent);
    expect(secondSeqs.length).toBeGreaterThan(0);
    for (const s of secondSeqs) expect(firstSeqs).not.toContain(s);
  });

  it("M9b-19: error pages have the shell, a next step, and never echo the request", async () => {
    const b = new Browser();
    await b.login(ANN);
    const missing = await b.page("/ui/d/d_0123456789ABCDEFGHIJKL");
    expect(missing.status).toBe(404);
    expect(missing.doc.querySelector('nav[aria-label="Main"]')).not.toBeNull();
    expect(missing.doc.querySelector("main a.btn")?.getAttribute("href")).toBe("/ui");
    const bad = await b.page("/ui/d/%3Cscript%3E");
    expect(bad.status).toBe(404);
    expect(bad.text).not.toContain("<script>");
    const forged = await b.req("POST", "/ui/logout", { csrf: "x" });
    expect(forged.status).toBe(403);
    expect(forged.text).toContain("Reload the page");
    const cross = await new Browser().req("POST", "/ui/login", { token: ANN }, { origin: "https://evil.example" });
    expect(cross.status).toBe(403);
    expect(cross.text).toContain("Sign in");
  });

  it("M9b-20 (review): paging never skips drafts that share a microsecond timestamp", async () => {
    const made: string[] = [];
    for (let i = 0; i < 55; i++)
      made.push(await draft(bot, "gh__send_email", { to: `t${i}@x.test`, subject: `tie ${i}` }));
    // Drafts made in one transaction share now() to the microsecond; created_at is immutable, so the guard is
    // switched off for this setup only.
    await db.owner.query("ALTER TABLE drafts DISABLE TRIGGER drafts_guard");
    try {
      await db.owner.query("UPDATE drafts SET created_at = '2026-11-20 12:00:00.123456+00' WHERE id = ANY($1)", [made]);
    } finally {
      await db.owner.query("ALTER TABLE drafts ENABLE TRIGGER drafts_guard");
    }
    const b = new Browser();
    await b.login(ANN);
    const seen = new Set<string>();
    let path: string | null = "/ui?status=all&tool=gh__send_email";
    let guard = 0;
    while (path && guard++ < 10) {
      const p = await b.page(path);
      for (const a of p.doc.querySelectorAll("a.row")) seen.add(a.getAttribute("href")?.slice(6) ?? "");
      path = p.doc.querySelector('a[rel="next"]')?.getAttribute("href") ?? null;
    }
    for (const id of made) expect(seen.has(id), id).toBe(true);
  });

  it("M9b-21 (review): a draft whose args cannot be decrypted does not break the inbox", async () => {
    const id = await draft(bot, "gh__create_issue", { title: "undecryptable" });
    await db.owner.query(
      `UPDATE draft_revisions SET args_enc = jsonb_set(args_enc, '{tag}', '"AAAAAAAAAAAAAAAAAAAAAA"') WHERE draft_id = $1`,
      [id],
    );
    const b = new Browser();
    await b.login(ANN);
    const p = await b.page(`/ui?q=${id}`);
    expect(p.status).toBe(200);
    const row = [...p.doc.querySelectorAll("a.row")].find((a) => a.getAttribute("href") === `/ui/d/${id}`);
    expect(row?.textContent).toContain("No text arguments");
  });

  it("M9b-22 (review): the filter options come from configuration and the catalog, not a scan of drafts", async () => {
    const b = new Browser();
    await b.login(ANN);
    const p = await b.page("/ui");
    const agents = [...p.doc.querySelectorAll("#agent option")].map((o) => (o as HTMLOptionElement).value);
    const tools = [...p.doc.querySelectorAll("#tool option")].map((o) => (o as HTMLOptionElement).value);
    expect(agents).toEqual(["", "bot"]);
    expect(tools).toEqual(["", "gh__create_issue", "gh__send_email"]);
  });

  it("M9b-23 (review): the theme switch returns without the one-time decision message", async () => {
    const id = await draft(bot, "gh__create_issue", { title: "theme back" });
    const b = new Browser();
    await b.login(ANN);
    const p = await b.page(`/ui/d/${id}?m=approve`);
    expect((p.doc.querySelector('input[name="back"]') as HTMLInputElement).value).toBe(`/ui/d/${id}`);
  });

  it("M9b-19b (review): a server error under /ui is a page with a next step and no error text", async () => {
    const id = await draft(bot, "gh__create_issue", { title: "server error" });
    const b = new Browser();
    await b.login(ANN);
    await db.owner.query("REVOKE SELECT ON attempts FROM gate_app");
    try {
      const r = await b.page(`/ui/d/${id}`);
      expect(r.status).toBe(500);
      expect(r.doc.querySelector("h1")?.textContent).toBe("Something went wrong");
      expect(r.doc.querySelector("main a.btn")?.getAttribute("href")).toBe("/ui");
      expect(r.text).not.toMatch(/permission|attempts|relation/);
      expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
    } finally {
      await db.owner.query("GRANT SELECT ON attempts TO gate_app");
    }
  });
});

describe("#12 who set the risk", () => {
  it("the draft page says who set the risk: the operator's config, or Drafthold", async () => {
    const b = new Browser();
    await b.login(ANN);
    const about = async (id: DraftId) =>
      (await b.page(`/ui/d/${id}`)).doc.querySelector("#tool-h")?.closest("section")?.textContent ?? "";
    const set = await about(await draft(bot, "gh__send_email", { to: "a@example.com", subject: "risk source" }));
    expect(set).toContain("Set by your operator.");
    const derived = await about(await draft(bot, "gh__create_issue", { title: "risk source" }));
    expect(derived).toContain("Worked out by Drafthold.");
    expect(derived).not.toContain("Set by your operator.");
  });
});
