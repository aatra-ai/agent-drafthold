import { GateError } from "@drafthold/core";
import { ProtocolError, SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import {
  classifyOutcome,
  downstreamRef,
  injectIdempotency,
  injectionFor,
  refPathFor,
} from "../../src/executor/outcome.ts";

describe("M10 outcome mapping", () => {
  it("M10-1: a result is succeeded, and isError true is failed", () => {
    expect(classifyOutcome({ result: { content: [{ type: "text", text: "ok" }] } })).toEqual({ status: "succeeded" });
    expect(classifyOutcome({ result: { content: [{ type: "text", text: "no" }], isError: true } })).toMatchObject({
      status: "failed",
      error: { code: "tool_error" },
    });
  });

  it("M10-1: the upstream's JSON-RPC error is failed; a connection never made is failed and not sent", () => {
    expect(classifyOutcome({ error: new ProtocolError(-32602, "bad params") })).toEqual({
      status: "failed",
      error: { code: "-32602", message: "bad params" },
    });
    expect(classifyOutcome({ error: new GateError("upstream_unavailable", "down") })).toMatchObject({
      status: "failed",
      error: { reason: "not_sent" },
    });
  });

  it("M20-9: a refused sign-in is failed as unauthorized; one that is missing or changed was not sent", () => {
    for (const code of ["connection_required", "connection_changed"] as const) {
      expect(classifyOutcome({ error: new GateError(code, "x") })).toMatchObject({
        status: "failed",
        error: { code, reason: "not_sent" },
      });
    }
    expect(classifyOutcome({ error: new GateError("upstream_unauthorized", "x") })).toMatchObject({
      status: "failed",
      error: { code: "upstream_unauthorized", reason: "unauthorized" },
    });
  });

  it.each([
    ["a local SDK timeout", () => new SdkError(SdkErrorCode.RequestTimeout, "timed out")],
    ["a closed connection", () => new SdkError(SdkErrorCode.ConnectionClosed, "closed")],
    ["an unexpected error", () => new TypeError("boom")],
    ["a non-error value", () => "weird"],
  ])("M10-1: %s is unknown", (_l, make) => {
    expect(classifyOutcome({ error: make() }).status).toBe("unknown");
  });
});

describe("M10 idempotency injection", () => {
  const key = "k".repeat(64);
  it("M10-2: none leaves args alone; meta returns the key; arg sets the named field", () => {
    expect(injectIdempotency({ mode: "none" }, { a: 1 }, key)).toEqual({ args: { a: 1 } });
    expect(injectIdempotency({ mode: "meta" }, { a: 1 }, key)).toEqual({ args: { a: 1 }, metaKey: key });
    const arg = injectIdempotency({ mode: "arg", name: "request_id" }, { a: 1 }, key);
    expect(arg).toEqual({ args: { a: 1, request_id: key } });
  });

  it("M10-2: config is read strictly; header and unknown modes are refused", () => {
    expect(injectionFor(undefined)).toEqual({ mode: "none" });
    expect(injectionFor({ mode: "meta" })).toEqual({ mode: "meta" });
    expect(injectionFor({ mode: "arg", name: "request_id" })).toEqual({ mode: "arg", name: "request_id" });
    for (const bad of [{ mode: "header", name: "Idempotency-Key" }, { mode: "arg" }, { mode: "magic" }, "meta"]) {
      expect(() => injectionFor(bad)).toThrow(GateError);
    }
  });
});

describe("M10 downstream reference (AUD-2)", () => {
  it("M10-17: a configured path reads the result's structuredContent; absent is null", () => {
    const r = { content: [], structuredContent: { number: 42, issue: { url: "https://x/1" } } };
    expect(downstreamRef(refPathFor("$.number"), r)).toBe("42");
    expect(downstreamRef(refPathFor("$.issue.url"), r)).toBe("https://x/1");
    expect(downstreamRef(refPathFor("$.missing"), r)).toBeNull();
    expect(downstreamRef(refPathFor(undefined), r)).toBeNull();
    expect(downstreamRef(refPathFor("$.issue"), r)).toBeNull();
    expect(downstreamRef(refPathFor("$.number"), { content: [] })).toBeNull();
    expect(downstreamRef(refPathFor("$.s"), { content: [], structuredContent: { s: "x".repeat(500) } })?.length).toBe(
      200,
    );
  });

  it("M10-17: a malformed path is refused", () => {
    for (const bad of ["number", "$..a", "$.a[0]", 7, "$."]) expect(() => refPathFor(bad)).toThrow(GateError);
  });
});
