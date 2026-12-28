import { GateError } from "@drafthold/core";
import { describe, expect, it } from "vitest";
import {
  embedMarker,
  markerFor,
  matchPath,
  probeFor,
  probeOutcome,
  readPath,
  renderTemplate,
} from "../../src/reconcile/probe.ts";

const ID = "d_0123456789ABCDEFGHIJKL";

describe("M11 markers", () => {
  it("M11-1: templates replace {draft_id} in every string, deep", () => {
    expect(
      renderTemplate({ q: '"gate:{draft_id}" in:body', n: 1, list: ["{draft_id}", 2], o: { x: "a{draft_id}b" } }, ID),
    ).toEqual({
      q: `"gate:${ID}" in:body`,
      n: 1,
      list: [ID, 2],
      o: { x: `a${ID}b` },
    });
  });

  it("M11-1: a marker is appended to a string arg, and any other value is left alone", () => {
    const m = { path: "body", format: "\n\n<!-- gate:{draft_id} -->" };
    expect(embedMarker({ title: "t", body: "Hello" }, m, ID)).toEqual({
      args: { title: "t", body: `Hello\n\n<!-- gate:${ID} -->` },
      embedded: true,
    });
    // Test change (#11): a missing arg used to be set to the marker, which on an edit replaces the stored text.
    expect(embedMarker({ title: "t" }, m, ID)).toEqual({ args: { title: "t" }, embedded: false });
    expect(embedMarker({ body: 5 }, m, ID)).toEqual({ args: { body: 5 }, embedded: false });
    expect(embedMarker({ body: "x" }, null, ID)).toEqual({ args: { body: "x" }, embedded: false });
  });

  it("M11-1: marker and probe settings are read strictly", () => {
    expect(markerFor(undefined)).toBeNull();
    expect(markerFor({ path: "body", format: "gate:{draft_id}" })).toEqual({ path: "body", format: "gate:{draft_id}" });
    for (const bad of [{ path: "body", format: "no id" }, { path: "a.b", format: "{draft_id}" }, "x"]) {
      expect(() => markerFor(bad)).toThrow(GateError);
    }
    expect(probeFor(undefined)).toBeNull();
    expect(
      probeFor({ tool: "search_issues", args: { q: "{draft_id}" }, match: "$.items[0]", authoritative: true }),
    ).toEqual({
      tool: "search_issues",
      args: { q: "{draft_id}" },
      match: "$.items[0]",
      authoritative: true,
      delaySeconds: 30,
    });
    expect(probeFor({ tool: "s", args: {}, match: "$.a" })).toMatchObject({ authoritative: false });
    for (const bad of [
      { tool: "s", args: {}, match: "items" },
      { args: {}, match: "$.a" },
      { tool: "s", match: "$.a", args: [] },
    ]) {
      expect(() => probeFor(bad)).toThrow(GateError);
    }
  });
});

describe("M11 probes", () => {
  const probe = { tool: "search_issues", args: {}, match: "$.items[0]", authoritative: true, delaySeconds: 0 };

  it("M11-2: a path reads structuredContent, or the JSON of the first text block", () => {
    expect(matchPath("$.items[0].number", { content: [], structuredContent: { items: [{ number: 7 }] } })).toBe(7);
    expect(matchPath("$.items[1]", { content: [{ type: "text", text: '{"items":["a","b"]}' }] })).toBe("b");
    expect(matchPath("$.items[0]", { content: [{ type: "text", text: "not json" }] })).toBeUndefined();
    expect(matchPath("$.a.b", { content: [], structuredContent: { a: 1 } })).toBeUndefined();
    // Review: "could not read" differs from "read, and empty".
    expect(readPath("$.items[0]", { content: [{ type: "text", text: "API rate limit exceeded" }] })).toEqual({
      readable: false,
    });
    expect(readPath("$.items[0]", { content: [], structuredContent: { message: "Validation Failed" } })).toEqual({
      readable: false,
    });
    expect(readPath("$.items[0]", { content: [], structuredContent: { items: [] } })).toEqual({
      readable: true,
      value: undefined,
    });
  });

  it("M11-2: a match is found; nothing is not_found when authoritative, else inconclusive", () => {
    expect(probeOutcome(probe, { result: { content: [], structuredContent: { items: [{ n: 1 }] } } })).toEqual({
      outcome: "found",
      evidence: { n: 1 },
    });
    expect(probeOutcome(probe, { result: { content: [], structuredContent: { items: [] } } })).toEqual({
      outcome: "not_found",
    });
    expect(
      probeOutcome({ ...probe, authoritative: false }, { result: { content: [], structuredContent: { items: [] } } }),
    ).toEqual({
      outcome: "inconclusive",
    });
  });

  it("M11-2 (review): zero and false are not a match", () => {
    for (const v of [0, false]) {
      expect(
        probeOutcome(
          { ...probe, match: "$.total_count" },
          { result: { content: [], structuredContent: { total_count: v } } },
        ),
      ).toEqual({ outcome: "not_found" });
    }
  });

  it.each([
    ["an unreadable reply", probe, { result: { content: [{ type: "text", text: "API rate limit exceeded" }] } }],
    [
      "a reply without the expected container",
      probe,
      { result: { content: [], structuredContent: { message: "Validation Failed" } } },
    ],
    ["no probe", null, { result: { content: [] } }],
    ["a probe error", probe, { error: new Error("x") }],
    ["an isError result", probe, { result: { content: [], isError: true, structuredContent: { items: [1] } } }],
  ])("M11-2: %s is inconclusive", (_l, cfg, r) => {
    expect(probeOutcome(cfg, r as never).outcome).toBe("inconclusive");
  });
});
