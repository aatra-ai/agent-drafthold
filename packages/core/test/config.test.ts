import { describe, expect, it, vi } from "vitest";
import { GateError, parseConfig } from "../src/index.ts";

const BASE = `
server:
  public_url: https://gate.example.com
database_url: \${DATABASE_URL}
`;
const ENV = { DATABASE_URL: "postgres://app:s3cret-db-pass@db:5432/gate" };

function caught(fn: () => unknown): GateError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(GateError);
    return e as GateError;
  }
  throw new Error("expected a throw");
}

describe("parseConfig", () => {
  it("M0-19: substitutes env vars and applies defaults", () => {
    const cfg = parseConfig(BASE, ENV);
    expect(cfg.database_url).toBe(ENV.DATABASE_URL);
    expect(cfg.server.public_url).toBe("https://gate.example.com");
    expect(cfg.server.listen).toBe("127.0.0.1:8080");
    expect(cfg.roles).toBe("all");
    expect(cfg.upstreams).toEqual([]);
  });

  // M4: `upstreams` is now typed (config-upstreams.test.ts); `policies` is still owned by a later module.
  it("M0-19: keeps later-module sections with their extra fields", () => {
    const cfg = parseConfig(`${BASE}\npolicies:\n  - id: reads-pass\n    action: auto\n`, ENV);
    expect(cfg.policies[0]).toMatchObject({ id: "reads-pass", action: "auto" });
  });

  it("M0-20: a missing env var fails and names only the variable", () => {
    const err = caught(() => parseConfig(`${BASE}\nroles: \${MISSING_ROLE}\n`, ENV));
    expect(err.code).toBe("config_env_missing");
    expect(err.message).toContain("MISSING_ROLE");
    expect(err.message).not.toContain("s3cret-db-pass");
  });

  it("M0-20: an empty env var counts as missing", () => {
    const err = caught(() => parseConfig(BASE, { DATABASE_URL: "" }));
    expect(err.code).toBe("config_env_missing");
  });

  it("M0-21: an unknown top-level key fails with its path", () => {
    const err = caught(() => parseConfig(`${BASE}\nserverr:\n  listen: x\n`, ENV));
    expect(err.code).toBe("config_invalid");
    expect(err.message).toContain("serverr");
  });

  it("M0-21: invalid YAML fails as config_invalid", () => {
    const err = caught(() => parseConfig("server: [unclosed", ENV));
    expect(err.code).toBe("config_invalid");
  });

  it("M0-22: an invalid substituted value is reported by path, never by value", () => {
    const yaml = "server:\n  public_url: ${PUBLIC_URL}\ndatabase_url: ${DATABASE_URL}\n";
    const err = caught(() => parseConfig(yaml, { ...ENV, PUBLIC_URL: "not-a-url-TOPSECRET" }));
    expect(err.code).toBe("config_invalid");
    expect(err.message).toContain("server.public_url");
    expect(err.message).not.toContain("TOPSECRET");
    expect(String(err.cause ?? "")).not.toContain("TOPSECRET");
  });

  it("M0-23: $${NAME} is an escape for the literal text ${NAME}", () => {
    const yaml = "server:\n  public_url: https://gate.example.com\ndatabase_url: postgres://x/$${LITERAL}\n";
    expect(parseConfig(yaml, {}).database_url).toBe("postgres://x/${LITERAL}");
  });

  it.each(["${DB:-postgres://fallback}", "${db-url}", "${ X }", "${}", "prefix-${UNCLOSED"])(
    "M0-20 (review): unsupported reference %s fails instead of staying literal",
    (ref) => {
      const yaml = `server:\n  public_url: https://gate.example.com\ndatabase_url: "${ref}"\n`;
      const err = caught(() => parseConfig(yaml, {}));
      expect(err.code).toBe("config_invalid");
      expect(err.message).toContain("database_url");
      expect(err.message).not.toContain("fallback");
    },
  );

  it("M0-22 (review): YAML warnings are not printed and never carry config text", () => {
    const spy = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      const yaml = "server:\n  public_url: https://gate.example.com\ndatabase_url: !foo postgres://u:SECRETPW@h/db\n";
      const err = caught(() => parseConfig(yaml, {}));
      expect(err.code).toBe("config_invalid");
      expect(err.message).toContain("line 3");
      expect(err.message).not.toContain("SECRETPW");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it.each(["javascript:alert(1)", "ftp://gate.example.com", "file:///etc/passwd"])(
    "M0-21 (review): public_url %s is rejected (http and https only)",
    (url) => {
      const err = caught(() => parseConfig(`server:\n  public_url: "${url}"\ndatabase_url: x\n`, {}));
      expect(err.code).toBe("config_invalid");
      expect(err.message).toContain("server.public_url");
    },
  );

  it("M0-21 (review): http public_url is still accepted", () => {
    expect(parseConfig("server:\n  public_url: http://localhost:8080\ndatabase_url: x\n", {}).server.public_url).toBe(
      "http://localhost:8080",
    );
  });

  it.each([
    ["a list key inside an item", `${BASE}\nagents:\n  - id: a\n    ? [postgres://u:SECRETPW@h]\n    : 1\n`],
    ["a map key at the top level", `${BASE}\n? {password: SECRETPW}\n: x\n`],
  ])("M0-22 (review 2): %s is rejected by position, nothing printed, secret never echoed", (_label, yaml) => {
    const spy = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      const err = caught(() => parseConfig(yaml, ENV));
      expect(err.code).toBe("config_invalid");
      expect(err.message).toMatch(/key at line \d+, column \d+ is not a plain value/);
      expect(err.message).not.toContain("SECRETPW");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("M0-21 (review 2): a YAML alias bomb fails as config_invalid", () => {
    const lines = ['a: &a ["x","x","x","x","x","x","x","x","x","x"]'];
    const names = "abcdefghij";
    for (let i = 1; i < names.length; i++) {
      const prev = names[i - 1];
      lines.push(`${names[i]}: &${names[i]} [${Array(10).fill(`*${prev}`).join(",")}]`);
    }
    const err = caught(() => parseConfig(lines.join("\n"), ENV));
    expect(err.code).toBe("config_invalid");
    expect(err.cause).toBeUndefined();
  });

  it.each(["constructor", "__proto__", "toString", "hasOwnProperty"])(
    "M0-20 (review 2): ${%s} is a missing variable, not an Object.prototype member",
    (name) => {
      const yaml = `server:\n  public_url: https://gate.example.com\ndatabase_url: \${${name}}\n`;
      const err = caught(() => parseConfig(yaml, {}));
      expect(err.code).toBe("config_env_missing");
    },
  );

  it("M0-20 (review 2): a missing variable error names the config path that uses it", () => {
    const yaml = `${BASE}\nupstreams:\n  - id: gh\n    token: \${GH_TOKEN}\n`;
    const err = caught(() => parseConfig(yaml, ENV));
    expect(err.code).toBe("config_env_missing");
    expect(err.message).toContain("GH_TOKEN");
    expect(err.message).toContain("upstreams[0].token");
  });

  it("M0-21 (review 3): a self-referencing alias fails as config_invalid", () => {
    const yaml = `${BASE}\nagents: &a [ {id: a, s: *a} ]\n`;
    const err = caught(() => parseConfig(yaml, ENV));
    expect(err.code).toBe("config_invalid");
    expect(err.cause).toBeUndefined();
  });

  it("M0-22 (review 3): an alias key pointing at a scalar is rejected and its value never echoed", () => {
    const err = caught(() => parseConfig(`${BASE}\nx: &p SECRETPW\n*p : y\n`, ENV));
    expect(err.code).toBe("config_invalid");
    expect(err.message).toMatch(/key at line \d+, column \d+ is not a plain value/);
    expect(err.message).not.toContain("SECRETPW");
  });

  it("M0-22 (review 3): control characters in keys are escaped in error paths", () => {
    const esc = String.fromCharCode(27);
    const yaml = `${BASE}\nupstreams:\n  - id: u\n    "\\e[31m": \${NOPE}\n`;
    const err = caught(() => parseConfig(yaml, ENV));
    expect(err.code).toBe("config_env_missing");
    expect(err.message).not.toContain(esc);
    expect(err.message).toContain("upstreams[0].");
  });

  it.each([
    ["C1 CSI", 0x9b],
    ["line separator", 0x2028],
    ["right-to-left override", 0x202e],
    ["first strong isolate", 0x2068],
    ["Arabic letter mark", 0x061c],
    ["zero-width space", 0x200b],
    ["byte order mark", 0xfeff],
    ["soft hyphen", 0x00ad],
  ])("M0-22 (review 4): %s in a key is escaped in error paths", (_label, code) => {
    const ch = String.fromCharCode(code);
    const yaml = `${BASE}\nupstreams:\n  - id: u\n    "k${ch}k": \${NOPE}\n`;
    const err = caught(() => parseConfig(yaml, ENV));
    expect(err.code).toBe("config_env_missing");
    expect(err.message).not.toContain(ch);
    expect(err.message).toContain(`upstreams[0].k\\u{${code.toString(16)}}k`);
  });

  it("M0-21 (review 4): very deep nesting fails as config_invalid, not a stack overflow", () => {
    const depth = 50_000;
    const yaml = `${BASE}\nagents: ${"[".repeat(depth)}${"]".repeat(depth)}\n`;
    const err = caught(() => parseConfig(yaml, ENV));
    expect(err.code).toBe("config_invalid");
    expect(err.cause).toBeUndefined();
  });

  it("M0-22 (review 5): a literal backslash is escaped too, so escapes cannot be faked", () => {
    const bs = String.fromCharCode(92);
    // YAML single quotes keep the backslash literal: the key is k, backslash, u{202e}, k.
    const yaml = `${BASE}\nupstreams:\n  - id: u\n    'k${bs}u{202e}k': \${NOPE}\n`;
    const err = caught(() => parseConfig(yaml, ENV));
    expect(err.message).toContain(`upstreams[0].k${bs}u{5c}u{202e}k`);
  });

  it("M0-21 (review): array items show as agents[0].id in error paths", () => {
    const err = caught(() => parseConfig(`${BASE}\nagents:\n  - id: ""\n`, ENV));
    expect(err.message).toContain("agents[0].id");
    expect(err.message).not.toContain("agents.[0]");
  });
});

describe("M15 worker config", () => {
  it("M15-2b: the worker section is optional, with a 30 s sweep, and checks the executor id", () => {
    expect(parseConfig(BASE, ENV).worker).toEqual({ sweep_seconds: 30 });
    const c = parseConfig(
      `${BASE}worker: { executor_id: worker-1, system_database_url: "postgres://h/x_dbos", sweep_seconds: 5 }\n`,
      ENV,
    );
    expect(c.worker).toEqual({ executor_id: "worker-1", system_database_url: "postgres://h/x_dbos", sweep_seconds: 5 });
    expect(() => parseConfig(`${BASE}worker: { executor_id: "bad id!" }\n`, ENV)).toThrow(/worker/);
    expect(() => parseConfig(`${BASE}worker: { sweep_seconds: 0 }\n`, ENV)).toThrow(/worker/);
    expect(() => parseConfig(`${BASE}worker: { other: 1 }\n`, ENV)).toThrow(/worker/);
  });
});

describe("M14 observability config", () => {
  it("M14-3: capture is off by default; a tenant override and redact paths parse; a bad mode or path fails", () => {
    expect(parseConfig(BASE, ENV).observability).toEqual({ capture: "off", redact_paths: [], tenants: {} });
    const c = parseConfig(
      `${BASE}observability:\n  capture: redacted\n  redact_paths: ["$.card.number"]\n  tenants:\n    acme: { capture: full }\n`,
      ENV,
    );
    expect(c.observability).toEqual({
      capture: "redacted",
      redact_paths: ["$.card.number"],
      tenants: { acme: { capture: "full" } },
    });
    expect(() => parseConfig(`${BASE}observability: { capture: everything }\n`, ENV)).toThrow(/observability/);
    expect(() => parseConfig(`${BASE}observability: { redact_paths: ["not a path"] }\n`, ENV)).toThrow(/observability/);
    expect(() => parseConfig(`${BASE}observability: { tenants: { ACME: { capture: off } } }\n`, ENV)).toThrow(
      /observability/,
    );
  });
});
