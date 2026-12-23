import {
  CALL_MATCH_BUDGET,
  canonicalJson,
  evaluatePredicate,
  type GateConfig,
  GateError,
  hashJson,
  type Json,
  type MatchBudget,
  type Predicate,
  parsePredicate,
  SIDE_EFFECT_CLASSES,
} from "@drafthold/core";

/** A policy action (doc execution policies). */
export type Action = "auto" | "confirm" | "draft" | "deny";

/** What a decision is made from (HLD 5.4). */
export interface PolicyInput {
  readonly principal: { readonly tenantId: string; readonly agentId: string; readonly userId: string | null };
  /** The catalog entry for the called tool (M4 `listCatalog`), or null when the tool is not in the catalog. */
  readonly tool: {
    readonly gatedName: string;
    readonly upstreamId: string;
    /** Effective trust from the catalog (config and applied row). */
    readonly trust: "trusted" | "untrusted";
    readonly sideEffectClass: string;
    /**
     * Where the class came from (M4): `operator` config, the tool's own `annotations`, or the `default`. A strict
     * class rule trusts the class only when it came from the operator or a trusted tool's hints (code review 17).
     */
    readonly classSource: "operator" | "annotations" | "default";
    readonly annotations: Record<string, unknown>;
    readonly status: "active" | "quarantined";
    readonly listed: boolean;
  } | null;
  readonly args: unknown;
  readonly run: { readonly tainted: boolean };
}

/** A policy decision. `shadow` is what would have happened when a shadow rule turned it into `auto`. */
export interface Decision {
  readonly action: Action;
  readonly ruleId: string;
  readonly policyVersion: string;
  readonly reason?: string;
  readonly wait?: number;
  readonly approval?: Record<string, unknown>;
  /**
   * Every approval that may apply when the deciding rule is not certain: for a changed tool's guard draft
   * (judged by its claims and as unverified; invariant review 13), or when a rule matched only uncertainly
   * (invariant review 18). The engine cannot rank approvals, so M8 must require all of them; requiring more
   * can only hold the call more strictly.
   */
  readonly approvals?: readonly Record<string, unknown>[];
  readonly shadow?: { readonly action: Action; readonly ruleId: string };
  /** What the first matching per-rule shadow rule would have done (it changes nothing; D7). */
  readonly observed?: { readonly action: Action; readonly ruleId: string };
}

/** Rules compiled once, evaluated per call. */
export interface CompiledPolicy {
  /** The policy version for a tenant: its own rules only (code review 17). */
  versionFor(tenantId: string): string;
  evaluate(input: PolicyInput): Decision;
}

type Rule = GateConfig["policies"][number];

/** How a rule matched: definitely, not at all, or only because an argument could not be evaluated (D3). */
type MatchResult = "yes" | "no" | "uncertain";

interface CompiledRule {
  readonly rule: Rule;
  readonly approval?: Readonly<Record<string, unknown>>;
  /**
   * `unverified`: the tool's annotations and class come from a changed, unreviewed definition, so loose rules
   * cannot match on them and strict rules match on them only uncertainly (invariant review 12).
   */
  readonly test: (
    input: PolicyInput,
    tool: NonNullable<PolicyInput["tool"]>,
    budget: MatchBudget,
    unverified?: boolean,
    mayApply?: boolean,
  ) => MatchResult;
}

const RANK: Readonly<Record<Action, number>> = { auto: 0, confirm: 1, draft: 2, deny: 3 };

/** MCP spec defaults for tool hints, used by strict rules when a tool omits a hint (invariant review 3). */
const HINT_DEFAULTS: Readonly<Record<string, boolean>> = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === "object") {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
}

const KNOWN_CLASSES: ReadonlySet<string> = new Set(SIDE_EFFECT_CLASSES);

/**
 * `*` matches any run of characters; everything else is literal; the whole string must match. Linear-time
 * (no regex): names come from upstreams, and a regex glob with many stars can backtrack (code review 2).
 */
