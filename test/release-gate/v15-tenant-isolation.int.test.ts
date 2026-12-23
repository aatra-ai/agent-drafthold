// Release gate V15, SQL part (fed by M1): tenant A cannot read tenant B's draft as the app role, through
// the repositories (app filter) or with raw SQL (RLS). The API part arrives with M8.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDraft, withTenantTx } from "../../packages/gate/src/index.ts";
import { newPendingDraft, seedTenant } from "../../packages/gate/test/db/fixtures.ts";
import { createTestDb, type TestDb } from "../../packages/gate/test/setup/db.ts";

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
  await seedTenant(db.app, "tenant-a");
  await seedTenant(db.app, "tenant-b");
});
afterAll(async () => db.drop());

describe("V15 tenant isolation (SQL part)", () => {
  it("V15: tenant A sees none of tenant B's drafts, by repository or raw SQL, as gate_app and as the owner login", async () => {
    const b = await newPendingDraft(db.app, "tenant-b");
    for (const pool of [db.app, db.owner]) {
      expect(await withTenantTx(pool, "tenant-a", (c) => getDraft(c, "tenant-b", b.id))).toBeNull();
      const raw = await withTenantTx(pool, "tenant-a", (c) =>
        c.query(
          "select id from drafts where id = $1 union all select draft_id from draft_revisions where draft_id = $1",
          [b.id],
        ),
      );
      expect(raw.rowCount).toBe(0);
    }
  });

  it("V15: the app filter alone refuses another tenant's draft (RLS bypassed by a superuser connection)", async () => {
    const b = await newPendingDraft(db.app, "tenant-b");
    const c = await db.owner.connect();
    try {
      // No SET ROLE: the test owner is a superuser, so RLS does not apply and only the filter is left.
      expect(await getDraft(c, "tenant-a", b.id)).toBeNull();
      expect((await getDraft(c, "tenant-b", b.id))?.id).toBe(b.id);
    } finally {
      c.release();
    }
  });
});
