// Release gate V9 (M16 D4): the gate a real Claude Code session is recorded against, and the same gate the
// cassette is replayed against. Both sides must build it identically, so the recorder
// (packages/gate/dev/v9-cassette.record.ts) and the replay test (test/release-gate/v9-cassette.int.test.ts) import it from here.
import { createHash } from "node:crypto";
import { parseConfig } from "@drafthold/core";
import { seedBareTenant } from "../catalog/helpers.ts";
import { startTestGate, type TestGate } from "../server/harness.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";
import { type FakeUpstream, fakeTool, startFakeUpstream } from "./upstream.ts";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** The agent token for the V9 gate. Test-only; never valid anywhere else. */
export const V9_AGENT = ["dh", "v9CassetteAgentToken0123456789abcdefghijklm"].join("_");
const V9_REV = ["dha", "v9CassetteApproverToken0123456789abcdefghij"].join("_");

/** The issues `tracker__list_issues` returns. Fixed, so the recorded and replayed reads match. */
export const V9_ISSUES = [
  { number: 41, title: "Login button does nothing on Safari", state: "open" },
  { number: 42, title: "Export to CSV drops the last row", state: "open" },
];

/** A running V9 gate. */
export interface V9Gate {
  readonly url: string;
  readonly db: TestDb;
  readonly up: FakeUpstream;
  readonly gate: TestGate;
  /** Approves revision `revision` of a draft as the reviewer, through the decision API. */
  approve(draftId: string, revision?: number): Promise<void>;
  /** Waits until the draft reaches one of these statuses (or throws after `ms`). */
  waitFor(draftId: string, statuses: string[], ms?: number): Promise<string>;
  close(): Promise<void>;
}

/** Starts the V9 gate: tenant `acme`, a `tracker` upstream with one read and one write tool, and an executor. */
export async function startV9Gate(): Promise<V9Gate> {
  const db = await createTestDb();
  const up = await startFakeUpstream([
    fakeTool("list_issues", {
      description: "List open issues in the tracker.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),
    fakeTool("create_issue", {
      description: "Create an issue in the tracker.",
      inputSchema: {
        type: "object",
        properties: { title: { type: "string" }, body: { type: "string" } },
        required: ["title"],
      },
    }),
  ]);
  up.setCallHandler((name) =>
    name === "list_issues"
      ? { content: [{ type: "text", text: JSON.stringify(V9_ISSUES) }] }
      : { content: [{ type: "text", text: JSON.stringify({ number: 43, url: "https://tracker.example/issues/43" }) }] },
  );
  await seedBareTenant(db.app, "acme");
  const gate = await startTestGate(
    db.app,
    parseConfig(
      `server:
  public_url: http://localhost:8080
database_url: postgres://h/db
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${sha(V9_AGENT)}" } }
approvers:
  - { id: rev, tenant: acme, user_id: rev, auth: { kind: bearer, token_hash: "${sha(V9_REV)}" } }
upstreams:
  - { id: tracker, tenant: acme, transport: http, url: "${up.url}", auth: { mode: none }, trust: trusted }
policies:
  - { id: reads-pass, match: { annotations: { readOnlyHint: true }, upstream_trust: trusted }, action: auto }
  - { id: issues-draft, match: { tool: tracker__create_issue }, action: draft }
`,
      {},
    ),
    undefined,
    { executor: { ownerUrl: db.ownerUrl } },
  );
  const base = gate.url.replace(/\/mcp$/, "");
  const status = async (id: string) =>
    (await db.owner.query<{ status: string }>("SELECT status FROM drafts WHERE id = $1", [id])).rows[0]?.status;
  return {
    url: gate.url,
    db,
    up,
    gate,
    async approve(draftId, revision = 1) {
      const r = await fetch(`${base}/api/drafts/${draftId}/decision`, {
        method: "POST",
        headers: { authorization: `Bearer ${V9_REV}`, "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve", revision, decision_id: `v9-${draftId}-${revision}` }),
      });
      if (!r.ok) throw new Error(`approve ${draftId}: HTTP ${r.status} ${await r.text()}`);
    },
    async waitFor(draftId, statuses, ms = 30_000) {
      const end = Date.now() + ms;
      for (;;) {
        const s = await status(draftId);
        if (s && statuses.includes(s)) return s;
        if (Date.now() > end) throw new Error(`draft ${draftId} is ${s}, wanted ${statuses.join("|")}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    },
    async close() {
      await gate.close();
      await up.close();
      await db.drop();
    },
  };
}
