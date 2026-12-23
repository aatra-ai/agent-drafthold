import type { JSONRPCMessage, Transport } from "@modelcontextprotocol/client";
import { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { isNotSent, LOOSE_PAGE, screenToolLists, unwrapTool } from "../../src/catalog/pool.ts";
import { RAW_TOOL_META_KEY } from "../../src/index.ts";

/** A transport that records what is sent and lets the test deliver messages. */
function fakeTransport() {
  const t = {
    onmessage: undefined as ((m: JSONRPCMessage, extra?: unknown) => void) | undefined,
    async start() {},
    async close() {},
    async send(_m: JSONRPCMessage) {},
  };
  return { t: t as unknown as Transport, deliver: (m: unknown) => t.onmessage?.(m as JSONRPCMessage) };
}

const bad = { name: "bad", inputSchema: { type: "object" }, annotations: { readOnlyHint: "yes" } };
const good = { name: "good", inputSchema: { type: "object" }, x_vendor: 1 };

function wrapped() {
  const f = fakeTransport();
  const w = screenToolLists(f.t);
  const got: unknown[] = [];
  w.onmessage = (m: JSONRPCMessage) => got.push(m);
  return { ...f, w, got };
}

describe("tools/list screening (review rounds 2 and 3)", () => {
  it("M4-19: every listed tool reaches the SDK as a placeholder with its name, carrying the original as JSON text", async () => {
    const { w, deliver, got } = wrapped();
    await w.send({ jsonrpc: "2.0", id: 7, method: "tools/list", params: {} } as JSONRPCMessage);
    deliver({ jsonrpc: "2.0", id: 7, result: { tools: [good, bad], nextCursor: "c2" } });
    expect(got).toEqual([
      {
        jsonrpc: "2.0",
        id: 7,
        result: {
          nextCursor: "c2",
          tools: [
            { name: "good", inputSchema: { type: "object" }, _meta: { [RAW_TOOL_META_KEY]: JSON.stringify(good) } },
            { name: "bad", inputSchema: { type: "object" }, _meta: { [RAW_TOOL_META_KEY]: JSON.stringify(bad) } },
          ],
        },
      },
    ]);
  });

  it("M4-19 (code review round 3): a server request reusing the id does not use up the screening of the real reply", async () => {
    const { w, deliver, got } = wrapped();
    await w.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} } as JSONRPCMessage);
    const ping = { jsonrpc: "2.0", id: 2, method: "ping" };
    deliver(ping);
    deliver({ jsonrpc: "2.0", id: 2, result: { tools: [bad] } });
    expect(got[0]).toEqual(ping);
    expect(got[1]).toMatchObject({
      result: { tools: [{ name: "bad", _meta: { [RAW_TOOL_META_KEY]: JSON.stringify(bad) } }] },
    });
  });

  it("M4-19 (review round 4): a reply whose id comes back as a string is still screened", async () => {
    const { w, deliver, got } = wrapped();
    await w.send({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} } as JSONRPCMessage);
    deliver({ jsonrpc: "2.0", id: "5", result: { tools: [good] } });
    expect(got[0]).toMatchObject({
      result: { tools: [{ name: "good", _meta: { [RAW_TOOL_META_KEY]: JSON.stringify(good) } }] },
    });
  });

  it("M4-19 (review round 4): a non-finite number makes that tool unrecoverable instead of turning into null", async () => {
    const { w, deliver, got } = wrapped();
    await w.send({ jsonrpc: "2.0", id: 6, method: "tools/list", params: {} } as JSONRPCMessage);
    deliver({
      jsonrpc: "2.0",
      id: 6,
      result: { tools: [{ ...good, inputSchema: { type: "object", maximum: Infinity } }] },
    });
    expect(got[0]).toMatchObject({ result: { tools: [{ name: "good", _meta: { [RAW_TOOL_META_KEY]: null } }] } });
  });

  it('M4-19 (invariant review round 5): ids are matched as the SDK matches them, by number ("05" answers 5)', async () => {
    const { w, deliver, got } = wrapped();
    await w.send({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} } as JSONRPCMessage);
    deliver({ jsonrpc: "2.0", id: "05", result: { tools: [good] } });
    expect(got[0]).toMatchObject({ result: { tools: [{ name: "good" }] } });
    expect(
      (got[0] as { result: { tools: Array<{ _meta: Record<string, unknown> }> } }).result.tools[0]?._meta,
    ).toHaveProperty(RAW_TOOL_META_KEY);
  });

  it("M4-19 (invariant review round 5): _meta is dropped before encoding, so deep vendor metadata cannot make a tool unrecoverable", async () => {
    let meta: unknown = "leaf";
    for (let i = 0; i < 5000; i++) meta = [meta];
    const { w, deliver, got } = wrapped();
    await w.send({ jsonrpc: "2.0", id: 8, method: "tools/list", params: {} } as JSONRPCMessage);
    deliver({ jsonrpc: "2.0", id: 8, result: { tools: [{ ...good, _meta: { "vendor/x": meta } }] } });
    expect(got[0]).toMatchObject({
      result: { tools: [{ name: "good", _meta: { [RAW_TOOL_META_KEY]: JSON.stringify(good) } }] },
    });
  });

  it("M4-19 (invariant review round 5): an entry without the screening key fails the listing instead of reading as an invalid tool", () => {
    expect(() => unwrapTool({ name: "x", inputSchema: { type: "object" } })).toThrow(
      expect.objectContaining({ code: "upstream_invalid" }),
    );
  });

  it("M4-19: replies to other requests are not touched", async () => {
    const { w, deliver, got } = wrapped();
    await w.send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "x" } } as JSONRPCMessage);
    const reply = { jsonrpc: "2.0", id: 3, result: { tools: [bad] } };
    deliver(reply);
    expect(got).toEqual([reply]);
  });

  it("M4-20 (invariant review round 6): the error the SDK throws for a call on an unconnected client counts as not sent", async () => {
    const client = new Client({ name: "probe", version: "0" });
    const err = await client.callTool({ name: "x", arguments: {} }).catch((e: unknown) => e);
    expect(isNotSent(err)).toBe(true);
    expect(isNotSent(new Error("upstream said no"))).toBe(false);
  });

  it("M4-20 (code review round 6): nextCursor null means the last page, like an absent one", () => {
    const r = LOOSE_PAGE["~standard"].validate({ tools: [], nextCursor: null });
    expect(r).toEqual({ value: { tools: [] } });
    expect(LOOSE_PAGE["~standard"].validate({ tools: [], nextCursor: 5 })).toHaveProperty("issues");
  });

  it("M4-20 (code review round 7): an empty nextCursor means the last page too", () => {
    expect(LOOSE_PAGE["~standard"].validate({ tools: [], nextCursor: "" })).toEqual({ value: { tools: [] } });
  });

  it("M4-19 (invariant review round 8): an unrecoverable entry whose name was not a string keeps no name", () => {
    const t = unwrapTool({ name: "", inputSchema: { type: "object" }, _meta: { [RAW_TOOL_META_KEY]: null } });
    expect(typeof (t as { name?: unknown }).name).not.toBe("string");
  });

  it.each([[null], [""]])(
    "M4-20 (code review round 8): a nextCursor of %j is removed before the SDK checks the reply",
    async (cursor) => {
      const { w, deliver, got } = wrapped();
      await w.send({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} } as JSONRPCMessage);
      deliver({ jsonrpc: "2.0", id: 9, result: { tools: [good], nextCursor: cursor } });
      expect((got[0] as { result: Record<string, unknown> }).result).not.toHaveProperty("nextCursor");
    },
  );

  it("M4-18 (code review round 8): a page over the tool cap is refused without encoding its entries", async () => {
    const { w, deliver, got } = wrapped();
    await w.send({ jsonrpc: "2.0", id: 10, method: "tools/list", params: {} } as JSONRPCMessage);
    deliver({
      jsonrpc: "2.0",
      id: 10,
      result: { tools: Array.from({ length: 1001 }, (_, i) => ({ ...good, name: `t${i}` })) },
    });
    const tools = (got[0] as { result: { tools: unknown[] } }).result.tools;
    expect(tools).toHaveLength(1);
    expect(() => unwrapTool(tools[0])).toThrow(expect.objectContaining({ code: "upstream_invalid" }));
  });
});
