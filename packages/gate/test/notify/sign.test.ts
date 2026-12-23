import { describe, expect, it } from "vitest";
import { backoffSeconds, reminderDue, sign, verifySignature } from "../../src/notify/sign.ts";

const SECRET = "s".repeat(40);
const T = 1_764_000_000;

describe("M12 signatures", () => {
  it("M12-1: a signature verifies for the same secret, body and a recent time", () => {
    const h = sign(SECRET, '{"a":1}', T);
    expect(h).toMatch(/^t=1764000000,v1=[0-9a-f]{64}$/);
    expect(verifySignature(SECRET, h, '{"a":1}', T + 10)).toBe(true);
  });

  it.each([
    ["a changed body", SECRET, '{"a":2}', T],
    ["another secret", "x".repeat(40), '{"a":1}', T],
    ["an old timestamp", SECRET, '{"a":1}', T + 301],
    ["a future timestamp", SECRET, '{"a":1}', T - 301],
  ])("M12-1: %s does not verify", (_l, secret, body, now) => {
    expect(verifySignature(secret, sign(SECRET, '{"a":1}', T), body, now)).toBe(false);
  });

  it("M12-1: a malformed header does not verify", () => {
    for (const h of ["", "t=x,v1=y", `v1=${"a".repeat(64)}`, `t=${T}`])
      expect(verifySignature(SECRET, h, "{}", T)).toBe(false);
  });
});

describe("M12 backoff and reminders", () => {
  it("M12-2: retries wait 10 s, 30 s, 2 min, 10 min, 30 min, 2 h, then give up", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map(backoffSeconds)).toEqual([10, 30, 120, 600, 1800, 7200, null]);
  });

  // Changed in review: past 90% only reminder_90 is due, so a draft first seen late gets one reminder.
  it("M12-3: reminders fall due at 50% and 90% of the window, one at a time", () => {
    const c = new Date("2026-11-25T00:00:00Z");
    const d = new Date("2026-11-25T10:00:00Z");
    expect(reminderDue(c, d, new Date("2026-11-25T04:59:00Z"))).toEqual([]);
    expect(reminderDue(c, d, new Date("2026-11-25T05:00:00Z"))).toEqual(["reminder_50"]);
    expect(reminderDue(c, d, new Date("2026-11-25T09:00:00Z"))).toEqual(["reminder_90"]);
    expect(reminderDue(c, d, new Date("2026-11-25T11:00:00Z"))).toEqual(["reminder_90"]);
  });
});
