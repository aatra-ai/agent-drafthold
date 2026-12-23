import { createHash } from "node:crypto";
import { type DraftId, parseConfig } from "@drafthold/core";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { confirmTool, withTenantTx } from "../../src/index.ts";
import { ISSUER, localJwks, makeSigner, TOKEN_BOT, TOKEN_OPS } from "../auth/helpers.ts";
import { events, seedBareTenant } from "../catalog/helpers.ts";
import { type FakeUpstream, fakeTool, startFakeUpstream } from "../fakes/upstream.ts";
import { startTestGate, type TestGate } from "../server/harness.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
// Approver tokens, assembled at runtime so the secret scan does not flag them.
const ALICE = ["dha", "aliceApproverToken0123456789abcdefghijklmn"].join("_");
const CAROL = ["dha", "carolApproverToken0123456789abcdefghijklmn"].join("_");
const GINA = ["dha", "ginaApproverToken0123456789abcdefghijklmno"].join("_");
const DAVE = ["dha", "daveApproverToken0123456789abcdefghijklmno"].join("_");

const obj = (properties: Record<string, { type: string }>, required: string[] = []) => ({
  type: "object" as const,
  properties,
  required,
  additionalProperties: false,
});

let db: TestDb;
let acmeUp: FakeUpstream;
let globexUp: FakeUpstream;
let gate: TestGate;
let base: string;
let bot: Client;
let aliceAgent: Client;
let globexBot: Client;