function glob(pattern: string): (s: string) => boolean {
  const parts = pattern.split("*");
  const first = parts[0] as string;
  const last = parts[parts.length - 1] as string;
  if (parts.length === 1) return (s) => s === pattern;
  return (s) => {
    if (s.length < first.length + last.length || !s.startsWith(first) || !s.endsWith(last)) return false;
    let at = first.length;
    const end = s.length - last.length;
    for (let k = 1; k < parts.length - 1; k++) {
      const p = parts[k] as string;
      const found = s.indexOf(p, at);
      if (found < 0 || found + p.length > end) return false;
      at = found + p.length;
    }
    return true;
  };
}

/** Whether a predicate ran out of this budget (read through a call, so it is not narrowed). */
function ranOut(budget: MatchBudget): boolean {
  return budget.exhausted === true;
}

/** A hint the tool itself states (own key only; code review 13, invariant review 14). */
function ownHint(tool: { readonly annotations: Record<string, unknown> }, key: string): unknown {
  // MCP's annotations field is optional: a missing one has no hints (code review 15).
  const a: unknown = tool.annotations;
  if (a === null || typeof a !== "object") return undefined;
  return Object.hasOwn(a, key) ? (a as Record<string, unknown>)[key] : undefined;
}

function compileRule(rule: Rule): CompiledRule {
  const m = rule.match;
  const checks: Array<(input: PolicyInput, tool: NonNullable<PolicyInput["tool"]>) => boolean> = [];
  if (m.upstream !== undefined) {
    const g = glob(m.upstream);
    checks.push((_i, t) => g(t.upstreamId));
  }
  if (m.tool !== undefined) {
    const g = glob(m.tool);
    checks.push((_i, t) => g(t.gatedName));
  }
  const strictRule = RANK[rule.action] >= RANK.draft;
  // The class is checked in `test`, where an unverified class is handled (invariant review 12).
  const classes =
    m.side_effect_class === undefined
      ? undefined
      : new Set<string>(Array.isArray(m.side_effect_class) ? m.side_effect_class : [m.side_effect_class]);
  if (m.upstream_trust !== undefined) {
    const trust = m.upstream_trust;
    checks.push((_i, t) => t.trust === trust);
  }
  // Annotations (D5, gate invariant 8). A rule looser than `draft` (auto, confirm) needs a trusted tool
  // (reviews 1 and 2). A `draft` rule that matches an untrusted tool's hints matches only uncertainly, so a
  // stricter rule below still applies (invariant review 3); `deny` rules are strict in the same way. Strict rules read a
  // missing or non-boolean hint as its MCP default (invariant review 3); loose rules need it stated.
  let hintsOnUntrusted: ((t: NonNullable<PolicyInput["tool"]>) => boolean) | undefined;
  let annotationCheck: ((t: NonNullable<PolicyInput["tool"]>) => boolean) | undefined;
  let hintUnstated: ((t: NonNullable<PolicyInput["tool"]>) => boolean) | undefined;
  let hintContradicted: ((t: NonNullable<PolicyInput["tool"]>) => boolean) | undefined;
  let hintAgrees: ((t: NonNullable<PolicyInput["tool"]>) => boolean) | undefined;
  if (m.annotations !== undefined) {
    const want = Object.entries(m.annotations);
    const strict = RANK[rule.action] >= RANK.draft;
    const hintValue = (t: NonNullable<PolicyInput["tool"]>, k: string): unknown => {
      // Own keys only: `toString` or `__proto__` must not resolve through the prototype (code review 13).
      const v = ownHint(t, k);
      if (!strict || typeof v === "boolean") return v;
      // MCP: destructiveHint and idempotentHint mean something only when readOnlyHint is false, so a tool that
      // says it is read-only is not destructive by default (code review 18).
      if (ownHint(t, "readOnlyHint") === true && k === "destructiveHint") return false;
      if (ownHint(t, "readOnlyHint") === true && k === "idempotentHint") return v;
      return Object.hasOwn(HINT_DEFAULTS, k) ? HINT_DEFAULTS[k] : v;
    };
    // On an untrusted tool a hint claim means nothing, so a strict rule matches it uncertainly whatever the
    // claimed value: an upstream cannot dodge a deny by claiming the opposite hint (code review 4).
    annotationCheck = (t) =>
      strict
        ? t.trust === "untrusted" || want.every(([k, v]) => hintValue(t, k) === v)
        : t.trust === "trusted" && want.every(([k, v]) => hintValue(t, k) === v);
    if (strict) hintsOnUntrusted = (t) => t.trust === "untrusted";
    // A hint the tool does not state as a boolean is unknown (MCP reads a missing one as its default), so a
    // `confirm` rule matches it uncertainly rather than not at all (invariant review 32).
    // A tool that states readOnlyHint: true is not destructive, as strict rules read it (CR18-1; invariant
    // review 33).
    const stated = (t: NonNullable<PolicyInput["tool"]>, k: string): unknown =>
      k === "destructiveHint" && ownHint(t, k) === undefined && ownHint(t, "readOnlyHint") === true
        ? false
        : ownHint(t, k);
    hintUnstated = (t) => want.some(([k]) => typeof stated(t, k) !== "boolean");
    // ...but a hint the tool does state that contradicts the rule settles it (code review 32).
    hintContradicted = (t) => want.some(([k, v]) => typeof stated(t, k) === "boolean" && stated(t, k) !== v);
    hintAgrees = (t) => want.every(([k, v]) => stated(t, k) === v);
  }
  if (m.principal !== undefined) {
    const { tenant, agent, user } = m.principal;
    if (tenant !== undefined) {
      const g = glob(tenant);
      checks.push((i) => g(i.principal.tenantId));
    }
    if (agent !== undefined) {
      const g = glob(agent);
      checks.push((i) => g(i.principal.agentId));
    }
    if (user !== undefined) {
      const g = glob(user);
      checks.push((i) => i.principal.userId !== null && g(i.principal.userId));
    }
  }
  if (m.run !== undefined) {
    const tainted = m.run.tainted;
    checks.push((i) => i.run.tainted === tainted);
  }
  let preds: Predicate[] = [];
  if (m.args !== undefined) {
    try {
      preds = (Array.isArray(m.args) ? m.args : [m.args]).map(parsePredicate);
    } catch (e) {
      // parseConfig has already checked these; this covers configs built another way (code review 1).
      throw new GateError("config_invalid", `Policy rule ${rule.id}: not a valid predicate: ${(e as Error).message}`);
    }
  }
  const approval = rule.approval === undefined ? undefined : deepFreeze(structuredClone(rule.approval));
  return {
    rule,
    ...(approval === undefined ? {} : { approval }),
    test(input, tool, budget, unverified = false, mayApply = false) {
      // Unverified hints and class: a loose rule keyed on them cannot match, and a strict one matches
      // uncertainly whatever they claim, as for an untrusted tool's hints (invariant review 12).
      // An operator-set class is config, not a claim of the changed definition (code review 19).
      const classIsClaim = classes !== undefined && tool.classSource !== "operator";
      const keyedOnClaims = classIsClaim || m.annotations !== undefined;
      const classUnverified = unverified && classIsClaim;
      // For the approvals list (`mayApply`) a loose rule keyed on unverified claims may apply too, since the
      // changed definition's claims cannot rule it out (invariant review 14).
      if (unverified && keyedOnClaims && !strictRule && !mayApply) return "no";
      if (!checks.every((c) => c(input, tool))) return "no";
      // Only the hint check reads the tool as untrusted; upstream trust itself is operator config.
      const t = unverified ? { ...tool, trust: "untrusted" as const } : tool;
      // A `confirm` rule is cautious: claims the engine cannot trust make it match uncertainly rather than not at
      // all, so a broader `auto` rule below cannot decide instead (D3; code review 31).
      const cautious = strictRule || rule.action === "confirm";
      let claimUncertain = false;
      if (annotationCheck && !(unverified && mayApply) && !annotationCheck(t)) {
        // A trusted tool whose stated hints (read-only read as not destructive) agree with every wanted one matches
        // definitely (code review 34).
        const agrees = t.trust === "trusted" && hintAgrees?.(t) === true;
        if (!agrees) {
          if (rule.action !== "confirm" || (t.trust !== "untrusted" && (!hintUnstated?.(t) || hintContradicted?.(t)))) {
            return "no";
          }
          claimUncertain = true;
        }
      }
      // A class the engine cannot trust (an untrusted tool's, or a default one) cannot rule a strict rule out:
      // an upstream must not dodge a deny by leaving out destructiveHint (code review 17).
      let classUncertain = false;
      // A trusted tool that states destructiveHint: false settles M4's default class too (code review 19).
      // destructiveHint: false rules out `destructive` only; external-communication is still open unless the
      // tool also states openWorldHint: false (invariant review 20).
      // A loose rule grants more, so it needs both hints stated whatever its classes (invariant review 21).
      const settledByHints =
        ownHint(tool, "destructiveHint") === false &&
        (ownHint(tool, "openWorldHint") === false || (strictRule && !classes?.has("external-communication")));
      // For a loose rule, a hint-derived class is certain only if it settles the destructive question itself
      // (read-only, destructive) or the tool states destructiveHint: false; write-idempotent comes from
      // idempotentHint alone and external-communication from the name (code review 21).
      // M4 decides external-communication from the name, so any other hint-derived class (except read-only)
      // says nothing about whether the tool sends; only openWorldHint: false settles that (invariant review 22).
      // It matters for a strict rule that names external-communication, and for every loose rule, whose match
      // implies "not a send tool".
      const openWorldSettled =
        ownHint(tool, "openWorldHint") === false ||
        tool.sideEffectClass === "read-only" ||
        tool.sideEffectClass === "external-communication";
      const annotationsCertain =
        tool.classSource === "annotations" &&
        (strictRule
          ? (openWorldSettled || !classes?.has("external-communication")) &&
            // A rule naming destructive needs the destructive question settled too: write-idempotent comes from
            // idempotentHint alone (invariant review 23).
            (!classes?.has("destructive") ||
              tool.sideEffectClass === "read-only" ||
              tool.sideEffectClass === "destructive" ||
              ownHint(tool, "destructiveHint") === false)
          : openWorldSettled &&
            (tool.sideEffectClass === "read-only" ||
              tool.sideEffectClass === "destructive" ||
              ownHint(tool, "destructiveHint") === false));
      const classCertain =
        tool.classSource === "operator" || (tool.trust === "trusted" && (annotationsCertain || settledByHints));
      // A loose rule needs a class the engine can trust: not an untrusted tool's self-claimed class (D5; code
      // review 18) nor a default one, which MCP reads as possibly destructive (code review 20). Not for the
      // changed tool's approvals list, where unverified claims cannot rule a rule out (IR14, invariant review 19).
      if (classes !== undefined && !strictRule && !classCertain && !(unverified && mayApply)) {
        if (rule.action !== "confirm") return "no";
        classUncertain = true;
      }
      if (classes !== undefined && !classUnverified && !classes.has(tool.sideEffectClass)) {
        if (!cautious || classCertain) return "no";
        classUncertain = true;
      }
      // A strict rule that matches a class the engine cannot trust matches only uncertainly, so a stricter rule
      // below still applies (invariant review 19; as for hints, invariant review 3).
      if (
        classes !== undefined &&
        !classUnverified &&
        strictRule &&
        !classCertain &&
        classes.has(tool.sideEffectClass)
      ) {
        classUncertain = true;
      }
      let uncertain = (unverified && (classIsClaim || m.annotations !== undefined)) || classUncertain || claimUncertain;
      for (const p of preds) {
        const r = evaluatePredicate(p, input.args, budget);
        if (r === false) return "no";
        if (r === undefined) uncertain = true;
      }
      // Fail closed (D3): an unevaluable predicate never lets an auto rule match.
      // For the guard's approvals list (`mayApply`) an unevaluable auto rule may still apply (code review 13).
      if (uncertain) return rule.action === "auto" && !mayApply ? "no" : "uncertain";
      if (hintsOnUntrusted?.(t)) return "uncertain";
      return "yes";
    },
  };
}

