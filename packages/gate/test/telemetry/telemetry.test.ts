import { parseConfig } from "@drafthold/core";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { Tracer } from "@opentelemetry/api";
import { BasicTracerProvider } from "@opentelemetry/sdk-trace-base";
import { describe, expect, it } from "vitest";
import {
  CAPTURE_LIMIT,
  captured,
  capturedResult,
  captureMode,
  TEXT_NOT_CAPTURED,
} from "../../src/telemetry/capture.ts";
import { linkTo, parseTraceparent } from "../../src/telemetry/links.ts";
import { otlpEndpoints } from "../../src/telemetry/sdk.ts";
import { SEMCONV, SPANS } from "../../src/telemetry/semconv.ts";
import { type TracedCall, tracedUpstreamCall } from "../../src/telemetry/spans.ts";

describe("M14 telemetry", () => {
  it("M14-1: every attribute key is unique and namespaced", () => {
    const keys = Object.values(SEMCONV);
    expect(new Set(keys).size).toBe(keys.length);
    for (const k of keys) expect(k).toMatch(/^(mcp|jsonrpc|gen_ai|error|ai\.aatra\.gate)\./);
    expect(Object.values(SPANS)).toEqual(["draft.decide", "draft.execute", "draft.reconcile"]);
  });

  it("M14-2: capture is nothing when off, masks secrets and paths when redacted, and is cut at the limit", () => {
    const v = { title: "x", password: "hunter2", card: { number: "4242", brand: "visa" } };
    expect(captured("off", v)).toBeUndefined();
    expect(captured("full", undefined)).toBeUndefined();
    expect(JSON.parse(captured("full", v) as string)).toEqual(v);
    const r = JSON.parse(captured("redacted", v, ["$.card.number"]) as string);
    expect(r.title).toBe("x");
    expect(r.password).not.toBe("hunter2");
    expect(r.card.number).not.toBe("4242");
    expect(r.card.brand).toBe("visa");
    const big = captured("full", { s: "a".repeat(CAPTURE_LIMIT * 2) }) as string;
    expect(big.length).toBeLessThanOrEqual(CAPTURE_LIMIT + 20);
    expect(big.endsWith("…[truncated]")).toBe(true);
  });

  it("M14-3: a tenant override wins over the default capture mode", () => {
    const c = parseConfig(
      `server: { public_url: https://g.example.com }\ndatabase_url: postgres://h/x\nobservability:\n  capture: redacted\n  redact_paths: ["$.a"]\n  tenants:\n    acme: { capture: full }\n    beta: { capture: off, redact_paths: ["$.b"] }\n`,
      {},
    );
    expect(captureMode(c, "acme")).toEqual({ mode: "full", paths: ["$.a"] });
    expect(captureMode(c, "beta")).toEqual({ mode: "off", paths: ["$.b"] });
    expect(captureMode(c, "other")).toEqual({ mode: "redacted", paths: ["$.a"] });
  });

  it("traceparent parsing, links and OTLP endpoints", () => {
    const tp = "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01";
    expect(parseTraceparent(tp)).toMatchObject({
      traceId: "0123456789abcdef0123456789abcdef",
      traceFlags: 1,
      isRemote: true,
    });
    expect(parseTraceparent(`00-${"0".repeat(32)}-0123456789abcdef-01`)).toBeNull();
    expect(parseTraceparent("garbage")).toBeNull();
    expect(linkTo(tp)).toHaveLength(1);
    expect(linkTo(null)).toEqual([]);
    expect(otlpEndpoints({})).toBeNull();
    expect(otlpEndpoints({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://c:4318/" })).toEqual({
      traces: "http://c:4318/v1/traces",
      metrics: "http://c:4318/v1/metrics",
    });
    expect(otlpEndpoints({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://t/x" })).toEqual({
      traces: "http://t/x",
      metrics: null,
    });
  });
});

describe("M14 review: telemetry never changes a call, and results are redacted", () => {
  const throwingTracer = {
    startSpan() {
      throw new Error("tracer down");
    },
    startActiveSpan() {
      throw new Error("tracer down");
    },
  } as unknown as Tracer;
  const opts = (tracer: Tracer): TracedCall => ({
    tracer,
    name: "draft.execute",
    tenantId: "t",
    draftId: "d",
    upstreamId: "u",
    tool: "x",
    creation: null,
  });
  const ok: CallToolResult = { content: [{ type: "text", text: "done" }] };

  it("M14-11: a tracer that throws, an outcome that throws, or a metric that throws never changes the result", async () => {
    let calls = 0;
    const call = async () => {
      calls++;
      return ok;
    };
    expect(await tracedUpstreamCall(opts(throwingTracer), call, () => "ok")).toBe(ok);
    const real = new BasicTracerProvider().getTracer("t");
    expect(
      await tracedUpstreamCall(
        opts(real),
        call,
        () => {
          throw new Error("outcome bug");
        },
        () => {
          throw new Error("metric bug");
        },
      ),
    ).toBe(ok);
    expect(await tracedUpstreamCall(null, call, () => "ok")).toBe(ok);
    expect(calls).toBe(3);
    // The call's own error is rethrown unchanged, whatever telemetry does.
    const boom = new Error("upstream");
    await expect(
      tracedUpstreamCall(
        opts(real),
        async () => {
          throw boom;
        },
        () => {
          throw new Error("outcome bug");
        },
      ),
    ).rejects.toBe(boom);
  });

  it("M14-2b: a captured result drops _meta; redacted mode redacts JSON text and replaces other text", () => {
    const result = {
      content: [
        { type: "text", text: JSON.stringify({ id: 7, password: "hunter2", api_key: "sk-1" }) },
        { type: "text", text: "token=abc123 for alice" },
        { type: "image", data: "...", mimeType: "image/png" },
      ],
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "u" } },
    };
    const full = capturedResult("full", result) as string;
    expect(full).not.toContain("serverInfo");
    expect(full).toContain("hunter2");
    const red = capturedResult("redacted", result) as string;
    expect(red).not.toContain("hunter2");
    expect(red).not.toContain("sk-1");
    expect(red).not.toContain("abc123");
    expect(red).toContain(TEXT_NOT_CAPTURED);
    expect(JSON.parse(red).content[0].json.id).toBe(7);
    expect(red).not.toContain("serverInfo");
    expect(capturedResult("off", result)).toBeUndefined();
  });
});
