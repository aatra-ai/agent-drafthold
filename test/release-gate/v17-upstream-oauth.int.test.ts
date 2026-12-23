// Release gate V17 (M20): with an upstream that needs a sign-in, an approved write reaches it once at most even
// when it refuses the token, and an approval never runs as an account connected after it was given.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type DraftId, parseConfig } from "../../packages/core/src/index.ts";
import { TOKEN_BOT } from "../../packages/gate/test/auth/helpers.ts";
import { seedBareTenant } from "../../packages/gate/test/catalog/helpers.ts";
import { type FakeOAuth, startFakeOAuth } from "../../packages/gate/test/fakes/oauth.ts";
import { type FakeUpstream, fakeTool, startFakeUpstream } from "../../packages/gate/test/fakes/upstream.ts";
import { startTestGate, type TestGate } from "../../packages/gate/test/server/harness.ts";
import { createTestDb, type TestDb } from "../../packages/gate/test/setup/db.ts";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const REV = ["dha", "v17ApproverToken0123456789abcdefghijklmno"].join("_");
let db: TestDb;
let up: FakeUpstream;
let oauth: FakeOAuth;
let gate: TestGate;

beforeAll(async () => {
  db = await createTestDb();
  up = await startFakeUpstream([fakeTool("pay_invoice")]);
  oauth = await startFakeOAuth();
  oauth.protect(up);
  await seedBareTenant(db.app, "acme");
  const config = parseConfig(
    `server:
  public_url: https://gate.example.com
database_url: postgres://h/db
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${sha(TOKEN_BOT)}" } }
approvers:
  - { id: rev, tenant: acme, user_id: rev, auth: { kind: bearer, token_hash: "${sha(REV)}" } }
upstreams:
  - { id: books, tenant: acme, transport: http, url: "${up.url}", trust: trusted, auth: { mode: oauth, scopes: [books.write] } }
`,
    {},
  );
  gate = await startTestGate(db.app, config, undefined, { executor: { ownerUrl: db.ownerUrl } });
});
afterAll(async () => {
  await gate?.close();
  await up?.close();
  await oauth?.close();
  await db?.drop();
});

const connect = async () => {
  const { connections } = gate.catalog;
  await connections.finish("acme", "rev", oauth.approve(await connections.start("acme", "books", "rev")));
  await gate.catalog.refresh("acme", "books");
};
const status = async (id: string) =>
  (await db.owner.query<{ status: string }>("SELECT status FROM drafts WHERE id = $1", [id])).rows[0]?.status;
const sent = () => up.seen.filter((s) => /"method":"tools\/call"/.test(s.body)).length;

it("V17: a refused write is sent once; a draft approved before a new sign-in is never sent", async () => {
  await connect();
  const bot = await gate.connect({ authorization: `Bearer ${TOKEN_BOT}` });
  const draft = async (n: number) => {
    const r = await bot.callTool({ name: "books__pay_invoice", arguments: { n } });
    return (r.structuredContent as { draft_id: string }).draft_id as DraftId;
  };
  const approve = (id: DraftId) =>
    fetch(gate.url.replace(/\/mcp$/, `/api/drafts/${id}/decision`), {
      method: "POST",
      headers: { authorization: `Bearer ${REV}`, "content-type": "application/json" },
      body: JSON.stringify({ decision: "approve", revision: 1, decision_id: `v17-${id}` }),
    });

  const refused = await draft(1);
  oauth.knobs.refuseCalls = 401;
  expect((await approve(refused)).status).toBe(200);
  await expect.poll(() => status(refused), { timeout: 20_000 }).toBe("failed");
  expect(sent()).toBe(1);

  // Approved while the sign-in server is slow, then connected again before the call could leave.
  oauth.knobs.refuseCalls = null;
  const overtaken = await draft(2);
  await db.owner.query("UPDATE upstream_connections SET expires_at = now() - interval '1 minute'");
  oauth.knobs.tokenDelayMs = 1500;
  expect((await approve(overtaken)).status).toBe(200);
  await expect.poll(() => oauth.refreshes(), { timeout: 20_000 }).toBe(1);
  oauth.knobs.tokenDelayMs = 0;
  await connect();
  await expect.poll(() => status(overtaken), { timeout: 20_000 }).toBe("failed");
  expect(sent()).toBe(1);
});
