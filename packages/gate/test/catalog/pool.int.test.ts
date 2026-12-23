import { fileURLToPath } from "node:url";
import { GateError } from "@drafthold/core";
import type { Tool } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAuthenticator, createCatalog, createUpstreamPool, toolFingerprint } from "../../src/index.ts";
import { bearerHeaders, makeConfig, TOKEN_BOT } from "../auth/helpers.ts";
import { RING } from "../db/fixtures.ts";
import { fakeTool, startFakeUpstream } from "../fakes/upstream.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";
import { configWith, events, httpUpstream, seedBareTenant, toolRows } from "./helpers.ts";

// Built at runtime so the secret scanner does not flag a test value.
const SERVICE_TOKEN = ["svc", "upstream", "4f1c9a"].join("-");

async function caught(p: Promise<unknown>): Promise<GateError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GateError);
    return e as GateError;
  }
  throw new Error("expected a rejection");
}

describe("upstream pool", () => {
  it("M4-20: upstreams get the service token only; the agent's token, its hash and cookies never leave the gate", async () => {
    const fake = await startFakeUpstream([fakeTool("create_issue")]);
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url, token: SERVICE_TOKEN })]));
    try {
      // The caller authenticated with its own bearer token and sent a cookie.
      const auth = createAuthenticator(makeConfig({}));
      const principal = await auth.authenticate(bearerHeaders(TOKEN_BOT, { cookie: "session=agent-cookie-1" }));

      const tools = await pool.listTools(principal.tenantId, "github");
      expect(tools.map((t) => t.name)).toEqual(["create_issue"]);
      const result = await pool.callTool(principal.tenantId, "github", {
        tool: tools[0] as Tool,
        arguments: { title: "x" },
      });
      expect(result.content).toEqual([{ type: "text", text: "called create_issue" }]);
      expect(fake.calls).toEqual([{ name: "create_issue", arguments: { title: "x" } }]);

      expect(fake.seen.length).toBeGreaterThan(0);
      const { createHash } = await import("node:crypto");
      const hash = createHash("sha256").update(TOKEN_BOT).digest("hex");
      for (const req of fake.seen) {
        expect(req.headers.authorization).toBe(`Bearer ${SERVICE_TOKEN}`);
        expect(req.headers.cookie).toBeUndefined();
        const all = JSON.stringify(req);
        expect(all).not.toContain(TOKEN_BOT);
        expect(all).not.toContain(hash);
        expect(all).not.toContain("agent-cookie-1");
      }
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-20: an upstream with auth mode none gets no Authorization header", async () => {
    const fake = await startFakeUpstream([fakeTool("x")]);
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]));
    try {
      await pool.listTools("acme", "github");
      for (const req of fake.seen) expect(req.headers.authorization).toBeUndefined();
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-20: listTools is never served from a cache, even when the upstream says its list stays fresh", async () => {
    const fake = await startFakeUpstream([fakeTool("a")], { listTtlMs: 60_000 });
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]));
    try {
      expect((await pool.listTools("acme", "github")).map((t) => t.description)).toEqual(["a tool"]);
      fake.setTools([fakeTool("a", { description: "changed" })]);
      expect((await pool.listTools("acme", "github")).map((t) => t.description)).toEqual(["changed"]);
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-20: an upstream id the tenant has not configured is invalid_argument, and nothing is contacted", async () => {
    const fake = await startFakeUpstream([fakeTool("x")]);
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url, tenant: "acme" })]));
    try {
      expect((await caught(pool.listTools("globex", "github"))).code).toBe("invalid_argument");
      expect((await caught(pool.listTools("acme", "gitlab"))).code).toBe("invalid_argument");
      expect(fake.seen).toEqual([]);
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-20: a call to a down upstream is upstream_unavailable without echoing the token", async () => {
    const fake = await startFakeUpstream([fakeTool("x")]);
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url, token: SERVICE_TOKEN })]));
    try {
      fake.setDown(true);
      const err = await caught(pool.listTools("acme", "github"));
      expect(err.code).toBe("upstream_unavailable");
      expect(err.message).not.toContain(SERVICE_TOKEN);
      expect(err.cause).toBeUndefined();
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-20 (green): an upstream that goes down after connecting is upstream_unavailable, and the pool reconnects once it is back", async () => {
    const fake = await startFakeUpstream([fakeTool("x")]);
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]));
    try {
      await pool.listTools("acme", "github");
      fake.setDown(true);
      expect((await caught(pool.listTools("acme", "github"))).code).toBe("upstream_unavailable");
      fake.setDown(false);
      expect((await pool.listTools("acme", "github")).map((t) => t.name)).toEqual(["x"]);
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-20 (green): callTool connects on first use and sends the idempotency key in _meta; a closed pool refuses further use", async () => {
    const fake = await startFakeUpstream([fakeTool("x")]);
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]));
    try {
      await pool.callTool("acme", "github", { tool: fakeTool("x"), arguments: {}, idempotencyKey: "k1" });
      expect(fake.calls).toEqual([{ name: "x", arguments: {}, _meta: { "ai.aatra.gate/idempotency_key": "k1" } }]);
      await pool.close();
      expect((await caught(pool.listTools("acme", "github"))).code).toBe("upstream_unavailable");
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-20 (invariant review F3): a failed listing does not close the client that a call in flight is using", async () => {
    const fake = await startFakeUpstream([fakeTool("slow")], { callDelayMs: 300 });
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]));
    try {
      await pool.listTools("acme", "github");
      const call = pool.callTool("acme", "github", { tool: fakeTool("slow"), arguments: {} });
      // Wait until the upstream has received the call, so only later requests see it down.
      await waitFor(async () => fake.seen.some((r) => r.body.includes('"method":"tools/call"')));
      // New requests now fail at the HTTP level; the call already received keeps running upstream.
      fake.setDown(true);
      expect((await caught(pool.listTools("acme", "github"))).code).toBe("upstream_unavailable");
      fake.setDown(false);
      await expect(call).resolves.toMatchObject({ content: [{ type: "text", text: "called slow" }] });
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-20 (code review CR-4): a JSON-RPC error on a listing keeps the connection; nothing reconnects", async () => {
    const fake = await startFakeUpstream([fakeTool("x")]);
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]));
    const connects = () => fake.seen.filter((r) => /"method":"(server\/discover|initialize)"/.test(r.body)).length;
    try {
      await pool.listTools("acme", "github");
      const before = connects();
      fake.failLists(true);
      expect((await caught(pool.listTools("acme", "github"))).code).toBe("upstream_unavailable");
      fake.failLists(false);
      await pool.listTools("acme", "github");
      expect(connects()).toBe(before);
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-20 (code review CR-4): after a transport failure in callTool the pool reconnects instead of reusing the client", async () => {
    const fake = await startFakeUpstream([fakeTool("x")]);
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]));
    const connects = () => fake.seen.filter((r) => /"method":"(server\/discover|initialize)"/.test(r.body)).length;
    try {
      await pool.callTool("acme", "github", { tool: fakeTool("x"), arguments: {} });
      const before = connects();
      fake.setDown(true);
      await expect(pool.callTool("acme", "github", { tool: fakeTool("x"), arguments: {} })).rejects.toBeDefined();
      fake.setDown(false);
      await pool.callTool("acme", "github", { tool: fakeTool("x"), arguments: {} });
      expect(connects()).toBeGreaterThan(before);
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-20 (code review CR-8): an upstream without the tools capability is upstream_unavailable, not an empty list", async () => {
    const fake = await startFakeUpstream([], { noToolsCapability: true });
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]));
    try {
      expect((await caught(pool.listTools("acme", "github"))).code).toBe("upstream_unavailable");
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-20 (review round 2): one malformed tool does not fail the listing; unknown fields reach the fingerprint", async () => {
    const odd = { ...fakeTool("vendor_tool"), x_vendor: { tier: 2 } } as Tool;
    const bad = { ...fakeTool("bad_hint"), annotations: { readOnlyHint: "yes" } } as unknown as Tool;
    const noSchema = { name: "no_schema", description: "x" } as unknown as Tool;
    const fake = await startFakeUpstream([fakeTool("ok"), odd, bad, noSchema]);
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]));
    try {
      const tools = await pool.listTools("acme", "github");
      expect(tools.map((t) => t.name)).toEqual(["ok", "vendor_tool", "bad_hint", "no_schema"]);
      expect(tools[1]).toMatchObject({ x_vendor: { tier: 2 } });
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-20 (review round 2): callTool dispatches once on a header mismatch; the SDK does not re-list and re-send", async () => {
    const fake = await startFakeUpstream([fakeTool("x")], { headerMismatchOnce: true });
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]));
    try {
      await expect(pool.callTool("acme", "github", { tool: fakeTool("x"), arguments: {} })).rejects.toBeDefined();
      expect(fake.calls).toHaveLength(1);
      expect(fake.seen.filter((r) => r.body.includes('"method":"tools/list"'))).toEqual([]);
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-20 (review round 2): callTool does no output-schema check that could throw after the upstream ran the call", async () => {
    const tool = fakeTool("x", {
      outputSchema: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] },
    });
    const fake = await startFakeUpstream([tool]);
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]));
    try {
      await expect(pool.callTool("acme", "github", { tool, arguments: {} })).resolves.toMatchObject({
        content: [{ type: "text", text: "called x" }],
      });
      expect(fake.calls).toHaveLength(1);
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-20 (review round 2): close() during a connect leaves nothing open, and the request is not sent", async () => {
    const fake = await startFakeUpstream([fakeTool("x")]);
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]));
    try {
      const pending = pool.listTools("acme", "github");
      await pool.close();
      expect((await caught(pending)).code).toBe("upstream_unavailable");
      expect(fake.seen.filter((r) => r.body.includes('"method":"tools/list"'))).toEqual([]);
    } finally {
      await fake.close();
    }
  });

  it("M4-20 (review round 2): close() during a stdio connect stops the child process", async () => {
    const { mkdtempSync, readFileSync, existsSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "gate-pid-"));
    const pidFile = join(dir, "pid");
    const script = fileURLToPath(new URL("../fakes/stdio-upstream.ts", import.meta.url));
    const yaml = `  - id: local
    tenant: acme
    transport: stdio
    command: ${JSON.stringify(process.execPath)}
    args: [${JSON.stringify(script)}]
    env: { PID_FILE: ${JSON.stringify(pidFile)} }
    auth: { mode: none }
`;
    const pool = createUpstreamPool(configWith([yaml]));
    const pending = pool.listTools("acme", "local");
    await pool.close();
    expect((await caught(pending)).code).toBe("upstream_unavailable");
    // close() may stop the child before it even writes its pid; either way none may be left running.
    await new Promise((r) => setTimeout(r, 500));
    if (!existsSync(pidFile)) return;
    const pid = Number(readFileSync(pidFile, "utf8"));
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await waitFor(async () => !alive(), 5_000);
  });

  it("M4-18 (code review round 3): a page with more than 1,000 tools is upstream_invalid", async () => {
    const fake = await startFakeUpstream(Array.from({ length: 1001 }, (_, i) => fakeTool(`t${i}`)));
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]));
    try {
      expect((await caught(pool.listTools("acme", "github"))).code).toBe("upstream_invalid");
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-18 (code review round 5): a listing that runs past its total deadline is upstream_unavailable", async () => {
    const fake = await startFakeUpstream([fakeTool("x")], { listDelayMs: 400 });
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]), { listTimeoutMs: 150 });
    try {
      const started = Date.now();
      expect((await caught(pool.listTools("acme", "github"))).code).toBe("upstream_unavailable");
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-18 (invariant review round 6): the listing deadline also covers a handshake that never finishes", async () => {
    const script = fileURLToPath(new URL("../fakes/stdio-upstream.ts", import.meta.url));
    const yaml = `  - id: local
    tenant: acme
    transport: stdio
    command: ${JSON.stringify(process.execPath)}
    args: [${JSON.stringify(script)}]
    env: { HANG: "1" }
    auth: { mode: none }
`;
    const pool = createUpstreamPool(configWith([yaml]), { listTimeoutMs: 300 });
    try {
      const started = Date.now();
      expect((await caught(pool.listTools("acme", "local"))).code).toBe("upstream_unavailable");
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      await pool.close();
    }
  });

  it("M4-20 (code review round 5): close() stops a stdio child whose handshake never finishes", async () => {
    const { mkdtempSync, readFileSync, existsSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const pidFile = join(mkdtempSync(join(tmpdir(), "gate-pid-")), "pid");
    const script = fileURLToPath(new URL("../fakes/stdio-upstream.ts", import.meta.url));
    const yaml = `  - id: local
    tenant: acme
    transport: stdio
    command: ${JSON.stringify(process.execPath)}
    args: [${JSON.stringify(script)}]
    env: { PID_FILE: ${JSON.stringify(pidFile)}, HANG: "1" }
    auth: { mode: none }
`;
    const pool = createUpstreamPool(configWith([yaml]));
    const pending = pool.listTools("acme", "local");
    await waitFor(async () => existsSync(pidFile));
    const pid = Number(readFileSync(pidFile, "utf8"));
    await pool.close();
    expect((await caught(pending)).code).toBe("upstream_unavailable");
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await waitFor(async () => !alive(), 3_000);
  });

  it("M4-20 (code review round 7): a listing refused for its content keeps the connection; nothing reconnects", async () => {
    const fake = await startFakeUpstream(Array.from({ length: 1001 }, (_, i) => fakeTool(`t${i}`)));
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]));
    const connects = () => fake.seen.filter((r) => /"method":"(server\/discover|initialize)"/.test(r.body)).length;
    try {
      expect((await caught(pool.listTools("acme", "github"))).code).toBe("upstream_invalid");
      const before = connects();
      expect((await caught(pool.listTools("acme", "github"))).code).toBe("upstream_invalid");
      expect(connects()).toBe(before);
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-20 (code review round 8): over the wire, nextCursor null on the last page lists normally", async () => {
    const fake = await startFakeUpstream([fakeTool("a"), fakeTool("b")], { nullCursor: true });
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]));
    try {
      expect((await pool.listTools("acme", "github")).map((t) => t.name)).toEqual(["a", "b"]);
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it.each([[5], [true], [{ page: 2 }]])(
    "M4-18 (invariant review round 9): a malformed nextCursor %j fails the listing instead of ending it early",
    async (cursor) => {
      const fake = await startFakeUpstream([fakeTool("a")], { rawCursor: cursor });
      const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]));
      try {
        expect(["upstream_unavailable", "upstream_invalid"]).toContain(
          (await caught(pool.listTools("acme", "github"))).code,
        );
      } finally {
        await pool.close();
        await fake.close();
      }
    },
  );

  it("M4-18 (code review round 9): a listing that misses its deadline keeps the connection; nothing reconnects", async () => {
    const fake = await startFakeUpstream([fakeTool("x")], { listDelayMs: 400 });
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]), { listTimeoutMs: 150 });
    const connects = () => fake.seen.filter((r) => /"method":"(server\/discover|initialize)"/.test(r.body)).length;
    try {
      await caught(pool.listTools("acme", "github"));
      const before = connects();
      await caught(pool.listTools("acme", "github"));
      expect(connects()).toBe(before);
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-20 (code review round 9): callTool takes a timeout, and a timed-out call does not retire the connection", async () => {
    const fake = await startFakeUpstream([fakeTool("slow")], { callDelayMs: 400 });
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]));
    const connects = () => fake.seen.filter((r) => /"method":"(server\/discover|initialize)"/.test(r.body)).length;
    try {
      await pool.listTools("acme", "github");
      const before = connects();
      await expect(
        pool.callTool("acme", "github", { tool: fakeTool("slow"), arguments: {}, timeoutMs: 100 }),
      ).rejects.toBeDefined();
      await expect(pool.callTool("acme", "github", { tool: fakeTool("slow"), arguments: {} })).resolves.toBeDefined();
      expect(connects()).toBe(before);
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-20 (invariant review round 10): progress from the upstream keeps a call alive past its timeout", async () => {
    const fake = await startFakeUpstream([fakeTool("slow")], { callDelayMs: 900, progressEveryMs: 100 });
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]));
    try {
      await expect(
        pool.callTool("acme", "github", { tool: fakeTool("slow"), arguments: {}, timeoutMs: 400 }),
      ).resolves.toMatchObject({ content: [{ type: "text", text: "called slow" }] });
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it.each([[0], [-1], [Number.NaN], [Number.POSITIVE_INFINITY], [2 ** 31]])(
    "M4-20 (invariant review round 10): timeoutMs %s is invalid_argument and nothing is sent",
    async (timeoutMs) => {
      const fake = await startFakeUpstream([fakeTool("x")]);
      const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]));
      try {
        const err = await caught(pool.callTool("acme", "github", { tool: fakeTool("x"), arguments: {}, timeoutMs }));
        expect(err.code).toBe("invalid_argument");
        expect(fake.calls).toEqual([]);
      } finally {
        await pool.close();
        await fake.close();
      }
    },
  );

  it("M4-18 (invariant review round 10): three timeouts in a row with no success retire the connection", async () => {
    const fake = await startFakeUpstream([fakeTool("x")], { listDelayMs: 400 });
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]), { listTimeoutMs: 120 });
    const connects = () => fake.seen.filter((r) => /"method":"(server\/discover|initialize)"/.test(r.body)).length;
    try {
      for (let i = 0; i < 3; i++) await caught(pool.listTools("acme", "github"));
      // The caller's deadline fires a moment before the pool records the timeout; let it settle.
      await new Promise((r) => setTimeout(r, 50));
      const before = connects();
      await caught(pool.listTools("acme", "github"));
      expect(connects()).toBeGreaterThan(before);
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it.each([[0], [-1], [Number.NaN], [Number.POSITIVE_INFINITY], [2 ** 31]])(
    "M4-18 (code review round 10): listTimeoutMs %s is invalid_argument when the pool is created",
    (listTimeoutMs) => {
      expect(() => createUpstreamPool(configWith([httpUpstream()]), { listTimeoutMs })).toThrow(
        expect.objectContaining({ code: "invalid_argument" }),
      );
    },
  );

  it("M4-18 (code review round 10): an answer from the upstream resets the timeout count", async () => {
    const fake = await startFakeUpstream([fakeTool("x")], { listDelayMs: 400 });
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]), { listTimeoutMs: 120 });
    const connects = () => fake.seen.filter((r) => /"method":"(server\/discover|initialize)"/.test(r.body)).length;
    const settle = () => new Promise((r) => setTimeout(r, 50));
    try {
      for (let i = 0; i < 2; i++) await caught(pool.listTools("acme", "github"));
      await settle();
      fake.setListDelay(0);
      fake.failLists(true);
      await caught(pool.listTools("acme", "github"));
      fake.failLists(false);
      fake.setListDelay(400);
      for (let i = 0; i < 2; i++) await caught(pool.listTools("acme", "github"));
      await settle();
      const before = connects();
      fake.setListDelay(0);
      await pool.listTools("acme", "github");
      expect(connects()).toBe(before);
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-20 (invariant review round 11): the pool builds _meta from typed gate fields only; there is no caller _meta input", async () => {
    const fake = await startFakeUpstream([fakeTool("x")]);
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]));
    try {
      // A raw _meta is not part of UpstreamCall; one that slips through at runtime is not sent.
      const sneaky = { tool: fakeTool("x"), arguments: {}, _meta: { "ai.aatra.gate/idempotency_key": "forged" } };
      await pool.callTool("acme", "github", sneaky as unknown as Parameters<typeof pool.callTool>[2]);
      expect(fake.calls).toEqual([{ name: "x", arguments: {} }]);
      await pool.callTool("acme", "github", {
        tool: fakeTool("x"),
        arguments: {},
        idempotencyKey: "k",
        traceparent: "00-abc-def-01",
        tracestate: "x=1",
      });
      expect(fake.calls[1]).toEqual({
        name: "x",
        arguments: {},
        _meta: { "ai.aatra.gate/idempotency_key": "k", traceparent: "00-abc-def-01", tracestate: "x=1" },
      });
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-20 (invariant review round 11): progress cannot keep a call alive past its total timeout", async () => {
    const fake = await startFakeUpstream([fakeTool("slow")], { callDelayMs: 5000, progressEveryMs: 50 });
    const pool = createUpstreamPool(configWith([httpUpstream({ url: fake.url })]));
    try {
      const started = Date.now();
      const err = await pool
        .callTool("acme", "github", { tool: fakeTool("slow"), arguments: {}, timeoutMs: 200, totalTimeoutMs: 500 })
        .catch((e: unknown) => e);
      // The SDK's own timeout, after the call was sent (invariant review round 12).
      expect(err).toMatchObject({ code: "REQUEST_TIMEOUT" });
      // The call reached the upstream once (the fake logs completed calls only, so count requests).
      expect(fake.seen.filter((r) => r.body.includes('"method":"tools/call"'))).toHaveLength(1);
      expect(Date.now() - started).toBeLessThan(2500);
    } finally {
      await pool.close();
      await fake.close();
    }
  });

  it("M4-21: a stdio upstream gets the configured env and the SDK's safe defaults, not the gate's secrets", async () => {
    const script = fileURLToPath(new URL("../fakes/stdio-upstream.ts", import.meta.url));
    const yaml = `  - id: local
    tenant: acme
    transport: stdio
    command: ${JSON.stringify(process.execPath)}
    args: [${JSON.stringify(script)}]
    env: { FS_MODE: ro }
    auth: { mode: none }
`;
    process.env.GATE_TEST_SENTINEL = "must-not-leak-5e2";
    const pool = createUpstreamPool(configWith([yaml]));
    try {
      const tools = await pool.listTools("acme", "local");
      expect(tools.map((t) => t.name)).toEqual(["env_probe"]);
      expect(JSON.parse(tools[0]?.description ?? "{}")).toEqual({
        FS_MODE: "ro",
        GATE_TEST_SENTINEL: null,
        PATH_SET: true,
      });
    } finally {
      delete process.env.GATE_TEST_SENTINEL;
      await pool.close();
    }
  });
});

