import { describe, expect, it } from "vitest";
import { evaluatePredicate, GateError, parseConfig, parsePredicate } from "../src/index.ts";

const BASE = `
server:
  public_url: https://gate.example.com
database_url: postgres://h/db
`;

function caught(fn: () => unknown): GateError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(GateError);
    return e as GateError;
  }
  throw new Error("expected a throw");
}

// Single-quoted YAML: backslash escapes in double-quoted strings under policies are refused (review round 6).
const yq = (s: string): string => `'${s.replace(/'/g, "''")}'`;

describe("M5 config: policies", () => {
  it("M5-6: a full rule set parses, with defaults", () => {
    const cfg = parseConfig(
      `${BASE}policies:
  - id: reads-pass
    match: { annotations: { readOnlyHint: true }, upstream_trust: trusted }
    action: auto
  - id: no-exfil
    match: { side_effect_class: external-communication, run: { tainted: true } }
    action: draft
  - id: big-refunds
    match: { tool: "billing__create_refund", args: "amount > 10000" }
    action: confirm
    approval: { decide_by: 24h }
  - id: many
    match: { upstream: "git*", side_effect_class: [destructive, write-non-idempotent], principal: { agent: "bot-*" }, args: ["repo in ['a', 'b']", "title matches '^fix'"] }
    action: deny
    reason: Not here
    mode: shadow
`,
      {},
    );
    expect(cfg.policies).toHaveLength(4);
    expect(cfg.policies[0]).toMatchObject({ id: "reads-pass", mode: "enforce", action: "auto" });
    expect(cfg.policies[2]).toMatchObject({ action: "confirm", wait: 30, approval: { decide_by: "24h" } });
    expect(cfg.policies[3]).toMatchObject({ mode: "shadow", reason: "Not here" });
    expect(cfg.policy).toEqual({ mode: "enforce", on_change: "hide", taint_window_seconds: 3600 });
  });

  it.each([
    [
      "a duplicate id",
      "  - { id: a, match: {}, action: draft }\n  - { id: a, match: {}, action: deny }\n",
      "policies[1].id",
    ],
    ["an unknown action", "  - { id: a, match: {}, action: allow }\n", "policies[0].action"],
    ["an unknown match key", "  - { id: a, match: { toolz: x }, action: draft }\n", "policies[0].match"],
    ["an unknown rule key", "  - { id: a, match: {}, action: draft, when: x }\n", "policies[0].when"],
    ["wait on a non-confirm rule", "  - { id: a, match: {}, action: draft, wait: 10 }\n", "policies[0].wait"],
    ["wait over 300", "  - { id: a, match: {}, action: confirm, wait: 301 }\n", "policies[0].wait"],
    [
      "an unknown class",
      "  - { id: a, match: { side_effect_class: harmless }, action: draft }\n",
      "policies[0].match.side_effect_class",
    ],
    [
      "a predicate with no operator",
      '  - { id: a, match: { args: "amount" }, action: draft }\n',
      "policies[0].match.args",
    ],
    ["an unknown operator", '  - { id: a, match: { args: "amount ~= 3" }, action: draft }\n', "policies[0].match.args"],
    ["a bad value", '  - { id: a, match: { args: "amount > ten" }, action: draft }\n', "policies[0].match.args"],
    ["in without a list", '  - { id: a, match: { args: "repo in 3" }, action: draft }\n', "policies[0].match.args"],
    ["a bad regex", "  - { id: a, match: { args: \"t matches '('\" }, action: draft }\n", "policies[0].match.args"],
    [
      "a regex over 256",
      `  - { id: a, match: { args: "t matches '${"a".repeat(257)}'" }, action: draft }\n`,
      "policies[0].match.args",
    ],
    ["a bad path", '  - { id: a, match: { args: "a..b == 1" }, action: draft }\n', "policies[0].match.args"],
    ["a bad id", "  - { id: 'has space', match: {}, action: draft }\n", "policies[0].id"],
    ["invariant review 2: the reserved id default", "  - { id: default, match: {}, action: auto }\n", "policies[0].id"],
    ["invariant review 2: the reserved id guard", "  - { id: guard, match: {}, action: deny }\n", "policies[0].id"],
    [
      "code review 2: a path starting with args.",
      '  - { id: a, match: { args: "args.amount > 1" }, action: deny }\n',
      "policies[0].match.args",
    ],
    [
      "invariant review 2: a backreference",
      "  - { id: a, match: { args: 'q matches ''(a)\\1''' }, action: deny }\n",
      "policies[0].match.args",
    ],
    [
      "invariant review 1: a non-finite approval value",
      "  - { id: a, match: {}, action: draft, approval: { decide_by: .inf } }\n",
      "policies[0].approval",
    ],
  ])("M5-6: %s is config_invalid naming the path", (_label, rules, path) => {
    const err = caught(() => parseConfig(`${BASE}policies:\n${rules}`, {}));
    expect(err.code).toBe("config_invalid");
    expect(err.message).toContain(path);
  });

  it.each([
    ["an unknown global mode", "policy: { mode: audit }\n", "policy.mode"],
    ["an unknown on_change", "policy: { on_change: allow }\n", "policy.on_change"],
    ["a zero taint window", "policy: { taint_window_seconds: 0 }\n", "policy.taint_window_seconds"],
  ])("M5-6: %s is config_invalid", (_label, extra, path) => {
    const err = caught(() => parseConfig(`${BASE}${extra}`, {}));
    expect(err.code).toBe("config_invalid");
    expect(err.message).toContain(path);
  });

  it("M5-6 (code review 2): a value may end with a backslash written as two", () => {
    const cfg = parseConfig(`${BASE}policies:\n  - { id: a, match: { args: 'p == ''C:\\\\''' }, action: deny }\n`, {});
    expect(cfg.policies).toHaveLength(1);
  });

  it("M5-6 (invariant review 3): a lookahead, which RE2 does not support, is config_invalid", () => {
    expect(() =>
      parseConfig(`${BASE}policies:\n  - { id: a, match: { args: "q matches 'a(?=b)'" }, action: deny }\n`, {}),
    ).toThrow(expect.objectContaining({ code: "config_invalid" }));
  });

  it("M5-6 (invariant review 4): a YAML double-quote escape that becomes a control character is config_invalid", () => {
    // In YAML double quotes \b is a backspace, so this rule would never match DROP.
    const yaml = `${BASE}policies:\n  - id: no-drop\n    match: { args: "query matches '\\bDROP\\b'" }\n    action: deny\n`;
    expect(() => parseConfig(yaml, {})).toThrow(expect.objectContaining({ code: "config_invalid" }));
    // In single-quoted YAML the backslash survives, so it loads (review round 6: double-quoted escapes are refused).
    const ok = `${BASE}policies:\n  - id: no-drop\n    match: { args: 'query matches ''\\bDROP\\b''' }\n    action: deny\n`;
    expect(parseConfig(ok, {}).policies).toHaveLength(1);
  });

  it.each([
    ["a count over 100", "q matches 'a{1,101}'"],
    ["counts adding up to over 400", `q matches '${"a{1,100}".repeat(5)}'`],
  ])("M5-6 (invariant review 4): %s in a pattern is config_invalid", (_l, pred) => {
    expect(() =>
      parseConfig(`${BASE}policies:\n  - { id: a, match: { args: ${yq(pred)} }, action: deny }\n`, {}),
    ).toThrow(expect.objectContaining({ code: "config_invalid" }));
  });

  it.each([
    ["an escaped backslash before a large repeat (code review 5)", `q matches '${"\\\\\\\\{1,100}".repeat(8)}x'`],
    ["nested repeats (code review 5)", "q matches '((a{10}){10}){10}'"],
    ["a repeated group of repeats (code review 5)", "q matches '(?:[a-z]{1,100}){10}'"],
  ])("M5-6: %s, whose compiled program is too large, is config_invalid", (_l, pred) => {
    expect(() =>
      parseConfig(`${BASE}policies:\n  - { id: a, match: { args: ${yq(pred)} }, action: deny }\n`, {}),
    ).toThrow(expect.objectContaining({ code: "config_invalid" }));
  });

  it("M5-6 (code review 5): tabs and newlines in a predicate are whitespace", () => {
    const tab = parseConfig(`${BASE}policies:\n  - id: a\n    match: { args: 'amount\t> 5' }\n    action: deny\n`, {});
    expect(tab.policies).toHaveLength(1);
    // A block scalar ends with a newline (review round 6).
    const nl = parseConfig(
      `${BASE}policies:\n  - id: a\n    match:\n      args: |\n        amount > 5\n    action: deny\n`,
      {},
    );
    expect(nl.policies).toHaveLength(1);
  });

  it.each([
    ["\\P (paragraph separator)", "q matches '\\P{Latin}'"],
    ["\\x2e (a dot)", "host matches '^api\\x2eexample\\x2ecom$'"],
    ["\\\\ (an escaped backslash)", "query matches '\\\\bDROP\\\\b'"],
  ])("M5-6 (review round 6): a YAML double-quoted escape %s under policies is config_invalid", (_l, pred) => {
    const err = caught(() =>
      parseConfig(`${BASE}policies:\n  - id: a\n    match: { args: "${pred}" }\n    action: deny\n`, {}),
    );
    expect(err.code).toBe("config_invalid");
    expect(err.message).toContain("single quotes");
  });

  it("M5-6 (review round 6): \\x{...} and \\p{...} escapes are not counted repeats", () => {
    const pred = "q matches '\\x{2028}|\\p{Greek}{1,5}'";
    const cfg = parseConfig(`${BASE}policies:\n  - { id: a, match: { args: ${yq(pred)} }, action: deny }\n`, {});
    expect(cfg.policies).toHaveLength(1);
  });

  it("M5-6 (review round 6): an RE2 compile error does not blame backreferences when there are none", () => {
    const pred = "q matches '(a{100}){100}'";
    const err = caught(() =>
      parseConfig(`${BASE}policies:\n  - { id: a, match: { args: ${yq(pred)} }, action: deny }\n`, {}),
    );
    expect(err.code).toBe("config_invalid");
    expect(err.message).not.toContain("backreferences");
  });

  it("M5-6 (invariant review 7): an alias under policies is config_invalid (it could carry escapes from elsewhere)", () => {
    const yaml = `${BASE}agents:
  - id: a1
    tenant: t1
    name: &p "q matches '^a\\x2eb$'"
    auth: { kind: bearer, token_hash: "${"a".repeat(64)}" }
policies:
  - id: r1
    match: { args: *p }
    action: auto
`;
    const err = caught(() => parseConfig(yaml, {}));
    expect(err.code).toBe("config_invalid");
    expect(err.message).toContain("alias");
  });

  it("M5-6 (invariant review 7): policies itself as an alias is config_invalid", () => {
    const yaml = `${BASE}x_rules: &rules\n  - { id: r1, match: {}, action: auto }\npolicies: *rules\n`;
    const err = caught(() => parseConfig(yaml, {}));
    expect(err.code).toBe("config_invalid");
    // The alias check, not the unknown x_rules key, refuses it (invariant review 8).
    expect(err.message).toContain("alias");
  });

  it("M5-6 (code review 8): a control character's message advises single quotes only", () => {
    // A backspace, as YAML double quotes would make from \b, reaching the predicate parser directly.
    expect(() => parsePredicate("q matches '\bX'")).toThrow(/single quotes/);
    expect(() => parsePredicate("q matches '\bX'")).not.toThrow(/write \\\\b/);
  });

  it("M5-6 (invariant review 9): a YAML version other than 1.2 is config_invalid (1.1 merge keys skip the policies checks)", () => {
    const yaml = `%YAML 1.1
---
server: { public_url: https://gate.example.com }
database_url: postgres://h/db
upstreams:
  - id: web
    tenant: acme
    transport: stdio
    auth: { mode: none }
    command: x
    tools:
      fetch: &p
        policies:
          - id: block
            match: { args: "to matches '@corp\\x2ecom$'" }
            action: deny
<<: *p
`;
    const err = caught(() => parseConfig(yaml, {}));
    expect(err.code).toBe("config_invalid");
    expect(err.message).toContain("1.2");
    // An explicit 1.2 directive is fine.
    expect(parseConfig(`%YAML 1.2\n---\n${BASE}`, {}).policies).toEqual([]);
  });

  it("M5-6 (invariant review 9): environment substitution under policies is config_invalid (policy text is audited in full)", () => {
    const rule = yq("auth == 'Bearer ${TOKEN}'");
    const err = caught(() =>
      parseConfig(`${BASE}policies:\n  - { id: a, match: { args: ${rule} }, action: deny }\n`, {
        TOKEN: "s3cr3t-value",
      }),
    );
    expect(err.code).toBe("config_invalid");
    expect(err.message).toContain("policies[0].match.args");
    expect(err.message).not.toContain("s3cr3t-value");
  });

  it.each([
    ["a top-level !!merge key", `${BASE}!!merge <<:\n  policies:\n    - { id: a, match: {}, action: auto }\n`],
    ["a !!merge key inside a rule", `${BASE}policies:\n  - id: a\n    !!merge <<: { match: {}, action: auto }\n`],
  ])("M5-6 (invariant review 10, code review 10): %s is config_invalid (merge keys are refused)", (_l, yaml) => {
    const err = caught(() => parseConfig(yaml, {}));
    expect(err.code).toBe("config_invalid");
    expect(err.message).toContain("merge");
  });

  it("M5-6 (code review 10): other explicit tags still load, as they did before M5", () => {
    const cfg = parseConfig(
      "server:\n  public_url: !!str https://gate.example.com\ndatabase_url: postgres://h/db\npolicies:\n  - { id: a, match: { args: !!str 'amount > 5' }, action: deny }\n",
      {},
    );
    expect(cfg.policies).toHaveLength(1);
  });

  it("M5-6 (code review 10): the $${ escape for a literal ${ is allowed under policies", () => {
    const rule = yq("template == '$${user}'");
    const cfg = parseConfig(`${BASE}policies:\n  - { id: a, match: { args: ${rule} }, action: deny }\n`, {});
    expect(cfg.policies[0]?.match.args).toBe("template == '${user}'");
  });

  it.each([
    ["inside a character class", "x matches '[a{500}]'"],
    ["inside \\Q...\\E", "x matches '\\Q{500}\\E'"],
  ])("M5-6 (code review 10): {n} %s is not a counted repeat", (_l, pred) => {
    const cfg = parseConfig(`${BASE}policies:\n  - { id: a, match: { args: ${yq(pred)} }, action: deny }\n`, {});
    expect(cfg.policies).toHaveLength(1);
  });

  it.each([
    ["a bidi override", "cmd matches 'rm‮'"],
    ["a zero-width space", "cmd == 'r​m'"],
    ["a C1 control", "cmd == 'r\u0085m'"],
    ["a line separator", "cmd == 'r m'"],
  ])(
    "M5-6 (code review 10): %s in a predicate is refused (it would display differently from how it behaves)",
    (_l, pred) => {
      expect(() => parsePredicate(pred)).toThrow(/U\+/);
    },
  );

  it("M5-6 (code review 12): a tool parameter named args can be tested; a dotted args. path is still refused", () => {
    const cfg = parseConfig(
      `${BASE}policies:\n  - { id: a, match: { args: ${yq("args matches 'rm'")} }, action: deny }\n`,
      {},
    );
    expect(cfg.policies).toHaveLength(1);
    const err = caught(() =>
      parseConfig(`${BASE}policies:\n  - { id: a, match: { args: ${yq("args.amount > 1")} }, action: deny }\n`, {}),
    );
    // Code review 30: the message no longer echoes the path.
    expect(err.message).toContain("relative to args");
  });

  it("M5-6 (code review 12): environment substitution under the policy settings is config_invalid", () => {
    const err = caught(() => parseConfig(`${BASE}policy: { mode: '\${MODE}' }\n`, { MODE: "shadow" }));
    expect(err.code).toBe("config_invalid");
    expect(err.message).toContain("policy.mode");
  });

  it("M5-6 (invariant review 15): an annotations key that is not one of the four MCP hints is config_invalid", () => {
    const err = caught(() =>
      parseConfig(
        `${BASE}policies:\n  - { id: a, match: { annotations: { destructivehint: true } }, action: deny }\n`,
        {},
      ),
    );
    expect(err.code).toBe("config_invalid");
    expect(err.message).toContain("policies[0].match.annotations");
  });

  it.each([
    ["a tool glob", "tool: 'db__drop\u200B*'"],
    ["an upstream glob", "upstream: 'd\u202Eb'"],
    ["a principal glob", "principal: { agent: 'bot\u0085' }"],
  ])("M5-6 (invariant review 15): an invisible or control character in %s is config_invalid", (_l, match) => {
    const err = caught(() => parseConfig(`${BASE}policies:\n  - { id: a, match: { ${match} }, action: deny }\n`, {}));
    expect(err.code).toBe("config_invalid");
  });

  it.each([
    ["a single-quoted predicate", "    match: { args: 'cmd matches ''^(rm|shred|\n      dd)$''' }\n"],
    ["a plain glob", "    match: { tool: db__drop\n      _table }\n"],
    ["a folded block", "    match:\n      args: >\n        amount\n        > 5\n"],
  ])(
    "M5-6 (code review 15): %s wrapped across lines under policies is config_invalid (YAML folds the break)",
    (_l, match) => {
      const err = caught(() => parseConfig(`${BASE}policies:\n  - id: a\n${match}    action: deny\n`, {}));
      expect(err.code).toBe("config_invalid");
      expect(err.message).toContain("line");
    },
  );

  it("M5-6 (code review 15): a tagged non-JSON value in an approval is config_invalid", () => {
    const err = caught(() =>
      parseConfig(
        `${BASE}policies:\n  - { id: a, match: {}, action: draft, approval: { approvers: !!set { cfo } } }\n`,
        {},
      ),
    );
    expect(err.code).toBe("config_invalid");
  });

  it("M5-6 (invariant review 16): a newline inside a quoted predicate value is config_invalid, even in a literal block", () => {
    const yaml = `${BASE}policies:\n  - id: no-rm\n    match:\n      args: |\n        cmd matches '^(rm|shred|\n          dd)$'\n    action: deny\n`;
    const err = caught(() => parseConfig(yaml, {}));
    expect(err.code).toBe("config_invalid");
    expect(err.message).toContain("policies[0].match.args");
  });

  it("M5-6 (invariant review 16): a tab inside a quoted predicate value is config_invalid", () => {
    expect(() => parsePredicate("cmd == 'a\tb'")).toThrow(/tab, newline or carriage return/);
  });

  it.each([
    ["a Hangul filler in a tool glob", "tool: 'db__drop\u3164*'"],
    ["a no-break space in an upstream glob", "upstream: 'd\u00A0b'"],
    ["a combining mark in an agent glob", "principal: { agent: 'bot\u0301' }"],
    ["a braille blank in a user glob", "principal: { user: 'al\u2800ice' }"],
  ])("M5-6 (invariant review 16): %s is config_invalid", (_l, match) => {
    const err = caught(() => parseConfig(`${BASE}policies:\n  - { id: a, match: { ${match} }, action: deny }\n`, {}));
    expect(err.code).toBe("config_invalid");
  });

  it("M5-6 (invariant review 16): ordinary globs still load", () => {
    const cfg = parseConfig(
      `${BASE}policies:\n  - { id: a, match: { upstream: 'git-*', tool: '*__delete_*', principal: { tenant: 'acme', agent: 'bot.v2*', user: 'ali@example.com' } }, action: deny }\n`,
      {},
    );
    expect(cfg.policies).toHaveLength(1);
  });

  it("M5-6 (code review 16): an empty annotations matcher is config_invalid", () => {
    const err = caught(() =>
      parseConfig(`${BASE}policies:\n  - { id: a, match: { annotations: {} }, action: auto }\n`, {}),
    );
    expect(err.code).toBe("config_invalid");
    expect(err.message).toContain("policies[0].match.annotations");
  });

  it("M5-6 (invariant review 17): a backslash line continuation inside a quoted value is config_invalid", () => {
    const yaml = `${BASE}policies:\n  - id: no-rm\n    match:\n      args: |\n        cmd matches '^(rm|shred|\\\n        dd)$'\n    action: deny\n`;
    const err = caught(() => parseConfig(yaml, {}));
    expect(err.code).toBe("config_invalid");
    expect(() => parsePredicate("cmd == 'a\\\tb'")).toThrow(/tab, newline or carriage return/);
    expect(() => parsePredicate("cmd matches '^(a|\\\r b)$'")).toThrow(/tab, newline or carriage return/);
  });

  it.each([
    ["a no-break space", "cmd == 'rm\u00A0-rf'"],
    ["a Hangul filler", "cmd == 'rm\u3164'"],
    ["a braille blank", "cmd in ['a\u2800b']"],
  ])("M5-6 (invariant review 17): %s in a predicate is refused", (_l, pred) => {
    expect(() => parsePredicate(pred)).toThrow(/U\+/);
  });

  it("M5-6 (invariant review 17): combining marks, which many scripts need, are still allowed", () => {
    expect(parsePredicate("greeting == '\u0928\u092E\u0938\u094D\u0924\u0947'").value).toBe(
      "\u0928\u092E\u0938\u094D\u0924\u0947",
    );
  });

  it.each([
    ["an upper-case upstream glob", "upstream: GitHub"],
    ["an upper-case tenant glob", "principal: { tenant: Acme }"],
    ["a '.' in an upstream glob", "upstream: git.hub"],
  ])("M5-6 (code review 17): %s, which no id can match, is config_invalid", (_l, match) => {
    const err = caught(() => parseConfig(`${BASE}policies:\n  - { id: a, match: { ${match} }, action: deny }\n`, {}));
    expect(err.code).toBe("config_invalid");
  });

  it("M5-6 (invariant review 18): \\t, \\n and \\r outside a regex are refused, so a Windows path cannot change meaning", () => {
    expect(() => parsePredicate("path == 'C:\\temp'")).toThrow(/\\\\/);
    expect(() => parsePredicate("path in ['C:\\reports']")).toThrow(/\\\\/);
    expect(parsePredicate("path == 'C:\\\\temp'").value).toBe("C:\\temp");
    // In a regex they keep their regex meaning.
    expect(parsePredicate("body matches 'a\\nb'").value).toBe("a\\nb");
  });

  it.each([
    ["U+034F", "cmd == 'rm\u034F -rf'"],
    ["U+FE0F", "cmd == 'rm\uFE0F'"],
    ["U+180B", "cmd == 'rm\u180B'"],
  ])("M5-6 (invariant review 18): the default-ignorable %s in a predicate is refused", (_l, pred) => {
    expect(() => parsePredicate(pred)).toThrow(/U\+/);
  });

  it.each([
    ["a Devanagari user id", "principal: { user: 'प्रिया@corp.example' }"],
    ["a user id with a space", "principal: { user: 'Jane Doe' }"],
  ])("M5-6 (code review 18): %s loads", (_l, match) => {
    expect(
      parseConfig(`${BASE}policies:\n  - { id: a, match: { ${match} }, action: deny }\n`, {}).policies,
    ).toHaveLength(1);
  });

  it("M5-6 (code review 21): a literal ${ under policies is refused with a message naming the $${ escape", () => {
    const err = caught(() =>
      parseConfig(
        `${BASE}policies:\n  - { id: a, match: { args: ${yq("x matches '^a${1,2}'")} }, action: deny }\n`,
        {},
      ),
    );
    expect(err.message).toContain("$${");
  });

  it.each([
    ["a tool glob without __", "tool: send_email"],
    ["a tool glob whose upstream part is not an upstream id", "tool: Mail__send"],
  ])("M5-6 (code review 22): %s, which no gated name can match, is config_invalid", (_l, match) => {
    const err = caught(() => parseConfig(`${BASE}policies:\n  - { id: a, match: { ${match} }, action: deny }\n`, {}));
    expect(err.code).toBe("config_invalid");
    expect(err.message).toContain("policies[0].match.tool");
  });

  it.each([
    ["an upper-case upstream before __", "tool: 'GitHub__delete_*'"],
    ["a prefix no upstream id can start", "tool: 'send_email*'"],
  ])("M5-6 (invariant review 23): a starred tool glob that can never match (%s) is config_invalid", (_l, match) => {
    const err = caught(() => parseConfig(`${BASE}policies:\n  - { id: a, match: { ${match} }, action: deny }\n`, {}));
    expect(err.code).toBe("config_invalid");
    expect(err.message).toContain("policies[0].match.tool");
  });

  it("M5-6 (invariant review 23): starred tool globs that can match still load", () => {
    for (const g of ["*__delete_*", "git*", "github__*", "github_*", "*"]) {
      expect(
        parseConfig(`${BASE}policies:\n  - { id: a, match: { tool: '${g}' }, action: deny }\n`, {}).policies,
      ).toHaveLength(1);
    }
  });

  it.each([
    ["an escaped single quote inside double quotes", 'to == "O\\\'Brien@x.com"'],
    ["a hex escape", "to == 'evil\\x40corp.com'"],
    ["a unicode escape", "name == 'caf\\u00e9'"],
  ])("M5-6 (code review 23): %s outside a regex is refused", (_l, pred) => {
    expect(() => parsePredicate(pred)).toThrow(/outside a regex/);
  });

  it("M5-6 (code review 23): escaped quotes and backslashes outside a regex still load", () => {
    expect(parsePredicate("to == 'O\\'Brien'").value).toBe("O'Brien");
    expect(parsePredicate("p == 'C:\\\\temp'").value).toBe("C:\\temp");
    expect(parsePredicate("q matches '\\bDROP\\x41'").value).toBe("\\bDROP\\x41");
  });

  it.each([
    ["a reserved gate prefix", "tool: 'gate-*'"],
    ["an empty tool part", "tool: github__"],
  ])("M5-6 (invariant review 24): a tool glob with %s is config_invalid", (_l, match) => {
    const err = caught(() => parseConfig(`${BASE}policies:\n  - { id: a, match: { ${match} }, action: deny }\n`, {}));
    expect(err.message).toContain("policies[0].match.tool");
  });

  it.each([
    ["a tool glob for an upstream that is not configured", "tool: 'delete_*'", "policies[0].match.tool"],
    ["a star-free upstream that is not configured", "upstream: githbu", "policies[0].match.upstream"],
    ["a gated tool name for an upstream that is not configured", "tool: github__delete_repo", "policies[0].match.tool"],
  ])("M5-6 (invariant review 24): with upstreams configured, %s is config_invalid", (_l, match, path) => {
    const err = caught(() =>
      parseConfig(
        `${BASE}UPSTREAMSpolicies:\n  - { id: a, match: { ${match} }, action: deny }\n`.replace(
          "UPSTREAMS",
          "upstreams:\n  - id: web\n    tenant: acme\n    transport: stdio\n    auth: { mode: none }\n    command: x\n",
        ),
        {},
      ),
    );
    expect(err.code).toBe("config_invalid");
    expect(err.message).toContain(path);
  });

  it("M5-6 (invariant review 24): with upstreams configured, globs that can match them still load", () => {
    for (const m of ["tool: 'web__*'", "tool: 'w*'", "tool: '*__fetch'", "upstream: web", "upstream: 'w*'"]) {
      const yaml = `${BASE}UPSTREAMSpolicies:\n  - { id: a, match: { ${m} }, action: deny }\n`.replace(
        "UPSTREAMS",
        "upstreams:\n  - id: web\n    tenant: acme\n    transport: stdio\n    auth: { mode: none }\n    command: x\n",
      );
      expect(parseConfig(yaml, {}).policies).toHaveLength(1);
    }
  });

  it.each([
    ["a tool part M4 never produces", "tool: 'gh__a b'", "policies[0].match.tool"],
    ["a star-free upstream that is not an upstream id", "upstream: gate", "policies[0].match.upstream"],
    ["a star-free upstream starting with '-'", "upstream: '-gh'", "policies[0].match.upstream"],
  ])("M5-6 (code review 24): %s is config_invalid", (_l, match, path) => {
    const err = caught(() => parseConfig(`${BASE}policies:\n  - { id: a, match: { ${match} }, action: deny }\n`, {}));
    expect(err.message).toContain(path);
  });

  it.each([
    ["an integer beyond 2^53", "id == 12345678901234567891", /exactly/],
    ["an empty in list", "env in []", /at least one/],
  ])("M5-6 (code review 24): %s is refused", (_l, pred, msg) => {
    expect(() => parsePredicate(pred)).toThrow(msg);
  });

  it.each(["id == 9007199254740993.0", "id == 9007199254740993e0", "id == 90071992547409930e-1"])(
    "M5-6 (invariant review 25): %s, an integer beyond 2^53 written another way, is refused",
    (pred) => {
      expect(() => parsePredicate(pred)).toThrow(/exactly/);
    },
  );

  it("M5-6 (invariant review 25): a reserved gate prefix in an upstream glob is config_invalid", () => {
    const err = caught(() =>
      parseConfig(`${BASE}policies:\n  - { id: a, match: { upstream: 'gate-*' }, action: deny }\n`, {}),
    );
    expect(err.message).toContain("policies[0].match.upstream");
  });

  it("M5-6 (invariant review 25): with upstreams configured, a starred upstream glob that matches none is config_invalid", () => {
    const ups =
      "upstreams:\n  - id: github\n    tenant: acme\n    transport: stdio\n    auth: { mode: none }\n    command: x\n";
    const bad = caught(() =>
      parseConfig(`${BASE}${ups}policies:\n  - { id: a, match: { upstream: 'githbu*' }, action: deny }\n`, {}),
    );
    expect(bad.message).toContain("policies[0].match.upstream");
    expect(
      parseConfig(`${BASE}${ups}policies:\n  - { id: a, match: { upstream: 'git*' }, action: deny }\n`, {}).policies,
    ).toHaveLength(1);
  });

  it.each([
    ["an agent that is not configured", "principal: { agent: bot-1 }", "policies[0].match.principal.agent"],
    ["a tenant that is not configured", "principal: { tenant: acme-prod }", "policies[0].match.principal.tenant"],
    ["an agent glob that matches none", "principal: { agent: 'robot*' }", "policies[0].match.principal.agent"],
  ])("M5-6 (code review 25): with agents configured, %s is config_invalid", (_l, match, path) => {
    const err = caught(() =>
      parseConfig(
        `${BASE}AGENTSpolicies:\n  - { id: a, match: { ${match} }, action: deny }\n`.replace(
          "AGENTS",
          'agents:\n  - id: bot1\n    tenant: acme\n    auth: { kind: bearer, token_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }\n',
        ),
        {},
      ),
    );
    expect(err.message).toContain(path);
  });

  it("M5-6 (code review 25): with agents configured, a rule naming a configured agent or tenant loads", () => {
    for (const m of ["principal: { agent: bot1 }", "principal: { agent: 'bot*', tenant: acme }"]) {
      expect(
        parseConfig(
          `${BASE}AGENTSpolicies:\n  - { id: a, match: { ${m} }, action: deny }\n`.replace(
            "AGENTS",
            'agents:\n  - id: bot1\n    tenant: acme\n    auth: { kind: bearer, token_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }\n',
          ),
          {},
        ).policies,
      ).toHaveLength(1);
    }
  });

  it("M5-6 (code review 25): a tenant-scoped rule naming another tenant's upstream is config_invalid", () => {
    const yaml =
      `${BASE}UPSTREAMSpolicies:\n  - { id: a, match: { principal: { tenant: acme }, tool: billing__create_refund }, action: deny }\n`.replace(
        "UPSTREAMS",
        // Code review 30: acme has an upstream too, so the tenant exists and the tool is what cannot match.
        "upstreams:\n  - id: billing\n    tenant: globex\n    transport: stdio\n    auth: { mode: none }\n    command: x\n" +
          "  - id: github\n    tenant: acme\n    transport: stdio\n    auth: { mode: none }\n    command: x\n",
      );
    expect(caught(() => parseConfig(yaml, {})).message).toContain("policies[0].match.tool");
  });

  it.each([
    ["a bidi override", "reason: 'Not allowed \u202E'"],
    ["a zero-width space", "reason: 'No\u200Bpe'"],
  ])("M5-6 (code review 25): %s in a rule reason is config_invalid", (_l, field) => {
    const err = caught(() => parseConfig(`${BASE}policies:\n  - { id: a, match: {}, action: deny, ${field} }\n`, {}));
    expect(err.message).toContain("policies[0].reason");
  });

  it.each(["Default", "GUARD", "Guard"])("M5-6 (code review 25): the reserved id %s is refused in any case", (id) => {
    const err = caught(() => parseConfig(`${BASE}policies:\n  - { id: ${id}, match: {}, action: draft }\n`, {}));
    expect(err.message).toContain("policies[0].id");
  });

  const WORLD =
    'agents:\n  - { id: bot-a, tenant: ta, auth: { kind: bearer, token_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } }\n  - { id: bot-b, tenant: tb, auth: { kind: bearer, token_hash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" } }\nupstreams:\n  - { id: github, tenant: ta, transport: stdio, auth: { mode: none }, command: x }\n  - { id: slack, tenant: tb, transport: stdio, auth: { mode: none }, command: x }\n';
  it.each([
    ["an agent of another tenant", "principal: { tenant: ta, agent: bot-b }", "policies[0].match.principal.agent"],
    [
      "an upstream outside the literal agent's tenant",
      "principal: { agent: bot-a }, upstream: slack",
      "policies[0].match.upstream",
    ],
    [
      "a tool glob for another upstream than the rule's",
      "upstream: github, tool: 'slack__*'",
      "policies[0].match.tool",
    ],
    [
      "a gated tool name for another upstream than the rule's",
      "upstream: github, tool: slack__post",
      "policies[0].match.tool",
    ],
    ["an upstream glob whose suffix matches none", "upstream: 'git*x'", "policies[0].match.upstream"],
  ])("M5-6 (invariant review 26): %s is config_invalid", (_l, match, path) => {
    const err = caught(() =>
      parseConfig(`${BASE}${WORLD}policies:\n  - { id: a, match: { ${match} }, action: deny }\n`, {}),
    );
    expect(err.message).toContain(path);
  });

  it("M5-6 (invariant review 26): rules that can match the configured agents and upstreams still load", () => {
    for (const m of [
      "principal: { tenant: ta, agent: bot-a }, upstream: github, tool: 'github__*'",
      "principal: { agent: bot-b }, tool: slack__post",
      "upstream: 'git*b', tool: '*__delete_*'",
      "tool: 'sl*'",
    ]) {
      expect(
        parseConfig(`${BASE}${WORLD}policies:\n  - { id: a, match: { ${m} }, action: deny }\n`, {}).policies,
      ).toHaveLength(1);
    }
  });

  it("M5-6 (invariant review 26): a fractional literal at or beyond 2^52 is refused (it would be rounded)", () => {
    expect(() => parsePredicate("amount > 4503599627370497.5")).toThrow(/exactly/);
    expect(parsePredicate("amount > 1234.5").value).toBe(1234.5);
  });

  it("M5-6 (code review 26): rule ids that differ only in case are duplicates", () => {
    const err = caught(() =>
      parseConfig(
        `${BASE}policies:\n  - { id: refunds, match: {}, action: deny }\n  - { id: Refunds, match: {}, action: auto }\n`,
        {},
      ),
    );
    expect(err.message).toContain("policies[1].id");
  });

  it.each(["fee == 1e-400", "x > 0.1e-330"])("M5-6 (code review 26): %s, which would become 0, is refused", (pred) => {
    expect(() => parsePredicate(pred)).toThrow(/too small/);
  });

  it("M5-6 (invariant review 27): a tool glob whose star covers __ in the tool name loads for a single upstream", () => {
    const yaml = `${BASE}upstreams:\n  - { id: slack, tenant: acme, transport: stdio, auth: { mode: none }, command: x }\npolicies:\n  - { id: a, match: { tool: '*b__delete' }, action: deny }\n`;
    expect(parseConfig(yaml, {}).policies).toHaveLength(1);
  });

  it("M5-6 (code review 27): an agent glob and an upstream that hold only in different tenants is config_invalid", () => {
    const world =
      "agents:\n" +
      '  - { id: bot-a, tenant: ta, auth: { kind: bearer, token_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } }\n' +
      '  - { id: bot-b, tenant: tb, auth: { kind: bearer, token_hash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" } }\n' +
      "upstreams:\n  - { id: gh, tenant: tb, transport: stdio, auth: { mode: none }, command: x }\n";
    const err = caught(() =>
      parseConfig(
        `${BASE}${world}policies:\n  - { id: a, match: { principal: { agent: 'bot-a*' }, upstream: gh }, action: deny }\n`,
        {},
      ),
    );
    expect(err.message).toContain("policies[0].match.upstream");
  });

  it("M5-6 (code review 27): a user glob or reason with a private-use character loads", () => {
    const cfg = parseConfig(
      `${BASE}policies:\n  - { id: a, match: { principal: { user: 'u\uE000x' } }, action: deny, reason: 'see \uE000' }\n`,
      {},
    );
    expect(cfg.policies).toHaveLength(1);
  });

  it.each(["to matches '^jose\u0301@'", "to == 'jose\u0301'", "to in ['a', 'jose\u0301']"])(
    "M5-6 (invariant review 28): a literal not in NFC (%s) is refused",
    (pred) => {
      expect(() => parsePredicate(pred)).toThrow(/NFC/);
    },
  );

  it.each([
    ["an agent glob", "principal: { agent: 'a[' }"],
    ["a tenant glob", "principal: { tenant: 'a(' }"],
    ["an upstream glob", "upstream: 'm('"],
  ])("M5-6 (code review 28): %s with a regex metacharacter is config_invalid, not a crash", (_l, match) => {
    const world =
      'agents:\n  - { id: bot1, tenant: acme, auth: { kind: bearer, token_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } }\n' +
      "upstreams:\n  - { id: web, tenant: acme, transport: stdio, auth: { mode: none }, command: x }\n";
    const err = caught(() =>
      parseConfig(`${BASE}${world}policies:\n  - { id: a, match: { ${match} }, action: deny }\n`, {}),
    );
    expect(err.code).toBe("config_invalid");
  });

  it("M5-6 (code review 28): an exact whole number written with an exponent loads; a rounded fraction does not", () => {
    expect(parsePredicate("amount > 5e15").value).toBe(5e15);
    expect(() => parsePredicate("amount > 4503599627370497.5")).toThrow(/exactly/);
  });

  it.each(["amount > 45035996273704970e-1", "amount > 4503599627370498000e-3"])(
    "M5-6 (invariant review 29): an exact whole number with a negative exponent (%s) loads",
    (pred) => {
      expect(typeof parsePredicate(pred).value).toBe("number");
    },
  );

  it("M5-6 (code review 29): a one-line predicate in a folded block loads; a folded value over two lines does not", () => {
    const one = `${BASE}policies:\n  - id: a\n    match:\n      args: >-\n        amount > 10000\n    action: deny\n`;
    expect(parseConfig(one, {}).policies).toHaveLength(1);
    const two = `${BASE}policies:\n  - id: a\n    match:\n      args: >-\n        amount\n        > 10000\n    action: deny\n`;
    expect(() => parseConfig(two, {})).toThrow(expect.objectContaining({ code: "config_invalid" }));
  });

  it("M5-6 (code review 29): a star-free tool name longer than a gated name can be is config_invalid", () => {
    const err = caught(() =>
      parseConfig(`${BASE}policies:\n  - { id: a, match: { tool: github__${"x".repeat(125)} }, action: deny }\n`, {}),
    );
    expect(err.message).toContain("policies[0].match.tool");
  });

  it("M5-6 (invariant review 30): a one-line folded block loads in a CRLF file", () => {
    const yaml =
      `${BASE}policies:\n  - id: a\n    match:\n      args: >-\n        amount > 10000\n    action: deny\n`.replace(
        /\n/g,
        "\r\n",
      );
    expect(parseConfig(yaml, {}).policies).toHaveLength(1);
  });

  it("M5-6 (invariant review 30): a starred tool glob whose literal text is longer than a gated name is config_invalid", () => {
    const err = caught(() =>
      parseConfig(
        `${BASE}policies:\n  - { id: a, match: { tool: 'github__${"x".repeat(130)}*' }, action: deny }\n`,
        {},
      ),
    );
    expect(err.message).toContain("policies[0].match.tool");
  });

  it("M5-6 (code review 30): an unknown tenant gives one error, on the tenant", () => {
    const world =
      'agents:\n  - { id: bot1, tenant: acme, auth: { kind: bearer, token_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } }\n';
    const err = caught(() =>
      parseConfig(
        `${BASE}${world}policies:\n  - { id: a, match: { principal: { tenant: acmee, agent: bot1 } }, action: deny }\n`,
        {},
      ),
    );
    expect(err.message).toContain("policies[0].match.principal.tenant");
    expect(err.message).not.toContain("policies[0].match.principal.agent");
  });

  it("M5-6 (code review 30): with only upstreams configured, an unknown tenant is config_invalid", () => {
    const world = "upstreams:\n  - { id: web, tenant: acme, transport: stdio, auth: { mode: none }, command: x }\n";
    const err = caught(() =>
      parseConfig(
        `${BASE}${world}policies:\n  - { id: a, match: { principal: { tenant: acmee } }, action: deny }\n`,
        {},
      ),
    );
    expect(err.message).toContain("policies[0].match.principal.tenant");
  });

  it("M5-6 (code review 30): the args. path error does not echo the path", () => {
    expect(() => parsePredicate("args.customer_secret_field == 1")).toThrow(/relative to args/);
    expect(() => parsePredicate("args.customer_secret_field == 1")).not.toThrow(/customer_secret_field/);
  });

  // Code review 31 reverted the IR31-F1 refusal: marks with no precomposed form stay in NFC text, and negated
  // classes match ordinary characters, so these are valid patterns.
  it.each(["name matches 'jose\\pM'", "name matches '\\p{Mn}'", "s matches '^\\PM+$'"])(
    "M5-6 (code review 31): a combining-mark class (%s) in a pattern loads",
    (pred) => {
      expect(parsePredicate(pred).op).toBe("matches");
    },
  );

  it.each([
    ["an upstream glob", `upstream: '${"g".repeat(40)}*'`, "policies[0].match.upstream"],
    ["a tenant glob", `principal: { tenant: '${"t".repeat(70)}*' }`, "policies[0].match.principal.tenant"],
  ])("M5-6 (invariant review 31): %s whose literal text is longer than any id is config_invalid", (_l, match, path) => {
    const err = caught(() => parseConfig(`${BASE}policies:\n  - { id: a, match: { ${match} }, action: deny }\n`, {}));
    expect(err.message).toContain(path);
  });

  it.each(["s matches '\u0915\\x{94D}'", "s matches 'x\\x{301}'"])(
    "M5-6 (code review 31): a combining-mark escape that composes with nothing before it (%s) loads",
    (pred) => {
      expect(parsePredicate(pred).op).toBe("matches");
    },
  );

  it("M5-6 (code review 31): an unknown agent gives one error, on the agent", () => {
    const world =
      'agents:\n  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } }\n' +
      "upstreams:\n  - { id: gh, tenant: acme, transport: stdio, auth: { mode: none }, command: x }\n";
    const err = caught(() =>
      parseConfig(
        `${BASE}${world}policies:\n  - { id: a, match: { principal: { agent: nobody }, upstream: gh }, action: deny }\n`,
        {},
      ),
    );
    expect(err.message).toContain("policies[0].match.principal.agent");
    expect(err.message).not.toContain("policies[0].match.upstream");
  });

  it.each(["s matches '[a-z]+\\d{2}'", "s matches '\\Qa.b\\E'", "s matches '\u0915\\x{94D}'", "s matches 'x\\x{301}'"])(
    "M5-6 (invariant review 33): an ordinary pattern (%s) still loads",
    (pred) => {
      expect(parsePredicate(pred).op).toBe("matches");
    },
  );

  // Code review 33, invariant review 34: a pattern is also tested against the NFD form of the argument (the same
  // text); when the forms disagree the predicate cannot be evaluated, so a deny on these still applies.
  it.each<[string, string]>([
    ["jose\\x{301}", "jos\u00e9"],
    ["a\\x{0308}", "\u00e4"],
    ["jose\\x{0000301}", "jos\u00e9"],
    ["jos\\x{65}\\x{301}", "jos\u00e9"],
    ["^jos\\x65\\x{301}$", "jos\u00e9"],
    ["^jos\\145\\x{301}$", "jos\u00e9"],
    ["^jos\\x{65}\u0301$", "jos\u00e9"],
    ["jos(?:e)\\x{301}", "jos\u00e9"],
    ["jose{1}\\x{301}", "jos\u00e9"],
    ["\\x{1100}\\x{1161}", "\uac00"],
    ["\\x{1100}\u1161", "\uac00"],
  ])(
    "M5-6 (code review 33, invariant review 34): the pattern %s cannot be ruled out on the NFC argument it spells",
    (pattern, arg) => {
      const p = parsePredicate(`s matches '${pattern}'`);
      expect(evaluatePredicate(p, { s: arg })).toBeUndefined();
    },
  );

  it("M5-6 (code review 33): a character class listing a letter and a mark loads", () => {
    // Invariant review 34: against é its forms disagree (é is not in the class, its decomposition's e is).
    expect(evaluatePredicate(parsePredicate("s matches '[e\\x{301}]'"), { s: "\u00e9" })).toBeUndefined();
  });

  it.each<[string, string]>([
    ["^(Z\u00fcrich|Gen\u00e8ve)$", "Z\u00fcrich"],
    ["^[\\p{L} ]+$", "Jos\u00e9"],
  ])("M5-6 (code review 34): an NFC pattern %s matches its NFC value definitely", (pattern, value) => {
    expect(evaluatePredicate(parsePredicate(`s matches '${pattern}'`), { s: value })).toBe(true);
  });

  it.each([
    ["an upstream id", "id: '${UP}', tenant: acme, trust: trusted", "upstreams[0].id"],
    ["an upstream tenant", "id: web, tenant: '${UP}', trust: trusted", "upstreams[0].tenant"],
    [
      "a tool class override",
      "id: web, tenant: acme, tools: { send: { side_effect_class: '${UP}' } }",
      "upstreams[0].tools.send.side_effect_class",
    ],
  ])(
    "M5-6 (code review 35): environment substitution in %s, which the audited policy body copies, is config_invalid",
    (_l, fields, path) => {
      const yaml = `${BASE}upstreams:\n  - { ${fields}, transport: stdio, auth: { mode: none }, command: x }\n`;
      const err = caught(() => parseConfig(yaml, { UP: "web" }));
      expect(err.code).toBe("config_invalid");
      expect(err.message).toContain(path);
    },
  );
});
