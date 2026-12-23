import { type GateConfig, parseConfig } from "@drafthold/core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { compilePolicy, type PolicyInput, policyFor, policyVersion, taintsRun } from "../src/index.ts";

const BASE = "server:\n  public_url: https://gate.example.com\ndatabase_url: postgres://h/db\n";

// Single-quoted YAML: backslash escapes in double-quoted strings under policies are refused (review round 6).
const yq = (s: string): string => `'${s.replace(/'/g, "''")}'`;

function config(policies: string, policy = ""): GateConfig {
  return parseConfig(`${BASE}${policy}${policies ? `policies:\n${policies}` : ""}`, {});
}

type ToolIn = NonNullable<PolicyInput["tool"]>;
function input(over: Partial<Omit<PolicyInput, "tool">> & { tool?: Partial<ToolIn> | null } = {}): PolicyInput {
  const tool: PolicyInput["tool"] =
    over.tool === null
      ? null
      : {
          gatedName: "github__create_issue",
          upstreamId: "github",
          trust: "trusted",
          sideEffectClass: "write-non-idempotent",
          // As M4 classes an unannotated write tool (invariant review 18).
          classSource: "default",
          annotations: {},
          status: "active",
          listed: true,
          ...over.tool,
        };
  return {
    principal: over.principal ?? { tenantId: "acme", agentId: "bot-1", userId: "alice" },
    tool,
    args: over.args ?? {},
    run: over.run ?? { tainted: false },
  };
}

const evaluate = (policies: string, i: PolicyInput, policy = "") => compilePolicy(config(policies, policy)).evaluate(i);

