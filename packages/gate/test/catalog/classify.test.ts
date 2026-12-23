import type { SideEffectClass } from "@drafthold/core";
import type { Tool } from "@modelcontextprotocol/client";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { deriveSideEffectClass } from "../../src/index.ts";

function tool(name: string, annotations?: Record<string, unknown>): Tool {
  return { name, inputSchema: { type: "object" }, ...(annotations ? { annotations } : {}) } as Tool;
}

describe("side-effect class (TOOL-13)", () => {
  it.each<[string, string, Record<string, unknown> | undefined, SideEffectClass, "annotations" | "default"]>([
    ["no annotations", "create_issue", undefined, "write-non-idempotent", "default"],
    ["empty annotations", "create_issue", {}, "write-non-idempotent", "default"],
    ["readOnlyHint", "list_issues", { readOnlyHint: true }, "read-only", "annotations"],
    [
      "readOnly wins over destructive",
      "list_issues",
      { readOnlyHint: true, destructiveHint: true },
      "read-only",
      "annotations",
    ],
    ["readOnly wins over a send verb", "send_preview", { readOnlyHint: true }, "read-only", "annotations"],
    ["destructiveHint", "delete_repo", { destructiveHint: true }, "destructive", "annotations"],
    [
      "destructive wins over idempotent",
      "delete_repo",
      { destructiveHint: true, idempotentHint: true },
      "destructive",
      "annotations",
    ],
    ["idempotentHint", "set_label", { idempotentHint: true }, "write-idempotent", "annotations"],
    ["a send verb, openWorld absent (spec default true)", "send_email", {}, "external-communication", "annotations"],
    ["a send verb, openWorld true", "post_message", { openWorldHint: true }, "external-communication", "annotations"],
    [
      "external-communication wins over destructive",
      "send_and_delete",
      { destructiveHint: true },
      "external-communication",
      "annotations",
    ],
    [
      "external-communication wins over idempotent",
      "publish_page",
      { idempotentHint: true },
      "external-communication",
      "annotations",
    ],
    ["a send verb with openWorld false", "send_email", { openWorldHint: false }, "write-non-idempotent", "default"],
    [
      "openWorld false, idempotent",
      "send_email",
      { openWorldHint: false, idempotentHint: true },
      "write-idempotent",
      "annotations",
    ],
    ["camelCase verb", "sendEmail", {}, "external-communication", "annotations"],
    ["dashed and dotted verb", "slack.chat-post", {}, "external-communication", "annotations"],
    ["code review CR-7: a verb after an acronym", "SMSSend", {}, "external-communication", "annotations"],
    ["code review round 3: a verb next to a digit", "send2slack", {}, "external-communication", "annotations"],
    ["code review round 7: a plural noun (messages)", "messages_create", {}, "external-communication", "annotations"],
    [
      "code review round 7: a plural in -ies (replies)",
      "list_replies_add",
      {},
      "external-communication",
      "annotations",
    ],
    ["code review round 7: comments", "add_comments", {}, "external-communication", "annotations"],
    ["code review round 7: sms stays sms", "sms", {}, "external-communication", "annotations"],
    ["invariant review round 8: -es (publishes)", "publishes_article", {}, "external-communication", "annotations"],
    ["invariant review round 8: -es after an acronym (SMSes)", "SMSes", {}, "external-communication", "annotations"],
    ["code review round 3: a verb after a digit", "Slack2Post", {}, "external-communication", "annotations"],
    ["code review CR-7: an acronym verb", "sendSMS", {}, "external-communication", "annotations"],
    ["code review CR-7: a verb inside acronyms", "SlackAPIPostMessage", {}, "external-communication", "annotations"],
    ["a verb only inside a word", "repost_count_update", {}, "write-non-idempotent", "default"],
    ["a verb only inside a word (mailbox)", "mailbox_rename", {}, "write-non-idempotent", "default"],
    ["a non-boolean readOnlyHint", "list_issues", { readOnlyHint: "true" }, "write-non-idempotent", "default"],
    ["a non-boolean destructiveHint", "delete_repo", { destructiveHint: 1 }, "write-non-idempotent", "default"],
    [
      "a non-boolean openWorldHint counts as absent",
      "send_email",
      { openWorldHint: "false" },
      "external-communication",
      "annotations",
    ],
  ])("M4-6: trusted, %s", (_label, name, annotations, want, source) => {
    expect(deriveSideEffectClass({ tool: tool(name, annotations), trust: "trusted" })).toEqual({
      sideEffectClass: want,
      source,
    });
  });

  it.each<[string, string, Record<string, unknown>, SideEffectClass, "annotations" | "default"]>([
    ["readOnlyHint is ignored", "list_issues", { readOnlyHint: true }, "write-non-idempotent", "default"],
    ["idempotentHint is ignored", "set_label", { idempotentHint: true }, "write-non-idempotent", "default"],
    ["destructiveHint still counts", "delete_repo", { destructiveHint: true }, "destructive", "annotations"],
    [
      "readOnly cannot hide destructive",
      "delete_repo",
      { readOnlyHint: true, destructiveHint: true },
      "destructive",
      "annotations",
    ],
    ["an open-world send verb still counts", "send_email", {}, "external-communication", "annotations"],
    ["readOnly cannot hide a send verb", "send_email", { readOnlyHint: true }, "external-communication", "annotations"],
    [
      "invariant review round 12: a prefix match never hides destructive",
      "postgres_drop_database",
      { destructiveHint: true },
      "destructive",
      "annotations",
    ],
    [
      "invariant review round 13: postgres is not a send word",
      "postgresql_execute",
      {},
      "write-non-idempotent",
      "default",
    ],
    [
      "invariant review round 13: an untrusted hint cannot lower a send compound",
      "sendemail",
      { destructiveHint: true },
      "external-communication",
      "annotations",
    ],
    [
      "code review round 11: a send verb run into the next word",
      "sendemail",
      {},
      "external-communication",
      "annotations",
    ],
    ["code review round 11: postmessage", "postmessage", {}, "external-communication", "annotations"],
    [
      "invariant review F2: openWorldHint false cannot hide a send verb",
      "send_email",
      { openWorldHint: false },
      "external-communication",
      "annotations",
    ],
  ])("M4-7: untrusted, %s", (_label, name, annotations, want, source) => {
    expect(deriveSideEffectClass({ tool: tool(name, annotations), trust: "untrusted" })).toEqual({
      sideEffectClass: want,
      source,
    });
  });

  it("M4-8: property: an untrusted upstream's annotations never give read-only or write-idempotent", () => {
    const hint = fc.oneof(fc.boolean(), fc.constant(undefined), fc.anything());
    const annotations = fc.record(
      { readOnlyHint: hint, destructiveHint: hint, idempotentHint: hint, openWorldHint: hint, title: fc.string() },
      { requiredKeys: [] },
    );
    const name = fc.oneof(
      fc.stringMatching(/^[A-Za-z0-9_.-]{1,40}$/),
      fc.constantFrom("list_issues", "get_file", "read", "send_email", "delete_repo", "search"),
    );
    fc.assert(
      fc.property(name, fc.option(annotations, { nil: undefined }), (n, a) => {
        const { sideEffectClass } = deriveSideEffectClass({ tool: tool(n, a), trust: "untrusted" });
        return sideEffectClass !== "read-only" && sideEffectClass !== "write-idempotent";
      }),
      { numRuns: 2000 },
    );
  });

  it("M4-9: an operator override wins on an untrusted upstream, even read-only", () => {
    expect(
      deriveSideEffectClass({
        tool: tool("send_email", { destructiveHint: true }),
        trust: "untrusted",
        override: "read-only",
      }),
    ).toEqual({ sideEffectClass: "read-only", source: "operator" });
  });

  it("M4-9: an operator override wins on a trusted upstream, even against readOnlyHint", () => {
    expect(
      deriveSideEffectClass({
        tool: tool("list_issues", { readOnlyHint: true }),
        trust: "trusted",
        override: "destructive",
      }),
    ).toEqual({ sideEffectClass: "destructive", source: "operator" });
  });
});
