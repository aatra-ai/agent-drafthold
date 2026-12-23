// A tool its server changed waits on the Changed tools page until an approver accepts that version.
import { createHash } from "node:crypto";
import { parseConfig } from "@drafthold/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { TOKEN_BOT } from "../auth/helpers.ts";
import { events, seedBareTenant } from "../catalog/helpers.ts";
import { type FakeUpstream, fakeTool, startFakeUpstream } from "../fakes/upstream.ts";
import { startTestGate, type TestGate } from "../server/harness.ts";
import { createTestDb, type TestDb } from "../setup/db.ts";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const CAROL = ["dha", "carolToolsApproverToken0123456789abcdefgh"].join("_");
let db: TestDb;
let up: FakeUpstream;
let gate: TestGate;
let cookie = "";

const req = async (method: string, path: string, form?: Record<string, string>) => {
  const res = await fetch(gate.url.replace(/\/mcp$/, path), {
    method,
    redirect: "manual",
    headers: cookie ? { cookie } : {},
    ...(form ? { body: new URLSearchParams(form) } : {}),
  });
  cookie = res.headers.get("set-cookie")?.split(";")[0] ?? cookie;
  return { status: res.status, location: res.headers.get("location"), text: await res.text() };
};
const fields = (page: string) =>
  Object.fromEntries(
    [
      ...(page.split('action="/ui/tools/accept"')[1] ?? "")
        .replace(/<\/form>[\s\S]*/, "")
        .matchAll(/name="(\w+)" value="([^"]*)"/g),
    ].map((m) => [m[1] as string, m[2] as string]),
  );
const relist = async (description: string) => {
  up.setTools([fakeTool("list_notes", { description, annotations: { readOnlyHint: true } })]);
  await gate.catalog.refresh("acme", "notes");
};

beforeAll(async () => {
  db = await createTestDb();
  up = await startFakeUpstream([
    fakeTool("list_notes", { description: "First.", annotations: { readOnlyHint: true } }),
  ]);
  await seedBareTenant(db.app, "acme");
  gate = await startTestGate(
    db.app,
    parseConfig(
      `server:
  public_url: https://gate.example.com
database_url: postgres://h/db
agents:
  - { id: bot, tenant: acme, auth: { kind: bearer, token_hash: "${sha(TOKEN_BOT)}" } }
approvers:
  - { id: carol, tenant: acme, user_id: carol, auth: { kind: bearer, token_hash: "${sha(CAROL)}" } }
policies:
  - { id: reads, match: { annotations: { readOnlyHint: true } }, action: auto }
upstreams:
  - { id: notes, tenant: acme, transport: http, url: "${up.url}", auth: { mode: none }, trust: trusted }
`,
      {},
    ),
  );
});
afterAll(async () => {
  await gate?.close();
  await up?.close();
  await db?.drop();
});

it("the page shows the change since the accepted version; accepting it lets agents call the tool again", async () => {
  const bot = await gate.connect({ authorization: `Bearer ${TOKEN_BOT}` });
  const call = () => bot.callTool({ name: "notes__list_notes", arguments: {} });
  expect((await call()).isError).toBeFalsy();
  expect((await req("GET", "/ui/tools")).location).toMatch(/^\/ui\/login/);
  await req("POST", "/ui/login", { token: CAROL });
  expect((await req("GET", "/ui")).text).not.toContain('href="/ui/tools"');

  await relist("Second.");
  const old = await req("GET", "/ui/tools");
  await relist("Third.");
  expect((await call()).isError).toBe(true);
  expect((await req("GET", "/ui")).text).toContain('href="/ui/tools"');
  const page = await req("GET", "/ui/tools");
  // Against the accepted version, not the one in between.
  expect(page.text).toContain("First.");
  expect(page.text).toContain("Third.");
  expect(page.text).not.toContain("Second.");

  // A page from before the last change accepts nothing, and neither does a form without its CSRF value.
  expect((await req("POST", "/ui/tools/accept", fields(old.text))).status).toBe(409);
  expect((await req("POST", "/ui/tools/accept", { ...fields(page.text), csrf: "x" })).status).toBe(403);
  expect((await call()).isError).toBe(true);

  expect((await req("POST", "/ui/tools/accept", fields(page.text))).location).toBe("/ui/tools?m=accepted");
  expect((await call()).isError).toBeFalsy();
  expect(await events(db.app, "acme", "tool.confirmed")).toHaveLength(1);
  expect((await req("GET", "/ui/tools?m=accepted")).text).toContain("Nothing to review");

  // After that, the accepted version is the one compared with.
  await relist("Fourth.");
  const next = (await req("GET", "/ui/tools")).text;
  expect(next).toContain("Third.");
  expect(next).not.toContain("First.");
});
