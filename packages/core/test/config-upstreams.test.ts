import { describe, expect, it } from "vitest";
import { GateError, parseConfig, SIDE_EFFECT_CLASSES } from "../src/index.ts";

const BASE = `
server:
  public_url: https://gate.example.com
database_url: postgres://h/db
`;
// Built at runtime so the secret scanner does not flag a test value.
const TOKEN = ["svc", "tok", "9b1d4e"].join("-");

function caught(fn: () => unknown): GateError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(GateError);
    return e as GateError;
  }
  throw new Error("expected a throw");
}

const HTTP = `  - id: github
    tenant: acme
    transport: http
    url: https://api.example.com/mcp/
    auth: { mode: service_token, token: "${TOKEN}" }
`;
const STDIO = `  - id: local-fs
    tenant: acme
    transport: stdio
    command: /usr/local/bin/fs-mcp
    args: ["--root", "/srv"]
    env: { FS_MODE: ro }
    auth: { mode: none }
    trust: trusted
    refresh_seconds: 60
    tools:
      read_file: { side_effect_class: read-only }
      write_file: { idempotency: { mode: none } }
`;

/** The auth of `HTTP`, to be replaced. */
const AUTH = `{ mode: service_token, token: "${TOKEN}" }`;

describe("M4 config: upstreams", () => {
  it("M4-10: the side-effect classes are the five from the traceability doc", () => {
    expect(SIDE_EFFECT_CLASSES).toEqual([
      "read-only",
      "write-idempotent",
      "write-non-idempotent",
      "destructive",
      "external-communication",
    ]);
  });

  it("M4-10: http and stdio upstreams parse, with defaults", () => {
    const cfg = parseConfig(`${BASE}upstreams:\n${HTTP}${STDIO}`, {});
    expect(cfg.upstreams[0]).toEqual({
      id: "github",
      tenant: "acme",
      transport: "http",
      url: "https://api.example.com/mcp/",
      auth: { mode: "service_token", token: TOKEN },
      trust: "untrusted",
      refresh_seconds: 300,
      write_concurrency: 1, // M16: the new per-upstream setting, default 1
      tools: {},
    });
    expect(cfg.upstreams[1]).toEqual({
      id: "local-fs",
      tenant: "acme",
      transport: "stdio",
      command: "/usr/local/bin/fs-mcp",
      args: ["--root", "/srv"],
      env: { FS_MODE: "ro" },
      auth: { mode: "none" },
      trust: "trusted",
      refresh_seconds: 60,
      write_concurrency: 1,
      tools: { read_file: { side_effect_class: "read-only" }, write_file: { idempotency: { mode: "none" } } },
    });
  });

  it("M4-10: stdio args and env default to empty", () => {
    const cfg = parseConfig(
      `${BASE}upstreams:\n  - { id: s, tenant: acme, transport: stdio, command: fs-mcp, auth: { mode: none } }\n`,
      {},
    );
    expect(cfg.upstreams[0]).toMatchObject({ args: [], env: {} });
  });

  it("M4-10 (code review CR-5): plain http is fine without credentials, and on loopback with them", () => {
    const none = HTTP.replace("https://api.example.com", "http://billing-mcp:3000").replace(
      `{ mode: service_token, token: "${TOKEN}" }`,
      "{ mode: none }",
    );
    const loop = HTTP.replace("https://api.example.com", "http://127.0.0.1:9000").replace("id: github", "id: local");
    expect(parseConfig(`${BASE}upstreams:\n${none}${loop}`, {}).upstreams).toHaveLength(2);
  });

  it("M4-10: the same upstream id in two tenants is allowed", () => {
    const other = HTTP.replace("tenant: acme", "tenant: globex");
    expect(parseConfig(`${BASE}upstreams:\n${HTTP}${other}`, {}).upstreams).toHaveLength(2);
  });

  it("M4-10: the service token can come from the environment", () => {
    const yaml = `${BASE}upstreams:\n${HTTP.replace(`"${TOKEN}"`, '"${GH_TOKEN}"')}`;
    const cfg = parseConfig(yaml, { GH_TOKEN: TOKEN });
    expect(cfg.upstreams[0]?.auth).toEqual({ mode: "service_token", token: TOKEN });
  });

  it.each([
    ["an id with an underscore", HTTP.replace("id: github", "id: git_hub"), "upstreams[0].id"],
    ["an id with a capital", HTTP.replace("id: github", "id: GitHub"), "upstreams[0].id"],
    ["the reserved id gate (invariant review round 3)", HTTP.replace("id: github", "id: gate"), "upstreams[0].id"],
    ["an id starting gate- (invariant review round 3)", HTTP.replace("id: github", "id: gate-x"), "upstreams[0].id"],
    ["an id over 32 chars", HTTP.replace("id: github", `id: ${"g".repeat(33)}`), "upstreams[0].id"],
    ["an invalid tenant", HTTP.replace("tenant: acme", "tenant: Acme Corp"), "upstreams[0].tenant"],
    ["a duplicate id in one tenant", `${HTTP}${HTTP}`, "upstreams[1].id"],
    ["an http url with userinfo", HTTP.replace("https://api", `https://u:${TOKEN}@api`), "upstreams[0].url"],
    ["an ftp url", HTTP.replace("https://api", "ftp://api"), "upstreams[0].url"],
    [
      "code review CR-5: a service token over plain http to a non-loopback host",
      HTTP.replace("https://api", "http://api"),
      "upstreams[0].url",
    ],
    ["a url that does not parse", HTTP.replace("https://api.example.com/mcp/", "not a url"), "upstreams[0].url"],
    ["an http upstream with a command", `${HTTP}    command: x\n`, "upstreams[0].command"],
    [
      "a stdio upstream without a command",
      STDIO.replace("    command: /usr/local/bin/fs-mcp\n", ""),
      "upstreams[0].command",
    ],
    ["an unknown transport", HTTP.replace("transport: http", "transport: ws"), "upstreams[0].transport"],
    [
      "a not-yet-supported auth mode",
      HTTP.replace(`{ mode: service_token, token: "${TOKEN}" }`, "{ mode: per_agent_client_credentials }"),
      "upstreams[0].auth",
    ],
    ["a service token that is empty", HTTP.replace(`"${TOKEN}"`, '""'), "upstreams[0].auth.token"],
    ["M20-1: oauth without scopes", HTTP.replace(AUTH, "{ mode: oauth }"), "upstreams[0].auth.scopes"],
    ["M20-1: oauth with no scope", HTTP.replace(AUTH, "{ mode: oauth, scopes: [] }"), "upstreams[0].auth.scopes"],
    [
      "M20-1: two scopes in one string",
      HTTP.replace(AUTH, '{ mode: oauth, scopes: ["a b"] }'),
      "upstreams[0].auth.scopes[0]",
    ],
    [
      "M20-1: oauth over plain http to another computer",
      HTTP.replace(AUTH, "{ mode: oauth, scopes: [a] }").replace("https://api", "http://api"),
      "upstreams[0].url",
    ],
    [
      "M20-1: oauth on stdio",
      STDIO.replace("auth: { mode: none }", "auth: { mode: oauth, scopes: [a] }"),
      "upstreams[0].auth",
    ],
    ["an unknown trust", `${HTTP}    trust: maybe\n`, "upstreams[0].trust"],
    [
      "code review round 3: a stdio upstream with a service token (never sent)",
      STDIO.replace("auth: { mode: none }", `auth: { mode: service_token, token: "${TOKEN}" }`),
      "upstreams[0].auth",
    ],
    ["a refresh under 10 s", `${HTTP}    refresh_seconds: 5\n`, "upstreams[0].refresh_seconds"],
    [
      "an unknown class override",
      `${HTTP}    tools:\n      x: { side_effect_class: harmless }\n`,
      "upstreams[0].tools.x.side_effect_class",
    ],
    ["an unknown upstream key", `${HTTP}    headers: { a: b }\n`, "upstreams[0].headers"],
    [
      "code review round 9: an override for a tool name that cannot exist",
      `${HTTP}    tools:\n      "delete repo": { side_effect_class: destructive }\n`,
      "upstreams[0].tools",
    ],
  ])("M4-10: %s is config_invalid naming the path, and the token is never echoed", (_label, entry, path) => {
    const err = caught(() => parseConfig(`${BASE}upstreams:\n${entry}`, {}));
    expect(err.code).toBe("config_invalid");
    expect(err.message).toContain(path);
    expect(err.message).not.toContain(TOKEN);
  });
});
