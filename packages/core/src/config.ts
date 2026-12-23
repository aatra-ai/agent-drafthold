import { canonicalJson, compilePaths, type Json } from "@aatra/core";
import { isMap, isScalar, LineCounter, parseDocument, visit } from "yaml";
import { z } from "zod";
import { GateError } from "./errors.ts";
import { isTenantId, isUpstreamId } from "./ids.ts";
import { parsePredicate } from "./predicate.ts";

/** Asymmetric JWS algorithms accepted for agent JWTs. HS* and `none` are not offered (M3 D6). */
export const JWT_ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
  "Ed25519",
] as const;

/** Side-effect classes of upstream tools (TOOL-13), from the traceability doc. */
export const SIDE_EFFECT_CLASSES = [
  "read-only",
  "write-idempotent",
  "write-non-idempotent",
  "destructive",
  "external-communication",
] as const;

/** A side-effect class. */
export type SideEffectClass = (typeof SIDE_EFFECT_CLASSES)[number];

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const AgentAuthSchema = z.discriminatedUnion("kind", [
  // sha256Hex of the token (M3 D1). Never the token itself.
  z.strictObject({
    kind: z.literal("bearer"),
    token_hash: z.string().regex(/^[0-9a-f]{64}$/, "must be 64 lower-case hex characters"),
  }),
  z.strictObject({ kind: z.literal("jwt"), client_id: z.string().min(1).max(256) }),
]);

// A notification target URL (M12 D2): https, or http only on a loopback host, with no credentials in it.
const TargetUrl = z.string().refine((u) => {
  if (!URL.canParse(u)) return false;
  const url = new URL(u);
  if (url.username !== "" || url.password !== "") return false;
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
}, "must be an https URL without credentials (http is allowed only for localhost, 127.0.0.1 and [::1])");
// Each target signs with its own secret (SEC-2); usually given as ${ENV}.
const SigningSecret = z.string().min(32, "must be at least 32 characters").max(512);
const WebhookTarget = z.strictObject({ url: TargetUrl, secret: SigningSecret });

const AgentSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "must be 1 to 64 letters, digits, '.', '_' or '-'"),
  tenant: z.string().refine(isTenantId, "must be a tenant id (lower-case letters, digits, '_' and '-', up to 63)"),
  name: z.string().min(1).optional(),
  auth: AgentAuthSchema,
  // The harness callback for this agent's drafts (M12 D2): operator config, never agent input.
  callback: WebhookTarget.optional(),
});

// Per-tenant approver notifications (M12 D2).
const NotifySchema = z.strictObject({
  tenant: z.string().refine(isTenantId, "must be a tenant id (lower-case letters, digits, '_' and '-', up to 63)"),
  approver_webhook: WebhookTarget.optional(),
  approver_email: z
    .strictObject({
      smtp_url: z
        .string()
        .refine((u) => URL.canParse(u) && /^smtps?:$/.test(new URL(u).protocol), "must be an smtp:// or smtps:// URL"),
      from: z.email(),
      to: z.array(z.email()).min(1).max(50),
    })
    .optional(),
});

// Approvers (M8 D1): people who decide drafts, with a credential type no agent holds.
const ApproverSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/, "must be 1 to 128 letters, digits, '.', '_', '@' or '-'"),
  tenant: z.string().refine(isTenantId, "must be a tenant id (lower-case letters, digits, '_' and '-', up to 63)"),
  name: z.string().min(1).optional(),
  // The approver's identity at the IdP, compared with a draft's user for separation of duties (M8 D8).
  user_id: z.string().min(1).max(256).optional(),
  auth: z.strictObject({
    kind: z.literal("bearer"),
    token_hash: z.string().regex(/^[0-9a-f]{64}$/, "must be 64 lower-case hex characters"),
  }),
});

const JwtAuthSchema = z.strictObject({
  issuer: z.string().min(1),
  // https only, except loopback hosts for local development and tests (M3 D7). No userinfo: fetch refuses it.
  // One check, so a bad URL gives one message, and never `new URL` on a string that cannot parse.
  jwks_uri: z.string().refine((u) => {
    if (!URL.canParse(u)) return false;
    const url = new URL(u);
    if (url.username !== "" || url.password !== "") return false;
    return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
  }, "must be an https URL without credentials (http is allowed only for localhost, 127.0.0.1 and [::1])"),
  // Defaults to the canonical public_url (lower-case scheme and host, no trailing slash) and that plus
  // "/mcp"; a token's aud must equal one exactly (M3 D6, review 4).
  audience: z.string().min(1).optional(),
  algorithms: z.array(z.enum(JWT_ALGORITHMS)).min(1).optional(),
  tenant_claim: z.string().min(1).optional(),
  // Off by default: a token naming no client (no client_id or azp) is refused, so a user token whose
  // sub happens to equal a client_id cannot pass as that agent (M3 D4, review 1).
  client_credentials_sub: z.boolean().default(false),
  // When set, the JWT "typ" header must equal it (for example "at+jwt", RFC 9068), so an ID token
  // from the same issuer cannot be used as an access token (code review 2).
  typ: z.string().min(1).optional(),
  clock_tolerance_seconds: z.int().min(0).max(300).default(30),
});

const UpstreamAuthSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("none") }),
  // Sent upstream as a bearer token. Never stored in the database or echoed in errors (M4 D10).
  z.strictObject({ mode: z.literal("service_token"), token: z.string().min(1) }),
  // M20 D1: an approver signs in once on the Connections page. `scopes` is required, so the gate never asks for
  // everything a server offers (D3). Without `client` the gate registers itself with the sign-in server.
  z.strictObject({
    mode: z.literal("oauth"),
    scopes: z
      .array(z.string().regex(/^[\x21\x23-\x5B\x5D-\x7E]{1,200}$/, "must be one OAuth scope, without spaces"))
      .min(1, "must name at least one scope")
      .max(100),
    // The sign-in server may be on a private network. Off: the upstream names that server, so it could otherwise
    // point the gate at machines inside the network.
    allow_private_network: z.boolean().default(false),
    client: z
      .strictObject({ id: z.string().min(1).max(512), secret: z.string().min(1).max(2048).optional() })
      .optional(),
  }),
]);

// Per-tool settings. Only the class override is M4's; later modules own the other keys (idempotency,
// marker, probe, remediation), so they pass through until then.
const UpstreamToolSchema = z.looseObject({ side_effect_class: z.enum(SIDE_EFFECT_CLASSES).optional() });

const upstreamCommon = {
  id: z
    .string()
    .refine(
      isUpstreamId,
      "must be 1 to 32 lower-case letters, digits or '-', starting with a letter, and not gate or gate-...",
    ),
  tenant: z.string().refine(isTenantId, "must be a tenant id (lower-case letters, digits, '_' and '-', up to 63)"),
  auth: UpstreamAuthSchema,
  trust: z.enum(["trusted", "untrusted"]).default("untrusted"),
  refresh_seconds: z.int().min(10).max(86_400).default(300),
  // Approved writes to this upstream that may run at once (M16 D7). 1 (the default) keeps HLD 5.7's one write at
  // a time; more spreads drafts over that many fixed lanes, so one draft's execution, retry and reconcile still
  // never overlap.
  write_concurrency: z.int().min(1).max(32).default(1),
  // Keys follow the MCP tool-name rule, so a misspelt override (for example with a space) is an error
  // instead of silently matching nothing (code review round 9).
  tools: z
    .record(z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/, "must be an MCP tool name"), UpstreamToolSchema)
    .default({}),
};

const UpstreamSchema = z.discriminatedUnion("transport", [
  z.strictObject({
    ...upstreamCommon,
    transport: z.literal("http"),
    // No userinfo: credentials belong in `auth`, where they are kept out of the database and errors.
    url: z.string().refine((u) => {
      if (!URL.canParse(u)) return false;
      const url = new URL(u);
      if (url.username !== "" || url.password !== "") return false;
      return url.protocol === "https:" || url.protocol === "http:";
    }, "must be an http or https URL without credentials"),
  }),
  // Spawned without a shell, with only the SDK's safe environment plus `env` (M4 D11).
  z.strictObject({
    ...upstreamCommon,
    transport: z.literal("stdio"),
    // A stdio child gets no token from the gate (it would have to go through `env`), so only `none`
    // is accepted; anything else would claim a credential that is never sent (code review round 3).
    auth: z.strictObject({ mode: z.literal("none") }),
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).default({}),
  }),
]);

// Policy rules (M5 D1). Predicates are parsed here, so a bad rule never reaches a decision.
// Invisible and control characters would make a glob load and never match, as in predicates (invariant
// review 15; code review 10).
// Tool, upstream, tenant and agent globs match ids with plain ASCII charsets (M4 names, ids.ts, agent ids),
// so only those characters and `*` are allowed: anything else could never match (invariant review 16).
// Upstream ids and tenant ids are lower case (ids.ts), so their globs are too (code review 17).
const UpstreamGlobSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-z0-9*-]+$/, "may use only lower-case letters, digits, '-' and '*'")
  // A star-free upstream glob is matched literally, so it must be an upstream id (code review 24).
  .refine((g) => g.includes("*") || isUpstreamId(g), { message: "is not an upstream id" })
  // Upstream ids are at most 32 characters, so longer literal text can never match (invariant review 31).
  .refine((g) => g.replaceAll("*", "").length <= 32, { message: "is longer than any upstream id" })
  // The reserved `gate-` ids can never match (invariant review 25).
  .refine((g) => !g.startsWith("gate-"), { message: "names the reserved gate upstream" });
const TenantGlobSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-z0-9_*-]+$/, "may use only lower-case letters, digits, '_', '-' and '*'")
  // Tenant ids are at most 63 characters (invariant review 31).
  .refine((g) => g.replaceAll("*", "").length <= 63, { message: "is longer than any tenant id" });
const IdGlobSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9_.*-]+$/, "may use only letters, digits, '_', '.', '-' and '*'");
// User ids come from credentials and are not restricted, so a user glob refuses only characters that are
// invisible or render as blank: controls, format, separators and non-ASCII spaces, and fillers (combining
// marks are allowed; code reviews 18 and 31).
const GlobSchema = z
  .string()
  .min(1)
  .max(256)
  // Combining marks and the ASCII space can be in real user ids; refuse only what is invisible or blank
  // (code review 18, as for predicates).
  .refine(
    (s) =>
      ![...s].some(
        (ch) =>
          /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u115F\u1160\u2800\u3164\uFFA0]/u.test(ch) ||
          (ch !== " " && /\p{Zs}/u.test(ch)),
      ),
    {
      message: "contains a control, invisible or blank character",
    },
  );
const PredicateSchema = z.string().superRefine((src, ctx) => {
  try {
    parsePredicate(src);
  } catch (e) {
    ctx.addIssue({ code: "custom", message: `not a valid predicate: ${(e as Error).message}` });
  }
});
const ClassSchema = z.enum(SIDE_EFFECT_CLASSES);

const PolicyMatchSchema = z.strictObject({
  upstream: UpstreamGlobSchema.optional(),
  // A star-free tool glob is matched against `<upstream>__<tool>`, so it must have that shape, or a deny
  // written as `send_email` would load and never match (code review 22).
  // A starred glob is checked on its literal prefix (before the first '*'): if that holds `__`, the part
  // before it must be an upstream id; otherwise it must be a possible start of one (invariant review 23).
  tool: IdGlobSchema.refine(
    (g) => {
      // The tool part must be non-empty, and the reserved `gate` upstream ids cannot appear (invariant review 24).
      if (!g.includes("*")) {
        const at = g.indexOf("__");
        // The tool part follows M4's tool-name rule (catalog/names.ts; code review 24).
        // ...and the whole gated name fits M4's 128-character limit (code review 29).
        return (
          g.length <= 128 && at > 0 && isUpstreamId(g.slice(0, at)) && /^[A-Za-z0-9_.-]{1,128}$/.test(g.slice(at + 2))
        );
      }
      // Its literal text cannot be longer than a gated name either (invariant review 30).
      if (g.replaceAll("*", "").length > 128) return false;
      const prefix = g.slice(0, g.indexOf("*"));
      if (prefix.includes("__")) return isUpstreamId(prefix.slice(0, prefix.indexOf("__")));
      if (/^gate[-_]/.test(prefix)) return false;
      return prefix === "" || /^[a-z][a-z0-9-]{0,31}_?$/.test(prefix);
    },
    { message: "can never match a gated name, <upstream>__<tool>" },
  ).optional(),
  side_effect_class: z.union([ClassSchema, z.array(ClassSchema).min(1)]).optional(),
  upstream_trust: z.enum(["trusted", "untrusted"]).optional(),
  // Only the four MCP hints: a misspelled key would load and never match a trusted tool (invariant review 15).
  annotations: z
    .strictObject({
      readOnlyHint: z.boolean().optional(),
      destructiveHint: z.boolean().optional(),
      idempotentHint: z.boolean().optional(),
      openWorldHint: z.boolean().optional(),
    })
    // An empty matcher would still change what the rule matches (trusted-only, or uncertain); refuse it
    // (code review 16).
    .refine((o) => Object.keys(o).length > 0, { message: "must name at least one hint" })
    .optional(),
  principal: z
    .strictObject({ tenant: TenantGlobSchema.optional(), agent: IdGlobSchema.optional(), user: GlobSchema.optional() })
    .optional(),
  run: z.strictObject({ tainted: z.boolean() }).optional(),
  args: z.union([PredicateSchema, z.array(PredicateSchema).min(1)]).optional(),
});

