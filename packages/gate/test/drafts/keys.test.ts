import { describe, expect, it } from "vitest";
import type { Principal } from "../../src/auth/index.ts";
import { dedupeKey, validateArgs } from "../../src/drafts/index.ts";

const alice: Principal = { tenantId: "acme", agentId: "bot", userId: "alice", authKind: "jwt" };
const base = { principal: alice, upstreamId: "gh", tool: "create_issue", argsHash: "a".repeat(64) };
const at = (iso: string) => new Date(iso);

describe("M7 dedupe keys", () => {
  it("M7-15: a tool-call id wins over the fingerprint and ignores the time bucket", () => {
    const k1 = dedupeKey({ ...base, toolCallId: "call_1", now: at("2026-11-25T10:00:00Z") });
    const k2 = dedupeKey({ ...base, toolCallId: "call_1", now: at("2026-11-25T12:00:00Z") });
    expect(k1).toMatch(/^tc:[0-9a-f]{64}$/);
    expect(k2).toBe(k1);
    expect(dedupeKey({ ...base, toolCallId: "call_2", now: at("2026-11-25T10:00:00Z") })).not.toBe(k1);
  });

  it("M7-15: without a usable tool-call id the key is a fingerprint in a 10-minute bucket", () => {
    const k = (now: string, over: Partial<typeof base> = {}, toolCallId?: unknown) =>
      dedupeKey({ ...base, ...over, toolCallId, now: at(now) });
    const a = k("2026-11-25T10:00:00Z");
    expect(a).toMatch(/^fp:[0-9a-f]{64}$/);
    expect(k("2026-11-25T10:09:59.999Z")).toBe(a);
    expect(k("2026-11-25T10:10:00Z")).not.toBe(a);
    for (const bad of ["", "x".repeat(257), 42, null, { id: 1 }] as unknown[])
      expect(k("2026-11-25T10:00:00Z", {}, bad)).toBe(a);
    expect(k("2026-11-25T10:00:00Z", { argsHash: "b".repeat(64) })).not.toBe(a);
    expect(k("2026-11-25T10:00:00Z", { tool: "close_issue" })).not.toBe(a);
    expect(k("2026-11-25T10:00:00Z", { upstreamId: "gl" })).not.toBe(a);
    expect(k("2026-11-25T10:00:00Z", { principal: { ...alice, userId: "bob" } })).not.toBe(a);
    expect(k("2026-11-25T10:00:00Z", { principal: { ...alice, userId: null } })).not.toBe(a);
    expect(k("2026-11-25T10:00:00Z", { principal: { ...alice, agentId: "ops" } })).not.toBe(a);
  });
});

describe("M7 argument validation", () => {
  const schema = {
    type: "object",
    properties: { title: { type: "string" }, n: { type: "integer" } },
    required: ["title"],
    additionalProperties: false,
  };

  it("M7-16: valid args pass", () => {
    expect(validateArgs(schema, { title: "x", n: 2 })).toEqual({ ok: true });
  });

  it("M7-16: invalid args fail with a path in the message", () => {
    const r = validateArgs(schema, { n: "two" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("invalid_arguments");
      expect(r.message).toMatch(/title|\/n/);
    }
    expect(validateArgs(schema, { title: "x", extra: 1 }).ok).toBe(false);
  });

  it("M7-16: a schema that cannot be compiled is a refusal, not a pass", () => {
    const r = validateArgs({ type: "object", properties: { a: { type: "no-such-type" } } }, { a: 1 });
    expect(r).toMatchObject({ ok: false, code: "invalid_schema" });
  });

  it("M7-16: two different schemas with the same $id are each checked against their own content", () => {
    const open = { $id: "urn:shared", type: "object" };
    const strict = { $id: "urn:shared", type: "object", required: ["amount"] };
    expect(validateArgs(open, {}).ok).toBe(true);
    expect(validateArgs(strict, {}).ok).toBe(false);
    expect(validateArgs(open, {}).ok).toBe(true);
    // A property named $id is a name, not a keyword, and is kept.
    const named = { type: "object", properties: { $id: { type: "string" } }, required: ["$id"] };
    expect(validateArgs(named, { $id: "x" }).ok).toBe(true);
    expect(validateArgs(named, {}).ok).toBe(false);
  });

  it("M7-16: a draft-07 schema is honoured", () => {
    const d7 = { $schema: "http://json-schema.org/draft-07/schema#", ...schema };
    expect(validateArgs(d7, { title: "x" })).toEqual({ ok: true });
    expect(validateArgs(d7, {}).ok).toBe(false);
  });
});