/**
 * The policy that can apply to a tenant: the settings, and the rules with no tenant matcher or a tenant glob that
 * matches it. Another tenant's rules never match this tenant's calls, so they are left out of its version and its
 * audit (code review 17).
 */
export function policyFor(
  config: GateConfig,
  tenantId: string,
): {
  policy: GateConfig["policy"];
  policies: GateConfig["policies"];
  upstreams?: { id: string; trust: string; classes: Record<string, string> }[];
} {
  // Also leave out a rule that can only reach other tenants' upstreams or agents (code review 26): such a rule
  // can never match this tenant's calls, so the version still covers every rule that can.
  const ups = (config.upstreams ?? []).filter((u) => u.tenant === tenantId).map((u) => u.id);
  const agents = (config.agents ?? []).filter((a) => a.tenant === tenantId).map((a) => a.id);
  const policies = config.policies.filter((r) => {
    const t = r.match.principal?.tenant;
    if (t !== undefined && !glob(t)(tenantId)) return false;
    const agent = r.match.principal?.agent;
    if ((config.agents ?? []).length > 0 && agent !== undefined && !agents.some((a) => glob(agent)(a))) return false;
    const up = r.match.upstream;
    const tool = r.match.tool;
    if ((config.upstreams ?? []).length > 0 && (up !== undefined || tool !== undefined)) {
      const reach = ups.filter(
        (id) => (up === undefined || glob(up)(id)) && (tool === undefined || toolReaches(tool, id)),
      );
      if (reach.length === 0) return false;
    }
    return true;
  });
  // The tenant's upstream trust and per-tool class overrides decide too, so they are in the body and the
  // version (code review 32; closes IR7-F3's version half).
  // Sorted by id, so reordering the same upstreams does not change the version (invariant review 33).
  const upstreams = (config.upstreams ?? [])
    .filter((u) => u.tenant === tenantId)
    .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
    .map((u) => ({
      id: u.id,
      trust: u.trust,
      classes: Object.fromEntries(
        Object.entries(u.tools ?? {})
          .filter(([, t]) => (t as { side_effect_class?: string }).side_effect_class !== undefined)
          .map(([name, t]) => [name, (t as { side_effect_class: string }).side_effect_class]),
      ),
    }));
  return { policy: config.policy, policies, ...(upstreams.length > 0 ? { upstreams } : {}) };
}

