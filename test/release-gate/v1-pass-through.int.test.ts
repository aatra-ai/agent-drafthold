// Release gate V1, pass-through part (fed by M6): a real MCP client calls a read tool on a trusted upstream
// through the gate, as a delegated user. The call passes, one `call.passed` row names the agent, run, user
// and tenant, and one CLIENT span is recorded. Span part (M14): SERVER parent, ids, and trace context upstream.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseConfig } from "../../packages/core/src/index.ts";
import { withTenantTx } from "../../packages/gate/src/index.ts";
import { ISSUER, localJwks, makeSigner } from "../../packages/gate/test/auth/helpers.ts";
import { seedBareTenant } from "../../packages/gate/test/catalog/helpers.ts";
import { type FakeUpstream, fakeTool, startFakeUpstream } from "../../packages/gate/test/fakes/upstream.ts";
import { startTestGate, type TestGate } from "../../packages/gate/test/server/harness.ts";
import { createTestDb, type TestDb } from "../../packages/gate/test/setup/db.ts";

let db: TestDb;
let up: FakeUpstream;
let gate: TestGate;
let token: string;

beforeAll(async () => {
  db = await createTestDb();
  up = await startFakeUpstream([
    fakeTool("list_issues", { annotations: { readOnlyHint: true, openWorldHint: false } }),
  ]);
  await seedBareTenant(db.app, "acme");
  const config = parseConfig(
    `server:
  public_url: https://gate.example.com
database_url: postgres://h/db
auth:
  jwt: { issuer: "${ISSUER}", jwks_uri: "https://idp.example.com/jwks" }
agents:
  - { id: ci, tenant: acme, auth: { kind: jwt, client_id: ci-client } }
upstreams:
  - { id: gh, tenant: acme, transport: http, url: "${up.url}", auth: { mode: none }, trust: trusted }
policies:
  - { id: reads-pass, match: { annotations: { readOnlyHint: true }, upstream_trust: trusted }, action: auto }
`,
    {},
  );
  const signer = await makeSigner("k1");
  gate = await startTestGate(db.app, config, localJwks(signer));
  token = await signer.sign({ client_id: "ci-client", sub: "alice" });
});

afterAll(async () => {
  await gate?.close();
  await up?.close();
  await db?.drop();
});

describe("V1 pass-through", () => {
  it("V1: a trusted read passes, is audited once with agent, run, user and tenant, and has one CLIENT span", async () => {
    const client = await gate.connect({ authorization: `Bearer ${token}`, "drafthold-run-id": "run-v1" });
    const r = await client.callTool({ name: "gh__list_issues", arguments: { repo: "x" } });
    expect(r.isError).toBeFalsy();
    expect(r.content).toEqual([{ type: "text", text: "called list_issues" }]);
    expect(up.calls).toHaveLength(1);

    const rows = await withTenantTx(
      db.app,
      "acme",
      async (c) =>
        (
          await c.query<{ tenant_id: string; agent_id: string; run_id: string; user_id: string; payload: unknown }>(
            "SELECT tenant_id, agent_id, run_id, user_id, payload FROM audit_events WHERE event = 'call.passed'",
          )
        ).rows,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tenant_id: "acme", agent_id: "ci", run_id: "run-v1", user_id: "alice" });
    expect(rows[0]?.payload).toMatchObject({
      tool: "gh__list_issues",
      outcome: "passed",
      decision: { action: "auto" },
    });

    const clientSpans = gate.exporter.getFinishedSpans().filter((s) => s.kind === 2);
    expect(clientSpans).toHaveLength(1);
    expect(clientSpans[0]?.name).toBe("tools/call list_issues");

    // V1 span part (M14): the SERVER span is the CLIENT span's parent, carries the tenant, policy version and
    // tool fingerprint, and the upstream received the CLIENT span's own trace context.
    const server = gate.exporter.getFinishedSpans().find((s) => s.kind === 1);
    expect(server?.name).toBe("tools/call gh__list_issues");
    expect(clientSpans[0]?.parentSpanContext?.spanId).toBe(server?.spanContext().spanId);
    expect(server?.attributes["ai.aatra.gate.tenant.id"]).toBe("acme");
    expect(server?.attributes["ai.aatra.gate.policy.version"]).toMatch(/^pv_/);
    expect(server?.attributes["ai.aatra.gate.tool.fingerprint"]).toMatch(/^[0-9a-f]{64}$/);
    expect(server?.attributes["ai.aatra.gate.outcome"]).toBe("passed");
    const sc = clientSpans[0]?.spanContext();
    expect((up.calls[0]?._meta as { traceparent?: string } | undefined)?.traceparent).toBe(
      `00-${sc?.traceId}-${sc?.spanId}-01`,
    );
  });
});
