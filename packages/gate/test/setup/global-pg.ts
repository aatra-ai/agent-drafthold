// Vitest globalSetup for integration tests: one Postgres 17 container per run, migrated into a
// `gate_template` database with dbmate. Each test file clones it (see db.ts).
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import type { TestProject } from "vitest/node";

export interface PgInfo {
  host: string;
  port: number;
  user: string;
  password: string;
  /** Login role that is a member of `gate_app` (the runtime role). */
  appUser: string;
  appPassword: string;
}

declare module "vitest" {
  export interface ProvidedContext {
    pg: PgInfo;
  }
}

export const MIGRATIONS_DIR = resolve(import.meta.dirname, "../../db/migrations");
const DBMATE = resolve(import.meta.dirname, "../../node_modules/.bin/dbmate");

/** Runs dbmate against `url` (`up`, `down`, `status`, ...). */
export function dbmate(url: string, ...args: string[]): string {
  return execFileSync(DBMATE, ["--url", url, "--migrations-dir", MIGRATIONS_DIR, "--no-dump-schema", ...args], {
    encoding: "utf8",
  });
}

export function urlFor(info: Pick<PgInfo, "host" | "port">, user: string, password: string, db: string): string {
  return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${info.host}:${info.port}/${db}?sslmode=disable`;
}

let container: StartedPostgreSqlContainer | undefined;

export default async function setup(project: TestProject) {
  // Every test file shares this server, each with pools of its own: the default 100 connections can run out.
  container = await new PostgreSqlContainer("postgres:17-alpine")
    .withCommand(["postgres", "-c", "fsync=off", "-c", "max_connections=400"])
    .start();
  const info: PgInfo = {
    host: container.getHost(),
    port: container.getPort(),
    user: container.getUsername(),
    password: container.getPassword(),
    appUser: "gate_app_login",
    appPassword: "app-test-only",
  };
  try {
    const admin = new pg.Client({ connectionString: urlFor(info, info.user, info.password, container.getDatabase()) });
    await admin.connect();
    try {
      await admin.query("CREATE DATABASE gate_template");
      dbmate(urlFor(info, info.user, info.password, "gate_template"), "up");
      await admin.query(`CREATE ROLE ${info.appUser} LOGIN PASSWORD '${info.appPassword}' IN ROLE gate_app`);
      // The owner login is a member of gate_app too, as a single-DATABASE_URL deployment would be.
      await admin.query(`GRANT gate_app TO ${info.user}`);
    } finally {
      await admin.end();
    }
  } catch (e) {
    // Setup failed after the container started: stop it rather than leave it running.
    await container.stop();
    throw e;
  }
  project.provide("pg", info);
  return async () => {
    await container?.stop();
  };
}
