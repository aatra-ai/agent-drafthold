import { createHash } from "node:crypto";
import { type DraftId, parseConfig } from "@drafthold/core";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { transitionDraft, withTenantTx } from "../../src/index.ts";
import { ISSUER, localJwks, makeSigner, TOKEN_BOT, TOKEN_OPS } from "../auth/helpers.ts";
import { seedBareTenant } from "../catalog/helpers.ts";
import { type FakeUpstream, fakeTool, startFakeUpstream } from "../fakes/upstream.ts";
import { startTestGate, type TestGate } from "../server/harness.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const CAROL = ["dha", "carolUiApproverToken0123456789abcdefghijk"].join("_");
const GINA = ["dha", "ginaUiApproverToken0123456789abcdefghijkl"].join("_");
const EVIL = `<script>alert("x")</script><img src=x onerror=alert(1)>`;

let db: TestDb;
let acme: FakeUpstream;
let globex: FakeUpstream;
let gate: TestGate;
let base: string;
let bot: Client;
let gbot: Client;

/** A browser-like session: keeps the cookie, never follows redirects. */
class Browser {
  cookie = "";
  async req(method: string, path: string, form?: Record<string, string>, headers: Record<string, string> = {}) {
    const res = await fetch(`${base}${path}`, {
      method,
      redirect: "manual",
      headers: {
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
        ...headers,
      },
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
    });
    const set = res.headers.get("set-cookie");
    if (set) this.cookie = set.split(";")[0] ?? "";
    return {
      status: res.status,
      location: res.headers.get("location"),
      headers: res.headers,
      set,
      text: await res.text(),
    };
  }
  login(token: string) {
    return this.req("POST", "/ui/login", { token });
  }
}

/** The hidden fields of the form whose `decision` is `which` on a draft page. */
function formFields(page: string, which: string, edit = false): Record<string, string> {
  const forms = page.split("<form").slice(1);
  const f = forms.find(
    (x) => x.includes(`name="decision" value="${which}"`) && x.includes('name="mode" value="edit"') === edit,
  );
  if (!f) throw new Error(`no ${which} form`);
  const out: Record<string, string> = {};
  for (const m of f.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g))
    out[m[1] as string] = m[2] as string;
  return out;
}

async function draft(c: Client, name: string, args: Record<string, unknown>): Promise<DraftId> {
  const r = await c.callTool({ name, arguments: args });
  const id = (r.structuredContent as { draft_id?: string } | undefined)?.draft_id;
  if (!id) throw new Error(JSON.stringify(r));
  return id as DraftId;
}

const status = async (id: string) =>
  (await db.owner.query<{ status: string }>("SELECT status FROM drafts WHERE id = $1", [id])).rows[0]?.status;