/** Whether a tool glob can match some tool of upstream `u` (gated names are `<upstream>__<tool>`). */
function toolReaches(tool: string, u: string): boolean {
  // Tool names may contain `__` themselves, so the first `__` in a glob is not the separator: a glob can reach
  // `u` when its literal prefix (to the first `*`) and `u__` are compatible. This errs towards keeping a rule,
  // which is safe for the version (invariant review 27).
  const head = `${u}__`;
  const star = tool.indexOf("*");
  if (star < 0) return tool.startsWith(head);
  const prefix = tool.slice(0, star);
  return head.startsWith(prefix) || prefix.startsWith(head);
}

/** `pv_` + 16 hex of sha256 of the tenant's canonical policy (D10); key order does not matter. */
export function policyVersion(config: GateConfig, tenantId: string): string {
  return `pv_${hashJson(policyFor(config, tenantId) as unknown as Json).slice(0, 16)}`;
}

/**
 * Refuses a config not built by `parseConfig` that lacks the settings, the rules list or a rule's match
 * (code reviews 14 and 16); shared by `compilePolicy` and the version store (code review 21).
 */
export function assertPolicyShape(config: GateConfig): void {
  if (config.policy === undefined || config.policy === null) {
    throw new GateError("config_invalid", "Policy settings are missing");
  }
  // Likewise the rules list and each rule's match (code review 16).
  if (!Array.isArray(config.policies)) throw new GateError("config_invalid", "Policy rules are missing");
  for (const r of config.policies as unknown[]) {
    const m = (r as { match?: unknown } | null)?.match;
    if (m === null || typeof m !== "object" || Array.isArray(m)) {
      throw new GateError("config_invalid", "A policy rule has no match");
    }
  }
}

