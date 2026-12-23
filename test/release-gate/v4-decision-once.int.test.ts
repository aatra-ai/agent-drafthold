// Release gate V4 (fed by M8; the execution half is M10): the same decision POSTed three times, as a
// double-click plus a webhook retry would, is one decision. The other two return the stored one.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseConfig } from "../../packages/core/src/index.ts";
import { TOKEN_BOT } from "../../packages/gate/test/auth/helpers.ts";
import { seedBareTenant } from "../../packages/gate/test/catalog/helpers.ts";
import { type FakeUpstream, fakeTool, startFakeUpstream } from "../../packages/gate/test/fakes/upstream.ts";
import { startTestGate, type TestGate } from "../../packages/gate/test/server/harness.ts";
import { createTestDb, type TestDb } from "../../packages/gate/test/setup/db.ts";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const APPROVER = ["dha", "v4ApproverToken0123456789abcdefghijklmnopq"].join("_");
let db: TestDb;
let up: FakeUpstream;
let gate: TestGate;

beforeAll(async () => {
  db = await createTestDb();
  up = await startFakeUpstream([fakeTool("create_issue")]);
  await seedBareTenant(db.app, "acme");
  gate = await startTestGate(
    db.app,
    parseConfig(
      `server:
  public_url: https://gate.example.com
database_url: postgres://h/db
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${sha(TOKEN_BOT)}" } }
approvers:
  - { id: rev, tenant: acme, auth: { kind: bearer, token_hash: "${sha(APPROVER)}" } }
upstreams:
  - { id: gh, tenant: acme, transport: http, url: "${up.url}", auth: { mode: none }, trust: trusted }
`,
      {},
    ),
  );
});

afterAll(async () => {
  await gate?.close();
  await up?.close();
  await db?.drop();
});

describe("V4 decision exactly once", () => {
  it("V4: three identical POSTs make one decision; two are replays", async () => {
    const agent = await gate.connect({ authorization: `Bearer ${TOKEN_BOT}` });
    const r = await agent.callTool({ name: "gh__create_issue", arguments: { title: "V4" } });
    const id = (r.structuredContent as { draft_id: string }).draft_id;
    const post = () =>
      fetch(`${gate.url.replace(/\/mcp$/, "")}/api/drafts/${id}/decision`, {
        method: "POST",
        headers: { authorization: `Bearer ${APPROVER}`, "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve", revision: 1, decision_id: "click-1" }),
      }).then(async (res) => ({ status: res.status, body: (await res.json()) as { replay: boolean } }));
    const results = await Promise.all([post(), post(), post()]);
    expect(results.map((x) => x.status)).toEqual([200, 200, 200]);
    expect(results.filter((x) => x.body.replay === false)).toHaveLength(1);
    expect(
      Number((await db.owner.query("SELECT count(*) AS n FROM decisions WHERE draft_id = $1", [id])).rows[0]?.n),
    ).toBe(1);
    expect(up.calls).toEqual([]);
  });
});