beforeAll(async () => {
  db = await createTestDb();
  acme = await startFakeUpstream([
    fakeTool("transfer", {
      description: `Moves money. ${EVIL}`,
      inputSchema: {
        type: "object",
        properties: { amount: { type: "integer" }, memo: { type: "string" } },
        required: ["amount"],
        additionalProperties: false,
      },
      annotations: { destructiveHint: true },
    }),
    fakeTool("create_issue", {
      inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
    }),
  ]);
  globex = await startFakeUpstream([fakeTool("create_issue")]);
  await seedBareTenant(db.app, "acme");
  await seedBareTenant(db.app, "globex");
  const signer = await makeSigner("k1");
  gate = await startTestGate(
    db.app,
    parseConfig(
      `server:
  public_url: https://gate.example.com
database_url: postgres://h/db
auth:
  jwt: { issuer: "${ISSUER}", jwks_uri: "https://idp.example.com/jwks" }
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${sha(TOKEN_BOT)}" } }
  - { id: gbot, tenant: globex, auth: { kind: bearer, token_hash: "${sha(TOKEN_OPS)}" } }
approvers:
  - { id: carol, tenant: acme, user_id: carol, auth: { kind: bearer, token_hash: "${sha(CAROL)}" } }
  - { id: gina, tenant: globex, user_id: gina, auth: { kind: bearer, token_hash: "${sha(GINA)}" } }
upstreams:
  - { id: gh, tenant: acme, transport: http, url: "${acme.url}", auth: { mode: none }, trust: trusted }
  - { id: gx, tenant: globex, transport: http, url: "${globex.url}", auth: { mode: none }, trust: trusted }
`,
      {},
    ),
    localJwks(signer),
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

describe("M9 approval UI", () => {
  it("M9-5: without a session every page redirects to sign-in; the stylesheet is public", async () => {
    const b = new Browser();
    for (const p of ["/ui", "/ui/d/d_0123456789ABCDEFGHIJKL", "/ui/audit", "/ui/reconcile"]) {
      const r = await b.req("GET", p);
      expect(r.status, p).toBe(303);
      // M9b D11: a deep page sends you back there after sign-in.
      expect(r.location).toBe(p === "/ui" ? "/ui/login" : `/ui/login?next=${encodeURIComponent(p)}`);
    }
    const css = await b.req("GET", "/ui/static/app.css");
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toMatch(/text\/css/);
  });

  it("M9-6: sign-in with an approver token sets a strict cookie; agent tokens and blanks are refused", async () => {
    const b = new Browser();
    const ok = await b.login(CAROL);
    expect(ok.status).toBe(303);
    expect(ok.location).toBe("/ui");
    expect(ok.set).toMatch(/HttpOnly/i);
    expect(ok.set).toMatch(/SameSite=Strict/i);
    expect(ok.set).toMatch(/Secure/i);
    expect(ok.set).toMatch(/Path=\/ui/);
    for (const t of [TOKEN_BOT, ""]) {
      const bad = await new Browser().login(t);
      expect(bad.status).toBe(401);
      expect(bad.set).toBeNull();
      if (t) expect(bad.text).not.toContain(t);
    }
  });

  it("M9-7: a tampered, forged or expired cookie is no session", async () => {
    const b = new Browser();
    await b.login(CAROL);
    const [name, value] = b.cookie.split("=") as [string, string];
    const [body, mac] = value.split(".") as [string, string];
    const forgedBody = Buffer.from(JSON.stringify({ t: "acme", a: "carol", exp: 4_102_444_800 })).toString("base64url");
    const expiredBody = Buffer.from(JSON.stringify({ t: "acme", a: "carol", exp: 1 })).toString("base64url");
    for (const v of [
      `${body}.${mac[0] === "A" ? "B" : "A"}${mac.slice(1)}`,
      `${forgedBody}.${mac}`,
      `${expiredBody}.${mac}`,
      "garbage",
    ]) {
      const t = new Browser();
      t.cookie = `${name}=${v}`;
      expect((await t.req("GET", "/ui")).status).toBe(303);
    }
    expect((await b.req("GET", "/ui")).status).toBe(200);
  });

  it("M9-8: the inbox shows only the tenant's drafts, and tabs filter", async () => {
    const mine = await draft(bot, "gh__create_issue", { title: "inbox mine" });
    const theirs = await draft(gbot, "gx__create_issue", { title: "inbox theirs" });
    const b = new Browser();
    await b.login(CAROL);
    const inbox = await b.req("GET", "/ui");
    expect(inbox.text).toContain(mine);
    expect(inbox.text).not.toContain(theirs);
    expect((await b.req("GET", "/ui?status=approved")).text).not.toContain(mine);
  });

  it("M9-9: agent and upstream markup is shown escaped, with strict security headers", async () => {
    const id = await draft(bot, "gh__transfer", { amount: 1, memo: EVIL });
    const b = new Browser();
    await b.login(CAROL);
    const r = await b.req("GET", `/ui/d/${id}`);
    expect(r.status).toBe(200);
    expect(r.text).not.toContain("<script>alert");
    expect(r.text).not.toContain("<img src=x");
    expect(r.text).toContain("&lt;script&gt;");
    expect(r.text).toContain("destructive");
    expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("cache-control")).toBe("no-store");
  });

  it("M9-10 (V3 UI part): edit 500 to 50 in the form and approve; the page shows both revisions, the diff and both hashes", async () => {
    const id = await draft(bot, "gh__transfer", { amount: 500 });
    const b = new Browser();
    await b.login(CAROL);
    const page = (await b.req("GET", `/ui/d/${id}`)).text;
    const r = await b.req("POST", `/ui/d/${id}/decision`, {
      ...formFields(page, "approve", true),
      "arg:amount": "50",
      "arg:memo": "",
    });
    expect(r.status).toBe(303);
    expect(r.location).toBe(`/ui/d/${id}?m=approve`);
    expect(await status(id)).toBe("approved");
    const after = (await b.req("GET", r.location as string)).text;
    expect(after).toContain("Approved.");
    const hashes = (
      await db.owner.query<{ args_hash: string }>(
        "SELECT args_hash FROM draft_revisions WHERE draft_id = $1 ORDER BY revision_no",
        [id],
      )
    ).rows.map((x) => x.args_hash);
    expect(hashes).toHaveLength(2);
    for (const h of hashes) expect(after).toContain(h);
    // M9b D7: the change is marked on the field (new value, then the old one struck through).
    expect(after).toMatch(
      /<dt><code>amount<\/code><span class="chip info plain">Changed<\/span><\/dt><dd><div class="val code">50<\/div><p class="was"><span>Was<\/span><del>500<\/del>/,
    );
    expect(after).toContain("draft.edited");
    expect(after).toContain("draft.approved");
  });

  it("M9-11 (V13 reviewer part): request changes, the agent revises, approve revision 2", async () => {
    const id = await draft(bot, "gh__create_issue", { title: "fix login" });
    const b = new Browser();
    await b.login(CAROL);
    let page = (await b.req("GET", `/ui/d/${id}`)).text;
    const rc = await b.req("POST", `/ui/d/${id}/decision`, {
      ...formFields(page, "request_changes"),
      comment: "Prefix with [auth]",
    });
    expect(rc.location).toBe(`/ui/d/${id}?m=request_changes`);
    const rev = await bot.callTool({
      name: "gate_revise_draft",
      arguments: { draft_id: id, args: { title: "[auth] fix login" }, reply: "Done" },
    });
    expect((rev.structuredContent as { revision: number }).revision).toBe(2);
    page = (await b.req("GET", `/ui/d/${id}`)).text;
    expect(page).toContain("Prefix with [auth]");
    expect(page).toContain("Done");
    const ap = await b.req("POST", `/ui/d/${id}/decision`, formFields(page, "approve"));
    expect(ap.location).toBe(`/ui/d/${id}?m=approve`);
    const final = (await b.req("GET", `/ui/d/${id}`)).text;
    for (const e of ["draft.created", "draft.changes_requested", "draft.revised", "draft.approved"])
      expect(final).toContain(e);
    const dec = (
      await db.owner.query("SELECT revision_no FROM decisions WHERE draft_id = $1 AND decision = 'approve'", [id])
    ).rows;
    expect(dec).toEqual([{ revision_no: 2 }]);
  });

  it("M9-12: a POST without or with a wrong CSRF token, or from another origin, is refused", async () => {
    const id = await draft(bot, "gh__create_issue", { title: "csrf" });
    const b = new Browser();
    await b.login(CAROL);
    const fields = formFields((await b.req("GET", `/ui/d/${id}`)).text, "reject");
    const { csrf: _c, ...noCsrf } = fields;
    expect((await b.req("POST", `/ui/d/${id}/decision`, noCsrf)).status).toBe(403);
    expect((await b.req("POST", `/ui/d/${id}/decision`, { ...fields, csrf: "x" })).status).toBe(403);
    expect((await b.req("POST", `/ui/d/${id}/decision`, fields, { origin: "https://evil.example" })).status).toBe(403);
    expect((await b.req("POST", "/ui/logout", { csrf: "x" })).status).toBe(403);
    expect((await b.req("POST", "/ui/login", { token: CAROL }, { origin: "https://evil.example" })).status).toBe(403);
    expect(await status(id)).toBe("pending");
    expect((await b.req("POST", `/ui/d/${id}/decision`, fields, { origin: "https://gate.example.com" })).status).toBe(
      303,
    );
    expect(await status(id)).toBe("rejected");
  });

  it("M9-12b (fix): the UI's own form posts keep their Origin, so a real browser can log in", async () => {
    // With Referrer-Policy no-referrer, browsers send "Origin: null" on same-origin form posts, and every
    // login and decision was refused as cross-site. Same-origin keeps the origin; cross-site still sends nothing.
    const r = await new Browser().req("GET", "/ui/login");
    expect(r.headers.get("referrer-policy")).toBe("same-origin");
    expect((await new Browser().req("POST", "/ui/login", { token: CAROL }, { origin: "null" })).status).toBe(403);
  });

  it("M9-13: submitting the same page twice is one decision", async () => {
    const id = await draft(bot, "gh__create_issue", { title: "double submit" });
    const b = new Browser();
    await b.login(CAROL);
    const fields = formFields((await b.req("GET", `/ui/d/${id}`)).text, "approve");
    const first = await b.req("POST", `/ui/d/${id}/decision`, fields);
    const second = await b.req("POST", `/ui/d/${id}/decision`, fields);
    expect(first.location).toBe(`/ui/d/${id}?m=approve`);
    expect(second.location).toBe(`/ui/d/${id}?m=replay`);
    expect(
      Number((await db.owner.query("SELECT count(*) AS n FROM decisions WHERE draft_id = $1", [id])).rows[0]?.n),
    ).toBe(1);
  });

  it("M9-14: another tenant's draft is 404 on the page and on decision", async () => {
    const theirs = await draft(gbot, "gx__create_issue", { title: "not yours" });
    const b = new Browser();
    await b.login(CAROL);
    const page = await b.req("GET", `/ui/d/${theirs}`);
    expect(page.status).toBe(404);
    const g = new Browser();
    await g.login(GINA);
    const fields = formFields((await g.req("GET", `/ui/d/${theirs}`)).text, "reject");
    const csrf = formFields(
      (await b.req("GET", `/ui/d/${await draft(bot, "gh__create_issue", { title: "csrf source" })}`)).text,
      "reject",
    ).csrf as string;
    expect((await b.req("POST", `/ui/d/${theirs}/decision`, { ...fields, csrf })).status).toBe(404);
    expect(await status(theirs)).toBe("pending");
  });

  it("M9-15: the audit page lists the tenant's events with a chain check; the reconcile queue renders", async () => {
    const b = new Browser();
    await b.login(CAROL);
    const audit = await b.req("GET", "/ui/audit");
    expect(audit.status).toBe(200);
    expect(audit.text).toContain("Chain verified");
    expect(audit.text).toContain("draft.created");
    expect(audit.text).not.toContain("gx__create_issue");
    const rec = await b.req("GET", "/ui/reconcile");
    expect(rec.status).toBe(200);
    expect(rec.text).toContain("Nothing to reconcile");
  });

  it("M9-16: approve as shown never changes the args, even with line breaks and empty optional fields", async () => {
    const id = await draft(bot, "gh__transfer", { amount: 9, memo: "Hi Bob,\nPlease pay" });
    const b = new Browser();
    await b.login(CAROL);
    const page = (await b.req("GET", `/ui/d/${id}`)).text;
    // M9b: the textarea carries a hint and a guard newline (the parser drops one leading newline).
    expect(page).toMatch(
      /<textarea class="textarea" id="f-memo" name="arg:memo"[^>]*>\nHi Bob,\nPlease pay<\/textarea>/,
    );
    const r = await b.req("POST", `/ui/d/${id}/decision`, formFields(page, "approve"));
    expect(r.location).toBe(`/ui/d/${id}?m=approve`);
    const rows = (await db.owner.query("SELECT current_revision, approved_revision FROM drafts WHERE id = $1", [id]))
      .rows[0];
    expect(rows).toEqual({ current_revision: 1, approved_revision: 1 });
    // The edit form unchanged (as a browser submits it, with CRLF) is not an edit either.
    const id2 = await draft(bot, "gh__transfer", { amount: 10, memo: "a\nb" });
    const p2 = (await b.req("GET", `/ui/d/${id2}`)).text;
    await b.req("POST", `/ui/d/${id2}/decision`, {
      ...formFields(p2, "approve", true),
      "arg:amount": "10",
      "arg:memo": "a\r\nb",
    });
    const r2 = (await db.owner.query("SELECT current_revision, status FROM drafts WHERE id = $1", [id2])).rows[0];
    expect(r2).toEqual({ current_revision: 1, status: "approved" });
  });

  it("M9-17: a draft whose tool changed can be re-confirmed from the page", async () => {
    const id = await draft(bot, "gh__create_issue", { title: "reconfirm" });
    const b = new Browser();
    await b.login(CAROL);
    await b.req("POST", `/ui/d/${id}/decision`, formFields((await b.req("GET", `/ui/d/${id}`)).text, "approve"));
    await withTenantTx(db.app, "acme", (c) =>
      transitionDraft(c, { tenantId: "acme", draftId: id, from: "approved", to: "blocked_tool_changed" }),
    );
    const page = (await b.req("GET", `/ui/d/${id}`)).text;
    expect(page).not.toContain('name="mode" value="edit"');
    const r = await b.req("POST", `/ui/d/${id}/decision`, formFields(page, "approve"));
    expect(r.location).toBe(`/ui/d/${id}?m=approve`);
    expect(await status(id)).toBe("approved");
  });
});