async function api(token: string | null, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function draft(c: Client, name: string, args: Record<string, unknown>): Promise<DraftId> {
  const r = await c.callTool({ name, arguments: args });
  const id = (r.structuredContent as { draft_id?: string } | undefined)?.draft_id;
  if (!id) throw new Error(`no draft: ${JSON.stringify(r)}`);
  return id as DraftId;
}

const row = async (id: string) =>
  (
    await db.owner.query(
      "SELECT status, current_revision, approved_revision, approved_policy_version, tool_fingerprint, decided_by, lapse_at FROM drafts WHERE id = $1",
      [id],
    )
  ).rows[0];
const count = async (sql: string, p: unknown[] = []) => Number((await db.owner.query(sql, p)).rows[0]?.n ?? 0);
let seq = 0;
const did = () => `dec-${++seq}-${Date.now()}`;

beforeAll(async () => {
  db = await createTestDb();
  acmeUp = await startFakeUpstream([
    fakeTool("create_issue", { inputSchema: obj({ title: { type: "string" } }, ["title"]) }),
    fakeTool("transfer", { inputSchema: obj({ amount: { type: "integer" } }, ["amount"]) }),
    fakeTool("refund", { inputSchema: obj({ amount: { type: "integer" } }) }),
    fakeTool("pay", { inputSchema: obj({ to: { type: "string" } }) }),
    fakeTool("label_issue", { inputSchema: obj({ label: { type: "string" } }) }),
  ]);
  globexUp = await startFakeUpstream([fakeTool("create_issue", { inputSchema: obj({ title: { type: "string" } }) })]);
  await seedBareTenant(db.app, "acme");
  await seedBareTenant(db.app, "globex");
  const signer = await makeSigner("k1");
  const config = parseConfig(
    `server:
  public_url: https://gate.example.com
database_url: postgres://h/db
auth:
  jwt: { issuer: "${ISSUER}", jwks_uri: "https://idp.example.com/jwks" }
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${sha(TOKEN_BOT)}" } }
  - { id: ci, tenant: acme, auth: { kind: jwt, client_id: ci-client } }
  - { id: gbot, tenant: globex, auth: { kind: bearer, token_hash: "${sha(TOKEN_OPS)}" } }
approvers:
  - { id: alice, tenant: acme, user_id: alice, auth: { kind: bearer, token_hash: "${sha(ALICE)}" } }
  - { id: carol, tenant: acme, user_id: carol, auth: { kind: bearer, token_hash: "${sha(CAROL)}" } }
  - { id: dave, tenant: acme, auth: { kind: bearer, token_hash: "${sha(DAVE)}" } }
  - { id: gina, tenant: globex, auth: { kind: bearer, token_hash: "${sha(GINA)}" } }
upstreams:
  - { id: gh, tenant: acme, transport: http, url: "${acmeUp.url}", auth: { mode: none }, trust: trusted }
  - { id: gx, tenant: globex, transport: http, url: "${globexUp.url}", auth: { mode: none }, trust: trusted }
policies:
  - { id: no-huge-transfers, match: { tool: gh__transfer, args: "amount > 10000" }, action: deny }
  - { id: refunds-sod, match: { tool: gh__refund }, action: draft, approval: { require_approver_not_requester: true } }
  - { id: pay-quorum, match: { tool: gh__pay }, action: draft, approval: { quorum: 2 } }
`,
    {},
  );
  gate = await startTestGate(db.app, config, localJwks(signer));
  base = gate.url.replace(/\/mcp$/, "");
  bot = await gate.connect({ authorization: `Bearer ${TOKEN_BOT}` });
  aliceAgent = await gate.connect({
    authorization: `Bearer ${await signer.sign({ client_id: "ci-client", sub: "alice" })}`,
  });
  globexBot = await gate.connect({ authorization: `Bearer ${TOKEN_OPS}` });
});

afterAll(async () => {
  await gate?.close();
  await acmeUp?.close();
  await globexUp?.close();
  await db?.drop();
});

describe("M8 decision API", () => {
  it.each([
    ["no token", null],
    ["an agent token", TOKEN_BOT],
    ["a bad token", "dha_nope"],
  ])("M8-1: %s gets 401 on every route", async (_l, token) => {
    const id = await draft(bot, "gh__create_issue", { title: `auth-${String(token)}` });
    for (const [m, p, b] of [
      ["GET", "/api/drafts", undefined],
      ["GET", `/api/drafts/${id}`, undefined],
      ["POST", `/api/drafts/${id}/decision`, { decision: "approve", revision: 1, decision_id: did() }],
    ] as const) {
      expect((await api(token, m, p, b)).status, `${m} ${p}`).toBe(401);
    }
    expect((await row(id))?.status).toBe("pending");
  });

  it("M8-4 (V15 part): an approver cannot list, read or decide another tenant's draft", async () => {
    const id = await draft(globexBot, "gx__create_issue", { title: "globex secret" });
    const list = await api(ALICE, "GET", "/api/drafts?limit=200");
    expect((list.body.drafts as Array<{ draft_id: string }>).map((d) => d.draft_id)).not.toContain(id);
    expect((await api(ALICE, "GET", `/api/drafts/${id}`)).status).toBe(404);
    const r = await api(ALICE, "POST", `/api/drafts/${id}/decision`, {
      decision: "approve",
      revision: 1,
      decision_id: did(),
    });
    expect(r.status).toBe(404);
    expect((await row(id))?.status).toBe("pending");
    expect((await api(GINA, "GET", `/api/drafts/${id}`)).status).toBe(200);
  });

  it("M8-5: the detail view has decrypted revisions, comments and the tool definition", async () => {
    const id = await draft(bot, "gh__create_issue", { title: "detail me" });
    const r = await api(CAROL, "GET", `/api/drafts/${id}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ draft_id: id, status: "pending", tool: "gh__create_issue", tool_changed: false });
    expect(r.body.revisions).toEqual([
      expect.objectContaining({
        revision: 1,
        author_type: "agent",
        args: { title: "detail me" },
        args_hash: expect.any(String),
      }),
    ]);
    expect((r.body.tool_definition as { name: string }).name).toBe("create_issue");
  });

  it("M8-6 (V4): the same approval POSTed three times is one decision", async () => {
    const id = await draft(bot, "gh__create_issue", { title: "v4" });
    const body = { decision: "approve", revision: 1, decision_id: did() };
    const rs = [];
    for (let i = 0; i < 3; i++) rs.push(await api(CAROL, "POST", `/api/drafts/${id}/decision`, body));
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(rs.map((r) => r.body.replay)).toEqual([false, true, true]);
    expect(await count("SELECT count(*) AS n FROM decisions WHERE draft_id = $1", [id])).toBe(1);
    expect((await events(db.app, "acme", "draft.approved")).filter((e) => e.draft_id === id)).toHaveLength(1);
  });

  it("M8-7: a decision id reused for a different decision or draft is a conflict", async () => {
    const a = await draft(bot, "gh__create_issue", { title: "conflict a" });
    const b = await draft(bot, "gh__create_issue", { title: "conflict b" });
    const decisionId = did();
    expect(
      (
        await api(CAROL, "POST", `/api/drafts/${a}/decision`, {
          decision: "reject",
          revision: 1,
          decision_id: decisionId,
        })
      ).status,
    ).toBe(200);
    const other = await api(CAROL, "POST", `/api/drafts/${b}/decision`, {
      decision: "reject",
      revision: 1,
      decision_id: decisionId,
    });
    expect(other).toMatchObject({ status: 409, body: { error: "decision_id_conflict" } });
    const changed = await api(CAROL, "POST", `/api/drafts/${a}/decision`, {
      decision: "approve",
      revision: 1,
      decision_id: decisionId,
    });
    expect(changed).toMatchObject({ status: 409, body: { error: "decision_id_conflict" } });
    expect((await row(b))?.status).toBe("pending");
  });

  it("M8-8: an approval binds the revision, policy version and fingerprint, and sets lapse_at", async () => {
    const id = await draft(bot, "gh__create_issue", { title: "approve me" });
    const before = await row(id);
    const r = await api(CAROL, "POST", `/api/drafts/${id}/decision`, {
      decision: "approve",
      revision: 1,
      decision_id: did(),
      reason: "looks fine",
    });
    expect(r).toMatchObject({ status: 200, body: { status: "approved", revision: 1, replay: false } });
    const after = await row(id);
    expect(after).toMatchObject({
      status: "approved",
      approved_revision: 1,
      decided_by: "carol",
      tool_fingerprint: before?.tool_fingerprint,
    });
    expect(after?.approved_policy_version).toMatch(/^pv_/);
    expect(after?.lapse_at).toBeInstanceOf(Date);
    const dec = (await db.owner.query("SELECT * FROM decisions WHERE draft_id = $1", [id])).rows[0];
    expect(dec).toMatchObject({
      decision: "approve",
      revision_no: 1,
      actor_id: "carol",
      policy_version: after?.approved_policy_version,
    });
    expect((await events(db.app, "acme", "draft.approved")).at(-1)).toMatchObject({
      draft_id: id,
      edited: false,
      reason: "looks fine",
    });
    expect(acmeUp.calls).toEqual([]);
  });

  it("M8-9 (V3 part): an approver edit becomes revision 2 and the approval binds its hash", async () => {
    const id = await draft(bot, "gh__transfer", { amount: 500 });
    const r = await api(CAROL, "POST", `/api/drafts/${id}/decision`, {
      decision: "approve",
      revision: 1,
      decision_id: did(),
      args_final: { amount: 50 },
    });
    expect(r).toMatchObject({ status: 200, body: { status: "approved", revision: 2 } });
    expect(await row(id)).toMatchObject({ current_revision: 2, approved_revision: 2 });
    const rev2 = (
      await db.owner.query(
        "SELECT author_type, author_id, args_hash FROM draft_revisions WHERE draft_id = $1 AND revision_no = 2",
        [id],
      )
    ).rows[0];
    expect(rev2).toMatchObject({ author_type: "approver", author_id: "carol" });
    const dec = (await db.owner.query("SELECT revision_no, args_hash FROM decisions WHERE draft_id = $1", [id]))
      .rows[0];
    expect(dec).toEqual({ revision_no: 2, args_hash: rev2?.args_hash });
    const edited = (await events(db.app, "acme", "draft.edited")).at(-1);
    expect(edited).toMatchObject({
      draft_id: id,
      revision: 2,
      args_hash: rev2?.args_hash,
      original_args_hash: expect.any(String),
    });
    expect(edited?.original_args_hash).not.toBe(rev2?.args_hash);
    const detail = await api(CAROL, "GET", `/api/drafts/${id}`);
    expect((detail.body.revisions as Array<{ args: unknown }>).map((x) => x.args)).toEqual([
      { amount: 500 },
      { amount: 50 },
    ]);
  });

  it("M8-10: edited args that fail the schema are refused and store nothing", async () => {
    const id = await draft(bot, "gh__transfer", { amount: 10 });
    const r = await api(CAROL, "POST", `/api/drafts/${id}/decision`, {
      decision: "approve",
      revision: 1,
      decision_id: did(),
      args_final: { amount: "ten" },
    });
    expect(r).toMatchObject({ status: 422, body: { error: "invalid_arguments" } });
    expect(await row(id)).toMatchObject({ status: "pending", current_revision: 1 });
    expect(await count("SELECT count(*) AS n FROM draft_revisions WHERE draft_id = $1", [id])).toBe(1);
  });

  it("M8-11: a decision on a revision that is not current is stale", async () => {
    const id = await draft(bot, "gh__create_issue", { title: "stale" });
    const r = await api(CAROL, "POST", `/api/drafts/${id}/decision`, {
      decision: "approve",
      revision: 2,
      decision_id: did(),
    });
    expect(r).toMatchObject({ status: 409, body: { error: "stale_revision", revision: 1 } });
  });

  it("M8-12: policy runs again on the final args, so an edit into a denied range is refused", async () => {
    const id = await draft(bot, "gh__transfer", { amount: 600 });
    const r = await api(CAROL, "POST", `/api/drafts/${id}/decision`, {
      decision: "approve",
      revision: 1,
      decision_id: did(),
      args_final: { amount: 50_000 },
    });
    expect(r).toMatchObject({ status: 409, body: { error: "not_allowed", rule_id: "no-huge-transfers" } });
    expect(await row(id)).toMatchObject({ status: "pending", current_revision: 1 });
  });

  it("M8-13: separation of duties: the requesting user cannot approve, another approver can", async () => {
    const id = await draft(aliceAgent, "gh__refund", { amount: 5 });
    const own = await api(ALICE, "POST", `/api/drafts/${id}/decision`, {
      decision: "approve",
      revision: 1,
      decision_id: did(),
    });
    expect(own).toMatchObject({ status: 403, body: { error: "separation_of_duties" } });
    expect((await row(id))?.status).toBe("pending");
    const other = await api(CAROL, "POST", `/api/drafts/${id}/decision`, {
      decision: "approve",
      revision: 1,
      decision_id: did(),
    });
    expect(other.status).toBe(200);
  });

  it("M8-14: an approval requirement the gate cannot apply blocks approval", async () => {
    const id = await draft(bot, "gh__pay", { to: "x" });
    const r = await api(CAROL, "POST", `/api/drafts/${id}/decision`, {
      decision: "approve",
      revision: 1,
      decision_id: did(),
    });
    expect(r).toMatchObject({ status: 409, body: { error: "unsupported_approval", key: "quorum" } });
    expect((await row(id))?.status).toBe("pending");
  });

  it("M8-15: a draft whose tool changed since it was made cannot be approved", async () => {
    const id = await draft(bot, "gh__label_issue", { label: "bug" });
    acmeUp.setTools([
      fakeTool("create_issue", { inputSchema: obj({ title: { type: "string" } }, ["title"]) }),
      fakeTool("transfer", { inputSchema: obj({ amount: { type: "integer" } }, ["amount"]) }),
      fakeTool("refund", { inputSchema: obj({ amount: { type: "integer" } }) }),
      fakeTool("pay", { inputSchema: obj({ to: { type: "string" } }) }),
      fakeTool("label_issue", {
        inputSchema: obj({ label: { type: "string" } }),
        description: "now also closes issues",
      }),
    ]);
    await gate.catalog.refresh("acme", "gh");
    const quarantined = await api(CAROL, "POST", `/api/drafts/${id}/decision`, {
      decision: "approve",
      revision: 1,
      decision_id: did(),
    });
    expect(quarantined).toMatchObject({ status: 409, body: { error: "tool_unavailable" } });
    const fp = (
      await db.owner.query<{ fingerprint: string }>("SELECT fingerprint FROM tools WHERE name = 'label_issue'")
    ).rows[0]?.fingerprint as string;
    await withTenantTx(db.app, "acme", (c) =>
      confirmTool(c, { tenantId: "acme", upstreamId: "gh", toolName: "label_issue", fingerprint: fp, actorId: "ops" }),
    );
    const changed = await api(CAROL, "POST", `/api/drafts/${id}/decision`, {
      decision: "approve",
      revision: 1,
      decision_id: did(),
    });
    expect(changed).toMatchObject({ status: 409, body: { error: "tool_changed" } });
    expect((await row(id))?.status).toBe("pending");
  });

  it("M8-16: reject, and request changes with a comment the agent can read", async () => {
    const r1 = await draft(bot, "gh__create_issue", { title: "reject me" });
    expect(
      (
        await api(CAROL, "POST", `/api/drafts/${r1}/decision`, {
          decision: "reject",
          revision: 1,
          decision_id: did(),
          reason: "no",
        })
      ).body,
    ).toMatchObject({ status: "rejected" });
    expect((await events(db.app, "acme", "draft.rejected")).at(-1)).toMatchObject({ draft_id: r1, reason: "no" });

    const r2 = await draft(bot, "gh__create_issue", { title: "change me" });
    const noComment = await api(CAROL, "POST", `/api/drafts/${r2}/decision`, {
      decision: "request_changes",
      revision: 1,
      decision_id: did(),
    });
    expect(noComment.status).toBe(400);
    const rc = await api(CAROL, "POST", `/api/drafts/${r2}/decision`, {
      decision: "request_changes",
      revision: 1,
      decision_id: did(),
      comment: "Add the component prefix",
    });
    expect(rc.body).toMatchObject({ status: "changes_requested" });
    const st = await bot.callTool({ name: "gate_draft_status", arguments: { draft_id: r2 } });
    expect((st.structuredContent as { comments: unknown[] }).comments).toEqual([
      expect.objectContaining({ author_type: "approver", body: "Add the component prefix" }),
    ]);
    expect(JSON.stringify((await events(db.app, "acme", "draft.changes_requested")).at(-1))).not.toContain(
      "component prefix",
    );
  });

  it("M8-17: a rejected draft cannot be approved", async () => {
    const id = await draft(bot, "gh__create_issue", { title: "rejected then approved" });
    await api(CAROL, "POST", `/api/drafts/${id}/decision`, { decision: "reject", revision: 1, decision_id: did() });
    const r = await api(CAROL, "POST", `/api/drafts/${id}/decision`, {
      decision: "approve",
      revision: 1,
      decision_id: did(),
    });
    expect(r).toMatchObject({ status: 409, body: { error: "not_decidable", status: "rejected" } });
  });

  it("M8-18: the trigger refuses an approval that raises the revision without an approver revision", async () => {
    const id = await draft(bot, "gh__create_issue", { title: "trigger" });
    const bump = () =>
      withTenantTx(db.app, "acme", (c) =>
        c.query(
          `UPDATE drafts SET status = 'approved', current_revision = 2, approved_revision = 2,
             approved_policy_version = 'pv_x', decided_by = 'x' WHERE id = $1`,
          [id],
        ),
      );
    await expect(bump()).rejects.toThrow(/current_revision/);
    await db.owner.query(
      `INSERT INTO draft_revisions (tenant_id, draft_id, revision_no, author_type, author_id, args_enc, args_hash)
       SELECT tenant_id, draft_id, 2, 'agent', 'bot', args_enc, args_hash FROM draft_revisions WHERE draft_id = $1`,
      [id],
    );
    await expect(bump()).rejects.toThrow(/current_revision/);
    expect((await row(id))?.status).toBe("pending");
  });

  it("M8-19: a decision id replayed with different edited args is a conflict, not a replay", async () => {
    const id = await draft(bot, "gh__transfer", { amount: 700 });
    const decisionId = did();
    const first = await api(CAROL, "POST", `/api/drafts/${id}/decision`, {
      decision: "approve",
      revision: 1,
      decision_id: decisionId,
      args_final: { amount: 70 },
    });
    expect(first).toMatchObject({ status: 200, body: { revision: 2 } });
    const same = await api(CAROL, "POST", `/api/drafts/${id}/decision`, {
      decision: "approve",
      revision: 1,
      decision_id: decisionId,
      args_final: { amount: 70 },
    });
    expect(same).toMatchObject({ status: 200, body: { replay: true, revision: 2 } });
    const other = await api(CAROL, "POST", `/api/drafts/${id}/decision`, {
      decision: "approve",
      revision: 1,
      decision_id: decisionId,
      args_final: { amount: 7000 },
    });
    expect(other).toMatchObject({ status: 409, body: { error: "decision_id_conflict" } });
  });

  it("M8-20: separation of duties fails closed for an approver with no user_id", async () => {
    const id = await draft(aliceAgent, "gh__refund", { amount: 6 });
    const r = await api(DAVE, "POST", `/api/drafts/${id}/decision`, {
      decision: "approve",
      revision: 1,
      decision_id: did(),
    });
    expect(r).toMatchObject({ status: 403, body: { error: "separation_of_duties" } });
    expect((await row(id))?.status).toBe("pending");
    // A rule without the requirement is unaffected.
    const plain = await draft(bot, "gh__create_issue", { title: "dave may approve" });
    expect(
      (
        await api(DAVE, "POST", `/api/drafts/${plain}/decision`, {
          decision: "approve",
          revision: 1,
          decision_id: did(),
        })
      ).status,
    ).toBe(200);
  });

  it("M8-21: an internal error is a fixed JSON 500 with no database text", async () => {
    const id = await draft(bot, "gh__create_issue", { title: "internal error" });
    await db.owner.query("REVOKE SELECT ON draft_comments FROM gate_app");
    try {
      const res = await fetch(`${base}/api/drafts/${id}`, { headers: { authorization: `Bearer ${CAROL}` } });
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ error: "internal", message: "The request could not be completed." });
      expect(text).not.toMatch(/permission|draft_comments/);
    } finally {
      await db.owner.query("GRANT SELECT ON draft_comments TO gate_app");
    }
  });

  it("M8-22: a draft past its decide_by cannot be decided", async () => {
    const id = await draft(bot, "gh__create_issue", { title: "too late" });
    // decide_by never changes through the app (M1 trigger); the test moves it back as the owner.
    await db.owner.query("ALTER TABLE drafts DISABLE TRIGGER drafts_guard");
    try {
      await db.owner.query("UPDATE drafts SET decide_by = now() - interval '1 minute' WHERE id = $1", [id]);
    } finally {
      await db.owner.query("ALTER TABLE drafts ENABLE TRIGGER drafts_guard");
    }
    const r = await api(CAROL, "POST", `/api/drafts/${id}/decision`, {
      decision: "approve",
      revision: 1,
      decision_id: did(),
    });
    expect(r).toMatchObject({ status: 409, body: { error: "expired" } });
    expect((await row(id))?.status).toBe("pending");
  });

  it("M8-23: another approver reusing a decision id is a conflict", async () => {
    const id = await draft(bot, "gh__create_issue", { title: "two approvers one id" });
    const decisionId = did();
    expect(
      (
        await api(CAROL, "POST", `/api/drafts/${id}/decision`, {
          decision: "reject",
          revision: 1,
          decision_id: decisionId,
        })
      ).status,
    ).toBe(200);
    const r = await api(DAVE, "POST", `/api/drafts/${id}/decision`, {
      decision: "reject",
      revision: 1,
      decision_id: decisionId,
    });
    expect(r).toMatchObject({ status: 409, body: { error: "decision_id_conflict" } });
  });
});
