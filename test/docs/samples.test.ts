// Every config sample in the user-facing docs must load, and every recipe must do what its table says.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../../packages/core/src/index.ts";
import { deriveSideEffectClass } from "../../packages/gate/src/catalog/classify.ts";
import { injectionFor, refPathFor } from "../../packages/gate/src/executor/outcome.ts";
import { markerFor, probeFor } from "../../packages/gate/src/reconcile/probe.ts";
import { compilePolicy } from "../../packages/policy/src/index.ts";
import { fences, REPO, userDocs } from "./samples.ts";

// `yaml` is a dependency of packages/core, not of the repository root.
const { parse, stringify } = createRequire(join(REPO, "packages/core/package.json"))("yaml") as {
  parse(text: string, options?: { merge: boolean }): unknown;
  stringify(value: unknown): string;
};

type Doc = Record<string, unknown>;
const ENV: Record<string, string> = {
  PUBLIC_URL: "http://localhost:8080",
  DATABASE_URL: "postgres://app:x@localhost:5432/drafthold",
  AGENT_TOKEN_HASH: "a".repeat(64),
  APPROVER_TOKEN_HASH: "b".repeat(64),
  SMTP_URL: "smtps://mail.example.com",
};

/** The variables a sample names, each with a value (only the shape matters here). */
function envFor(text: string): Record<string, string> {
  const names = [...text.matchAll(/\$\{([A-Z_][A-Z0-9_]*)\}/g)].map((m) => m[1] as string);
  return { ...Object.fromEntries(names.map((n) => [n, "example-value"])), ...ENV };
}

function load(text: string) {
  const config = parseConfig(text, envFor(text));
  // The gate checks these per-tool settings only when it starts, not in `config check`, so check them here.
  for (const u of config.upstreams) {
    for (const t of Object.values(u.tools) as Doc[]) {
      injectionFor(t.idempotency);
      refPathFor(t.result_ref_path);
      markerFor(t.marker);
      probeFor(t.probe);
    }
  }
  return config;
}

/** Adds a fragment to a complete config: list items with a known id replace that item, others go first. */
function merge(base: Doc, part: Doc): Doc {
  const out = { ...base };
  for (const [k, v] of Object.entries(part)) {
    const old = base[k];
    if (Array.isArray(v) && Array.isArray(old)) {
      const ids = new Set((v as Doc[]).map((x) => x.id));
      out[k] = [...v, ...(old as Doc[]).filter((x) => x.id === undefined || !ids.has(x.id))];
    } else out[k] = v;
  }
  return out;
}

const isCompose = (d: Doc) => "services" in d;
const isComplete = (d: Doc) => "server" in d;

describe("config samples in the docs", () => {
  const files = userDocs().filter((f) => fences(f, "yaml").length > 0);

  it("finds the guide, the reference and the four recipes", () => {
    expect(files).toEqual(
      expect.arrayContaining([
        "docs/your-own-tool.md",
        "docs/how-to-run.md",
        ...["issue-tracker", "email", "invoicing", "database"].map((r) => `docs/recipes/${r}.md`),
      ]),
    );
  });

  it.each(files)("%s: every sample loads", (file) => {
    const samples = fences(file, "yaml").map((text) => ({ text, doc: parse(text) as Doc }));
    // A fragment is meant for the page's own complete config, or for the one the quickstart starts with.
    const base =
      samples.find((s) => isComplete(s.doc))?.doc ??
      (parse(readFileSync(join(REPO, "deploy/drafthold.yaml"), "utf8")) as Doc);
    for (const { text, doc } of samples) {
      if (isCompose(doc)) {
        const known = parse(readFileSync(join(REPO, "deploy/docker-compose.yml"), "utf8"), { merge: true }) as Doc;
        expect(Object.keys(known.services as Doc)).toEqual(expect.arrayContaining(Object.keys(doc.services as Doc)));
      } else load(isComplete(doc) ? text : stringify(merge(base, doc)));
    }
  });

  it("the config the quickstart starts with loads", () => {
    load(readFileSync(join(REPO, "deploy/drafthold.yaml"), "utf8"));
  });
});