const PolicyRuleSchema = z
  .strictObject({
    id: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "must be 1 to 64 letters, digits, '.', '_' or '-'")
      // The engine's own decisions use these ids (invariant review 2).
      // In any case, so `Guard` cannot pass for the engine's own decisions (code review 25).
      .refine(
        (id) => id.toLowerCase() !== "default" && id.toLowerCase() !== "guard",
        "is reserved (default and guard name built-in decisions)",
      ),
    mode: z.enum(["enforce", "shadow"]).default("enforce"),
    match: PolicyMatchSchema.default({}),
    action: z.enum(["auto", "confirm", "draft", "deny"]),
    wait: z.int().min(1).max(300).optional(),
    // Returned to the agent on deny, so it refuses text that displays differently from what it says (code
    // review 25), as predicates and user globs do.
    reason: z
      .string()
      .min(1)
      .max(500)
      .refine(
        (s) =>
          ![...s].some(
            (ch) =>
              /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u115F\u1160\u2800\u3164\uFFA0]/u.test(
                ch,
              ) ||
              (ch !== " " && /\p{Zs}/u.test(ch)),
          ),
        { message: "contains a control, invisible or blank character" },
      )
      .optional(),
    // Approval options belong to M8; kept loose until then.
    approval: z
      .record(z.string(), z.unknown())
      .refine((a) => {
        try {
          canonicalJson(a as Json);
          return true;
        } catch {
          return false;
        }
      }, "must hold only JSON values (no infinite numbers)")
      .optional(),
  })
  .superRefine((r, ctx) => {
    if (r.wait !== undefined && r.action !== "confirm") {
      ctx.addIssue({ code: "custom", path: ["wait"], message: "is only for action confirm" });
    }
  })
  .transform((r) => (r.action === "confirm" && r.wait === undefined ? { ...r, wait: 30 } : r));

const PolicySettingsSchema = z.strictObject({
  mode: z.enum(["enforce", "shadow"]).default("enforce"),
  on_change: z.enum(["hide", "draft"]).default("hide"),
  taint_window_seconds: z
    .int()
    .min(1)
    .max(30 * 24 * 3600)
    .default(3600),
});

/** How much of a call's arguments and result a span may carry (M14 D5). */
const CaptureSchema = z.enum(["off", "redacted", "full"]);

/** A redaction path, checked by core `compilePaths` so a bad one fails at startup. */
const RedactPathSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (p) => {
      try {
        compilePaths([p]);
        return true;
      } catch {
        return false;
      }
    },
    { message: "is not a valid redaction path" },
  );

