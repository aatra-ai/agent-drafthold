// Per-test-file databases cloned from `gate_template`, with an owner pool and an app (gate_app) pool.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { inject } from "vitest";
import { urlFor } from "./global-pg.ts";

export interface TestDb {
  name: string;
  ownerUrl: string;
  appUrl: string;
  /** Owner (superuser in tests): migrations and setup only. */
  owner: pg.Pool;
  /** The runtime role `gate_app`: all behaviour assertions use this. */
  app: pg.Pool;
  drop(): Promise<void>;
}

async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const info = inject("pg");
  const c = new pg.Client({ connectionString: urlFor(info, info.user, info.password, "postgres") });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** A new database: a clone of the migrated template, or empty with `{ empty: true }`. */
export async function createTestDb(opts: { empty?: boolean } = {}): Promise<TestDb> {
  const info = inject("pg");
  const name = `t_${randomBytes(6).toString("hex")}`;
  await admin((c) => c.query(`CREATE DATABASE ${name}${opts.empty ? "" : " TEMPLATE gate_template"}`));
  const ownerUrl = urlFor(info, info.user, info.password, name);
  const appUrl = urlFor(info, info.appUser, info.appPassword, name);
  const owner = new pg.Pool({ connectionString: ownerUrl, max: 4 });
  const app = new pg.Pool({ connectionString: appUrl, max: 25 });
  // `DROP DATABASE ... WITH (FORCE)` can terminate a pooled connection that is still closing; the pool
  // then emits 57P01 (admin shutdown) with no listener, which would surface as an unhandled error in
  // whichever test file is running. Only that error, and only while dropping, is ignored.
  let dropping = false;
  const onPoolError = (e: Error & { code?: string }) => {
    if (dropping && e.code === "57P01") return;
    throw e;
  };
  owner.on("error", onPoolError);
  app.on("error", onPoolError);
  return {
    name,
    ownerUrl,
    appUrl,
    owner,
    app,
    async drop() {
      dropping = true;
      await app.end();
      await owner.end();
      await admin((c) => c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
    },
  };
}
