import { describe, expect, it } from "vitest";
import { GateError, isTenantId, parseConfig } from "../src/index.ts";

const BASE = `
server:
  public_url: https://gate.example.com
database_url: postgres://h/db
`;
const H1 = "a".repeat(64);
const H2 = "b".repeat(64);
const JWT = `
auth:
  jwt:
    issuer: https://idp.example.com/
    jwks_uri: https://idp.example.com/.well-known/jwks.json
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

function bearer(id: string, tenant: string, hash: string): string {
  return `  - id: ${id}\n    tenant: ${tenant}\n    auth: { kind: bearer, token_hash: "${hash}" }\n`;
}
function jwtAgent(id: string, tenant: string, client: string): string {
  return `  - id: ${id}\n    tenant: ${tenant}\n    auth: { kind: jwt, client_id: ${client} }\n`;
}

describe("M3 config: agents and auth", () => {
  it("M3-15: a valid config with bearer and jwt agents parses, with defaults", () => {
    const cfg = parseConfig(
      `${BASE}${JWT}agents:\n${bearer("bot", "acme", H1)}${jwtAgent("ci", "acme", "ci-client")}`,
      {},
    );
    expect(cfg.agents).toEqual([
      { id: "bot", tenant: "acme", auth: { kind: "bearer", token_hash: H1 } },
      { id: "ci", tenant: "acme", auth: { kind: "jwt", client_id: "ci-client" } },
    ]);
    expect(cfg.auth.jwt).toMatchObject({ issuer: "https://idp.example.com/", clock_tolerance_seconds: 30 });
    expect(parseConfig(BASE, {}).auth).toEqual({});
  });

  it.each([
    [
      "a token_hash that is not 64 lower-case hex",
      `agents:\n${bearer("bot", "acme", "ABC")}`,
      "agents[0].auth.token_hash",
    ],
    [
      "an agent without a tenant",
      `agents:\n  - id: bot\n    auth: { kind: bearer, token_hash: "${H1}" }\n`,
      "agents[0].tenant",
    ],
    ["an invalid tenant id", `agents:\n${bearer("bot", "Acme Corp", H1)}`, "agents[0].tenant"],
    ["an unknown auth kind", `agents:\n  - id: bot\n    tenant: acme\n    auth: { kind: basic }\n`, "agents[0].auth"],
    [
      "an unknown agent key",
      `agents:\n  - id: bot\n    tenant: acme\n    role: admin\n    auth: { kind: bearer, token_hash: "${H1}" }\n`,
      "agents[0].role",
    ],
    [
      "a duplicate agent in one tenant",
      `agents:\n${bearer("bot", "acme", H1)}${bearer("bot", "acme", H2)}`,
      "agents[1].id",
    ],
    [
      "a duplicate token hash",
      `agents:\n${bearer("a", "acme", H1)}${bearer("b", "other", H1)}`,
      "agents[1].auth.token_hash",
    ],
    ["a jwt agent without auth.jwt", `agents:\n${jwtAgent("ci", "acme", "c")}`, "agents[0].auth"],
    [
      "one client_id in two tenants without tenant_claim",
      `${JWT}agents:\n${jwtAgent("a", "t1", "c")}${jwtAgent("b", "t2", "c")}`,
      "agents[1].auth.client_id",
    ],
    [
      "one client_id twice in a tenant with tenant_claim",
      `${JWT}    tenant_claim: org\nagents:\n${jwtAgent("a", "t1", "c")}${jwtAgent("b", "t1", "c")}`,
      "agents[1].auth.client_id",
    ],
    ["HS256 in algorithms", `${JWT}    algorithms: [HS256]\n`, "auth.jwt.algorithms[0]"],
    ["none in algorithms", `${JWT}    algorithms: [none]\n`, "auth.jwt.algorithms[0]"],
    ["an empty algorithms list", `${JWT}    algorithms: []\n`, "auth.jwt.algorithms"],
    [
      "an http jwks_uri on a public host",
      `auth:\n  jwt:\n    issuer: x\n    jwks_uri: http://idp.example.com/jwks\n`,
      "auth.jwt.jwks_uri",
    ],
    ["a clock tolerance over 300", `${JWT}    clock_tolerance_seconds: 301\n`, "auth.jwt.clock_tolerance_seconds"],
    ["an unknown auth.jwt key", `${JWT}    skip_audience: true\n`, "auth.jwt.skip_audience"],
  ])("M3-15: %s is config_invalid naming the path", (_label, extra, path) => {
    const err = caught(() => parseConfig(`${BASE}${extra}`, {}));
    expect(err.code).toBe("config_invalid");
    expect(err.message).toContain(path);
  });

  it.each([["not a url"], ["http://[bad"], ["https://u:pw-7f3a@idp.example.com/jwks"], ["ftp://idp.example.com/jwks"]])(
    "M3-15 (review 1): jwks_uri %j is config_invalid, never a raw error, and the value is not echoed",
    (uri) => {
      const err = caught(() => parseConfig(`${BASE}auth:\n  jwt:\n    issuer: x\n    jwks_uri: "${uri}"\n`, {}));
      expect(err.code).toBe("config_invalid");
      expect(err.message).toContain("auth.jwt.jwks_uri");
      expect(err.message).not.toContain("pw-7f3a");
      expect(err.message.match(/auth\.jwt\.jwks_uri/g)).toHaveLength(1);
    },
  );

  it("M3-15: errors about a duplicate token hash never print the hash", () => {
    const err = caught(() => parseConfig(`${BASE}agents:\n${bearer("a", "acme", H1)}${bearer("b", "acme", H1)}`, {}));
    expect(err.message).not.toContain(H1);
  });

  it.each(["http://localhost:9000/jwks", "http://127.0.0.1:9000/jwks", "http://[::1]:9000/jwks"])(
    "M3-15: an http jwks_uri on a loopback host (%s) is allowed",
    (uri) => {
      const cfg = parseConfig(`${BASE}auth:\n  jwt:\n    issuer: x\n    jwks_uri: "${uri}"\n`, {});
      expect(cfg.auth.jwt?.jwks_uri).toBe(uri);
    },
  );

  it("M3-15 (code review 4): Ed25519 (RFC 9864) can be configured", () => {
    const cfg = parseConfig(`${BASE}${JWT}    algorithms: [Ed25519, EdDSA]\n`, {});
    expect(cfg.auth.jwt?.algorithms).toEqual(["Ed25519", "EdDSA"]);
  });

  it("M3-15: the same client_id in two tenants is allowed with tenant_claim", () => {
    const cfg = parseConfig(
      `${BASE}${JWT}    tenant_claim: org\nagents:\n${jwtAgent("a", "t1", "c")}${jwtAgent("b", "t2", "c")}`,
      {},
    );
    expect(cfg.agents).toHaveLength(2);
  });

  it("M3 D11: isTenantId is exported from core with the database rule", () => {
    expect(isTenantId("acme-eu_2")).toBe(true);
    expect(isTenantId("Acme")).toBe(false);
    expect(isTenantId("a".repeat(64))).toBe(false);
  });
});