/** Top-level gate config. Sections owned by later modules are loosely typed until then. */
export const GateConfigSchema = z
  .strictObject({
    server: z.strictObject({
      // Approval links are built from this, so only web schemes are allowed.
      public_url: z.url({ protocol: /^https?$/ }),
      listen: z.string().default("127.0.0.1:8080"),
    }),
    database_url: z.string().min(1),
    roles: z.enum(["serve", "worker", "all"]).default("all"),
    agents: z.array(AgentSchema).default([]),
    approvers: z.array(ApproverSchema).default([]),
    notify: z.array(NotifySchema).default([]),
    auth: z.strictObject({ jwt: JwtAuthSchema.optional() }).default({}),
    upstreams: z.array(UpstreamSchema).default([]),
    policies: z.array(PolicyRuleSchema).default([]),
    policy: PolicySettingsSchema.default({ mode: "enforce", on_change: "hide", taint_window_seconds: 3600 }),
    // Draft clocks (M7 D4): how long a draft waits for a decision, and how long an approval stays valid.
    drafts: z
      .strictObject({
        decide_by_seconds: z
          .int()
          .min(60)
          .max(30 * 24 * 3600)
          .default(72 * 3600),
        execute_within_seconds: z
          .int()
          .min(30)
          .max(24 * 3600)
          .default(900),
      })
      .default({ decide_by_seconds: 72 * 3600, execute_within_seconds: 900 }),
    // Reconciler (M11 D7): an attempt still in flight after this long is treated as unknown and reconciled.
    reconcile: z
      .strictObject({
        stuck_after_seconds: z
          .int()
          .min(60)
          .max(7 * 24 * 3600)
          .default(900),
      })
      .default({ stuck_after_seconds: 900 }),
    // The worker role (M15 D2). All optional: the executor id defaults to the host name, DBOS's database to
    // `database_url` with the database renamed `<name>_dbos`, and the sweeps run every 30 s.
    worker: z
      .strictObject({
        executor_id: z
          .string()
          .regex(/^[A-Za-z0-9._-]{1,64}$/)
          .optional(),
        system_database_url: z.string().min(1).optional(),
        sweep_seconds: z.int().min(1).max(3600).default(30),
      })
      .default({ sweep_seconds: 30 }),
    // Telemetry capture of arguments and results (M14 D5, OBS-5): off by default; per-tenant overrides.
    observability: z
      .strictObject({
        capture: CaptureSchema.default("off"),
        redact_paths: z.array(RedactPathSchema).max(100).default([]),
        tenants: z
          .record(
            z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/),
            z.strictObject({ capture: CaptureSchema, redact_paths: z.array(RedactPathSchema).max(100).optional() }),
          )
          .default({}),
      })
      .default({ capture: "off", redact_paths: [], tenants: {} }),
  })
  .superRefine((cfg, ctx) => {
    const ruleIds = new Set<string>();
    cfg.policies.forEach((r, i) => {
      // Ignoring case, as for the reserved ids (code review 26).
      const key = r.id.toLowerCase();
      if (ruleIds.has(key)) {
        ctx.addIssue({ code: "custom", path: ["policies", i, "id"], message: "duplicates an earlier rule" });
      }
      ruleIds.add(key);
    });
    // With upstreams configured, a rule that names an upstream (literally, or as a tool name's upstream part)
    // must name a configured one, or it can never match (invariant review 24; CR22-1's M15 requirement).
    // A rule that names configured things must be able to match them (code reviews 22 to 25, invariant reviews
    // 24 to 26). Each rule's tenant scope comes from its literal tenant, else from the tenants of its literal
    // agent; its agent, upstream and the upstream part of its tool glob are checked inside that scope, as whole
    // globs, and against each other.
    const globRe = (g: string) =>
      new RegExp(
        `^${g
          .split("*")
          // Every regex metacharacter is escaped, so a stray `[` or `(` is a literal, not a crash (code review 28).
          .map((s) => s.replace(/[.+?^${}()|[\]\\-]/g, "\\$&"))
          .join(".*")}$`,
      );
    // Whether a tool glob can match some tool of upstream `u` (gated names are `<upstream>__<tool>`).
    // As the engine's toolReaches: tool names may contain `__`, so only the literal prefix is compared with
    // `<upstream>__` (invariant review 27).
    const toolCanReach = (tool: string, u: string) => {
      const head = `${u}__`;
      const star = tool.indexOf("*");
      if (star < 0) return tool.startsWith(head);
      const prefix = tool.slice(0, star);
      return head.startsWith(prefix) || prefix.startsWith(head);
    };
    if (cfg.agents.length > 0 || cfg.upstreams.length > 0) {
      const tenantIds = [...new Set([...cfg.agents.map((a) => a.tenant), ...cfg.upstreams.map((u) => u.tenant)])];
      cfg.policies.forEach((r, i) => {
        const p = r.match.principal;
        const issue = (path: (string | number)[], message: string) =>
          ctx.addIssue({ code: "custom", path: ["policies", i, "match", ...path], message });
        const tenantGlob = p?.tenant;
        let scope = tenantIds.filter((t) => tenantGlob === undefined || globRe(tenantGlob).test(t));
        // An unknown tenant is one error, whatever is configured, and the other checks stop there (code
        // review 30).
        if (tenantGlob !== undefined && scope.length === 0) {
          issue(["principal", "tenant"], "is not a configured tenant");
          return;
        }
        if (cfg.agents.length > 0) {
          const agentGlob = p?.agent;
          if (agentGlob !== undefined) {
            // The scope is the tenants where the agent glob matches an agent, starred or not, so every check below
            // holds within one tenant (code review 27).
            scope = scope.filter((t) => cfg.agents.some((a) => a.tenant === t && globRe(agentGlob).test(a.id)));
            // One error, then the other checks stop (code review 31).
            if (scope.length === 0) {
              issue(["principal", "agent"], "is not a configured agent of the rule's tenants");
              return;
            }
          }
        }
        if (cfg.upstreams.length === 0) return;
        const up = r.match.upstream;
        const tool = r.match.tool;
        // Per tenant: an upstream of that tenant must match the upstream glob, and the same tenant must have one
        // the tool glob can reach (code review 27).
        const upOf = (t: string) =>
          cfg.upstreams.filter((u) => u.tenant === t && (up === undefined || globRe(up).test(u.id))).map((u) => u.id);
        if (up !== undefined && !scope.some((t) => upOf(t).length > 0)) {
          issue(["upstream"], "is not a configured upstream of the rule's tenants");
        } else if (tool !== undefined && !scope.some((t) => upOf(t).some((u) => toolCanReach(tool, u)))) {
          issue(["tool"], "can never match a tool of the rule's upstreams");
        }
      });
    }
    const upstreamIds = new Set<string>();
    cfg.upstreams.forEach((u, i) => {
      // A service token is never sent in cleartext off the machine (code review CR-5).
      if (u.transport === "http" && u.auth.mode !== "none" && URL.canParse(u.url)) {
        const url = new URL(u.url);
        if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname)) {
          ctx.addIssue({
            code: "custom",
            path: ["upstreams", i, "url"],
            message: "must be https when auth sends a token (http is allowed only for localhost, 127.0.0.1 and [::1])",
          });
        }
      }
      const key = `${u.tenant}\0${u.id}`;
      if (upstreamIds.has(key))
        ctx.addIssue({
          code: "custom",
          path: ["upstreams", i, "id"],
          message: "duplicates an earlier upstream in the same tenant",
        });
      upstreamIds.add(key);
    });
    // Messages name paths only; hashes and client ids are never echoed.
    const ids = new Set<string>();
    const hashes = new Set<string>();
    const clients = new Set<string>();
    const tenantClaim = cfg.auth.jwt?.tenant_claim !== undefined;
    cfg.agents.forEach((a, i) => {
      const idKey = `${a.tenant}\0${a.id}`;
      if (ids.has(idKey))
        ctx.addIssue({
          code: "custom",
          path: ["agents", i, "id"],
          message: "duplicates an earlier agent in the same tenant",
        });
      ids.add(idKey);
      if (a.auth.kind === "bearer") {
        if (hashes.has(a.auth.token_hash)) {
          ctx.addIssue({
            code: "custom",
            path: ["agents", i, "auth", "token_hash"],
            message: "duplicates an earlier agent's token hash",
          });
        }
        hashes.add(a.auth.token_hash);
        return;
      }
      if (cfg.auth.jwt === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["agents", i, "auth"],
          message: "kind jwt needs auth.jwt to be configured",
        });
      }
      // Without a tenant claim, the client id alone must identify the agent (M3 D5).
      const clientKey = tenantClaim ? `${a.tenant}\0${a.auth.client_id}` : a.auth.client_id;
      if (clients.has(clientKey)) {
        ctx.addIssue({
          code: "custom",
          path: ["agents", i, "auth", "client_id"],
          message: tenantClaim
            ? "duplicates an earlier agent's client_id in the same tenant"
            : "duplicates an earlier agent's client_id (set auth.jwt.tenant_claim to reuse one across tenants)",
        });
      }
      clients.add(clientKey);
    });
    // One notify entry per tenant, and every signing secret distinct (M12 D2, SEC-2). Secrets are never echoed.
    const notifyTenants = new Set<string>();
    const secrets = new Map<string, string>();
    const secret = (value: string | undefined, path: (string | number)[]) => {
      if (value === undefined) return;
      if (secrets.has(value)) ctx.addIssue({ code: "custom", path, message: "reuses another target's signing secret" });
      secrets.set(value, path.join("."));
    };
    cfg.notify.forEach((n, i) => {
      if (notifyTenants.has(n.tenant))
        ctx.addIssue({ code: "custom", path: ["notify", i, "tenant"], message: "duplicates an earlier notify entry" });
      notifyTenants.add(n.tenant);
      secret(n.approver_webhook?.secret, ["notify", i, "approver_webhook", "secret"]);
    });
    cfg.agents.forEach((a, i) => {
      secret(a.callback?.secret, ["agents", i, "callback", "secret"]);
    });
    // An approver token must never also be an agent token (M8 D1, gate invariant 9).
    const approverIds = new Set<string>();
    const approverHashes = new Set<string>();
    cfg.approvers.forEach((a, i) => {
      const idKey = `${a.tenant}\0${a.id}`;
      if (approverIds.has(idKey))
        ctx.addIssue({
          code: "custom",
          path: ["approvers", i, "id"],
          message: "duplicates an earlier approver in the same tenant",
        });
      approverIds.add(idKey);
      if (hashes.has(a.auth.token_hash))
        ctx.addIssue({
          code: "custom",
          path: ["approvers", i, "auth", "token_hash"],
          message: "equals an agent's token hash",
        });
      if (approverHashes.has(a.auth.token_hash))
        ctx.addIssue({
          code: "custom",
          path: ["approvers", i, "auth", "token_hash"],
          message: "duplicates an earlier approver's token hash",
        });
      approverHashes.add(a.auth.token_hash);
    });
  });

