// `drafthold migrate` (M15 D4): applies db/migrations without the dbmate binary, in dbmate's file format and
// its `schema_migrations` table, so either tool can be used on the same database.
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { GateError } from "@drafthold/core";
import pg from "pg";

/** The migrations shipped with the gate. */
export const MIGRATIONS_DIR = resolve(import.meta.dirname, "../../db/migrations");

/** One migration file. */
export interface Migration {
  /** The leading digits of the file name, as dbmate records it. */
  readonly version: string;
  readonly file: string;
  /** The SQL between `-- migrate:up` and `-- migrate:down` (or the end). */
  readonly up: string;
}

/** The up section of a dbmate migration; a file without `-- migrate:up` is an error. */
export function upSection(sql: string, file: string): string {
  const lines = sql.split("\n");
  const start = lines.findIndex((l) => l.trim().startsWith("-- migrate:up"));
  if (start === -1) throw new GateError("config_invalid", `Migration ${file} has no "-- migrate:up" section`);
  const head = lines[start] ?? "";
  if (/transaction:false/.test(head)) {
    throw new GateError(
      "config_invalid",
      `Migration ${file} asks for no transaction, which this runner does not support`,
    );
  }
  const end = lines.findIndex((l, i) => i > start && l.trim().startsWith("-- migrate:down"));
  return lines.slice(start + 1, end === -1 ? undefined : end).join("\n");
}

/** The migrations in a directory, in version order. */
export function readMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .map((file) => {
      const m = /^(\d+)_/.exec(file);
      if (!m) throw new GateError("config_invalid", `Migration ${file} does not start with a version number`);
      return { version: m[1] as string, file, up: upSection(readFileSync(resolve(dir, file), "utf8"), file) };
    })
    .sort((a, b) => (a.version < b.version ? -1 : a.version > b.version ? 1 : 0));
}

const LOCK = 7_331_001; // an advisory lock key for "drafthold migrate"

async function applied(c: pg.ClientBase): Promise<Set<string>> {
  const t = await c.query<{ ok: boolean }>("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS ok");
  if (!t.rows[0]?.ok) return new Set();
  const r = await c.query<{ version: string }>("SELECT version FROM schema_migrations");
  return new Set(r.rows.map((x) => x.version));
}

/** Which migrations the database has, and which are pending. */
export async function migrationStatus(
  url: string,
  dir: string = MIGRATIONS_DIR,
): Promise<{ applied: string[]; pending: string[] }> {
  const all = readMigrations(dir);
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    const have = await applied(c);
    return {
      applied: all.filter((m) => have.has(m.version)).map((m) => m.file),
      pending: all.filter((m) => !have.has(m.version)).map((m) => m.file),
    };
  } finally {
    await c.end();
  }
}

/**
 * Applies pending migrations as the database owner: each file in its own transaction, recorded in
 * `schema_migrations`, under an advisory lock so two processes never migrate at once (M15 invariant 4).
 */
export async function migrate(ownerUrl: string, dir: string = MIGRATIONS_DIR): Promise<{ applied: string[] }> {
  const all = readMigrations(dir);
  const c = new pg.Client({ connectionString: ownerUrl });
  await c.connect();
  const done: string[] = [];
  try {
    await c.query("SELECT pg_advisory_lock($1)", [LOCK]);
    try {
      await c.query("CREATE TABLE IF NOT EXISTS schema_migrations (version varchar(128) PRIMARY KEY)");
      const have = await applied(c);
      for (const m of all) {
        if (have.has(m.version)) continue;
        await c.query("BEGIN");
        try {
          await c.query(m.up);
          await c.query("INSERT INTO schema_migrations (version) VALUES ($1)", [m.version]);
          await c.query("COMMIT");
        } catch (e) {
          await c.query("ROLLBACK").catch(() => {});
          throw new Error(`Migration ${m.file} failed: ${(e as Error).message}`, { cause: e });
        }
        done.push(m.file);
      }
    } finally {
      await c.query("SELECT pg_advisory_unlock($1)", [LOCK]).catch(() => {});
    }
  } finally {
    await c.end();
  }
  return { applied: done };
}
