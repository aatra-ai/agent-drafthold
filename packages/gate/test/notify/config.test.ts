import { parseConfig } from "@drafthold/core";
import { describe, expect, it } from "vitest";

const S1 = "a".repeat(40);
const S2 = "b".repeat(40);
const cfg = (extra: string, callback = "") =>
  parseConfig(
    `server:\n  public_url: https://gate.example.com\ndatabase_url: x\nagents:\n  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${"c".repeat(64)}" }${callback} }\n${extra}`,
    {},
  );

describe("M12 notify config", () => {
  it("M12-4: webhook and callback targets are https or loopback http, with long, distinct secrets", () => {
    const ok = cfg(
      `notify:\n  - { tenant: acme, approver_webhook: { url: "https://hooks.example.com/x", secret: "${S1}" }, approver_email: { smtp_url: "smtp://mail.example.com:25", from: "gate@example.com", to: ["ops@example.com"] } }\n`,
      `, callback: { url: "http://127.0.0.1:9000/cb", secret: "${S2}" }`,
    );
    expect(ok.notify[0]?.approver_webhook?.url).toBe("https://hooks.example.com/x");
    expect(ok.agents[0]?.callback?.url).toBe("http://127.0.0.1:9000/cb");
  });

  it.each([
    [
      "plain http off loopback",
      `notify:\n  - { tenant: acme, approver_webhook: { url: "http://hooks.example.com/x", secret: "${S1}" } }\n`,
      "",
    ],
    [
      "a short secret",
      `notify:\n  - { tenant: acme, approver_webhook: { url: "https://h.example.com", secret: "short" } }\n`,
      "",
    ],
    [
      "credentials in the URL",
      `notify:\n  - { tenant: acme, approver_webhook: { url: "https://u:p@h.example.com", secret: "${S1}" } }\n`,
      "",
    ],
    [
      "a reused secret",
      `notify:\n  - { tenant: acme, approver_webhook: { url: "https://h.example.com", secret: "${S1}" } }\n`,
      `, callback: { url: "https://cb.example.com", secret: "${S1}" }`,
    ],
    ["two entries for one tenant", "notify:\n  - { tenant: acme }\n  - { tenant: acme }\n", ""],
    [
      "a non-SMTP mail URL",
      `notify:\n  - { tenant: acme, approver_email: { smtp_url: "https://m.example.com", from: "a@example.com", to: ["b@example.com"] } }\n`,
      "",
    ],
  ])("M12-4: %s is refused without echoing a secret", (_l, extra, callback) => {
    expect(() => cfg(extra, callback)).toThrow(/Config is invalid/);
    try {
      cfg(extra, callback);
    } catch (e) {
      expect((e as Error).message).not.toContain(S1);
    }
  });
});