/** Validated gate config. */
export type GateConfig = z.infer<typeof GateConfigSchema>;

type Path = ReadonlyArray<PropertyKey>;

// One token per match: the `$${` escape, a supported `${NAME}` reference, or any other `${`.
const TOKEN_RE = /\$\$\{|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$\{/g;

function substitute(text: string, env: Record<string, string | undefined>, path: Path): string {
  return text.replace(TOKEN_RE, (match, name: string | undefined) => {
    if (match === "$${") return "${";
    if (name === undefined) {
      // Never echo the text: a `${X:-default}` form may hold a secret.
      throw new GateError(
        "config_invalid",
        `Config is invalid: ${formatPath(path)}: unsupported \${...} reference (use \${NAME}, or $\${ for a literal)`,
      );
    }
    // Own properties only: `${constructor}` must not pick up Object.prototype members.
    const value = Object.hasOwn(env, name) ? env[name] : undefined;
    if (typeof value !== "string" || value === "") {
      throw new GateError(
        "config_env_missing",
        `Config references environment variable ${name} at ${formatPath(path)}, which is not set`,
      );
    }
    return value;
  });
}

function substituteDeep(
  node: unknown,
  env: Record<string, string | undefined>,
  path: Path,
  onPath: Set<object> = new Set(),
): unknown {
  if (typeof node === "string") {
    // Policy text is stored and audited in full (D10), so an environment value there would be written into
    // the append-only audit chain. Substitution is refused under policies (invariant review 9); the `$${`
    // escape for a literal `${` is still allowed (code review 10).
    // The `policy` settings are hashed into the version and audited too (code review 12).
    // So are the upstream fields the policy body copies (code review 35): id, tenant, trust, tool class.
    const audited =
      path[0] === "policies" ||
      path[0] === "policy" ||
      (path[0] === "upstreams" &&
        (path[2] === "id" ||
          path[2] === "tenant" ||
          path[2] === "trust" ||
          (path[2] === "tools" && path[4] === "side_effect_class")));
    if (audited && [...node.matchAll(TOKEN_RE)].some((m) => m[0] !== "$${")) {
      throw new GateError(
        "config_invalid",
        `Config is invalid: ${formatPath(path)}: environment substitution is not allowed in policies, which are audited in full; write $\${ for a literal \${`,
      );
    }
    return substitute(node, env, path);
  }
  if (node === null || typeof node !== "object") return node;
  // YAML tags such as !!set, !!timestamp and !!binary load as Set, Date or bytes, which no config value is;
  // they would otherwise turn into {} silently (code review 15).
  if (!Array.isArray(node) && Object.getPrototypeOf(node) !== Object.prototype) {
    throw new GateError(
      "config_invalid",
      `Config is invalid: ${formatPath(path)}: not a plain value (YAML tags are not supported here)`,
    );
  }
  // A YAML alias can make the document refer to itself; shared (non-cyclic) aliases are fine.
  if (onPath.has(node))
    throw new GateError("config_invalid", `Config is invalid: ${formatPath(path)}: alias refers to itself`);
  onPath.add(node);
  try {
    if (Array.isArray(node)) return node.map((n, i) => substituteDeep(n, env, [...path, i], onPath));
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, substituteDeep(v, env, [...path, k], onPath)]));
  } finally {
    onPath.delete(node);
  }
}

