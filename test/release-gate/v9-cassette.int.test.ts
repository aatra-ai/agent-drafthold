// Release gate V9 (M16 D4, case 5): a real Claude Code session, recorded by `pnpm record:v9` as the JSON-RPC
// traffic between it and the V9 gate, replayed offline against a fresh V9 gate. Every response must match the
// recording once draft ids and timestamps are mapped: the same tier, ids and wording reach the client.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startV9Gate, V9_AGENT, type V9Gate } from "../../packages/gate/test/fakes/v9-gate.ts";

interface Exchange {
  session: number;
  request: { method: string; path: string; headers: Record<string, string>; body: string };
  response: { status: number; headers: Record<string, string>; body: string };
}
interface Cassette {
  recorded_with: string;
  draft: string;
  exchanges: Exchange[];
}

const cassette = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "cassettes/claude-code.json"), "utf8"),
) as Cassette;
const DRAFT_ID = /d_[A-Za-z0-9_-]{20,}/g;
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g;

/** The JSON-RPC message in a response body, plain JSON or one SSE `data:` line. */
function message(body: string): unknown {
  const m = body.match(/^data: (.*)$/m);
  return JSON.parse(m ? (m[1] as string) : body);
}

/** Timestamps and the server version differ run to run; the rest must not. */
function normalise(text: string): unknown {
  const j = JSON.parse(text.replace(ISO, "<time>")) as { result?: { _meta?: Record<string, { version?: string }> } };
  const info = j.result?._meta?.["io.modelcontextprotocol/serverInfo"];
  if (info) info.version = "<version>";
  return j;
}

let v9: V9Gate;
const map = new Map<string, string>(); // recorded draft id -> replayed draft id
const replayed: Array<{ exchange: Exchange; status: number; body: string }> = [];

beforeAll(async () => {
  v9 = await startV9Gate();
  let session = 1;
  for (const e of cassette.exchanges) {
    if (e.session !== session) {
      // Between sessions the reviewer approved the draft, as during recording.
      const id = map.get(cassette.draft);
      if (!id) throw new Error("the recorded draft was never created on replay");
      await v9.approve(id);
      await v9.waitFor(id, ["succeeded"]);
      session = e.session;
    }
    const body = e.request.body.replace(DRAFT_ID, (d) => map.get(d) ?? d);
    const r = await fetch(new URL(e.request.path, v9.url), {
      method: e.request.method,
      headers: { ...e.request.headers, authorization: `Bearer ${V9_AGENT}` },
      ...(body ? { body } : {}),
    });
    const text = await r.text();
    // New draft ids are paired, in order of first appearance, with the recording's unmapped ones.
    const seen = [...new Set(text.match(DRAFT_ID) ?? [])].filter((d) => ![...map.values()].includes(d));
    const want = [...new Set(e.response.body.match(DRAFT_ID) ?? [])].filter((d) => !map.has(d));
    seen.forEach((d, i) => {
      const w = want[i];
      if (w) map.set(w, d);
    });
    replayed.push({ exchange: e, status: r.status, body: text });
  }
}, 120_000);

afterAll(async () => {
  await v9?.close();
});

describe("V9 client matrix: recorded Claude Code session", () => {
  it(`V9 cassette (${cassette.recorded_with}): every response matches the recording`, () => {
    expect(replayed).toHaveLength(cassette.exchanges.length);
    const back = new Map([...map].map(([rec, now]) => [now, rec]));
    for (const [i, r] of replayed.entries()) {
      const label = `exchange ${i}: ${r.exchange.request.headers["mcp-method"]} ${r.exchange.request.headers["mcp-name"] ?? ""}`;
      expect(r.status, label).toBe(r.exchange.response.status);
      const got = JSON.stringify(message(r.body)).replace(DRAFT_ID, (d) => back.get(d) ?? d);
      const want = JSON.stringify(message(r.exchange.response.body));
      expect(normalise(got), label).toEqual(normalise(want));
    }
  });

  it("V9 cassette: Claude Code gets the text tier and the write reaches the upstream once, after approval", async () => {
    const id = map.get(cassette.draft) as string;
    const row = await v9.db.owner.query<{ tier: string; status: string }>(
      "SELECT tier, status FROM drafts WHERE id = $1",
      [id],
    );
    // Claude Code lists the Tasks extension in server/discover but not on tools/call, so it gets text.
    expect(row.rows).toEqual([{ tier: "text", status: "succeeded" }]);
    expect(v9.up.calls.filter((c) => c.name === "create_issue")).toHaveLength(1);
  });
});
