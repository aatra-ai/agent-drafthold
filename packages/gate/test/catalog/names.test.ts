import { describe, expect, it } from "vitest";
import { gatedToolName, parseGatedToolName } from "../../src/index.ts";

describe("gated tool names", () => {
  it("M4-4: upstream id and tool name join with __ and parse back", () => {
    expect(gatedToolName("github", "create_issue")).toBe("github__create_issue");
    expect(parseGatedToolName("github__create_issue")).toEqual({ upstreamId: "github", toolName: "create_issue" });
  });

  it("M4-4: a tool name holding __ or dots and dashes round-trips (split at the first __)", () => {
    for (const tool of ["a__b", "files.read", "x-y", "__lead", "trail__"]) {
      const gated = gatedToolName("my-up", tool);
      expect(gated).toBe(`my-up__${tool}`);
      expect(parseGatedToolName(gated as string)).toEqual({ upstreamId: "my-up", toolName: tool });
    }
  });

  it.each([
    ["gate_draft_status"],
    ["github"],
    ["github_create_issue"],
    ["GitHub__x"],
    ["git_hub__x"],
    ["__x"],
    ["github__"],
    [""],
  ])("M4-4: %j is not a gated name", (name) => {
    expect(parseGatedToolName(name)).toBeNull();
  });

  it("M4-5: the gated name may be 128 characters, not 129", () => {
    const tool126 = "t".repeat(128 - "gh__".length);
    expect(gatedToolName("gh", tool126)).toHaveLength(128);
    expect(gatedToolName("gh", `${tool126}x`)).toBeNull();
    expect(parseGatedToolName(`gh__${tool126}x`)).toBeNull();
  });

  it.each([[""], ["create issue"], ["a/b"], ["ü"], ["a​b"], ["x:y"]])("M4-5: tool name %j is rejected", (tool) => {
    expect(gatedToolName("github", tool)).toBeNull();
  });

  it.each([["GitHub"], ["git_hub"], ["1github"], [""], ["g".repeat(33)]])("M4-5: upstream id %j is rejected", (id) => {
    expect(gatedToolName(id, "x")).toBeNull();
  });

  it("M4-4 (code review round 6): the reserved upstream ids gate and gate-* never name an upstream tool", () => {
    expect(gatedToolName("gate", "draft_status")).toBeNull();
    expect(gatedToolName("gate-x", "y")).toBeNull();
    expect(parseGatedToolName("gate__draft_status")).toBeNull();
    expect(parseGatedToolName("gate-x__y")).toBeNull();
  });
});