// Characters that can change how a terminal or log viewer shows text, by Unicode category: controls
// (C0, DEL, C1), format characters (bidi marks and overrides, zero-width, BOM, soft hyphen), line and
// paragraph separators, and lone surrogates. The backslash is escaped too, so an escape in the output
// cannot be faked by typing one in the key.
const UNSAFE_FOR_DISPLAY = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\\]/u;

// Key names reach error messages; unsafe characters are shown as \u{hex}.
function printable(s: string): string {
  let out = "";
  for (const ch of s) {
    out += UNSAFE_FOR_DISPLAY.test(ch) ? `\\u{${(ch.codePointAt(0) ?? 0).toString(16)}}` : ch;
  }
  return out;
}

function formatPath(path: Path): string {
  let out = "";
  for (const p of path) out += typeof p === "number" ? `[${p}]` : `${out ? "." : ""}${printable(String(p))}`;
  return out || "(root)";
}

/**
 * Parses YAML, substitutes `${VAR}` from `env` (`$${...}` escapes), and validates strictly.
 * Errors name config paths and variable names, never values. Nothing is printed.
 */
export function parseConfig(yamlText: string, env: Record<string, string | undefined>): GateConfig {
  // The yaml library's own messages and warnings quote source text, which may hold credentials.
  // `logLevel: "silent"` stops it printing anything (including during toJS); errors and warnings
  // are collected and reported by position only.
  const lineCounter = new LineCounter();
  const doc = parseDocument(yamlText, { logLevel: "silent", lineCounter });
  // YAML 1.1 turns on `<<` merge keys, which can bring `policies` in from a place the checks below never
  // visit (invariant review 9). Only YAML 1.2, the default, is accepted.
  if (doc.directives?.yaml.version !== "1.2") {
    throw new GateError("config_invalid", "Config is invalid: only YAML 1.2 is supported (remove the %YAML directive)");
  }
  const problem = doc.errors[0] ?? doc.warnings[0];
  if (problem) {
    const where = problem.linePos?.[0];
    throw new GateError(
      "config_invalid",
      `Config is not valid YAML${where ? ` (line ${where.line}, column ${where.col})` : ""}`,
    );
  }
  // `!!merge <<:` merges a map in even under YAML 1.2, which could bring `policies` in past the checks below
  // (invariant review 10). Merge keys are refused anywhere; other tags load as before (code review 10).
  let taggedAt: number | undefined;
  visit(doc, {
    Node(_, node) {
      if ((node as { tag?: string }).tag === "tag:yaml.org,2002:merge") {
        taggedAt = (node as { range?: [number, ...number[]] }).range?.[0] ?? 0;
        return visit.BREAK;
      }
      return undefined;
    },
  });
  if (taggedAt !== undefined) {
    const { line, col } = lineCounter.linePos(taggedAt);
    throw new GateError(
      "config_invalid",
      `Config is invalid: the YAML merge key at line ${line}, column ${col} is not allowed (write the keys in place)`,
    );
  }
  // A list, map or alias used as a key becomes a key name holding other config text, and
  // unknown-key errors name keys, so values could reach the message. Keys must be plain scalars.
  let badKeyAt: number | undefined;
  visit(doc, {
    Pair(_, pair) {
      if (pair.key !== null && !isScalar(pair.key)) {
        badKeyAt = (pair.key as { range?: [number, ...number[]] }).range?.[0] ?? 0;
        return visit.BREAK;
      }
      return undefined;
    },
  });
  if (badKeyAt !== undefined) {
    const { line, col } = lineCounter.linePos(badKeyAt);
    throw new GateError(
      "config_invalid",
      `Config is invalid: the key at line ${line}, column ${col} is not a plain value (lists, maps and aliases cannot be keys)`,
    );
  }
  // Policy rules hold regex and string escapes of their own. In a YAML double-quoted string, YAML first turns
  // \b, \P, \x2e and others into different characters, so a rule would load and silently mean something
  // else. Such strings with a backslash are refused under `policies` (review round 6).
  const policiesNode = isMap(doc.contents) ? doc.contents.get("policies", true) : undefined;
  let escapedAt: number | undefined;
  let wrappedAt: number | undefined;
  // An alias could bring in a scalar from outside `policies`, where escapes are allowed (invariant review 7),
  // so aliases are refused under `policies`, and as `policies` itself.
  let aliasAt: number | undefined;
  if (policiesNode && typeof policiesNode === "object") {
    visit(policiesNode as Parameters<typeof visit>[0], {
      Alias(_, node) {
        aliasAt = node.range?.[0] ?? 0;
        return visit.BREAK;
      },
      Scalar(_, node) {
        const range = node.range;
        if (node.type === "QUOTE_DOUBLE" && range && yamlText.slice(range[0], range[1]).includes("\\")) {
          escapedAt = range[0];
          return visit.BREAK;
        }
        // A value wrapped across lines is folded by YAML (the break becomes a space), so the rule would mean
        // something else; only a literal block (`|`) keeps its lines as written (code review 15).
        // A folded block with a single content line folds nothing, so only its content after the header line
        // is checked (code review 29).
        const source = range ? yamlText.slice(range[0], range[1]) : "";
        const checked =
          node.type === "BLOCK_FOLDED"
            ? // A CRLF break counts as one (invariant review 30).
              source.replace(/^[^\r\n]*(\r\n|\r|\n)/, "").replace(/[\r\n]+$/, "")
            : source;
        if (node.type !== "BLOCK_LITERAL" && range && /[\r\n]/.test(checked)) {
          wrappedAt = range[0];
          return visit.BREAK;
        }
        return undefined;
      },
    });
  }
  if (aliasAt !== undefined) {
    const { line, col } = lineCounter.linePos(aliasAt);
    throw new GateError(
      "config_invalid",
      `Config is invalid: policies: the alias at line ${line}, column ${col} is not allowed (write the rule text in place)`,
    );
  }
  if (wrappedAt !== undefined) {
    const { line, col } = lineCounter.linePos(wrappedAt);
    throw new GateError(
      "config_invalid",
      `Config is invalid: policies: the value at line ${line}, column ${col} is wrapped across lines, which YAML folds into spaces; keep it on one line`,
    );
  }
  if (escapedAt !== undefined) {
    const { line, col } = lineCounter.linePos(escapedAt);
    throw new GateError(
      "config_invalid",
      `Config is invalid: policies: the double-quoted string at line ${line}, column ${col} uses a backslash escape, which YAML changes before the rule sees it; write the value in single quotes instead`,
    );
  }
  let plain: unknown;
  try {
    plain = doc.toJS();
  } catch {
    // e.g. an alias bomb. No cause: library errors may quote source text.
    throw new GateError("config_invalid", "Config is not valid YAML (too many aliases or an unsupported structure)");
  }
  // Substitute after parsing, so values never change the YAML structure.
  const resolved = substituteDeep(plain ?? {}, env, []);
  const result = GateConfigSchema.safeParse(resolved);
  if (!result.success) {
    // Only paths and Zod's message text: no input values, no cause.
    const problems = result.error.issues.flatMap((i) =>
      i.code === "unrecognized_keys"
        ? i.keys.map((k) => `${formatPath([...i.path, k])}: unknown key`)
        : [`${formatPath(i.path)}: ${i.message}`],
    );
    throw new GateError("config_invalid", `Config is invalid: ${problems.join("; ")}`);
  }
  return result.data;
}
