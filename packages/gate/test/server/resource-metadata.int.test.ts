// M16-8: the gate as an OAuth protected resource (MCP 2026-07-28 authorization, RFC 9728).
import { createHash } from "node:crypto";
import { parseConfig } from "@drafthold/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TOKEN_BOT } from "../auth/helpers.ts";
import { seedBareTenant } from "../catalog/helpers.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";
import { startTestGate, type TestGate } from "./harness.ts";

const HASH = createHash("sha256").update(TOKEN_BOT, "utf8").digest("hex");
const WELL_KNOWN = "/.well-known/oauth-protected-resource";
const JWT = `auth:
  jwt: { issuer: "https://idp.example.com/", jwks_uri: "https://idp.example.com/jwks" }
`;

let db: TestDb;
const gates: TestGate[] = [];

async function start(publicUrl: string, auth: string): Promise<string> {
  const g = await startTestGate(
    db.app,
    parseConfig(
      `server:
  public_url: ${publicUrl}
database_url: postgres://h/db
${auth}agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${HASH}" } }
`,
      {},
    ),
  );
  gates.push(g);
  return new URL(g.url).origin;
}

const post = (origin: string) =>
  fetch(`${origin}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });

beforeAll(async () => {
  db = await createTestDb();
  await seedBareTenant(db.app, "acme");
});
afterAll(async () => {
  for (const g of gates) await g.close();
  await db?.drop();
});

describe("M16-8 protected resource metadata", () => {
  it("M16-8: with JWT auth, the metadata names the MCP endpoint and its issuer, and the 401 points to it", async () => {
    const origin = await start("https://gate.example.com", JWT);
    for (const path of [WELL_KNOWN, `${WELL_KNOWN}/mcp`]) {
      const r = await fetch(origin + path);
      expect(r.status, path).toBe(200);
      expect(await r.json()).toEqual({
        resource: "https://gate.example.com/mcp",
        authorization_servers: ["https://idp.example.com/"],
        bearer_methods_supported: ["header"],
      });
    }
    const refused = await post(origin);
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toBe(
      `Bearer realm="agent-drafthold", resource_metadata="https://gate.example.com${WELL_KNOWN}/mcp"`,
    );
  });

  it("M16-8: a public_url with a path keeps it, in the resource and in the well-known address", async () => {
    const origin = await start("https://example.com/gate/", JWT);
    const r = await fetch(`${origin}${WELL_KNOWN}/gate/mcp`);
    expect(await r.json()).toMatchObject({ resource: "https://example.com/gate/mcp" });
    expect((await post(origin)).headers.get("www-authenticate")).toContain(
      `resource_metadata="https://example.com${WELL_KNOWN}/gate/mcp"`,
    );
  });

  it("M16-8 (review): a public_url path with an escaped character is served at the address the 401 names", async () => {
    const origin = await start("https://example.com/entw%C3%BCrfe", JWT);
    expect((await fetch(`${origin}${WELL_KNOWN}/entw%C3%BCrfe/mcp`)).status).toBe(200);
  });

  it("M16-8 (review): a custom audience advertises nothing, since a token for the resource would be refused", async () => {
    const custom = JWT.replace(" }", ', audience: "urn:drafthold" }');
    const origin = await start("https://gate.example.com", custom);
    expect((await fetch(`${origin}${WELL_KNOWN}/mcp`)).status).toBe(404);
    expect((await post(origin)).headers.get("www-authenticate")).toBe('Bearer realm="agent-drafthold"');
  });

  it("M16-8: with static tokens only there is no authorization server, so none is advertised", async () => {
    const origin = await start("https://gate.example.com", "");
    expect((await fetch(`${origin}${WELL_KNOWN}/mcp`)).status).toBe(404);
    expect((await post(origin)).headers.get("www-authenticate")).toBe('Bearer realm="agent-drafthold"');
  });
});
