// A worker process for the crash harness (M10 D11): the executor alone, with a stable executor id, so a
// restart recovers the previous process's workflows. Config and databases come from the environment.
import { keyringFromEnv, parseConfig } from "@drafthold/core";
import pg from "pg";
import { createCatalog, createExecutor } from "../../src/index.ts";

const env = process.env;
const config = parseConfig(env.CRASH_CONFIG as string, {});
const db = new pg.Pool({ connectionString: env.CRASH_APP_URL, max: 5 });
const keyring = keyringFromEnv({ GATE_ENCRYPTION_KEY: env.CRASH_KEY as string });
const catalog = createCatalog({ db, keyring, config });
for (const u of config.upstreams) await catalog.refresh(u.tenant, u.id);
await createExecutor({
  db,
  config,
  keyring,
  catalog,
  systemDatabaseUrl: env.CRASH_SYS_URL as string,
  executorId: "crash-worker",
  sweepEveryMs: 200,
});
process.stdout.write("WORKER_READY\n");
await new Promise<never>(() => {});
