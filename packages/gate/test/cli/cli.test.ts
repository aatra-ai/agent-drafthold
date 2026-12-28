import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "@drafthold/core";
import { describe, expect, it } from "vitest";
import { parseCli } from "../../src/cli/args.ts";
import {
  configWarnings,
  diffSnapshots,
  parseSnapshot,
  restartDecision,
  scopedTo,
  sortedSnapshot,
  tokenOutput,
} from "../../src/ops/checks.ts";
import { readMigrations, upSection } from "../../src/ops/migrate.ts";
import { workerSlots, writePartition } from "../../src/ops/partition.ts";
import { configTenants, executorId, hostPort, systemDatabaseUrl } from "../../src/ops/roles.ts";
import { parseWake } from "../../src/ops/wake.ts";
import { DRAFT_STATUSES } from "../../src/state/machine.ts";

describe("M15 CLI", () => {
  it("M15-1: each command parses, with its options", () => {
    expect(parseCli(["serve", "--config", "g.yaml"])).toEqual({ cmd: "serve", config: "g.yaml" });
    expect(parseCli(["worker"])).toEqual({ cmd: "worker" });
    expect(parseCli(["all"])).toEqual({ cmd: "all" });
    expect(parseCli(["start"])).toEqual({ cmd: "start" });
    expect(parseCli(["migrate", "--status", "--database-url", "postgres://x"])).toEqual({
      cmd: "migrate",
      status: true,
      databaseUrl: "postgres://x",
    });
    expect(parseCli(["tenant", "add", "acme", "--name", "Acme"])).toEqual({
      cmd: "tenant-add",
      id: "acme",
      name: "Acme",
    });
    expect(parseCli(["tenant", "list"])).toEqual({ cmd: "tenant-list" });
    expect(parseCli(["token", "agent"])).toEqual({ cmd: "token", kind: "agent" });
    expect(parseCli(["token", "approver"])).toEqual({ cmd: "token", kind: "approver" });
    expect(parseCli(["config", "check", "--config", "c.yaml"])).toEqual({ cmd: "config-check", config: "c.yaml" });
    expect(parseCli(["audit", "export", "--tenant", "acme", "--out", "a.jsonl"])).toEqual({
      cmd: "audit-export",
      tenant: "acme",
      out: "a.jsonl",
    });
    expect(parseCli(["audit", "verify", "--file", "a.jsonl"])).toEqual({ cmd: "audit-verify", file: "a.jsonl" });
    expect(parseCli(["audit", "verify", "--tenant", "acme"])).toEqual({ cmd: "audit-verify", tenant: "acme" });
    expect(parseCli(["snapshot", "--tenant", "acme", "--upstream", "gh"])).toEqual({
      cmd: "snapshot",
      tenant: "acme",
      upstream: "gh",
    });
    expect(parseCli(["diff", "--tenant", "acme", "--snapshot", "s.json"])).toEqual({
      cmd: "diff",
      tenant: "acme",
      snapshot: "s.json",
    });
    expect(parseCli(["restart", "d_x", "--tenant", "acme"])).toEqual({
      cmd: "restart",
      draftId: "d_x",
      tenant: "acme",
    });
    expect(parseCli(["demo-upstream", "--port", "9000", "--host", "0.0.0.0"])).toEqual({
      cmd: "demo-upstream",
      port: 9000,
      host: "0.0.0.0",
    });
    expect(parseCli([])).toEqual({ cmd: "help" });
    expect(parseCli(["--version"])).toEqual({ cmd: "version" });
  });

  it.each([
    [["launch"], /Unknown command: launch/],
    [["audit", "export"], /Missing --tenant/],
    [["audit", "verify"], /Missing --tenant <id> or --file/],
    [["audit", "verify", "--tenant", "a", "--file", "f"], /not both/],
    [["snapshot"], /Missing --tenant/],
    [["diff", "--tenant", "a"], /Missing --snapshot/],
    [["restart", "--tenant", "a"], /Missing draft id/],
    [["restart", "d_x"], /Missing --tenant/],
    [["tenant", "add"], /Missing tenant id/],
    [["tenant", "remove", "x"], /tenant add/],
    [["token", "root"], /token agent/],
    [["serve", "--colour"], /--colour/],
    [["serve", "extra"], /Unexpected argument: extra/],
    [["demo-upstream", "--port", "99999"], /--port/],
  ])("M15-1: %j is a usage error naming the problem", (argv, msg) => {
    const r = parseCli(argv as string[]);
    expect(r).toHaveProperty("usage");
    expect((r as { usage: string }).usage).toMatch(msg);
  });

  it("M15-2: restart enqueues only an approved draft that never dispatched", () => {
    for (const s of DRAFT_STATUSES) {
      for (const dispatched of [false, true]) {
        const r = restartDecision(s, dispatched);
        if (s === "approved" && !dispatched) expect(r).toEqual({ action: "enqueue" });
        else {
          expect(r.action, `${s} ${dispatched}`).toBe("refuse");
          expect((r as { reason: string }).reason.length).toBeGreaterThan(10);
        }
      }
    }
    expect((restartDecision("unknown", false) as { reason: string }).reason).toMatch(/reconcile/);
    expect((restartDecision("approved", true) as { reason: string }).reason).toMatch(/may already have run/);
    expect((restartDecision("pending", false) as { reason: string }).reason).toMatch(/pending/);
  });

  it("M15-3: diffSnapshots reports added, removed and changed tools per upstream", () => {
    const before = { version: 1 as const, tenant: "t", upstreams: { gh: { a: "1", b: "2", c: "3" }, old: { x: "9" } } };
    const after = { version: 1 as const, tenant: "t", upstreams: { gh: { a: "1", b: "20", d: "4" }, new: { y: "8" } } };
    expect(diffSnapshots(before, after)).toEqual({
      added: [
        { upstream: "gh", tool: "d" },
        { upstream: "new", tool: "y" },
      ],
      removed: [
        { upstream: "gh", tool: "c" },
        { upstream: "old", tool: "x" },
      ],
      changed: [{ upstream: "gh", tool: "b" }],
    });
    expect(diffSnapshots(before, before)).toEqual({ added: [], removed: [], changed: [] });
    expect(
      JSON.stringify(sortedSnapshot({ version: 1, tenant: "t", upstreams: { z: { b: "1", a: "2" }, a: {} } })),
    ).toBe('{"version":1,"tenant":"t","upstreams":{"a":{},"z":{"a":"2","b":"1"}}}');
    expect(parseSnapshot("nope")).toEqual({ error: "The snapshot file is not JSON." });
    expect(parseSnapshot('{"version":2}')).toHaveProperty("error");
    expect(parseSnapshot('{"version":1,"tenant":"t","upstreams":{"u":{"a":1}}}')).toHaveProperty("error");
    expect(parseSnapshot(JSON.stringify(before))).toEqual(before);
  });

  it("M15-4: migration files give their up section, in version order", () => {
    expect(upSection("-- migrate:up\nCREATE TABLE a();\n-- migrate:down\nDROP TABLE a;", "x.sql")).toBe(
      "CREATE TABLE a();",
    );
    expect(upSection("-- migrate:up\nSELECT 1;", "x.sql")).toBe("SELECT 1;");
    expect(() => upSection("SELECT 1;", "x.sql")).toThrow(/no "-- migrate:up"/);
    expect(() => upSection("-- migrate:up transaction:false\nSELECT 1;", "x.sql")).toThrow(/no transaction/);
    const dir = mkdtempSync(join(tmpdir(), "mig-"));
    writeFileSync(join(dir, "20260102_b.sql"), "-- migrate:up\nSELECT 2;");
    writeFileSync(join(dir, "20260101_a.sql"), "-- migrate:up\nSELECT 1;");
    writeFileSync(join(dir, "notes.txt"), "ignored");
    expect(readMigrations(dir).map((m) => [m.version, m.file])).toEqual([
      ["20260101", "20260101_a.sql"],
      ["20260102", "20260102_b.sql"],
    ]);
    writeFileSync(join(dir, "bad.sql"), "-- migrate:up\nSELECT 3;");
    expect(() => readMigrations(dir)).toThrow(/version number/);
    // The shipped migrations all parse.
    expect(readMigrations().length).toBeGreaterThanOrEqual(10);
  });

  it("M15-5: token output shows the token once, its SHA-256, and the config line", () => {
    const out = tokenOutput("approver", "dha_example");
    const hash = createHash("sha256").update("dha_example").digest("hex");
    expect(out.split("dha_example").length - 1).toBe(1);
    expect(out).toContain(`auth: { kind: bearer, token_hash: "${hash}" }`);
    expect(out).toContain("under approvers");
    expect(tokenOutput("agent", "dh_x")).toContain("under agents");
  });

  it("M15-3b: wake-ups are parsed strictly; anything else is ignored", () => {
    expect(parseWake('{"t":"acme","d":"d_0123456789ABCDEFGHIJKL"}')).toEqual({
      t: "acme",
      d: "d_0123456789ABCDEFGHIJKL",
    });
    expect(parseWake('{"t":"acme","d":"d_0123456789ABCDEFGHIJKL","n":2}')).toEqual({
      t: "acme",
      d: "d_0123456789ABCDEFGHIJKL",
      n: 2,
    });
    for (const bad of [
      undefined,
      "",
      "not json",
      '{"t":"ACME","d":"d_0123456789ABCDEFGHIJKL"}',
      '{"t":"acme","d":"x"}',
      '{"t":"acme","d":"d_0123456789ABCDEFGHIJKL","n":0}',
      '{"t":"acme","d":"d_0123456789ABCDEFGHIJKL","n":1.5}',
    ]) {
      expect(parseWake(bad), String(bad)).toBeNull();
    }
  });

  it("M15-2c: worker defaults: the DBOS database and the executor id", () => {
    const c = parseConfig(
      'server: { public_url: https://g.example.com }\ndatabase_url: postgres://u:p@db:5432/gate?sslmode=disable\nagents:\n  - { id: a, tenant: t1, auth: { kind: bearer, token_hash: "' +
        "0".repeat(64) +
        '" } }\nupstreams:\n  - { id: u, tenant: t2, transport: http, url: "https://u.example.com/mcp", auth: { mode: none } }\n',
      {},
    );
    expect(systemDatabaseUrl(c)).toBe("postgres://u:p@db:5432/gate_dbos?sslmode=disable");
    expect(executorId(c)).toMatch(/^[A-Za-z0-9._-]{1,64}$/);
    expect(configTenants(c)).toEqual(["t1", "t2"]);
    const set = parseConfig(
      "server: { public_url: https://g.example.com }\ndatabase_url: postgres://h/x\nworker: { executor_id: w9, system_database_url: postgres://h/y }\n",
      {},
    );
    expect(systemDatabaseUrl(set)).toBe("postgres://h/y");
    expect(executorId(set)).toBe("w9");
  });

  it("M15-1b (review): --help on any command shows help and never runs it", () => {
    for (const argv of [
      ["migrate", "--help"],
      ["serve", "-h"],
      ["audit", "export", "--help"],
      ["restart", "d_x", "-h"],
      ["tenant", "add", "x", "--help"],
    ]) {
      expect(parseCli(argv), argv.join(" ")).toEqual({ cmd: "help" });
    }
  });

  it("M15-3c (review): a snapshot of one upstream records its scope, and diff compares only that scope", () => {
    const before = { version: 1 as const, tenant: "t", scope: ["gh"], upstreams: { gh: { a: "1" } } };
    const live = { version: 1 as const, tenant: "t", upstreams: { gh: { a: "1" }, other: { z: "9" } } };
    expect(diffSnapshots(before, scopedTo(live, before.scope))).toEqual({ added: [], removed: [], changed: [] });
    expect(diffSnapshots({ version: 1, tenant: "t", upstreams: { gh: { a: "1" } } }, live).added).toEqual([
      { upstream: "other", tool: "z" },
    ]);
    expect(parseSnapshot(JSON.stringify(before))).toEqual(before);
    expect(parseSnapshot(JSON.stringify({ ...before, scope: [1] }))).toHaveProperty("error");
  });

  it("M15-1c (review): server.listen needs a host and a port", () => {
    expect(hostPort("0.0.0.0:8080")).toEqual({ host: "0.0.0.0", port: 8080 });
    expect(hostPort("[::1]:9")).toEqual({ host: "::1", port: 9 });
    expect(() => hostPort(":8080")).toThrow(/host:port/);
    expect(() => hostPort("8080")).toThrow(/host:port/);
    expect(() => hostPort("h:99999")).toThrow(/host:port/);
  });
});

