import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { DraftRow } from "../../src/db/repos.ts";
import { DRAFT_STATUSES, type DraftStatus } from "../../src/state/machine.ts";
import { TASKS_EXTENSION, taskView, wantsTasks } from "../../src/tiers/index.ts";

const BANNED = /\b(guaranteed|secure|prevents)\b/i;
const CAPS = "io.modelcontextprotocol/clientCapabilities";
const now = new Date("2026-11-25T10:00:00Z");
const draft = (status: DraftStatus): DraftRow =>
  ({
    id: "d_0123456789ABCDEFGHIJKL",
    status,
    createdAt: new Date("2026-11-25T09:00:00Z"),
    updatedAt: new Date("2026-11-25T09:30:00Z"),
    decideBy: new Date("2026-11-25T12:00:00Z"),
    currentRevision: 1,
  }) as DraftRow;
const URL_ = "https://gate.example.com/ui/d/d_0123456789ABCDEFGHIJKL";
const text = (r: { content?: unknown } | undefined) =>
  ((r?.content ?? []) as Array<{ text?: string }>).map((c) => c.text ?? "").join(" ");

describe("M13 tier selection", () => {
  it("M13-1: the Tasks tier only when the request's client capabilities declare the extension", () => {
    expect(wantsTasks({ [CAPS]: { extensions: { [TASKS_EXTENSION]: {} } } })).toBe(true);
    for (const e of [
      undefined,
      null,
      {},
      { [CAPS]: {} },
      { [CAPS]: { extensions: {} } },
      { [CAPS]: { extensions: { other: {} } } },
      "x",
    ]) {
      expect(wantsTasks(e)).toBe(false);
    }
  });
});

describe("M13 task status mapping", () => {
  it.each(DRAFT_STATUSES.map((s) => [s]))("M13-2: %s maps to working or completed, never input_required", (s) => {
    const v = taskView(draft(s), { url: URL_, now });
    expect(["working", "completed"]).toContain(v.status);
    expect(v).toMatchObject({
      taskId: "d_0123456789ABCDEFGHIJKL",
      pollIntervalMs: 5000,
      createdAt: "2026-11-25T09:00:00.000Z",
    });
    expect(v.statusMessage).not.toMatch(BANNED);
    expect(text(v.result)).not.toMatch(BANNED);
    // Review M13: every task carries the draft id, the link and retry_allowed false (wording rule).
    expect(v._meta).toEqual({
      "ai.aatra.gate/draft": { draft_id: "d_0123456789ABCDEFGHIJKL", approval_url: URL_, retry_allowed: false },
    });
    if (v.status === "working") {
      expect(v.statusMessage).toMatch(/Do not retry/);
      expect(v.statusMessage).toMatch(/gate_draft_status|tasks\/get/);
    }
  });

  // Changed in review: ttlMs is how long the task is kept (from creation: the decision window plus 7 days of
  // result retention), not the time left to decide, so it never reaches 0 while the task is live.
  it("M13-2: pending says awaiting approval with the link; ttl covers the whole task lifetime", () => {
    const v = taskView(draft("pending"), { url: URL_, now });
    expect(v).toMatchObject({ status: "working", ttlMs: 3 * 3600_000 + 7 * 24 * 3600_000 });
    const late = taskView(draft("executing"), { url: URL_, now: new Date("2026-11-26T10:00:00Z") });
    expect(late.ttlMs).toBe(3 * 3600_000 + 7 * 24 * 3600_000);
    expect(v.statusMessage).toContain(URL_);
    expect(v.statusMessage).toMatch(/NOT been executed/);
  });

  it("M13-2: changes requested carries the comment and how to revise", () => {
    const v = taskView(draft("changes_requested"), { url: URL_, comment: "Add the component", now });
    expect(v.status).toBe("working");
    expect(v.statusMessage).toContain("Add the component");
    expect(v.statusMessage).toContain("gate_revise_draft");
  });

  it("M13-2: succeeded completes with the stored result; without one, a text result that it ran", () => {
    const stored = { content: [{ type: "text", text: "called create_issue" }] };
    expect(taskView(draft("succeeded"), { url: URL_, result: stored, now })).toMatchObject({
      status: "completed",
      result: stored,
    });
    const r = taskView(draft("reconciled_succeeded"), { url: URL_, now });
    expect(r.status).toBe("completed");
    expect(r.result?.isError).toBeFalsy();
    expect(text(r.result)).toMatch(/confirmed afterwards/);
    const s = taskView(draft("succeeded"), { url: URL_, now });
    expect(text(s.result)).toMatch(/was executed/);
    expect(text(s.result)).not.toMatch(/confirmed afterwards/);
    // A stored result is returned for a failed draft too (the upstream's own error).
    const err = { content: [{ type: "text", text: "refused by upstream" }], isError: true };
    expect(taskView(draft("failed"), { url: URL_, result: err, now }).result).toEqual(err);
  });

  it.each(["rejected", "expired", "withdrawn", "abandoned", "reconciled_failed", "failed"] as const)(
    "M13-2: %s completes with an isError result",
    (s) => {
      const v = taskView(draft(s), { url: URL_, now });
      expect(v.status).toBe("completed");
      expect(v.result?.isError).toBe(true);
      expect(text(v.result)).toMatch(
        s === "failed" ? /did not complete/ : /NOT|not run|may have run|did not take effect/,
      );
    },
  );

  it.each(["unknown", "executing"] as const)("M13-2: %s is working and says it may have run and not to retry", (s) => {
    const v = taskView(draft(s), { url: URL_, now });
    expect(v.status).toBe("working");
    expect(v.statusMessage).toMatch(/[Dd]o not retry/);
    expect(v.statusMessage).toMatch(/may have run/);
  });
});

describe("M13 agent skill", () => {
  it("M13-10: the shipped skill teaches the draft contract without banned words", () => {
    const skill = readFileSync(resolve(import.meta.dirname, "../../skills/agent-drafthold/SKILL.md"), "utf8");
    expect(skill).toMatch(/^---\nname: agent-drafthold\ndescription: /);
    for (const s of [
      "NOT executed",
      "Do not retry",
      "gate_draft_status",
      "gate_draft_wait",
      "gate_revise_draft",
      "gate_withdraw_draft",
    ]) {
      expect(skill).toContain(s);
    }
    expect(skill).not.toMatch(BANNED);
  });
});