/** The policy's action for a call, from the sample as written. */
function decider(file: string) {
  const text = fences(file, "yaml").find((t) => isComplete(parse(t) as Doc)) as string;
  const config = load(text);
  const policy = compilePolicy(config);
  return (gatedName: string, args: unknown = {}, annotations: Doc = {}) => {
    const upstreamId = gatedName.slice(0, gatedName.indexOf("__"));
    const up = config.upstreams.find((u) => u.id === upstreamId);
    if (!up) throw new Error(`${file} has no upstream ${upstreamId}`);
    const tool = {
      name: gatedName.slice(upstreamId.length + 2),
      inputSchema: { type: "object" as const },
      annotations,
    };
    const cls = deriveSideEffectClass({ tool, trust: up.trust });
    return policy.evaluate({
      principal: { tenantId: "demo", agentId: "claude", userId: null },
      tool: {
        gatedName,
        upstreamId,
        trust: up.trust,
        sideEffectClass: cls.sideEffectClass,
        classSource: cls.source,
        annotations,
        status: "active",
        listed: true,
      },
      args,
      run: { tainted: true },
    }).action;
  };
}

const READ = { readOnlyHint: true };
const WRITE = { readOnlyHint: false };

describe("what the samples say happens", () => {
  it.each<[string, string, unknown, Doc, string]>([
    ["your-own-tool", "files__list_directory", { path: "/shared" }, READ, "auto"],
    ["your-own-tool", "files__write_file", { path: "/shared/a" }, WRITE, "draft"],
    ["your-own-tool", "files__move_file", {}, WRITE, "deny"],

    ["recipes/issue-tracker", "gh__list_issues", {}, READ, "auto"],
    ["recipes/issue-tracker", "gh__issue_write", { method: "create" }, WRITE, "draft"],
    ["recipes/issue-tracker", "gh__add_issue_comment", { body: "x" }, WRITE, "draft"],
    ["recipes/issue-tracker", "gh__create_pull_request", {}, WRITE, "draft"],
    ["recipes/issue-tracker", "gh__merge_pull_request", {}, WRITE, "deny"],
    ["recipes/issue-tracker", "gh__delete_file", {}, WRITE, "deny"],
    ["recipes/issue-tracker", "gh__delete_repository", {}, WRITE, "deny"],

    ["recipes/email", "mail__search_messages", {}, {}, "auto"],
    ["recipes/email", "mail__read_message", {}, {}, "auto"],
    ["recipes/email", "mail__send_email", { to: "a@example.com" }, {}, "draft"],
    ["recipes/email", "mail__send_email", { to: "a@example.com", bcc: "b@example.com" }, {}, "deny"],
    ["recipes/email", "mail__delete_message", {}, {}, "deny"],
    ["recipes/email", "mail__list_folders", {}, READ, "draft"],

    ["recipes/invoicing", "billing__list_invoices", {}, READ, "auto"],
    ["recipes/invoicing", "billing__create_invoice", { amount: 900 }, WRITE, "draft"],
    ["recipes/invoicing", "billing__create_refund", { amount: 500 }, WRITE, "draft"],
    ["recipes/invoicing", "billing__create_refund", { amount: 501 }, WRITE, "deny"],
    ["recipes/invoicing", "billing__create_refund", {}, WRITE, "deny"],
    ["recipes/invoicing", "billing__void_invoice", {}, WRITE, "deny"],
    ["recipes/invoicing", "billing__delete_customer", {}, WRITE, "deny"],

    ["recipes/database", "db-read__run_query", { sql: "select 1" }, {}, "auto"],
    ["recipes/database", "db-write__execute_sql", { sql: "UPDATE a SET b = 1" }, {}, "draft"],
    ["recipes/database", "db-write__execute_sql", { sql: "drop table a" }, {}, "deny"],
    ["recipes/database", "db-write__execute_sql", { sql: "TRUNCATE a" }, {}, "deny"],
    ["recipes/database", "db-write__create_index", {}, {}, "draft"],
    ["recipes/database", "db-write__execute_sql", { query: "select 1" }, {}, "deny"],
  ])("%s: %s %j %j is %s", (file, tool, args, annotations, action) => {
    expect(decider(`docs/${file}.md`)(tool, args, annotations)).toBe(action);
  });
});
