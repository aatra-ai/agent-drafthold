import { GateError } from "@drafthold/core";
import { describe, expect, it } from "vitest";
import { type Principal, RUN_ID_HEADER, RUN_ID_META_KEY, resolveRunId } from "../../src/index.ts";

const alice: Principal = Object.freeze({ tenantId: "acme", agentId: "bot", userId: "alice", authKind: "bearer" });
const other: Principal = Object.freeze({ tenantId: "acme", agentId: "ops", userId: null, authKind: "bearer" });

describe("run id", () => {
  it("M3-13: the names are the documented ones", () => {
    expect(RUN_ID_META_KEY).toBe("ai.aatra.gate/run_id");
    expect(RUN_ID_HEADER).toBe("drafthold-run-id");
  });

  it("M3-13: _meta wins over the header and the conversation key", () => {
    expect(
      resolveRunId({
        principal: alice,
        meta: { [RUN_ID_META_KEY]: "run-meta" },
        header: "run-header",
        conversationKey: "s1",
      }),
    ).toEqual({ runId: "run-meta", source: "meta" });
  });

  it("M3-13: the header is used when _meta has no run id", () => {
    expect(resolveRunId({ principal: alice, meta: { other: 1 }, header: "run-header", conversationKey: "s1" })).toEqual(
      {
        runId: "run-header",
        source: "header",
      },
    );
  });

  it("M3-13: a conversation key gives a stable id per tenant and agent", () => {
    const a = resolveRunId({ principal: alice, conversationKey: "s1" });
    expect(a.source).toBe("conversation");
    expect(a.runId).toMatch(/^r_[A-Za-z0-9_-]{22}$/);
    expect(resolveRunId({ principal: alice, conversationKey: "s1" }).runId).toBe(a.runId);
    expect(resolveRunId({ principal: other, conversationKey: "s1" }).runId).not.toBe(a.runId);
    expect(resolveRunId({ principal: alice, conversationKey: "s2" }).runId).not.toBe(a.runId);
  });

  it("M3-13 (code review 5): the conversation-derived id is sha256 of the JSON array [tenant, agent, user, key], base64url, 22 chars", async () => {
    const { createHash } = await import("node:crypto");
    const id = (parts: unknown[]) =>
      `r_${createHash("sha256").update(JSON.stringify(parts)).digest("base64url").slice(0, 22)}`;
    expect(resolveRunId({ principal: alice, conversationKey: "s1" }).runId).toBe(id(["acme", "bot", "alice", "s1"]));
    expect(resolveRunId({ principal: { ...alice, userId: null }, conversationKey: "s1" }).runId).toBe(
      id(["acme", "bot", null, "s1"]),
    );
    // Delegated users of one agent get different runs.
    expect(resolveRunId({ principal: { ...alice, userId: "bob" }, conversationKey: "s1" }).runId).not.toBe(
      id(["acme", "bot", "alice", "s1"]),
    );
  });

  it("M3-13 (code review 5): NUL characters in the user or key cannot make two runs collide", () => {
    const a = resolveRunId({ principal: { ...alice, userId: "u\0k1" }, conversationKey: "k2" }).runId;
    const b = resolveRunId({ principal: { ...alice, userId: "u" }, conversationKey: "k1\0k2" }).runId;
    expect(a).not.toBe(b);
  });

  it("M3-13: with nothing to go on, a random id is generated", () => {
    const a = resolveRunId({ principal: alice });
    const b = resolveRunId({ principal: alice, meta: null, header: null, conversationKey: null });
    expect(a.source).toBe("generated");
    expect(a.runId).toMatch(/^r_[0-9A-Za-z]{22}$/);
    expect(b.runId).not.toBe(a.runId);
  });

  it.each([
    ["a non-string meta run id", { meta: { [RUN_ID_META_KEY]: 42 } }],
    ["a meta run id with a space", { meta: { [RUN_ID_META_KEY]: "run 1" } }],
    ["a meta run id over 128 chars", { meta: { [RUN_ID_META_KEY]: "a".repeat(129) } }],
    ["a header with a newline", { header: "run\n1" }],
  ])("M3-13: %s is invalid_argument", (_label, input) => {
    let err: unknown;
    try {
      resolveRunId({ principal: alice, ...input });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GateError);
    expect((err as GateError).code).toBe("invalid_argument");
    expect((err as GateError).expose).toBe(true);
  });

  it("M3-13 (review 1): an empty header counts as absent, like an empty conversation key", () => {
    expect(resolveRunId({ principal: alice, header: "", conversationKey: "s1" }).source).toBe("conversation");
  });

  it.each([[""], [null], [undefined]])(
    "M3-13 (code review 2): a meta run id of %j counts as absent, like an empty header",
    (v) => {
      expect(resolveRunId({ principal: alice, meta: { [RUN_ID_META_KEY]: v }, header: "h" })).toEqual({
        runId: "h",
        source: "header",
      });
    },
  );

  it("M3-13: an inherited property is not a run id", () => {
    const meta = Object.create({ [RUN_ID_META_KEY]: "from-prototype" });
    expect(resolveRunId({ principal: alice, meta, header: "h" })).toEqual({ runId: "h", source: "header" });
  });

  it("M3-13: a run id of exactly 128 allowed characters is accepted", () => {
    const id = "aZ09._:-".repeat(16);
    expect(resolveRunId({ principal: alice, header: id }).runId).toBe(id);
  });

  it("M3-14: the result holds only runId and source, and the principal is untouched", () => {
    const before = structuredClone(alice);
    for (const input of [
      { meta: { [RUN_ID_META_KEY]: "run-1", tenant_id: "globex", agent_id: "ops", user_id: "mallory" } },
      { header: "run-2" },
      { conversationKey: "s1" },
      {},
    ]) {
      const r = resolveRunId({ principal: alice, ...input });
      expect(Object.keys(r).sort()).toEqual(["runId", "source"]);
    }
    expect(alice).toEqual(before);
  });
});
