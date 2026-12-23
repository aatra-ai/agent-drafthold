import { describe, expect, it } from "vitest";
import { draftCreatedResult, META_TOOLS, refusalResult } from "../../src/server/index.ts";
import { correctableResult, failureResult, metaResult } from "../../src/server/text.ts";

const BANNED = /\b(guaranteed|secure|prevents)\b/i;

function text(r: { content: unknown }): string {
  return (r.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join(" ");
}

describe("M6 model-facing text", () => {
  it.each([
    [
      "a deny with a reason",
      { ruleId: "no-deletes", reason: "Deleting repositories is not allowed here", kind: "deny" as const },
    ],
    ["a deny without a reason", { ruleId: "guard", kind: "deny" as const }],
    ["a call that needs approval", { ruleId: "issues-draft", kind: "needs_approval" as const }],
  ])("M6-17: %s says it was not run, names the rule, and sets retry_allowed false", (_l, r) => {
    const res = refusalResult(r);
    expect(res.isError).toBe(true);
    const t = text(res);
    expect(t).toMatch(/not run/i);
    expect(t).toContain(r.ruleId);
    expect(t).not.toMatch(BANNED);
    expect(res.structuredContent).toMatchObject({ denied: true, rule_id: r.ruleId, retry_allowed: false });
  });

  it("M6-17: an operator reason with a forbidden word is replaced by the fixed reason", () => {
    const t = text(refusalResult({ ruleId: "r", reason: "This prevents data loss", kind: "deny" }));
    expect(t).not.toMatch(BANNED);
    expect(t).toContain("does not allow it");
  });

  it.each([false, true])("M7-17: a draft reply (replay %s) follows the wording rule", (replay) => {
    const id = "d_0123456789ABCDEFGHIJKL";
    const url = `https://gate.example.com/ui/d/${id}`;
    const res = draftCreatedResult({
      id,
      tool: "gh__create_issue",
      decideBy: new Date("2026-11-28T10:00:00Z"),
      url,
      replay,
    });
    expect(res.isError).toBeFalsy();
    const t = text(res);
    expect(t).toContain("NOT been executed");
    expect(t).toContain(id);
    expect(t).toContain(url);
    expect(t).toContain("gate_draft_status");
    expect(t).toMatch(/Do not retry/);
    expect(t).not.toMatch(BANNED);
    // Test change (M15 real-agent finding): the message is in structuredContent too, `executed: false` is
    // explicit, and `result: created|replay` became `draft: new|existing` (it read as the tool's own result).
    expect(res.structuredContent).toEqual({
      message: t,
      draft_id: id,
      status: "pending_approval",
      executed: false,
      retry_allowed: false,
      approval_url: url,
      decide_by: "2026-11-28T10:00:00.000Z",
      tool: "gh__create_issue",
      draft: replay ? "existing" : "new",
    });
  });

  it.each(["withdrawn", "rejected", "expired"])(
    "M7-17: a replay of a %s draft says it will not run, not that it needs approval",
    (status) => {
      const id = "d_0123456789ABCDEFGHIJKL";
      const res = draftCreatedResult({ id, tool: "t", decideBy: new Date(), url: "u", replay: true, status });
      const t = text(res);
      expect(t).toContain(status);
      expect(t).toMatch(/will not run/);
      expect(t).not.toMatch(/must approve/);
      expect(t).not.toMatch(BANNED);
      expect(res.structuredContent).toMatchObject({ status, retry_allowed: false });
    },
  );

  it("M6-12: the five meta-tools are listed with underscore names and none can approve", () => {
    expect(META_TOOLS.map((t) => t.name)).toEqual([
      "gate_draft_status",
      "gate_draft_wait",
      "gate_list_my_drafts",
      "gate_withdraw_draft",
      "gate_revise_draft",
    ]);
    for (const t of META_TOOLS) expect(t.name).not.toMatch(/approve|reject|decide/);
    const ro = Object.fromEntries(META_TOOLS.map((t) => [t.name, t.annotations?.readOnlyHint]));
    expect(ro).toMatchObject({ gate_draft_status: true, gate_draft_wait: true, gate_list_my_drafts: true });
    expect(ro.gate_withdraw_draft).toBe(false);
    expect(ro.gate_revise_draft).toBe(false);
  });
});

describe("M15 real-agent finding: structured replies carry the words", () => {
  // Claude Code shows the model only structuredContent when it is present, so the safety wording must be there.
  const created = draftCreatedResult({
    id: "d_0123456789ABCDEFGHIJKL",
    url: "https://g.example.com/ui/d/d_0123456789ABCDEFGHIJKL",
    decideBy: new Date("2026-11-28T00:00:00Z"),
    tool: "gh__create_issue",
    replay: false,
  });
  const replayed = draftCreatedResult({
    id: "d_0123456789ABCDEFGHIJKL",
    url: "https://g.example.com/ui/d/d_0123456789ABCDEFGHIJKL",
    decideBy: new Date("2026-11-28T00:00:00Z"),
    tool: "gh__create_issue",
    replay: true,
    status: "pending",
  });

  it("M15-17: every gate reply puts its message in structuredContent, word for word", () => {
    const all = [
      created,
      replayed,
      refusalResult({ ruleId: "no-deletes", reason: "Not allowed", kind: "deny" }),
      failureResult("unavailable"),
      correctableResult("invalid_arguments", "Fix the title."),
      metaResult("Draft x is pending. It has NOT been executed.", { status: "pending" }),
    ];
    for (const r of all) {
      const text = (r.content[0] as { text: string }).text;
      expect((r.structuredContent as { message?: string }).message).toBe(text);
    }
  });

  it("M15-17: a held call says plainly that nothing ran, with no field that reads as the tool's result", () => {
    const s = created.structuredContent as Record<string, unknown>;
    expect(s.message).toMatch(/NOT been executed/);
    expect(s.message).toMatch(/Do not retry/);
    expect(s).not.toHaveProperty("result");
    expect(s).toMatchObject({ draft: "new", executed: false, retry_allowed: false, status: "pending_approval" });
    expect(replayed.structuredContent).toMatchObject({ draft: "existing", executed: false });
    // The message comes first, so a client that prints the object shows it first.
    expect(Object.keys(s)[0]).toBe("message");
  });
});
