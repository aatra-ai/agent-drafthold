// Release gate V2 (fed by M7): a write call through the gate returns a draft in under 200 ms, with
// `retry_allowed: false`, and the upstream receives nothing.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseConfig } from "../../packages/core/src/index.ts";
import { TOKEN_BOT } from "../../packages/gate/test/auth/helpers.ts";
import { seedBareTenant } from "../../packages/gate/test/catalog/helpers.ts";
import { type FakeUpstream, fakeTool, startFakeUpstream } from "../../packages/gate/test/fakes/upstream.ts";
import { startTestGate, type TestGate } from "../../packages/gate/test/server/harness.ts";
import { createTestDb, type TestDb } from "../../packages/gate/test/setup/db.ts";

let db: TestDb;
let up: FakeUpstream;
let gate: TestGate;

beforeAll(async () => {
  db = await createTestDb();
  up = await startFakeUpstream([
    fakeTool("create_issue", { inputSchema: { type: "object", properties: { title: { type: "string" } } } }),
  ]);
  await seedBareTenant(db.app, "acme");
  const hash = createHash("sha256").update(TOKEN_BOT, "utf8").digest("hex");
  gate = await startTestGate(
    db.app,
    parseConfig(
      `server:
  public_url: https://gate.example.com
database_url: postgres://h/db
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${hash}" } }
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

describe("V2 write call", () => {
  it("V2: a write is drafted in under 200 ms with retry_allowed false, and the upstream receives nothing", async () => {
    const client = await gate.connect({ authorization: `Bearer ${TOKEN_BOT}` });
    await client.callTool({ name: "gh__create_issue", arguments: { title: "warm-up" } });
    const t0 = performance.now();
    const r = await client.callTool({ name: "gh__create_issue", arguments: { title: "V2" } });
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(200);
    expect(r.isError).toBeFalsy();
    // M15 real-agent finding: `result: "created"` became `draft: "new"`, with the message and `executed: false`.
    expect(r.structuredContent).toMatchObject({
      status: "pending_approval",
      retry_allowed: false,
      draft: "new",
      executed: false,
    });
    expect((r.structuredContent as { message?: string }).message).toMatch(/NOT been executed/);
    expect(up.calls).toEqual([]);
    expect(up.seen.filter((s) => s.body.includes('"tools/call"'))).toEqual([]);
  });
});