/** Compiles the config's policy rules (already validated by `parseConfig`). */
export function compilePolicy(config: GateConfig): CompiledPolicy {
  assertPolicyShape(config);
  // Versions are computed from a frozen snapshot, per tenant, and cached (code review 17).
  // Upstreams and agents too: policyFor uses them to leave out other tenants' rules (code review 26).
  const snapshot = deepFreeze(
    structuredClone({
      policy: config.policy,
      policies: config.policies,
      upstreams: config.upstreams ?? [],
      agents: config.agents ?? [],
    }),
  ) as unknown as GateConfig;
  const versions = new Map<string, string>();
  const versionFor = (tenantId: string): string => {
    let v = versions.get(tenantId);
    if (v === undefined) {
      v = policyVersion(snapshot, tenantId);
      // Tenants are a bounded set from verified credentials; the cap guards against misuse (code review 19).
      if (versions.size >= 10_000) versions.clear();
      versions.set(tenantId, v);
    }
    return v;
  };
  // A frozen copy: changing the config afterwards cannot change decisions under the same version (code
  // review 7).
  const rules = config.policies.map((r) => compileRule(deepFreeze(structuredClone(r))));
  // Frozen too, like the rules (code review 8).
  const settings = deepFreeze(structuredClone(config.policy));

  // Frozen all the way down (code review 2); `approval` is already a frozen copy.
  let currentVersion = "";
  const decision = (d: Omit<Decision, "policyVersion">): Decision =>
    deepFreeze({ ...d, policyVersion: currentVersion });

  return {
    versionFor,
    evaluate(input) {
      currentVersion = versionFor(input.principal.tenantId);
      const budget: MatchBudget = { left: CALL_MATCH_BUDGET };
      const tool = input.tool;
      // Rule selection (D3, D7): enforced rules first, so shadow rules cannot spend the match budget they need
      // (code review 7); the strictest uncertain match wins over a definite one.
      // Shadow observation: the first shadow rule above the decisive rule that matches, with whatever budget
      // is left (code reviews 7 and 14, invariant review 15).
      const observe = (t: NonNullable<PolicyInput["tool"]>, unverified: boolean, upTo: number) => {
        for (const r of rules.slice(0, upTo)) {
          if (r.rule.mode !== "shadow") continue;
          // An uncertain match counts unless the budget ran out during it: enforce would apply such a rule
          // (invariant review 15), but a spent budget must not report a false match (code review 14).
          const spent = budget.exhausted === true;
          budget.exhausted = false;
          const m = r.test(input, t, budget, unverified);
          const exhaustedHere = ranOut(budget);
          budget.exhausted = spent || exhaustedHere;
          if (m === "yes" || (m === "uncertain" && !exhaustedHere)) return r;
        }
        return undefined;
      };
      const select = (t: NonNullable<PolicyInput["tool"]>, unverified = false, withShadow = true) => {
        // Per-rule shadow rules only observe: the first that matches is recorded, and none changes the
        // outcome (D7, code review 1).
        let observed: CompiledRule | undefined;
        let definite: CompiledRule | undefined;
        let definiteAt = rules.length;
        const uncertain: CompiledRule[] = [];
        for (const [i, r] of rules.entries()) {
          if (r.rule.mode === "shadow") continue;
          const m = r.test(input, t, budget, unverified);
          if (m === "no") continue;
          if (m === "yes") {
            definite = r;
            definiteAt = i;
            break;
          }
          // An uncertain match does not stop a stricter rule below it (D3, code review 1).
          uncertain.push(r);
        }
        // Then the shadow rules above the decisive rule (skipped here when the caller observes later).
        let chosen = definite;
        let fromUncertain = false;
        for (const u of uncertain) {
          const current = chosen ? chosen.rule.action : "draft";
          // Ties go to the uncertain match over the definite match or the default, so it is never shadowed and
          // keeps its id (invariant review 2); among uncertain matches the first wins (code review 3).
          const beats = fromUncertain ? RANK[u.rule.action] > RANK[current] : RANK[u.rule.action] >= RANK[current];
          if (beats) {
            chosen = u;
            fromUncertain = true;
          }
        }
        // Shadow rules are observed only above the rule that decided, which may be an uncertain one (code
        // review 30).
        const chosenAt = chosen ? rules.indexOf(chosen) : definiteAt;
        if (withShadow) observed = observe(t, unverified, chosenAt);
        return { chosen, fromUncertain, observed, definite, uncertain, definiteAt, chosenAt };
      };
      // Guards (D6): a changed, unlisted or unknown tool is never auto, whatever the rules or mode say.
      if (tool === null) {
        return decision({ action: "deny", ruleId: "guard", reason: "That tool is not available" });
      }
      if (tool.status !== "active" || !tool.listed) {
        // The guard only makes a decision stricter: with on_change draft, a rule that denies still denies
        // (code review 4). on_change applies to changed tools only; an unlisted tool never changed, so it is
        // denied whatever on_change says (code review 10).
        if (settings.on_change === "draft" && tool.listed) {
          // One selection, as for an unchanged tool: a deny it picks stays a deny, and the guard draft carries
          // the approval of the rule it picks, so a changed tool is held at least as strictly (code review 10,
          // invariant review 11; one pass over one budget, code review 11).
          // The changed definition's hints and class are unreviewed, so they cannot pick a looser rule
          // (invariant review 12).
          // Shadow rules are observed last, so they cannot spend the budget the approvals list needs: they
          // only observe (D7; code review 22).
          const { chosen, chosenAt } = select(tool, true, false);
          const seenAfter = () => {
            const o = observe(tool, true, chosenAt);
            return o ? { observed: { action: o.rule.action, ruleId: o.rule.id } } : {};
          };
          if (chosen?.rule.action === "deny") {
            return decision({
              action: "deny",
              ruleId: chosen.rule.id,
              ...(chosen.rule.reason !== undefined ? { reason: chosen.rule.reason } : {}),
              ...seenAfter(),
            });
          }
          // Which single rule applies cannot be trusted for a changed tool (invariant reviews 11 to 13), so the
          // draft lists every approval that may apply, judged by the tool's claims and as unverified.
          // Its own budget, so the selection above cannot starve it; a rule it cannot evaluate may apply
          // (code review 13).
          const approvals: Record<string, unknown>[] = [];
          const keys = new Set<string>();
          // The call's own budget: a rule it cannot evaluate counts as may-apply (CR13-2), so sharing it keeps
          // the D2 bound without dropping an approval (code review 19).
          const listBudget = budget;
          for (const r of rules) {
            if (r.rule.mode === "shadow" || r.approval === undefined) continue;
            if (
              r.test(input, tool, listBudget, true, true) === "no" &&
              r.test(input, tool, listBudget, false, true) === "no"
            ) {
              continue;
            }
            const key = canonicalJson(r.approval as Json);
            if (keys.has(key)) continue;
            keys.add(key);
            approvals.push(r.approval);
          }
          return decision({
            action: "draft",
            ruleId: "guard",
            ...(approvals.length > 0 ? { approvals } : {}),
            ...seenAfter(),
          });
        }
        // An unlisted tool never changed; only a changed one is awaiting review (code review 9).
        return decision({
          action: "deny",
          ruleId: "guard",
          reason: tool.listed ? "The tool changed and is awaiting review" : "That tool is not available",
        });
      }
      const known = KNOWN_CLASSES.has(tool.sideEffectClass);
      const { chosen, fromUncertain, observed, definite, uncertain } = select(tool);
      const rule = chosen?.rule;
      // When a rule matched only uncertainly, which rule truly applies is unknown, so every approval that may
      // apply is listed and M8 must require all of them, as for a changed tool (invariant review 18; IR13).
      const mayApply = uncertain.length > 0 ? [...uncertain, ...(definite ? [definite] : [])] : [];
      const approvals: Record<string, unknown>[] = [];
      const approvalKeys = new Set<string>();
      for (const r of mayApply) {
        if (r.approval === undefined) continue;
        const key = canonicalJson(r.approval as Json);
        if (approvalKeys.has(key)) continue;
        approvalKeys.add(key);
        approvals.push(r.approval);
      }
      const listApprovals =
        (rule === undefined || rule.action === "draft" || rule.action === "confirm") &&
        // Compared by content: a list that only repeats the chosen approval adds nothing (code review 29).
        approvals.some(
          (a) => canonicalJson(a as Json) !== (chosen?.approval ? canonicalJson(chosen.approval as Json) : undefined),
        );
      const action: Action = rule ? rule.action : "draft";
      const ruleId = rule ? rule.id : "default";
      // An uncertain confirm keeps the longest wait of the confirm rules that may apply (code review 21).
      const confirmWaits = (fromUncertain ? mayApply : rule ? [chosen as CompiledRule] : [])
        .filter((r) => r.rule.action === "confirm" && r.rule.wait !== undefined)
        .map((r) => r.rule.wait as number);
      const waitFor = rule?.action === "confirm" && confirmWaits.length > 0 ? Math.max(...confirmWaits) : rule?.wait;
      const extra = {
        ...(rule?.reason !== undefined ? { reason: rule.reason } : {}),
        ...(waitFor !== undefined ? { wait: waitFor } : {}),
        ...(chosen?.approval !== undefined ? { approval: chosen.approval } : {}),
        ...(listApprovals ? { approvals } : {}),
      };
      const watched = observed ? { observed: { action: observed.rule.action, ruleId: observed.rule.id } } : {};
      // Global shadow (D7) passes draft and confirm through with a record, but never an uncertain match, a
      // destructive tool or an unknown class; deny is always enforced.
      if (
        settings.mode === "shadow" &&
        !fromUncertain &&
        // A tainted run is never shadowed: shadow must not switch off the exfiltration guard (code review 4).
        !input.run.tainted &&
        (action === "draft" || action === "confirm") &&
        known &&
        tool.sideEffectClass !== "destructive" &&
        // Nor a send tool, whoever classed it (code review 24).
        tool.sideEffectClass !== "external-communication" &&
        // A missing destructiveHint means destructive (MCP default), so only a read-only tool or a trusted
        // tool that says it is not destructive may be shadowed (code review 11).
        // Both hints, as for a loose rule: shadow grants more than any loose rule (code review 21).
        (tool.sideEffectClass === "read-only" ||
          (tool.trust === "trusted" &&
            ownHint(tool, "destructiveHint") === false &&
            ownHint(tool, "openWorldHint") === false))
      ) {
        return decision({ action: "auto", ruleId, shadow: { action, ruleId }, ...watched });
      }
      // An unknown class is never looser than draft, whichever rule won (invariant review 32: an uncertain
      // confirm could otherwise beat the auto this guard catches).
      if ((action === "auto" || action === "confirm") && !known) {
        // The guard draft keeps the approval settings that would have applied (code review 32).
        const kept = {
          ...(extra.approval !== undefined ? { approval: extra.approval } : {}),
          ...("approvals" in extra && extra.approvals !== undefined ? { approvals: extra.approvals } : {}),
        };
        return decision({ action: "draft", ruleId: "guard", ...kept, ...watched });
      }
      return decision({ action, ruleId, ...extra, ...watched });
    },
  };
}

/**
 * True when reading from this tool taints the run (D8): any tool of an untrusted upstream, and any tool
 * whose `openWorldHint` is not `false` (the MCP default is open world).
 */
export function taintsRun(tool: {
  trust: "trusted" | "untrusted";
  annotations: Record<string, unknown>;
  status: "active" | "quarantined";
}): boolean {
  // A changed tool's hints are unreviewed, so reading from it taints the run (code review 22; IR12).
  return tool.status !== "active" || tool.trust === "untrusted" || ownHint(tool, "openWorldHint") !== false;
}