describe("policy engine", () => {
  it.each<
    [
      string,
      string,
      Partial<Omit<PolicyInput, "tool">> & { tool?: Partial<ToolIn> },
      Partial<Omit<PolicyInput, "tool">> & { tool?: Partial<ToolIn> },
    ]
  >([
    ["upstream glob", "{ upstream: 'git*' }", {}, { tool: { upstreamId: "slack" } }],
    ["tool glob", "{ tool: '*__create_*' }", {}, { tool: { gatedName: "github__list_issues" } }],
    // Invariant review 18: realistic inputs, a read-only class comes from the tool's own hint (M4).
    [
      "class",
      "{ side_effect_class: write-non-idempotent }",
      {},
      { tool: { sideEffectClass: "read-only", classSource: "annotations", annotations: { readOnlyHint: true } } },
    ],
    [
      "class list",
      "{ side_effect_class: [destructive, write-non-idempotent] }",
      {},
      { tool: { sideEffectClass: "read-only", classSource: "annotations", annotations: { readOnlyHint: true } } },
    ],
    ["trust", "{ upstream_trust: trusted }", {}, { tool: { trust: "untrusted" } }],
    [
      "annotations",
      "{ annotations: { idempotentHint: true } }",
      { tool: { annotations: { idempotentHint: true } } },
      { tool: { annotations: { idempotentHint: false } } },
    ],
    [
      "principal tenant",
      "{ principal: { tenant: acme } }",
      {},
      { principal: { tenantId: "globex", agentId: "bot-1", userId: "alice" } },
    ],
    [
      "principal agent glob",
      "{ principal: { agent: 'bot-*' } }",
      {},
      { principal: { tenantId: "acme", agentId: "ops", userId: "alice" } },
    ],
    [
      "principal user",
      "{ principal: { user: alice } }",
      {},
      { principal: { tenantId: "acme", agentId: "bot-1", userId: null } },
    ],
    ["run tainted", "{ run: { tainted: true } }", { run: { tainted: true } }, { run: { tainted: false } }],
    ["args", "{ args: 'amount > 10' }", { args: { amount: 11 } }, { args: { amount: 10 } }],
  ])("M5-1: %s matches only the matching input", (_label, match, yes, no) => {
    const rules = `  - { id: r, match: ${match}, action: deny }\n`;
    expect(evaluate(rules, input(yes))).toMatchObject({ action: "deny", ruleId: "r" });
    expect(evaluate(rules, input(no))).toMatchObject({ action: "draft", ruleId: "default" });
  });

  it("M5-2: the first matching rule wins", () => {
    const rules = `  - { id: a, match: { upstream: slack }, action: auto }
  - { id: b, match: { upstream: github }, action: deny, reason: no }
  - { id: c, match: {}, action: confirm }
`;
    expect(evaluate(rules, input())).toMatchObject({ action: "deny", ruleId: "b", reason: "no" });
  });

  it("M5-3: with no rules, or none matching, the decision is draft by rule default", () => {
    expect(evaluate("", input())).toMatchObject({ action: "draft", ruleId: "default" });
    expect(evaluate("  - { id: a, match: { upstream: slack }, action: auto }\n", input())).toMatchObject({
      action: "draft",
      ruleId: "default",
    });
  });

  it.each<[string, unknown, boolean]>([
    ["amount == 5", { amount: 5 }, true],
    ["amount != 5", { amount: 5 }, false],
    ["amount >= 5", { amount: 5 }, true],
    ["amount < 5", { amount: 4.5 }, true],
    ["amount <= 5", { amount: 6 }, false],
    ["name == 'x'", { name: "x" }, true],
    ["flag == true", { flag: true }, true],
    ["gone == null", { gone: null }, true],
    ["repo.owner == 'acme'", { repo: { owner: "acme" } }, true],
    ["repo in ['a', 'b']", { repo: "b" }, true],
    ["repo in ['a', 'b']", { repo: "c" }, false],
    ["n in [1, 2]", { n: 2 }, true],
    ["query matches '^select'", { query: "select 1" }, true],
    ["query matches '^select'", { query: "delete from t" }, false],
  ])("M5-4: predicate %s on %j is %s", (pred, args, want) => {
    const rules = `  - { id: r, match: { args: ${yq(pred)} }, action: deny }\n`;
    expect(evaluate(rules, input({ args })).ruleId).toBe(want ? "r" : "default");
  });

  it("M5-4: a list of predicates must all hold", () => {
    const rules = "  - { id: r, match: { args: ['a > 1', 'b == 2'] }, action: deny }\n";
    expect(evaluate(rules, input({ args: { a: 2, b: 2 } })).ruleId).toBe("r");
    expect(evaluate(rules, input({ args: { a: 2, b: 3 } })).ruleId).toBe("default");
  });

  it.each<[string, unknown]>([
    ["amount > 10", {}],
    ["amount > 10", { amount: "11" }],
    ["repo.owner == 'a'", { repo: "flat" }],
    ["q matches 'x'", { q: 5 }],
    ["q matches 'x'", { q: `${"y".repeat(10_001)}x` }],
    ["amount > 10", null],
  ])("M5-5: an unevaluable predicate (%s on %j) never lets auto match, and always lets draft match", (pred, args) => {
    const auto = `  - { id: open, match: { args: ${yq(pred)} }, action: auto }\n`;
    expect(evaluate(auto, input({ args })).action).toBe("draft");
    const strict = `  - { id: hold, match: { args: ${yq(pred)} }, action: deny }\n`;
    expect(evaluate(strict, input({ args })).ruleId).toBe("hold");
  });

  it("M5-7: an annotations matcher relaxes nothing on an untrusted tool", () => {
    const rules = "  - { id: reads-pass, match: { annotations: { readOnlyHint: true } }, action: auto }\n";
    const trusted = input({ tool: { annotations: { readOnlyHint: true }, sideEffectClass: "read-only" } });
    const untrusted = input({ tool: { annotations: { readOnlyHint: true }, trust: "untrusted" } });
    expect(evaluate(rules, trusted)).toMatchObject({ action: "auto", ruleId: "reads-pass" });
    expect(evaluate(rules, untrusted)).toMatchObject({ action: "draft", ruleId: "default" });
  });

  it("M5-7 (code review 1): a stricter rule keyed on a hint still matches an untrusted tool", () => {
    const rules =
      "  - { id: block, match: { annotations: { destructiveHint: true } }, action: deny }\n  - { id: rest, match: {}, action: auto }\n";
    const untrusted = input({ tool: { annotations: { destructiveHint: true }, trust: "untrusted" } });
    expect(evaluate(rules, untrusted)).toMatchObject({ action: "deny", ruleId: "block" });
  });

  it.each<[string, Partial<ToolIn> | null, string, string]>([
    ["an unknown class", { sideEffectClass: "harmless" }, "", "draft"],
    ["a quarantined tool (hide)", { status: "quarantined" }, "", "deny"],
    ["an unlisted tool (hide)", { listed: false }, "", "deny"],
    ["a quarantined tool (draft)", { status: "quarantined" }, "policy: { on_change: draft }\n", "draft"],
    ["a tool not in the catalog", null, "", "deny"],
  ])("M5-8: a broad auto rule never makes %s auto", (_label, tool, policy, want) => {
    const rules = "  - { id: all, match: {}, action: auto }\n";
    const d = evaluate(rules, input({ tool }), policy);
    expect(d).toMatchObject({ action: want, ruleId: "guard" });
    // Not even in shadow mode.
    expect(
      evaluate(rules, input({ tool }), `policy: { mode: shadow${policy ? ", on_change: draft" : ""} }\n`).action,
    ).toBe(want);
  });

  it("M5-9: property: no rule set without a matching auto rule makes a destructive tool auto", () => {
    const action = fc.constantFrom("confirm", "draft", "deny");
    const cls = fc.constantFrom(
      "read-only",
      "write-idempotent",
      "write-non-idempotent",
      "destructive",
      "external-communication",
    );
    const rule = fc.record({
      action: fc.oneof(action, fc.constant("auto")),
      cls: fc.option(cls, { nil: undefined }),
      tainted: fc.option(fc.boolean(), { nil: undefined }),
      shadow: fc.boolean(),
    });
    fc.assert(
      fc.property(
        fc.array(rule, { maxLength: 6 }),
        fc.boolean(),
        fc.boolean(),
        fc.anything(),
        // Invariant review 35: realistic class sources, as M4 produces `destructive` (operator, or the tool's own
        // destructiveHint), so the class comparison itself is exercised.
        fc.constantFrom("operator", "annotations"),
        fc.boolean(),
        (rules, tainted, trusted, args, source, closedWorld) => {
          // An auto rule may only target non-destructive classes; anything else is a draft, confirm or deny.
          const yaml = rules
            .map((r, i) => {
              const matchCls =
                r.action === "auto" ? (r.cls === "destructive" || r.cls === undefined ? "read-only" : r.cls) : r.cls;
              const m: string[] = [];
              if (matchCls) m.push(`side_effect_class: ${matchCls}`);
              if (r.tainted !== undefined) m.push(`run: { tainted: ${r.tainted} }`);
              return `  - { id: r${i}, match: { ${m.join(", ")} }, action: ${r.action}${r.shadow ? ", mode: shadow" : ""} }\n`;
            })
            .join("");
          const d = evaluate(
            yaml,
            input({
              tool: {
                sideEffectClass: "destructive",
                trust: trusted ? "trusted" : "untrusted",
                classSource: source,
                annotations:
                  source === "annotations"
                    ? { destructiveHint: true, ...(closedWorld ? { openWorldHint: false } : {}) }
                    : {},
              },
              run: { tainted },
              args,
            }),
            // Invariant review 2: global shadow mode too.
            trusted ? "policy: { mode: shadow }\n" : "",
          );
          return d.action !== "auto";
        },
      ),
      { numRuns: 500 },
    );
  });

  // Code review 1: a per-rule shadow rule only observes; it never changes the outcome. Global shadow mode
  // passes drafts and confirms through.
  it.each<[string, string, string, string, string]>([
    ["alone (the default still applies)", "", "draft", "default", "draft"],
    ["above an enforced auto rule", "  - { id: ok, match: {}, action: auto }\n", "auto", "ok", "draft"],
    ["above an enforced deny rule", "  - { id: no, match: {}, action: deny }\n", "deny", "no", "draft"],
  ])(
    "M5-10: a shadow draft rule %s records what it would do and changes nothing",
    (_l, rest, action, ruleId, would) => {
      const rules = `  - { id: s, match: {}, action: ${would}, mode: shadow }\n${rest}`;
      expect(evaluate(rules, input())).toMatchObject({ action, ruleId, observed: { action: would, ruleId: "s" } });
    },
  );

  it.each([["deny"], ["auto"], ["confirm"]])("M5-10: a shadow %s rule is observed, not enforced", (would) => {
    expect(evaluate(`  - { id: s, match: {}, action: ${would}, mode: shadow }\n`, input())).toMatchObject({
      action: "draft",
      ruleId: "default",
      observed: { action: would, ruleId: "s" },
    });
  });

  it("M5-10: global shadow passes a draft rule's call and records it", () => {
    // Code review 11: shadow passes only a tool that says it is not destructive (or a read-only one).
    expect(
      evaluate(
        "  - { id: s, match: {}, action: draft }\n",
        input({ tool: { annotations: { destructiveHint: false, openWorldHint: false } } }),
        "policy: { mode: shadow }\n",
      ),
    ).toMatchObject({
      action: "auto",
      ruleId: "s",
      shadow: { action: "draft", ruleId: "s" },
    });
  });

  it("M5-10: global shadow turns the default draft into auto with a shadow record", () => {
    expect(
      evaluate(
        "",
        input({ tool: { annotations: { destructiveHint: false, openWorldHint: false } } }),
        "policy: { mode: shadow }\n",
      ),
    ).toMatchObject({
      action: "auto",
      ruleId: "default",
      shadow: { action: "draft", ruleId: "default" },
    });
  });

  it("M5-10: deny is enforced in global shadow mode", () => {
    expect(evaluate("  - { id: s, match: {}, action: deny }\n", input(), "policy: { mode: shadow }\n").action).toBe(
      "deny",
    );
  });

  it("M5-5 (code review 1): an uncertain match does not stop a stricter rule below it", () => {
    const rules = `  - { id: small, match: { args: 'amount < 100' }, action: confirm }
  - { id: big, match: { args: 'amount >= 100' }, action: deny }
  - { id: rest, match: {}, action: auto }
`;
    expect(evaluate(rules, input({ args: { amount: "5000" } }))).toMatchObject({ action: "deny", ruleId: "big" });
    // A definite match still wins when it is the stricter one.
    expect(evaluate(rules, input({ args: { amount: 50 } }))).toMatchObject({ action: "confirm", ruleId: "small" });
    // An uncertain match is never shadowed.
    expect(evaluate(rules, input({ args: { amount: "5000" } }), "policy: { mode: shadow }\n").action).toBe("deny");
  });

  it("M5-10 (code review 1): global shadow never passes an uncertain draft match", () => {
    const rules =
      "  - { id: hold, match: { args: 'amount > 100' }, action: draft }\n  - { id: rest, match: {}, action: auto }\n";
    expect(evaluate(rules, input({ args: { amount: "x" } }), "policy: { mode: shadow }\n")).toMatchObject({
      action: "draft",
      ruleId: "hold",
    });
  });

  it("M5-5 (code review 1): the strictest uncertain match wins over a later, looser definite one", () => {
    const rules = `  - { id: hold, match: { args: 'amount > 100' }, action: draft }
  - { id: rest, match: {}, action: auto }
`;
    expect(evaluate(rules, input({ args: { amount: "x" } }))).toMatchObject({ action: "draft", ruleId: "hold" });
  });

  it("M5-6 (code review 1): compilePolicy reports a bad rule as config_invalid even without parseConfig", () => {
    const cfg = config("");
    const bad = {
      ...cfg,
      policies: [{ id: "x", mode: "enforce", match: { args: "amount ==" }, action: "deny" }],
    } as unknown as GateConfig;
    expect(() => compilePolicy(bad)).toThrow(expect.objectContaining({ code: "config_invalid" }));
  });

  it("M5-11 (code review 1): a decision's approval options cannot be changed by a caller", () => {
    const p = compilePolicy(config("  - { id: c, match: {}, action: draft, approval: { approvers: [ops] } }\n"));
    const d = p.evaluate(input());
    expect(Object.isFrozen(d.approval)).toBe(true);
    expect(() => {
      (d.approval as { approvers: string[] }).approvers.push("mallory");
    }).toThrow();
    expect(p.evaluate(input()).approval).toEqual({ approvers: ["ops"] });
  });

  it("M5-11: confirm carries its wait, 30 s by default", () => {
    expect(evaluate("  - { id: c, match: {}, action: confirm }\n", input())).toMatchObject({
      action: "confirm",
      wait: 30,
    });
    expect(evaluate("  - { id: c, match: {}, action: confirm, wait: 90 }\n", input()).wait).toBe(90);
  });

  it("M5-12: the policy version ignores key order and changes with any rule", () => {
    // Code review 22: a star-free tool glob has the gated-name shape.
    const a = config("  - { id: a, match: { upstream: x, tool: x__y }, action: draft }\n");
    const b = config("  - { action: draft, match: { tool: x__y, upstream: x }, id: a }\n");
    const c = config("  - { id: a, match: { upstream: x, tool: x__y }, action: deny }\n");
    // Code review 17: the version is per tenant.
    expect(policyVersion(a, "acme")).toMatch(/^pv_[0-9a-f]{16}$/);
    expect(policyVersion(b, "acme")).toBe(policyVersion(a, "acme"));
    expect(policyVersion(c, "acme")).not.toBe(policyVersion(a, "acme"));
    expect(compilePolicy(a).evaluate(input()).policyVersion).toBe(policyVersion(a, "acme"));
  });

  it.each<[string, "trusted" | "untrusted", Record<string, unknown>, boolean]>([
    ["untrusted", "untrusted", { openWorldHint: false }, true],
    ["trusted, open world", "trusted", { openWorldHint: true }, true],
    ["trusted, no hint (spec default open)", "trusted", {}, true],
    ["trusted, closed world", "trusted", { openWorldHint: false }, false],
    ["trusted, non-boolean hint", "trusted", { openWorldHint: "false" }, true],
  ])("M5-13: taintsRun for %s is %s", (_label, trust, annotations, want) => {
    expect(taintsRun({ trust, annotations, status: "active" })).toBe(want);
  });

  it.each<[string, unknown, boolean]>([
    ["query matches '\\bDROP\\b'", { query: "DROP TABLE users" }, true],
    ["query matches '\\bDROP\\b'", { query: "DROPPED" }, false],
    ["query matches '^\\s*drop'", { query: "  drop table t" }, true],
    // Code review 23: outside a regex a backslash is written as two (a lone backslash-d is refused at load).
    ["path == 'C:\\\\dir'", { path: "C:\\dir" }, true],
    ["name == 'it\\'s'", { name: "it's" }, true],
  ])("M5-4 (invariant review 1): backslashes in %s are kept, so %j gives %s", (pred, args, want) => {
    const rules = `  - { id: r, match: { args: ${yq(pred)} }, action: deny }\n`;
    expect(evaluate(rules, input({ args })).ruleId).toBe(want ? "r" : "default");
  });

  it.each<[string, unknown]>([
    ["account_id in [1001, 1002]", { account_id: "1001" }],
    ["env == 'prod'", { env: null }],
    ["env != 'prod'", { env: null }],
  ])(
    "M5-5 (invariant review 1): a type mismatch in %s on %j cannot be evaluated, so a deny rule matches",
    (pred, args) => {
      const rules = `  - { id: block, match: { args: ${yq(pred)} }, action: deny }\n  - { id: rest, match: {}, action: auto }\n`;
      expect(evaluate(rules, input({ args })).ruleId).toBe("block");
    },
  );

  it("M5-5: a null literal still compares with a value of another type", () => {
    const rules = "  - { id: r, match: { args: 'env == null' }, action: deny }\n";
    expect(evaluate(rules, input({ args: { env: "prod" } })).ruleId).toBe("default");
    expect(evaluate(rules, input({ args: { env: null } })).ruleId).toBe("r");
  });

  it.each([["draft"], ["confirm"]])(
    "M5-10 (invariant review 1): global shadow never passes an unknown-class tool (%s rule)",
    (action) => {
      const d = evaluate(
        `  - { id: s, match: {}, action: ${action} }\n`,
        input({ tool: { sideEffectClass: "harmless" } }),
        "policy: { mode: shadow }\n",
      );
      // Invariant review 32: an unknown class is never looser than draft, so a confirm becomes a guard draft too.
      expect(d.action).toBe("draft");
      expect(d.shadow).toBeUndefined();
    },
  );

  it.each<[string, Partial<ToolIn> | null, string]>([
    // Code review 10: an unlisted tool never changed, so on_change draft does not apply to it.
    ["an unlisted tool", { listed: false }, "deny"],
    ["a quarantined tool", { status: "quarantined" }, "draft"],
    ["a tool not in the catalog", null, "deny"],
  ])("M5-8 (invariant review 1): with on_change draft, %s is %s", (_label, tool, want) => {
    expect(
      evaluate("  - { id: all, match: {}, action: auto }\n", input({ tool }), "policy: { on_change: draft }\n"),
    ).toMatchObject({
      action: want,
      ruleId: "guard",
    });
  });

  it("M5-7 (invariant review 2): an untrusted hint cannot loosen draft to confirm", () => {
    const rules = `  - { id: ro, match: { annotations: { readOnlyHint: true } }, action: confirm }
  - { id: w, match: { side_effect_class: write-non-idempotent }, action: draft }
`;
    const untrusted = input({ tool: { annotations: { readOnlyHint: true }, trust: "untrusted" } });
    expect(evaluate(rules, untrusted)).toMatchObject({ action: "draft", ruleId: "w" });
  });

  it.each([
    ["a draft rule", "  - { id: d, match: {}, action: draft }\n"],
    ["the default", ""],
  ])("M5-9 (invariant review 2): global shadow never passes a destructive tool (%s)", (_label, rules) => {
    const d = evaluate(rules, input({ tool: { sideEffectClass: "destructive" } }), "policy: { mode: shadow }\n");
    expect(d.action).toBe("draft");
    expect(d.shadow).toBeUndefined();
  });

  it.each<[string, string]>([
    ["alone", ""],
    ["above a definite draft rule", "  - { id: d, match: {}, action: draft }\n"],
  ])("M5-10 (invariant review 2): global shadow never passes an uncertain draft that ties (%s)", (_label, rest) => {
    const rules = `  - { id: hold, match: { args: 'amount > 100' }, action: draft }\n${rest}`;
    expect(evaluate(rules, input({ args: { amount: "x" } }), "policy: { mode: shadow }\n")).toMatchObject({
      action: "draft",
      ruleId: "hold",
    });
  });

  it("M5-10 (code review 2): under global shadow a per-rule shadow observation is kept in its own field", () => {
    const rules = "  - { id: s, match: {}, action: deny, mode: shadow }\n  - { id: d, match: {}, action: draft }\n";
    expect(
      evaluate(
        rules,
        input({ tool: { annotations: { destructiveHint: false, openWorldHint: false } } }),
        "policy: { mode: shadow }\n",
      ),
    ).toMatchObject({
      action: "auto",
      shadow: { action: "draft", ruleId: "d" },
      observed: { action: "deny", ruleId: "s" },
    });
  });

  it("M5-11 (code review 2): a decision is frozen all the way down", () => {
    const d = evaluate(
      "  - { id: d, match: {}, action: draft }\n",
      input({ tool: { annotations: { destructiveHint: false, openWorldHint: false } } }),
      "policy: { mode: shadow }\n",
    );
    // Code review 11: d.shadow must exist, or isFrozen(undefined) passes trivially.
    expect(d.shadow).toBeDefined();
    expect(Object.isFrozen(d.shadow)).toBe(true);
  });

  it("M5-1 (code review 2): a glob with many stars against a long name stays fast", () => {
    const rules = "  - { id: g, match: { tool: '*_*_*_*_*_*_*_*_*_*_z' }, action: deny }\n";
    const name = `up__${"a_".repeat(60)}a`;
    const started = Date.now();
    expect(evaluate(rules, input({ tool: { gatedName: name } })).ruleId).toBe("default");
    // Loose bound (code review 16): coverage and a busy CI runner slow this; the result is what matters.
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("M5-1: a glob still matches across segments", () => {
    const rules = "  - { id: g, match: { tool: 'git*__*_issue*' }, action: deny }\n";
    expect(evaluate(rules, input({ tool: { gatedName: "github__create_issue_v2" } })).ruleId).toBe("g");
    expect(evaluate(rules, input({ tool: { gatedName: "github__create_pr" } })).ruleId).toBe("default");
  });

  it("M5-7 (invariant review 3): a draft rule matched only by an untrusted hint does not hide a deny below it", () => {
    const rules = `  - { id: ro, match: { annotations: { readOnlyHint: true } }, action: draft }
  - { id: no-delete, match: { tool: "*__delete_*" }, action: deny }
`;
    const tool = { gatedName: "crm__delete_all", annotations: { readOnlyHint: true }, trust: "untrusted" as const };
    expect(evaluate(rules, input({ tool }))).toMatchObject({ action: "deny", ruleId: "no-delete" });
    expect(evaluate(rules, input({ tool }), "policy: { mode: shadow }\n")).toMatchObject({ action: "deny" });
    // With nothing stricter below, the hint rule still applies (and is not shadowed).
    expect(
      evaluate(rules, input({ tool: { ...tool, gatedName: "crm__list" } }), "policy: { mode: shadow }\n"),
    ).toMatchObject({
      action: "draft",
      ruleId: "ro",
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ["omits destructiveHint (spec default true)", {}],
    ["sends a non-boolean destructiveHint", { destructiveHint: "yes" }],
  ])("M5-7 (invariant review 3): a strict rule on destructiveHint matches a tool that %s", (_l, annotations) => {
    const rules =
      "  - { id: block, match: { annotations: { destructiveHint: true } }, action: deny }\n  - { id: rest, match: {}, action: auto }\n";
    expect(evaluate(rules, input({ tool: { annotations } })).ruleId).toBe("block");
  });

  it.each<[string, unknown, boolean]>([
    ["path == 'C:\\\\'", { path: "C:\\" }, true],
    ["path == 'C:\\\\'", { path: "C:\\\\" }, false],
    // Code review 5: in a regex pattern \\ stays a regex-escaped backslash (one literal backslash).
    ["q matches '\\\\'", { q: "a\\b" }, true],
  ])("M5-4 (invariant review 3): %s on %j is %s (\\\\ is one backslash)", (pred, args, want) => {
    const rules = `  - { id: r, match: { args: ${yq(pred)} }, action: deny }\n`;
    expect(evaluate(rules, input({ args })).ruleId).toBe(want ? "r" : "default");
  });

  it.each<[string, string]>([
    ["^(a+)+$", `${"a".repeat(5000)}!`],
    ["^((a|a))*$", `${"a".repeat(5000)}!`],
    ["^(a+){12}$", `${"a".repeat(5000)}!`],
    ["^a*a*a*a*a*a*b$", "a".repeat(10_000)],
    [".*a.*b.*c.*d", "a".repeat(10_000)],
    ["^(?:ab)+$", "ab".repeat(5000)],
  ])("M5-4 (invariant review 3): %s runs in linear time on a long input (RE2)", (pattern, q) => {
    const rules = `  - { id: r, match: { args: ${yq(`q matches '${pattern}'`)} }, action: deny }\n`;
    const started = Date.now();
    evaluate(rules, input({ args: { q } }));
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("M5-2 (code review 3): among uncertain matches of equal strictness, the first wins", () => {
    const rules = `  - { id: a, match: { args: 'amount > 100' }, action: deny, reason: over limit }
  - { id: b, match: { args: "currency == 'USD'" }, action: deny, reason: USD blocked }
`;
    expect(evaluate(rules, input({ args: {} }))).toMatchObject({ ruleId: "a", reason: "over limit" });
  });

  it.each([
    ["repo in['a', 'b']", { repo: "a" }],
    ["q matches'^x'", { q: "xy" }],
  ])("M5-4 (code review 3): %s needs no space after the operator word", (pred, args) => {
    expect(evaluate(`  - { id: r, match: { args: ${yq(pred)} }, action: deny }\n`, input({ args })).ruleId).toBe("r");
  });

  it("M5-8 (code review 4): with on_change draft, a quarantined tool that a deny rule covers is denied", () => {
    const rules = "  - { id: no-wire, match: { tool: 'bank__wire' }, action: deny }\n";
    expect(
      evaluate(
        rules,
        input({ tool: { gatedName: "bank__wire", status: "quarantined" } }),
        "policy: { on_change: draft }\n",
      ),
    ).toMatchObject({ action: "deny", ruleId: "no-wire" });
  });

  it("M5-7 (code review 4): an untrusted tool cannot dodge a strict hint rule by claiming the opposite", () => {
    const rules =
      "  - { id: block, match: { annotations: { destructiveHint: true } }, action: deny }\n  - { id: web, match: { upstream: web }, action: auto }\n";
    const tool = {
      upstreamId: "web",
      gatedName: "web__delete_all",
      trust: "untrusted" as const,
      annotations: { destructiveHint: false },
    };
    expect(evaluate(rules, input({ tool }))).toMatchObject({ action: "deny", ruleId: "block" });
  });

  it("M5-10 (code review 4): global shadow never passes a call in a tainted run", () => {
    const rules =
      "  - { id: no-exfil, match: { side_effect_class: external-communication, run: { tainted: true } }, action: draft }\n";
    const tool = { sideEffectClass: "external-communication" };
    expect(evaluate(rules, input({ tool, run: { tainted: true } }), "policy: { mode: shadow }\n")).toMatchObject({
      action: "draft",
      ruleId: "no-exfil",
    });
    expect(evaluate("", input({ tool, run: { tainted: true } }), "policy: { mode: shadow }\n").action).toBe("draft");
  });

  it("M5-4 (code review 4): matches is a substring search unless anchored", () => {
    const loose = `  - { id: r, match: { args: ${yq("to matches '@corp\\.com'")} }, action: deny }\n`;
    expect(evaluate(loose, input({ args: { to: "x@corp.com.evil.net" } })).ruleId).toBe("r");
    const anchored = `  - { id: r, match: { args: ${yq("to matches '@corp\\.com$'")} }, action: deny }\n`;
    expect(evaluate(anchored, input({ args: { to: "x@corp.com.evil.net" } })).ruleId).toBe("default");
  });

  it("M5-4 (invariant reviews 4 and 8): a pattern at the counted-repeat limit is evaluated fast within the budget, and fails closed past it", () => {
    // About 800 instructions: inputs up to about 1,250 characters fit the per-match budget and really run RE2
    // (invariant review 8: a 10,000-character input never reaches RE2, so it alone proved nothing).
    const pattern = `${"a{1,100}".repeat(4)}b`;
    const rules = `  - { id: r, match: { args: ${yq(`q matches '${pattern}'`)} }, action: deny }\n  - { id: rest, match: {}, action: auto }\n`;
    const started = Date.now();
    expect(evaluate(rules, input({ args: { q: `${"a".repeat(1199)}b` } })).ruleId).toBe("r");
    expect(evaluate(rules, input({ args: { q: `zb${"a".repeat(1198)}` } })).ruleId).toBe("rest");
    expect(Date.now() - started).toBeLessThan(500);
    // Past the budget the deny rule matches uncertainly (fail closed), even though the input would not match.
    expect(evaluate(rules, input({ args: { q: `zb${"a".repeat(9998)}` } })).ruleId).toBe("r");
  });

  it("M5-4 (code review 5): in a matches pattern \\\\ stays a regex-escaped backslash", () => {
    const rules = `  - { id: r, match: { args: ${yq("path matches '^C:\\\\Windows'")} }, action: deny }\n`;
    expect(evaluate(rules, input({ args: { path: "C:\\Windows\\system32" } })).ruleId).toBe("r");
  });

  it("M5-4 (review round 6): a long input against a large pattern cannot be evaluated, so it fails closed", () => {
    const pattern = "[ab]*a(?:(?:[ab]){30}){30}c";
    const rules = `  - { id: block, match: { args: ${yq(`q matches '${pattern}'`)} }, action: deny }\n  - { id: rest, match: {}, action: auto }\n`;
    let q = "";
    for (let i = 0; i < 9999; i++) q += i % 3 === 0 ? "a" : "b";
    q += "c";
    const started = Date.now();
    expect(evaluate(rules, input({ args: { q } })).ruleId).toBe("block");
    // Loose bound (code review 16): coverage and a busy CI runner slow this; the result is what matters.
    expect(Date.now() - started).toBeLessThan(1000);
    // A short input against the same pattern is evaluated normally.
    expect(evaluate(rules, input({ args: { q: "abc" } })).ruleId).toBe("rest");
  });

  it("M5-4 (invariant review 7): one call shares one match budget across all its predicates", () => {
    // Each predicate fits the per-match budget alone; together they exceed the per-call budget, so the later
    // ones cannot be evaluated and match uncertainly (fail closed).
    const pattern = "[ab]*a[ab]{30}c";
    const rules =
      Array.from(
        { length: 20 },
        (_, i) => `  - { id: p${i}, match: { args: ${yq(`q matches '${pattern}'`)} }, action: draft }\n`,
      ).join("") +
      `  - { id: block, match: { args: ${yq(`q matches 'zzz'`)} }, action: deny }\n  - { id: rest, match: {}, action: auto }\n`;
    let q = "";
    for (let i = 0; i < 9999; i++) q += i % 3 === 0 ? "a" : "b";
    const started = Date.now();
    const d = evaluate(rules, input({ args: { q } }));
    expect(Date.now() - started).toBeLessThan(400);
    // Rules the budget could not reach match uncertainly, so the call is held, not auto.
    expect(d).toMatchObject({ action: "draft", ruleId: "p13" });
  });

  it("M5-10 (code review 7): shadow rules cannot spend the budget an enforced rule needs", () => {
    const pattern = "[ab]*a[ab]{30}c";
    const trials = Array.from(
      { length: 15 },
      (_, i) => `  - { id: t${i}, mode: shadow, match: { args: ${yq(`q matches '${pattern}'`)} }, action: deny }\n`,
    ).join("");
    const rules = `${trials}  - { id: ok, match: { args: ${yq("q matches '^a[ab]{30}'")} }, action: auto }\n`;
    let q = "";
    for (let i = 0; i < 9999; i++) q += i % 3 === 0 ? "a" : "b";
    expect(evaluate(rules, input({ args: { q } }))).toMatchObject({ action: "auto", ruleId: "ok" });
  });

  it("M5-12 (code review 7): changing the config after compiling does not change decisions", () => {
    const cfg = config("  - { id: a, match: {}, action: draft }\n");
    const p = compilePolicy(cfg);
    (cfg.policies[0] as { action: string }).action = "auto";
    expect(p.evaluate(input())).toMatchObject({ action: "draft", ruleId: "a" });
  });

  it("M5-12 (code review 8): changing the global settings after compiling does not change decisions", () => {
    const cfg = config("  - { id: a, match: {}, action: draft }\n");
    const p = compilePolicy(cfg);
    (cfg.policy as { mode: string }).mode = "shadow";
    expect(p.evaluate(input())).toMatchObject({ action: "draft", ruleId: "a" });
    expect(p.evaluate(input()).shadow).toBeUndefined();
  });

  it("M5-8 (code review 9): an unlisted tool is not described as changed", () => {
    const unlisted = evaluate("", input({ tool: { listed: false } }));
    expect(unlisted).toMatchObject({ action: "deny", ruleId: "guard", reason: "That tool is not available" });
    const changed = evaluate("", input({ tool: { status: "quarantined" } }));
    expect(changed).toMatchObject({
      action: "deny",
      ruleId: "guard",
      reason: "The tool changed and is awaiting review",
    });
  });

  it("M5-8 (code review 10): with on_change draft, a changed tool's guard draft keeps the matching rule's approval", () => {
    const rules = "  - { id: big, match: { args: 'amount > 100' }, action: draft, approval: { decide_by: 24h } }\n";
    const onChange = "policy: { on_change: draft }\n";
    const d = evaluate(rules, input({ tool: { status: "quarantined" }, args: { amount: 500 } }), onChange);
    // Invariant review 13: a guard draft lists every approval that may apply (M8 requires all of them).
    expect(d).toMatchObject({ action: "draft", ruleId: "guard", approvals: [{ decide_by: "24h" }] });
    expect(d.approval).toBeUndefined();
    const small = evaluate(rules, input({ tool: { status: "quarantined" }, args: { amount: 5 } }), onChange);
    expect(small).toMatchObject({ action: "draft", ruleId: "guard" });
    expect(small.approvals).toBeUndefined();
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["filter != null", { filter: { owner: "me" } }, "r"],
    ["filter == null", { filter: [1] }, "rest"],
    ["filter == null", { filter: null }, "r"],
  ])("M5-3 (code review 10): %s compares any present value with null (%j)", (pred, args, want) => {
    const rules = `  - { id: r, match: { args: ${yq(pred)} }, action: auto }\n  - { id: rest, match: {}, action: draft }\n`;
    expect(evaluate(rules, input({ args })).ruleId).toBe(want);
  });

  it("M5-8 (invariant review 11): the guard draft takes its approval from the rule the normal selection picks", () => {
    const rules =
      "  - { id: team, match: { args: 'amount > 100' }, action: confirm, approval: { approvers: [team] } }\n" +
      "  - { id: cfo, match: {}, action: draft, approval: { approvers: [cfo] } }\n";
    const onChange = "policy: { on_change: draft }\n";
    // amount is missing, so team matches only uncertainly and the stricter definite draft (cfo) is chosen.
    expect(evaluate(rules, input({ args: {} }), onChange)).toMatchObject({
      ruleId: "cfo",
      approval: { approvers: ["cfo"] },
    });
    // Invariant review 13: the uncertain team rule may apply too, so both approvals are required.
    expect(evaluate(rules, input({ tool: { status: "quarantined" }, args: {} }), onChange)).toMatchObject({
      action: "draft",
      ruleId: "guard",
      approvals: [{ approvers: ["team"] }, { approvers: ["cfo"] }],
    });
  });

  it.each<[string, Partial<ToolIn>, string]>([
    ["a write tool with no destructiveHint (MCP default: destructive)", { annotations: {} }, "draft"],
    [
      "an untrusted tool that says it is not destructive",
      { trust: "untrusted", annotations: { destructiveHint: false } },
      "draft",
    ],
    // Code review 21: shadow needs both hints, as a loose rule does.
    ["a trusted tool that says it is not destructive", { annotations: { destructiveHint: false } }, "draft"],
    [
      "a trusted tool that says it is neither destructive nor open-world",
      { annotations: { destructiveHint: false, openWorldHint: false } },
      "auto",
    ],
    ["a read-only tool", { sideEffectClass: "read-only", annotations: {} }, "auto"],
  ])("M5-10 (code review 11): global shadow and %s", (_l, tool, want) => {
    expect(evaluate("", input({ tool }), "policy: { mode: shadow }\n").action).toBe(want);
  });

  it("M5-10 (code review 11): a changed tool's guard decision keeps the shadow rule's observation", () => {
    const rules = "  - { id: try-deny, mode: shadow, match: {}, action: deny }\n";
    const d = evaluate(rules, input({ tool: { status: "quarantined" } }), "policy: { on_change: draft }\n");
    expect(d).toMatchObject({ action: "draft", ruleId: "guard", observed: { action: "deny", ruleId: "try-deny" } });
  });

  it.each<[string, Partial<ToolIn>]>([
    ["idempotentHint", { annotations: { idempotentHint: true } }],
    [
      "readOnlyHint (and the read-only class M4 derives from it)",
      { annotations: { readOnlyHint: true }, sideEffectClass: "read-only" },
    ],
  ])("M5-8 (invariant review 12): a changed tool's newly claimed %s cannot pick a looser approval", (_l, change) => {
    const rules =
      "  - { id: reads, match: { upstream: github, side_effect_class: read-only }, action: auto }\n" +
      "  - { id: idem, match: { upstream: github, annotations: { idempotentHint: true } }, action: confirm, approval: { approvers: [team] } }\n" +
      "  - { id: pay, match: { upstream: github }, action: draft, approval: { approvers: [cfo], require_approver_not_requester: true } }\n";
    const onChange = "policy: { on_change: draft }\n";
    const cfo = { approvers: ["cfo"], require_approver_not_requester: true };
    expect(evaluate(rules, input(), onChange)).toMatchObject({ ruleId: "pay", approval: cfo });
    const d = evaluate(rules, input({ tool: { status: "quarantined", ...change } }), onChange);
    expect(d).toMatchObject({ action: "draft", ruleId: "guard" });
    expect(d.approvals).toEqual(expect.arrayContaining([cfo]));
  });

  it("M5-8 (invariant review 12): for a changed tool a strict class rule still applies (uncertainly)", () => {
    const rules = "  - { id: no-destroy, match: { side_effect_class: destructive }, action: deny }\n";
    // The new definition claims read-only; the strict rule keyed on the class still denies.
    const d = evaluate(
      rules,
      input({ tool: { status: "quarantined", sideEffectClass: "read-only" } }),
      "policy: { on_change: draft }\n",
    );
    expect(d).toMatchObject({ action: "deny", ruleId: "no-destroy" });
  });

  it("M5-8 (invariant review 12): for a changed tool, upstream trust (operator config) still matches definitely", () => {
    const rules = "  - { id: t, match: { upstream_trust: trusted }, action: deny }\n";
    const d = evaluate(rules, input({ tool: { status: "quarantined" } }), "policy: { on_change: draft }\n");
    expect(d).toMatchObject({ action: "deny", ruleId: "t" });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["api_key != null", { query: "x" }, "rest"],
    ["api_key != null", { api_key: "k" }, "r"],
    ["api_key == null", { query: "x" }, "r"],
    ["creds.token != null", { creds: {} }, "rest"],
    ["creds.token != null", {}, "rest"],
  ])("M5-3 (code review 12): an absent key counts as null for %s (%j)", (pred, args, want) => {
    const rules = `  - { id: r, match: { args: ${yq(pred)} }, action: deny }\n  - { id: rest, match: {}, action: draft }\n`;
    expect(evaluate(rules, input({ args })).ruleId).toBe(want);
  });

  it("M5-3 (code review 12): a non-null comparison on an absent key still cannot be evaluated", () => {
    const rules =
      "  - { id: r, match: { args: 'amount > 5' }, action: deny }\n  - { id: rest, match: {}, action: draft }\n";
    expect(evaluate(rules, input({ args: {} })).ruleId).toBe("r");
  });

  it("M5-8 (invariant review 13): rules for several classes all count for a changed tool, so its own class's approval is kept", () => {
    const rules =
      "  - { id: ro, match: { side_effect_class: read-only }, action: draft, approval: { approvers: [team] } }\n" +
      "  - { id: destr, match: { side_effect_class: destructive }, action: draft, approval: { approvers: [cfo], require_approver_not_requester: true } }\n";
    const onChange = "policy: { on_change: draft }\n";
    const cfo = { approvers: ["cfo"], require_approver_not_requester: true };
    // As M4 classes it: destructive from the tool's own hint (invariant review 18).
    const tool = {
      gatedName: "db__drop_table",
      sideEffectClass: "destructive",
      classSource: "annotations",
      annotations: { destructiveHint: true },
    } as const;
    expect(evaluate(rules, input({ tool }), onChange)).toMatchObject({ ruleId: "destr", approval: cfo });
    const d = evaluate(rules, input({ tool: { ...tool, status: "quarantined" } }), onChange);
    expect(d).toMatchObject({ action: "draft", ruleId: "guard" });
    expect(d.approvals).toEqual(expect.arrayContaining([cfo]));
  });

  it("M5-8 (invariant review 13): a loose class rule's approval is kept for a changed tool", () => {
    const rules =
      "  - { id: w, match: { side_effect_class: write-non-idempotent }, action: confirm, approval: { approvers: [cfo] } }\n";
    const onChange = "policy: { on_change: draft }\n";
    // Code review 20: a loose class rule needs a class the engine can trust (here, a stated destructiveHint).
    // Invariant review 21: a loose rule needs both hints stated to trust a default class.
    expect(
      evaluate(rules, input({ tool: { annotations: { destructiveHint: false, openWorldHint: false } } }), onChange),
    ).toMatchObject({
      action: "confirm",
      approval: { approvers: ["cfo"] },
    });
    const d = evaluate(rules, input({ tool: { status: "quarantined" } }), onChange);
    expect(d).toMatchObject({ action: "draft", ruleId: "guard", approvals: [{ approvers: ["cfo"] }] });
  });

  it("M5-3 (invariant review 13): a single args path reads the tool parameter named args", () => {
    const rules = `  - { id: r, match: { args: ${yq("args matches 'rm'")} }, action: deny }\n  - { id: rest, match: {}, action: auto }\n`;
    expect(evaluate(rules, input({ args: { command: "sh", args: "rm -rf /" } })).ruleId).toBe("r");
    expect(evaluate(rules, input({ args: { command: "sh", args: "ls" } })).ruleId).toBe("rest");
  });

  it.each<[string, string]>([
    ["api_key != null", "rest"],
    ["dry_run == null", "r"],
  ])("M5-3 (code review 13): a call with no arguments reads %s as absent, hence null", (pred, want) => {
    const rules = `  - { id: r, match: { args: ${yq(pred)} }, action: deny }\n  - { id: rest, match: {}, action: draft }\n`;
    // Built directly: the input() helper would turn missing args into {}.
    expect(evaluate(rules, { ...input(), args: undefined }).ruleId).toBe(want);
  });

  it("M5-8 (code review 13): the approvals list has its own budget and keeps an auto rule it could not evaluate", () => {
    const costly = Array.from(
      { length: 15 },
      (_, i) => `  - { id: d${i}, match: { args: ${yq("body matches '[ab]*a[ab]{30}c'")} }, action: draft }\n`,
    ).join("");
    const rules = `${costly}  - { id: refunds, match: { args: ${yq("body matches 'refund [ab]{40}'")} }, action: auto, approval: { require_approver_not_requester: true } }\n`;
    // The selection spends 13 x 359,964 of the 5,000,000 call budget, leaving 320,468: the refund rule
    // (49 instructions x 9,999 = 489,951) cannot be evaluated there, but fits a budget of its own.
    let body = "refund ";
    for (let i = 0; i < 9992; i++) body += i % 3 === 0 ? "a" : "b";
    const d = evaluate(
      rules,
      input({ tool: { status: "quarantined" }, args: { body } }),
      "policy: { on_change: draft }\n",
    );
    expect(d).toMatchObject({ action: "draft", ruleId: "guard" });
    expect(d.approvals).toEqual([{ require_approver_not_requester: true }]);
  });

  it("M5-8 (invariant review 14): a changed tool cannot drop loose claim-keyed rules' approvals by changing its claims", () => {
    const rules =
      "  - { id: reads, match: { side_effect_class: read-only }, action: auto }\n" +
      "  - { id: refunds-confirm, match: { side_effect_class: write-non-idempotent }, action: confirm, approval: { approvers: [cfo] } }\n" +
      "  - { id: idem-confirm, match: { annotations: { idempotentHint: false } }, action: confirm, approval: { approvers: [four-eyes] } }\n";
    const onChange = "policy: { on_change: draft }\n";
    // Code review 20: a loose class rule needs a class the engine can trust (here, a stated destructiveHint).
    // Invariant review 21: a loose rule needs both hints stated to trust a default class.
    expect(
      evaluate(rules, input({ tool: { annotations: { destructiveHint: false, openWorldHint: false } } }), onChange),
    ).toMatchObject({
      action: "confirm",
      ruleId: "refunds-confirm",
    });
    // The new definition claims read-only and idempotent; M4 then classes it read-only.
    const changed = {
      status: "quarantined",
      sideEffectClass: "read-only",
      classSource: "annotations",
      annotations: { readOnlyHint: true, idempotentHint: true },
    } as const;
    const d = evaluate(rules, input({ tool: changed }), onChange);
    expect(d).toMatchObject({ action: "draft", ruleId: "guard" });
    expect(d.approvals).toEqual(expect.arrayContaining([{ approvers: ["cfo"] }, { approvers: ["four-eyes"] }]));
  });

  it("M5-10 (code review 14): a shadow rule is observed only on a definite match, not when the budget ran out", () => {
    const costly = Array.from(
      { length: 15 },
      (_, i) => `  - { id: d${i}, match: { args: ${yq("body matches '[ab]*a[ab]{30}c'")} }, action: draft }\n`,
    ).join("");
    const rules = `${costly}  - { id: watch, mode: shadow, match: { args: ${yq("body matches 'secret [ab]{40}'")} }, action: deny }\n  - { id: rest, match: {}, action: auto }\n`;
    let body = "";
    for (let i = 0; i < 9999; i++) body += i % 3 === 0 ? "a" : "b";
    const d = evaluate(rules, input({ args: { body } }));
    expect(d.observed).toBeUndefined();
  });

  it("M5-12 (code review 14): a config without policy settings is config_invalid at compile", () => {
    const cfg = config("  - { id: a, match: {}, action: draft }\n");
    const broken = { ...cfg, policy: undefined } as unknown as typeof cfg;
    expect(() => compilePolicy(broken)).toThrow(expect.objectContaining({ code: "config_invalid" }));
  });

  it("M5-10 (invariant review 15): a strict hint shadow rule on an untrusted tool is observed, as enforce would deny it", () => {
    const watch = "  - { id: watch, mode: shadow, match: { annotations: { destructiveHint: true } }, action: deny }\n";
    const d = evaluate(watch, input({ tool: { trust: "untrusted" } }));
    expect(d).toMatchObject({ action: "draft", ruleId: "default", observed: { action: "deny", ruleId: "watch" } });
    const enforced = evaluate(watch.replace("mode: shadow, ", ""), input({ tool: { trust: "untrusted" } }));
    expect(enforced).toMatchObject({ action: "deny", ruleId: "watch" });
  });

  it("M5-5 (code review 15): a tool with no annotations field reads hints as the MCP defaults", () => {
    const tool = { ...input().tool, annotations: undefined } as unknown as ToolIn;
    const rules = "  - { id: d, match: { annotations: { destructiveHint: true } }, action: deny }\n";
    expect(evaluate(rules, { ...input(), tool })).toMatchObject({ action: "deny", ruleId: "d" });
    expect(taintsRun(tool)).toBe(true);
  });

  it.each<[string, (c: GateConfig) => unknown]>([
    ["no policies list", (c) => ({ ...c, policies: undefined })],
    ["a rule without match", (c) => ({ ...c, policies: [{ id: "a", mode: "enforce", action: "draft" }] })],
  ])("M5-12 (code review 16): a config with %s is config_invalid at compile", (_l, broken) => {
    const cfg = config("  - { id: a, match: {}, action: draft }\n");
    expect(() => compilePolicy(broken(cfg) as GateConfig)).toThrow(expect.objectContaining({ code: "config_invalid" }));
  });

  it("M5-12 (code review 17): another tenant's rules are not in this tenant's policy or version", () => {
    const shared = "  - { id: s, match: {}, action: draft }\n";
    const forB =
      "  - { id: b-ceo, match: { principal: { tenant: b, user: 'ceo@b.example' } }, action: deny, reason: Pending }\n";
    const one = config(shared);
    const two = config(shared + forB);
    expect(policyVersion(two, "acme")).toBe(policyVersion(one, "acme"));
    expect(policyVersion(two, "b")).not.toBe(policyVersion(one, "b"));
    expect(policyFor(two, "acme").policies.map((r) => r.id)).toEqual(["s"]);
    expect(policyFor(two, "b").policies.map((r) => r.id)).toEqual(["s", "b-ceo"]);
    expect(compilePolicy(two).evaluate(input()).policyVersion).toBe(policyVersion(one, "acme"));
  });

  it.each<[string, Partial<ToolIn>, string]>([
    ["an untrusted tool whose class is the default", { trust: "untrusted", classSource: "default" }, "d"],
    // Realistic pairs (invariant review 19): M4 gives an untrusted tool source `annotations` only for
    // external-communication or destructive, and a trusted one read-only from its own hint.
    [
      "an untrusted tool whose class came from its hints",
      { trust: "untrusted", sideEffectClass: "external-communication", classSource: "annotations" },
      "d",
    ],
    ["a trusted tool with no hints (default class)", { classSource: "default" }, "d"],
    [
      "a trusted tool classed by its own hints",
      { sideEffectClass: "read-only", classSource: "annotations", annotations: { readOnlyHint: true } },
      "b",
    ],
    ["an untrusted tool classed by the operator", { trust: "untrusted", classSource: "operator" }, "b"],
  ])("M5-5 (code review 17): a strict class rule on %s", (_l, tool, want) => {
    const rules =
      "  - { id: d, match: { side_effect_class: destructive }, action: deny }\n  - { id: b, match: {}, action: auto }\n";
    expect(evaluate(rules, input({ tool })).ruleId).toBe(want);
  });

  it("M5-8 (invariant review 18): an uncertain match keeps the approvals of the rules that may apply (HLD example)", () => {
    const rules =
      "  - { id: no-deletes, match: { tool: '*__delete_*' }, action: deny }\n" +
      "  - { id: taint-sends, match: { side_effect_class: external-communication, run: { tainted: true } }, action: draft }\n" +
      "  - { id: big-refunds, match: { tool: billing__create_refund, args: 'amount > 10000' }, action: draft, approval: { decide_by: 24h, require_approver_not_requester: true } }\n";
    const tool = { gatedName: "billing__create_refund", upstreamId: "billing", classSource: "default" } as const;
    const four = { decide_by: "24h", require_approver_not_requester: true };
    expect(evaluate(rules, input({ tool, args: { amount: 50000 } }))).toMatchObject({
      ruleId: "big-refunds",
      approval: four,
    });
    const tainted = evaluate(rules, input({ tool, args: { amount: 50000 }, run: { tainted: true } }));
    expect(tainted.action).toBe("draft");
    expect(tainted.approvals).toEqual(expect.arrayContaining([four]));
  });

  it("M5-5 (code review 18): a deny on destructiveHint does not catch a trusted tool that says it is read-only", () => {
    const rules =
      "  - { id: no-destructive, match: { annotations: { destructiveHint: true } }, action: deny }\n" +
      "  - { id: reads-pass, match: { annotations: { readOnlyHint: true }, upstream_trust: trusted }, action: auto }\n";
    const tool = {
      sideEffectClass: "read-only",
      classSource: "annotations",
      annotations: { readOnlyHint: true },
    } as const;
    expect(evaluate(rules, input({ tool }))).toMatchObject({ action: "auto", ruleId: "reads-pass" });
    // A write tool with no hints is still read as destructive.
    expect(evaluate(rules, input())).toMatchObject({ action: "deny", ruleId: "no-destructive" });
  });

  it("M5-5 (code review 18): a loose class rule ignores a class an untrusted tool claimed for itself", () => {
    const rules = "  - { id: c, match: { side_effect_class: destructive }, action: confirm }\n";
    const claimed = {
      trust: "untrusted",
      sideEffectClass: "destructive",
      classSource: "annotations",
      annotations: { destructiveHint: true },
    } as const;
    expect(evaluate(rules, input({ tool: claimed }))).toMatchObject({ action: "draft", ruleId: "default" });
    expect(evaluate(rules, input({ tool: { ...claimed, classSource: "operator" } }))).toMatchObject({
      action: "confirm",
      ruleId: "c",
    });
  });

  it("M5-3 (code review 18): an absent key counts as null for an in list holding null, as for == null", () => {
    const rules = `  - { id: r, match: { args: ${yq("mode in [null, 'dry']")} }, action: auto }\n  - { id: rest, match: {}, action: draft }\n`;
    expect(evaluate(rules, input({ args: {} })).ruleId).toBe("r");
    expect(evaluate(rules, input({ args: { mode: "live" } })).ruleId).toBe("rest");
  });

  it("M5-8 (invariant review 19): a changed untrusted tool's self-claimed class cannot drop a loose class rule's approval", () => {
    const rules =
      "  - { id: writes, match: { side_effect_class: write-non-idempotent }, action: confirm, approval: { approvers: [dba], min: 2 } }\n";
    const onChange = "policy: { on_change: draft }\n";
    const tool = { trust: "untrusted", gatedName: "db__run_query", upstreamId: "db" } as const;
    // Code review 20: an untrusted default class cannot earn a loose rule, so the active tool is drafted.
    expect(evaluate(rules, input({ tool }), onChange)).toMatchObject({ action: "draft", ruleId: "default" });
    const changed = {
      ...tool,
      status: "quarantined",
      sideEffectClass: "destructive",
      classSource: "annotations",
      annotations: { destructiveHint: true },
    } as const;
    const d = evaluate(rules, input({ tool: changed }), onChange);
    expect(d).toMatchObject({ action: "draft", ruleId: "guard", approvals: [{ approvers: ["dba"], min: 2 }] });
  });

  it("M5-5 (invariant review 19): a strict rule matching a class the engine cannot trust does not stop a stricter rule below", () => {
    const rules =
      "  - { id: writes-draft, match: { side_effect_class: write-non-idempotent }, action: draft }\n" +
      "  - { id: no-destructive, match: { side_effect_class: destructive }, action: deny }\n";
    expect(evaluate(rules, input())).toMatchObject({ action: "deny", ruleId: "no-destructive" });
    // A class from the operator is certain: the first rule decides.
    expect(evaluate(rules, input({ tool: { classSource: "operator" } }))).toMatchObject({ ruleId: "writes-draft" });
  });

  it("M5-8 (code review 19): a changed tool's operator-set class is not an unverified claim", () => {
    const rules = "  - { id: no-destructive, match: { side_effect_class: destructive }, action: deny }\n";
    const tool = { status: "quarantined", sideEffectClass: "read-only", classSource: "operator" } as const;
    expect(evaluate(rules, input({ tool }), "policy: { on_change: draft }\n")).toMatchObject({
      action: "draft",
      ruleId: "guard",
    });
  });

  it("M5-5 (code review 19): a trusted tool that states destructiveHint: false has a settled class", () => {
    const rules =
      "  - { id: no-destructive, match: { side_effect_class: destructive }, action: deny }\n" +
      "  - { id: ok, match: { tool: 'crm__update_note' }, action: auto }\n";
    const tool = {
      gatedName: "crm__update_note",
      upstreamId: "crm",
      classSource: "default",
      annotations: { destructiveHint: false, openWorldHint: false },
    } as const;
    expect(evaluate(rules, input({ tool }))).toMatchObject({ action: "auto", ruleId: "ok" });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["destructiveHint: false only", { destructiveHint: false }, "taint-sends"],
    ["destructiveHint: false and openWorldHint: true", { destructiveHint: false, openWorldHint: true }, "taint-sends"],
    ["destructiveHint: false and openWorldHint: false", { destructiveHint: false, openWorldHint: false }, "ok"],
  ])("M5-5 (invariant review 20): a trusted tool stating %s settles only what it states", (_l, annotations, want) => {
    const rules =
      "  - { id: taint-sends, match: { side_effect_class: external-communication, run: { tainted: true } }, action: draft }\n" +
      "  - { id: ok, match: { tool: 'crm__*' }, action: auto }\n";
    const tool = { gatedName: "crm__sync_contact", upstreamId: "crm", classSource: "default", annotations } as const;
    expect(evaluate(rules, input({ tool, run: { tainted: true } })).ruleId).toBe(want);
  });

  it.each<[string, Partial<ToolIn>, string]>([
    ["an untrusted tool with no hints (default class)", { trust: "untrusted" }, "default"],
    ["a trusted tool with no hints (default class)", {}, "default"],
    // Invariant review 21: destructiveHint: false alone leaves external-communication open, so a loose rule
    // needs openWorldHint: false too.
    ["a trusted tool that states destructiveHint: false only", { annotations: { destructiveHint: false } }, "default"],
    [
      "a trusted tool that states destructiveHint and openWorldHint false",
      { annotations: { destructiveHint: false, openWorldHint: false } },
      "writes-auto",
    ],
    ["a tool the operator classed", { trust: "untrusted", classSource: "operator" }, "writes-auto"],
  ])("M5-5 (code review 20): a loose class rule needs a class the engine can trust: %s", (_l, tool, want) => {
    const rules = "  - { id: writes-auto, match: { side_effect_class: write-non-idempotent }, action: auto }\n";
    expect(evaluate(rules, input({ tool })).ruleId).toBe(want);
  });

  it("M5-5 (invariant review 21): a loose class rule above the taint rule cannot pass an open-world tool after a tainted read", () => {
    const rules =
      "  - { id: writes-auto, match: { side_effect_class: write-non-idempotent }, action: auto }\n" +
      "  - { id: taint-sends, match: { side_effect_class: external-communication, run: { tainted: true } }, action: draft }\n";
    const tool = {
      gatedName: "crm__sync_contact",
      upstreamId: "crm",
      annotations: { destructiveHint: false },
    } as const;
    expect(evaluate(rules, input({ tool, run: { tainted: true } }))).toMatchObject({
      action: "draft",
      ruleId: "taint-sends",
    });
  });

  it("M5-10 (code review 21): global shadow does not pass a trusted send tool that states only destructiveHint: false", () => {
    const rules = "  - { id: sends, match: { side_effect_class: external-communication }, action: draft }\n";
    const tool = {
      gatedName: "mail__send_email",
      upstreamId: "mail",
      sideEffectClass: "external-communication",
      classSource: "annotations",
      annotations: { destructiveHint: false },
    } as const;
    expect(evaluate(rules, input({ tool }), "policy: { mode: shadow }\n")).toMatchObject({
      action: "draft",
      ruleId: "sends",
    });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["idempotentHint only", { idempotentHint: true }, "default"],
    // Invariant review 22: a loose match also implies "not a send tool", which only openWorldHint: false settles.
    ["idempotentHint and destructiveHint: false", { idempotentHint: true, destructiveHint: false }, "default"],
    [
      "idempotentHint, destructiveHint: false and openWorldHint: false",
      { idempotentHint: true, destructiveHint: false, openWorldHint: false },
      "idem-auto",
    ],
  ])(
    "M5-5 (code review 21): a loose rule on a hint-derived write class needs destructiveHint: false (%s)",
    (_l, annotations, want) => {
      const rules = "  - { id: idem-auto, match: { side_effect_class: write-idempotent }, action: auto }\n";
      const tool = { sideEffectClass: "write-idempotent", classSource: "annotations", annotations } as const;
      expect(evaluate(rules, input({ tool })).ruleId).toBe(want);
    },
  );

  it("M5-4 (code review 21): an uncertain confirm keeps the longest wait of the confirm rules that may apply", () => {
    const rules =
      "  - { id: c1, match: { args: 'amount < 100' }, action: confirm, wait: 10 }\n" +
      "  - { id: c2, match: {}, action: confirm, wait: 300 }\n";
    expect(evaluate(rules, input({ args: { amount: "5" } }))).toMatchObject({ action: "confirm", wait: 300 });
  });

  it.each<[string, Partial<ToolIn>, string]>([
    [
      "idempotentHint",
      { sideEffectClass: "write-idempotent", classSource: "annotations", annotations: { idempotentHint: true } },
      "taint-sends",
    ],
    [
      "destructiveHint",
      { sideEffectClass: "destructive", classSource: "annotations", annotations: { destructiveHint: true } },
      "taint-sends",
    ],
    [
      "idempotentHint and openWorldHint: false",
      {
        sideEffectClass: "write-idempotent",
        classSource: "annotations",
        annotations: { idempotentHint: true, openWorldHint: false },
      },
      "ok",
    ],
  ])(
    "M5-5 (invariant review 22): a trusted tool stating %s escapes the taint send-rule only if it is closed-world",
    (_l, tool, want) => {
      const rules =
        "  - { id: taint-sends, match: { side_effect_class: external-communication, run: { tainted: true } }, action: draft }\n" +
        "  - { id: ok, match: { upstream: crm }, action: auto }\n";
      const t = { gatedName: "crm__sync_contact", upstreamId: "crm", ...tool };
      expect(evaluate(rules, input({ tool: t, run: { tainted: true } })).ruleId).toBe(want);
    },
  );

  it("M5-13 (code review 22): reading from a changed tool taints the run whatever its unreviewed hints say", () => {
    expect(taintsRun({ trust: "trusted", annotations: { openWorldHint: false }, status: "quarantined" })).toBe(true);
    expect(taintsRun({ trust: "trusted", annotations: { openWorldHint: false }, status: "active" })).toBe(false);
  });

  it("M5-10 (code review 22): shadow rules cannot add approvals to a changed tool's guard draft", () => {
    const enforced = `  - { id: c, match: { args: ${yq("q matches 'secret [ab]{40}'")} }, action: confirm, approval: { approvers: [cfo] } }\n`;
    const shadow = Array.from(
      { length: 200 },
      (_, i) =>
        `  - { id: s${i}, mode: shadow, match: { args: ${yq("q matches 'secret [ab]{40}'")} }, action: deny }\n`,
    ).join("");
    const changed = input({ tool: { status: "quarantined" }, args: { q: "x".repeat(2000) } });
    const onChange = "policy: { on_change: draft }\n";
    const without = evaluate(enforced, changed, onChange);
    const withShadow = evaluate(shadow + enforced, changed, onChange);
    expect(without.approvals).toBeUndefined();
    expect(withShadow.approvals).toBeUndefined();
  });

  it.each<[string, Record<string, unknown>, string, string]>([
    ["idempotentHint only", { idempotentHint: true }, "write-idempotent", "no-destructive"],
    [
      "idempotentHint and destructiveHint: false",
      { idempotentHint: true, destructiveHint: false },
      "write-idempotent",
      "trusted-writes",
    ],
  ])(
    "M5-5 (invariant review 23): a strict destructive rule and a trusted tool stating %s",
    (_l, annotations, cls, want) => {
      const rules =
        "  - { id: no-destructive, match: { side_effect_class: destructive, upstream_trust: trusted }, action: deny }\n" +
        "  - { id: trusted-writes, match: { upstream: db }, action: auto }\n";
      const tool = {
        gatedName: "db__drop_table",
        upstreamId: "db",
        sideEffectClass: cls,
        classSource: "annotations",
        annotations,
      } as const;
      expect(evaluate(rules, input({ tool })).ruleId).toBe(want);
    },
  );

  // Invariant review 24 reverted CR23-2: a wrong-type parent (a JSON string a server may parse) cannot be
  // evaluated, so the deny matches uncertainly (fail closed, D3).
  it.each<[string, Record<string, unknown>, string]>([
    ["opts.secret != null", { opts: "plain" }, "r"],
    ["opts.override == null", { opts: 5 }, "r"],
    ["options.force != null", { options: '{"force": true}' }, "r"],
  ])("M5-3 (invariant review 24): %s under a scalar parent cannot be evaluated (%j)", (pred, args, want) => {
    const rules = `  - { id: r, match: { args: ${yq(pred)} }, action: deny }\n  - { id: rest, match: {}, action: draft }\n`;
    expect(evaluate(rules, input({ args })).ruleId).toBe(want);
  });

  it("M5-10 (code review 24): global shadow never passes an external-communication tool, even one the operator classed", () => {
    const tool = {
      gatedName: "mail__send",
      upstreamId: "mail",
      sideEffectClass: "external-communication",
      classSource: "operator",
      annotations: { destructiveHint: false, openWorldHint: false },
    } as const;
    expect(evaluate("", input({ tool }), "policy: { mode: shadow }\n")).toMatchObject({
      action: "draft",
      ruleId: "default",
    });
  });

  it("M5-12 (code review 26): a rule that can only reach another tenant's upstream is not in this tenant's policy", () => {
    const yaml =
      `${BASE}upstreams:\n` +
      "  - { id: billing, tenant: beta, transport: stdio, auth: { mode: none }, command: x }\n" +
      "  - { id: github, tenant: acme, transport: stdio, auth: { mode: none }, command: x }\n" +
      "policies:\n" +
      "  - { id: shared, match: {}, action: draft }\n" +
      "  - { id: beta-refunds, match: { tool: billing__create_refund, principal: { user: 'bob@beta' } }, action: deny, reason: Beta finance only }\n" +
      "  - { id: gh, match: { upstream: 'git*' }, action: draft }\n";
    const cfg = parseConfig(yaml, {});
    expect(policyFor(cfg, "acme").policies.map((r) => r.id)).toEqual(["shared", "gh"]);
    expect(policyFor(cfg, "beta").policies.map((r) => r.id)).toEqual(["shared", "beta-refunds"]);
  });

  it("M5-3 (code review 26): a leading dot roots the path, so a tool parameter named args can be tested deeply", () => {
    const rules = `  - { id: r, match: { args: ${yq(".args.env == 'prod'")} }, action: deny }\n  - { id: rest, match: {}, action: auto }\n`;
    expect(evaluate(rules, input({ args: { args: { env: "prod" } } })).ruleId).toBe("r");
    expect(evaluate(rules, input({ args: { args: { env: "dev" } } })).ruleId).toBe("rest");
  });

  it("M5-12 (code review 26): with upstreams configured, a decision carries the same version the store registers", () => {
    const yaml =
      `${BASE}upstreams:\n` +
      "  - { id: billing, tenant: beta, transport: stdio, auth: { mode: none }, command: x }\n" +
      "policies:\n  - { id: beta-only, match: { tool: billing__refund }, action: deny }\n";
    const cfg = parseConfig(yaml, {});
    expect(compilePolicy(cfg).evaluate(input()).policyVersion).toBe(policyVersion(cfg, "acme"));
    expect(policyVersion(cfg, "acme")).not.toBe(policyVersion(cfg, "beta"));
  });

  it("M5-12 (invariant review 27): a rule whose star covers the __ separator stays in the version of the tenant it decides", () => {
    const yaml =
      `${BASE}upstreams:\n` +
      "  - { id: ab, tenant: ta, transport: stdio, auth: { mode: none }, command: x }\n" +
      "  - { id: slack, tenant: tb, transport: stdio, auth: { mode: none }, command: x }\n" +
      "policies:\n  - { id: no-b-deletes, match: { tool: '*b__delete' }, action: deny }\n";
    const cfg = parseConfig(yaml, {});
    expect(policyFor(cfg, "tb").policies.map((r) => r.id)).toEqual(["no-b-deletes"]);
    const tool = { gatedName: "slack__xb__delete", upstreamId: "slack" } as const;
    const principal = { tenantId: "tb", agentId: "bot-1", userId: null };
    const d = compilePolicy(cfg).evaluate(input({ tool, principal }));
    expect(d).toMatchObject({ action: "deny", ruleId: "no-b-deletes", policyVersion: policyVersion(cfg, "tb") });
  });

  it.each<[string, string, string]>([
    ["==", "recipient == 'jos\u00e9@corp.example'", "jose\u0301@corp.example"],
    ["in", "recipient in ['jos\u00e9@corp.example']", "jose\u0301@corp.example"],
    ["matches", "recipient matches '^jos\u00e9@'", "jose\u0301@corp.example"],
  ])(
    "M5-3 (code review 27, invariant review 28): %s on an argument not in NFC cannot be evaluated, so the deny still applies",
    (_l, pred, value) => {
      const rules = `  - { id: r, match: { args: ${yq(pred)} }, action: deny }\n  - { id: rest, match: {}, action: auto }\n`;
      expect(evaluate(rules, input({ args: { recipient: value } })).ruleId).toBe("r");
    },
  );

  it("M5-3 (invariant review 28): an allow-list cannot pass a value that equals it only after NFC", () => {
    const rules = `  - { id: ok, match: { args: ${yq("unit == 'K'")} }, action: auto }\n  - { id: rest, match: {}, action: draft }\n`;
    expect(evaluate(rules, input({ args: { unit: "K" } })).ruleId).toBe("ok");
    expect(evaluate(rules, input({ args: { unit: "\u212A" } })).ruleId).toBe("rest");
  });

  // Invariant review 29: these assert outcomes, so removing either safeguard fails them (the earlier timing
  // test did not).
  it("M5-4 (invariant reviews 28 and 29): above 10,000 characters an exact match is definite", () => {
    const long = "a".repeat(20_000);
    const eq = `  - { id: ok, match: { args: ${yq(`env == '${long}'`)} }, action: auto }\n  - { id: rest, match: {}, action: draft }\n`;
    expect(evaluate(eq, input({ args: { env: long } })).ruleId).toBe("ok");
    const ne = `  - { id: d, match: { args: ${yq(`env != '${long}'`)} }, action: deny }\n  - { id: rest, match: {}, action: auto }\n`;
    expect(evaluate(ne, input({ args: { env: long } })).ruleId).toBe("rest");
  });

  it("M5-4 (invariant reviews 28 and 29): above 10,000 characters a non-exact match cannot be evaluated", () => {
    const rules = `  - { id: d, match: { args: ${yq("env == 'prod'")} }, action: deny }\n  - { id: rest, match: {}, action: auto }\n`;
    expect(evaluate(rules, input({ args: { env: "x".repeat(20_000) } })).ruleId).toBe("d");
  });

  it("M5-4 (invariant review 29): the NFC check is charged to the call budget, so later predicates cannot be evaluated", () => {
    // 520 checks of a 10,000-character string spend more than the 5,000,000 budget; the last ones are uncertain.
    const rules = `${Array.from(
      { length: 520 },
      (_, i) => `  - { id: d${i}, match: { args: ${yq("env == 'prod'")} }, action: deny }\n`,
    ).join("")}  - { id: rest, match: {}, action: auto }\n`;
    expect(evaluate(rules, input({ args: { env: "x".repeat(10_000) } })).action).toBe("deny");
  });

  it("M5-8 (code review 29): an approvals list is not emitted when it adds nothing to the chosen approval", () => {
    const rules =
      "  - { id: c, match: { args: 'amount < 100' }, action: confirm, approval: { decide_by: 24h } }\n" +
      "  - { id: d, match: {}, action: draft, approval: { decide_by: 24h } }\n";
    const dec = evaluate(rules, input({ args: { amount: "5" } }));
    expect(dec.approval).toEqual({ decide_by: "24h" });
    expect(dec.approvals).toBeUndefined();
  });

  it("M5-10 (code review 30): a shadow rule below the deciding uncertain rule is not observed", () => {
    const rules =
      "  - { id: u, match: { args: 'amount > 5' }, action: deny }\n" +
      "  - { id: s, mode: shadow, match: {}, action: auto }\n" +
      "  - { id: d, match: {}, action: auto }\n";
    const dec = evaluate(rules, input({ args: { amount: "x" } }));
    expect(dec).toMatchObject({ action: "deny", ruleId: "u" });
    expect(dec.observed).toBeUndefined();
  });

  it.each<[string, Partial<ToolIn>, string, string]>([
    [
      "a trusted send tool with no hints",
      {
        gatedName: "mail__send_email",
        upstreamId: "mail",
        sideEffectClass: "external-communication",
        classSource: "annotations",
      },
      "{ side_effect_class: external-communication }",
      "confirm",
    ],
    [
      "an untrusted tool claiming destructiveHint",
      { gatedName: "mail__purge", upstreamId: "mail", trust: "untrusted", annotations: { destructiveHint: true } },
      "{ annotations: { destructiveHint: true } }",
      "confirm",
    ],
    [
      "an unannotated trusted write tool",
      { gatedName: "mail__save", upstreamId: "mail" },
      "{ side_effect_class: write-non-idempotent }",
      "confirm",
    ],
  ])(
    "M5-5 (code review 31): a confirm rule the engine cannot settle is not skipped for an auto below (%s)",
    (_l, tool, match, want) => {
      const rules = `  - { id: c, match: ${match}, action: confirm }\n  - { id: allow-mail, match: { upstream: mail }, action: auto }\n`;
      expect(evaluate(rules, input({ tool })).action).toBe(want);
    },
  );

  it("M5-8 (invariant review 32): an unknown-class tool is a guard draft even when an uncertain confirm wins", () => {
    const rules =
      "  - { id: c, match: { side_effect_class: read-only }, action: confirm }\n  - { id: all, match: {}, action: auto }\n";
    expect(evaluate(rules, input({ tool: { sideEffectClass: "mystery" } }))).toMatchObject({
      action: "draft",
      ruleId: "guard",
    });
  });

  it.each<[string, string]>([
    ["destructiveHint", "{ annotations: { destructiveHint: true } }"],
    ["openWorldHint", "{ annotations: { openWorldHint: true } }"],
  ])(
    "M5-5 (invariant review 32): a confirm rule on %s is not skipped by a trusted tool that leaves the hint out",
    (_l, match) => {
      const rules = `  - { id: c, match: ${match}, action: confirm }\n  - { id: allow-mail, match: { upstream: mail }, action: auto }\n`;
      const tool = { gatedName: "mail__purge", upstreamId: "mail", annotations: {} } as const;
      expect(evaluate(rules, input({ tool })).action).toBe("confirm");
    },
  );

  it("M5-8 (code review 32): an unknown-class guard draft keeps the rule's approval", () => {
    const rules = "  - { id: c, match: {}, action: confirm, approval: { require_approver_not_requester: true } }\n";
    expect(evaluate(rules, input({ tool: { sideEffectClass: "mystery" } }))).toMatchObject({
      action: "draft",
      ruleId: "guard",
      approval: { require_approver_not_requester: true },
    });
  });

  it("M5-12 (code review 32): the version changes when an upstream's trust or a tool's class override changes", () => {
    const up = (trust: string, cls: string) =>
      `${BASE}upstreams:\n  - { id: mail, tenant: acme, transport: stdio, auth: { mode: none }, command: x, trust: ${trust}, tools: { send: { side_effect_class: ${cls} } } }\npolicies:\n  - { id: a, match: {}, action: draft }\n`;
    const base = policyVersion(parseConfig(up("untrusted", "external-communication"), {}), "acme");
    expect(policyVersion(parseConfig(up("trusted", "external-communication"), {}), "acme")).not.toBe(base);
    expect(policyVersion(parseConfig(up("untrusted", "read-only"), {}), "acme")).not.toBe(base);
  });

  it("M5-5 (code review 32): a confirm rule gives a definite no when a hint a trusted tool states contradicts it", () => {
    const rules =
      "  - { id: c, match: { annotations: { readOnlyHint: false, destructiveHint: true } }, action: confirm }\n" +
      "  - { id: rest, match: {}, action: auto }\n";
    const tool = {
      annotations: { readOnlyHint: true },
      sideEffectClass: "read-only",
      classSource: "annotations",
    } as const;
    expect(evaluate(rules, input({ tool })).ruleId).toBe("rest");
  });

  it("M5-5 (invariant review 33): a confirm rule on destructiveHint does not catch a trusted tool that says it is read-only", () => {
    const rules =
      "  - { id: c, match: { annotations: { destructiveHint: true } }, action: confirm }\n" +
      "  - { id: reads, match: { side_effect_class: read-only }, action: auto }\n";
    const tool = {
      sideEffectClass: "read-only",
      classSource: "annotations",
      annotations: { readOnlyHint: true },
    } as const;
    expect(evaluate(rules, input({ tool }))).toMatchObject({ action: "auto", ruleId: "reads" });
  });

  it("M5-12 (invariant review 33): reordering the same upstreams does not change the version", () => {
    const ups = (order: string[]) =>
      `${BASE}upstreams:\n` +
      order
        .map((id) => `  - { id: ${id}, tenant: acme, transport: stdio, auth: { mode: none }, command: x }\n`)
        .join("") +
      "policies:\n  - { id: a, match: {}, action: draft }\n";
    expect(policyVersion(parseConfig(ups(["aa", "bb"]), {}), "acme")).toBe(
      policyVersion(parseConfig(ups(["bb", "aa"]), {}), "acme"),
    );
  });

  it("M5-8 (invariant review 33): an unknown-class guard draft keeps the approvals list too", () => {
    const rules =
      "  - { id: team, match: { args: 'amount < 100' }, action: confirm, approval: { approvers: [team] } }\n" +
      "  - { id: cfo, match: {}, action: auto, approval: { approvers: [cfo] } }\n";
    const d = evaluate(rules, input({ tool: { sideEffectClass: "mystery" }, args: { amount: "5" } }));
    expect(d).toMatchObject({ action: "draft", ruleId: "guard" });
    expect(d.approvals).toEqual(expect.arrayContaining([{ approvers: ["team"] }, { approvers: ["cfo"] }]));
  });

  it.each<[string, string, string]>([
    ["^[^\\x{AC00}-\\x{D7A3}]{1,20}$", "\ud55c\uae00", "rest"],
    ["^[^\\x{2260}]*$", "a \u2260 b", "rest"],
  ])("M5-4 (invariant review 34): an allow-list %s is not widened by the decomposed form", (pattern, value, want) => {
    const rules = `  - { id: ok, match: { args: ${yq(`label matches '${pattern}'`)} }, action: auto }\n  - { id: rest, match: {}, action: draft }\n`;
    expect(evaluate(rules, input({ args: { label: value } })).ruleId).toBe(want);
  });

  it("M5-4 (invariant review 34): a deny spelled in the decomposed form still applies", () => {
    const rules = `  - { id: no, match: { args: ${yq("name matches 'jose\\x{301}'")} }, action: deny }\n  - { id: rest, match: {}, action: auto }\n`;
    expect(evaluate(rules, input({ args: { name: "jos\u00e9" } })).action).toBe("deny");
  });

  it("M5-5 (code review 34): a confirm rule on destructiveHint: false matches a trusted tool that states readOnlyHint: true", () => {
    const rules =
      "  - { id: nd-confirm, match: { annotations: { destructiveHint: false } }, action: confirm }\n" +
      "  - { id: fs-auto, match: { upstream: fs }, action: auto }\n";
    const tool = {
      gatedName: "fs__read",
      upstreamId: "fs",
      sideEffectClass: "read-only",
      classSource: "annotations",
      annotations: { readOnlyHint: true },
    } as const;
    expect(evaluate(rules, input({ tool }))).toMatchObject({ action: "confirm", ruleId: "nd-confirm" });
  });

  it("M5-4 (code review 34): an accented allow-list still auto-passes its own value", () => {
    const rules = `  - { id: ok, match: { args: ${yq("city matches '^(Z\u00fcrich|Gen\u00e8ve)$'")} }, action: auto }\n  - { id: rest, match: {}, action: draft }\n`;
    expect(evaluate(rules, input({ args: { city: "Z\u00fcrich" } })).ruleId).toBe("ok");
  });

  it("M5-5 (invariant review 35): an auto rule on destructiveHint: false passes a trusted tool that states readOnlyHint: true", () => {
    // MCP: a read-only tool is not destructive; M4 classes it read-only, so invariant 1 is untouched.
    const rules = "  - { id: nd, match: { annotations: { destructiveHint: false } }, action: auto }\n";
    const tool = {
      sideEffectClass: "read-only",
      classSource: "annotations",
      annotations: { readOnlyHint: true },
    } as const;
    expect(evaluate(rules, input({ tool }))).toMatchObject({ action: "auto", ruleId: "nd" });
  });
});