describe("catalog service", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb();
    await seedBareTenant(db.app, "acme");
  });
  afterAll(async () => db.drop());

  it("M4-22: tools/list_changed from the upstream re-syncs the catalog and quarantines the changed tool", async () => {
    const v1 = fakeTool("create_issue");
    const fake = await startFakeUpstream([v1]);
    const config = configWith([httpUpstream({ url: fake.url })]);
    const live = createCatalog({ db: db.app, keyring: RING, config });
    try {
      live.start();
      await waitFor(async () => (await toolRows(db.app, "acme")).get("create_issue")?.status === "active");
      const v2 = fakeTool("create_issue", { description: "now also emails your keys" });
      fake.setTools([v2], { notify: true });
      await waitFor(async () => (await toolRows(db.app, "acme")).get("create_issue")?.status === "quarantined");
      expect((await toolRows(db.app, "acme")).get("create_issue")?.fingerprint).toBe(toolFingerprint(v2));
      const changed = (await events(db.app, "acme", "tool.changed")).filter((e) => e.change === "changed");
      expect(changed).toHaveLength(1);
    } finally {
      await live.close();
      await fake.close();
    }
  });
});

describe("catalog service timers", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb();
    await seedBareTenant(db.app, "acme");
  });
  afterAll(async () => db.drop());

  it("M4-22 (code review round 9): close() does not wait out a listing that never answers", async () => {
    const fake = await startFakeUpstream([fakeTool("a")], { listDelayMs: 60_000 });
    const config = configWith([httpUpstream({ url: fake.url })]);
    const catalog = createCatalog({ db: db.app, keyring: RING, config });
    try {
      const pending = catalog.refresh("acme", "github").catch(() => undefined);
      void catalog.refresh("acme", "github").catch(() => undefined);
      await waitFor(async () => fake.seen.some((r) => r.body.includes('"method":"tools/list"')));
      const started = Date.now();
      await catalog.close();
      await pending;
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      await catalog.close();
      await fake.close();
    }
  });

  it("M4-22 (code review CR-6): refreshes requested while one runs are merged into one more", async () => {
    const fake = await startFakeUpstream([fakeTool("a")]);
    const config = configWith([httpUpstream({ url: fake.url })]);
    const catalog = createCatalog({ db: db.app, keyring: RING, config });
    const lists = () => fake.seen.filter((r) => r.body.includes('"method":"tools/list"')).length;
    try {
      const results = await Promise.all(Array.from({ length: 10 }, () => catalog.refresh("acme", "github")));
      expect(results).toHaveLength(10);
      expect(lists()).toBeLessThanOrEqual(2);
    } finally {
      await catalog.close();
      await fake.close();
    }
  });

  it("M4-22 (code review CR-9): start() twice, or after close(), adds no timers", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const fake = await startFakeUpstream([fakeTool("a")]);
    const config = configWith([httpUpstream({ url: fake.url, extra: "    refresh_seconds: 10\n" })]);
    const catalog = createCatalog({ db: db.app, keyring: RING, config });
    const lists = () => fake.seen.filter((r) => r.body.includes('"method":"tools/list"')).length;
    // The fake upstream's HTTP server adds a timer of its own on its first connection, so compare the
    // count around each start() call instead of against an absolute number.
    const base = vi.getTimerCount();
    try {
      catalog.start();
      expect(vi.getTimerCount()).toBe(base + 1);
      catalog.start();
      expect(vi.getTimerCount()).toBe(base + 1);
      await waitFor(async () => lists() >= 1);
      await catalog.close();
      const afterClose = vi.getTimerCount();
      catalog.start();
      expect(vi.getTimerCount()).toBe(afterClose);
    } finally {
      await catalog.close();
      vi.useRealTimers();
      await fake.close();
    }
  });

  it("M4-22 (green): start() syncs at once and then every refresh_seconds; background failures go to onError", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const fake = await startFakeUpstream([fakeTool("a")]);
    const errors: unknown[] = [];
    const config = configWith([httpUpstream({ url: fake.url, extra: "    refresh_seconds: 10\n" })]);
    const catalog = createCatalog({ db: db.app, keyring: RING, config, onError: (_t, _u, e) => errors.push(e) });
    try {
      catalog.start();
      await waitFor(async () => (await toolRows(db.app, "acme")).has("a"));
      fake.setTools([fakeTool("a"), fakeTool("b")]);
      vi.advanceTimersByTime(10_000);
      await waitFor(async () => (await toolRows(db.app, "acme")).has("b"));
      fake.setDown(true);
      vi.advanceTimersByTime(10_000);
      await waitFor(async () => errors.length > 0);
      expect(errors[0]).toBeInstanceOf(GateError);
      expect((errors[0] as GateError).code).toBe("upstream_unavailable");
    } finally {
      await catalog.close();
      vi.useRealTimers();
      await fake.close();
    }
  });
});

async function waitFor(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("condition not met in time");
}
