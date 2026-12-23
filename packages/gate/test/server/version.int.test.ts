// M17-4: the gate tells MCP clients the version it was released as.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseConfig } from "@drafthold/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { TOKEN_BOT } from "../auth/helpers.ts";
import { seedBareTenant } from "../catalog/helpers.ts";
import { connectAgent } from "../fakes/agent.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";
import { startTestGate, type TestGate } from "./harness.ts";

let db: TestDb;
let gate: TestGate;

beforeAll(async () => {
  db = await createTestDb();
  await seedBareTenant(db.app, "acme");
  const hash = createHash("sha256").update(TOKEN_BOT, "utf8").digest("hex");
  gate = await startTestGate(
    db.app,
    parseConfig(
      `server: { public_url: "http://localhost:8080" }
database_url: postgres://h/db
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${hash}" } }
`,
      {},
    ),
  );
});
afterAll(async () => {
  await gate?.close();
  await db?.drop();
});

it("M17-4: a connected client is told the package's version", async () => {
  const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../package.json"), "utf8")) as {
    version: string;
  };
  const client = await connectAgent(new URL(gate.url).origin, TOKEN_BOT);
  expect(client.getServerVersion()).toMatchObject({ name: "agent-drafthold", version: pkg.version });
  await client.close();
});