describe("M16 write lanes", () => {
  it("M16-7: one lane per upstream by default; with write_concurrency, a draft always gets the same lane", () => {
    const one = parseConfig(
      'server: { public_url: https://g.example.com }\ndatabase_url: postgres://h/x\nupstreams:\n  - { id: gh, tenant: acme, transport: http, url: "https://u.example.com/mcp", auth: { mode: none } }\n',
      {},
    );
    expect(writePartition(one, "acme", "gh", "d_0123456789ABCDEFGHIJKL")).toBe("acme:gh");
    const many = parseConfig(
      'server: { public_url: https://g.example.com }\ndatabase_url: postgres://h/x\nupstreams:\n  - { id: gh, tenant: acme, transport: http, url: "https://u.example.com/mcp", auth: { mode: none }, write_concurrency: 4 }\n',
      {},
    );
    const lanes = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const id = `d_${String(i).padStart(22, "0")}`;
      const p = writePartition(many, "acme", "gh", id);
      expect(writePartition(many, "acme", "gh", id)).toBe(p);
      expect(p).toMatch(/^acme:gh:[0-3]$/);
      lanes.add(p);
    }
    expect(lanes.size).toBe(4);
    expect(writePartition(many, "acme", "unknown", "d_x")).toBe("acme:unknown");
    // Review M16: extra lanes bring their own worker slots, so they never take another upstream's.
    expect(workerSlots(one)).toBe(8);
    expect(workerSlots(many)).toBe(11);
    expect(() =>
      parseConfig(
        'server: { public_url: https://g.example.com }\ndatabase_url: postgres://h/x\nupstreams:\n  - { id: gh, tenant: acme, transport: http, url: "https://u.example.com/mcp", auth: { mode: none }, write_concurrency: 0 }\n',
        {},
      ),
    ).toThrow(/write_concurrency/);
  });
});

describe("#12 config warnings", () => {
  const withPolicies = (rules: string) =>
    parseConfig(`server:\n  public_url: https://g.example.com\ndatabase_url: postgres://h/db\npolicies:\n${rules}`, {});

  it.each(["This is not secure", "Safety is GUARANTEED by people", "This prevents data loss"])(
    "names the deny rule whose reason agents will not see: %s",
    (reason) => {
      const w = configWarnings(withPolicies(`  - { id: no-deletes, action: deny, reason: "${reason}" }\n`));
      expect(w).toHaveLength(1);
      expect(w[0]).toContain("no-deletes");
      expect(w[0]).toContain('"guaranteed", "secure" or "prevents"');
      // Config messages never repeat a value (M15 D2).
      expect(w[0]).not.toContain(reason);
    },
  );

  it("is silent for a reason that is shown, a rule without one, and a rule that does not deny", () => {
    const rules =
      '  - { id: a, match: { tool: gh__a }, action: deny, reason: "Ask the security team" }\n' +
      "  - { id: b, match: { tool: gh__b }, action: deny }\n" +
      '  - { id: c, action: draft, reason: "This prevents data loss" }\n';
    expect(configWarnings(withPolicies(rules))).toEqual([]);
  });
});
