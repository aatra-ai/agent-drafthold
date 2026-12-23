import { describe, expect, it } from "vitest";
import {
  dueInfo,
  eventSentence,
  formatTime,
  relativeTime,
  riskOf,
  statusInfo,
  summaryOf,
  toolLabel,
} from "../src/index.ts";

const BANNED = /guarantee|secure|prevents/i;

describe("M9b plain language", () => {
  it("M9b-3: each side-effect class has a plain label, an explanation and a tone", () => {
    expect(riskOf("read-only", {})).toMatchObject({ label: "Reads data", tone: "neutral", hints: [] });
    expect(riskOf("write-idempotent", {})).toMatchObject({ label: "Changes data · safe to repeat", tone: "warning" });
    expect(riskOf("write-non-idempotent", {})).toMatchObject({
      label: "Changes data · not safe to repeat",
      tone: "warning",
    });
    expect(riskOf("destructive", {})).toMatchObject({ label: "Deletes or overwrites", tone: "danger" });
    expect(riskOf("external-communication", {})).toMatchObject({ label: "Sends outside", tone: "danger" });
    expect(riskOf("something-new", {})).toMatchObject({ label: "something-new", tone: "warning" });
  });

  it("M9b-3: annotation hints are shown as the tool's own unverified claims", () => {
    const r = riskOf("write-idempotent", {
      destructiveHint: true,
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(r.hints).toEqual([
      "The tool says it is destructive.",
      "The tool says it only reads.",
      "The tool says it is safe to repeat.",
      "The tool says it stays inside its own system.",
    ]);
    expect(riskOf("read-only", { openWorldHint: true }).hints).toEqual(["The tool says it reaches outside systems."]);
    for (const h of r.hints) expect(h).toMatch(/^The tool says/);
  });

  it("M9b-4: audit events read as sentences, with You for the viewer", () => {
    const e = (event: string, actorType: string, actorId: string, payload: unknown = {}) => ({
      event,
      actorType,
      actorId,
      payload,
    });
    expect(eventSentence(e("draft.created", "agent", "claude", { decision: { rule_id: "default" } }), "you")).toBe(
      "Agent claude proposed this call (held by rule default)",
    );
    expect(eventSentence(e("draft.approved", "approver", "you", { revision: 2, edited: true }), "you")).toBe(
      "You approved revision 2 after editing it",
    );
    expect(eventSentence(e("draft.approved", "approver", "ann", { revision: 1 }), "you")).toBe(
      "ann approved revision 1",
    );
    expect(eventSentence(e("draft.changes_requested", "approver", "you"), "you")).toBe("You requested changes");
    expect(eventSentence(e("exec.started", "system", "w1", { attempt: 2 }), "you")).toBe(
      "The gate sent it to the tool (attempt 2)",
    );
    expect(eventSentence(e("reconcile.probe", "system", "w1", { outcome: "found" }), null)).toBe(
      "The gate asked the tool what happened: it ran",
    );
    expect(eventSentence(e("reconcile.resolved", "approver", "you", { to: "reconciled_failed" }), "you")).toBe(
      "You recorded the outcome: it did not take effect",
    );
    expect(eventSentence(e("policy.changed", "system", "x"), null)).toBe("policy.changed");
  });

  it("M9b-4: every event sentence avoids overclaiming words", () => {
    const events = [
      "call.passed",
      "call.denied",
      "draft.created",
      "draft.replayed",
      "draft.edited",
      "draft.revised",
      "draft.changes_requested",
      "draft.approved",
      "draft.rejected",
      "draft.expired",
      "draft.withdrawn",
      "draft.lapsed",
      "draft.blocked_tool_changed",
      "exec.started",
      "exec.succeeded",
      "exec.failed",
      "exec.unknown",
      "reconcile.probe",
      "reconcile.resolved",
      "reconcile.abandoned",
    ];
    for (const ev of events) {
      const s = eventSentence({ event: ev, actorType: "agent", actorId: "a", payload: {} }, null);
      expect(s, ev).not.toBe(ev);
      expect(s, ev).not.toMatch(BANNED);
    }
  });

  it("M9b-5: the summary is the first short string field by preference, truncated", () => {
    expect(summaryOf({ body: "long body", title: "Fix login" })).toBe("Fix login");
    expect(summaryOf({ to: "a@b.c", subject: "Hello\nmore" })).toBe("Hello");
    expect(summaryOf({ amount: 5, repo: "x/y" }, { properties: { amount: {}, repo: {} } })).toBe("x/y");
    expect(summaryOf({ title: "a".repeat(200) })).toBe(`${"a".repeat(119)}…`);
    expect(summaryOf({ amount: 5, title: "  " })).toBeNull();
    // Review M9b: truncation counts characters, so an emoji is never split.
    const s = summaryOf({ title: `${"a".repeat(118)}😀😀😀` });
    expect(s).toBe(`${"a".repeat(118)}😀…`);
    expect(summaryOf(null)).toBeNull();
    expect(summaryOf(["x"])).toBeNull();
  });

  it("every status has a label and an explanation without overclaiming", () => {
    for (const s of [
      "pending",
      "changes_requested",
      "withdrawn",
      "rejected",
      "expired",
      "approved",
      "approval_lapsed",
      "blocked_tool_changed",
      "executing",
      "succeeded",
      "failed",
      "unknown",
      "reconciled_succeeded",
      "reconciled_failed",
      "abandoned",
    ]) {
      const i = statusInfo(s);
      expect(i.label, s).not.toBe(s);
      expect(i.explain, s).not.toBe("");
      expect(`${i.label} ${i.explain}`, s).not.toMatch(BANNED);
    }
    // Before a draft runs, the explanation says nothing has run.
    for (const s of ["pending", "changes_requested", "approval_lapsed", "blocked_tool_changed"])
      expect(statusInfo(s).explain).toMatch(/nothing ran|Nothing has run/);
    expect(statusInfo("unknown").explain).toMatch(/may or may not have run/);
  });

  it("tool names, times and due dates read naturally", () => {
    expect(toolLabel("tracker__create_issue")).toEqual({ display: "Create issue", upstream: "tracker" });
    expect(toolLabel("gh__createPullRequest")).toEqual({ display: "Create pull request", upstream: "gh" });
    expect(toolLabel("plain")).toEqual({ display: "Plain", upstream: "" });
    expect(formatTime("2026-11-25T12:06:06.738Z")).toBe("25 Nov 2026, 12:06 UTC");
    const now = new Date("2026-11-25T12:00:00Z");
    expect(relativeTime("2026-11-27T12:00:00Z", now)).toBe("in 2 days");
    expect(relativeTime("2026-11-25T09:00:00Z", now)).toBe("3 hours ago");
    expect(relativeTime("2026-11-25T12:00:20Z", now)).toBe("just now");
    expect(relativeTime("2026-11-25T12:01:00Z", now)).toBe("in 1 minute");
    expect(dueInfo("2026-11-25T00:00:00Z", "2026-11-28T00:00:00Z", now)).toEqual({
      text: "Due in 3 days",
      tone: "neutral",
    });
    expect(dueInfo("2026-11-22T00:00:00Z", "2026-11-25T14:00:00Z", now)).toEqual({
      text: "Due in 2 hours",
      tone: "warning",
    });
    expect(dueInfo("2026-11-22T00:00:00Z", "2026-11-25T10:00:00Z", now)?.tone).toBe("danger");
    expect(dueInfo("2026-11-22T00:00:00Z", null, now)).toBeNull();
  });
});
