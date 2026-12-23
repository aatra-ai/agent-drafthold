// S2 worker: the executor workflow (reserve, intent, dispatch, record) with a fault hook.
import { DBOS } from "@dbos-inc/dbos-sdk";
import pg from "pg";

const APP_DB = "postgres://postgres:spike@127.0.0.1:5546/postgres";
const SYS_DB = "postgres://postgres:spike@127.0.0.1:5546/drafthold_sys";
const UPSTREAM = "http://127.0.0.1:4201";
const FAULT = process.env.FAULT ?? "";
const app = new pg.Pool({ connectionString: APP_DB, max: 4 });
const out = (m: string) => process.stdout.write(m + "\n");

async function fault(point: string) {
  if (FAULT !== point) return;
  out(`FAULT_REACHED ${point}`);
  await new Promise(() => {}); // block until the parent SIGKILLs us
}

async function execImpl(draftId: string): Promise<string> {
  const reserved = await DBOS.runStep(async () => {
    const r = await app.query(`update drafts set status='executing' where id=$1 and status='approved'`, [draftId]);
    return r.rowCount === 1;
  }, { name: "reserve" });
  out(`step reserve -> ${reserved}`);
  if (!reserved) return "not_reserved";
  await fault("after_reserve");

  await DBOS.runStep(async () => {
    await app.query(`insert into attempts(draft_id, n, status) values ($1, 1, 'in_flight') on conflict do nothing`, [draftId]);
  }, { name: "intent" });

  const outcome = await DBOS.runStep(async () => {
    // Guard: if a previous run of this step already started dispatching, never call again.
    const prev = await app.query(`update attempts set dispatch_started_at = now()
       where draft_id=$1 and n=1 and dispatch_started_at is null returning 1`, [draftId]);
    if (prev.rowCount === 0) { out("dispatch: already started before (crash detected) -> unknown"); return "unknown"; }
    const res = await fetch(`${UPSTREAM}/effect/${draftId}`, { method: "POST" });
    await fault("in_dispatch_after_send");
    return res.ok ? "succeeded" : "failed";
  }, { name: "dispatch", retriesAllowed: false });
  out(`step dispatch -> ${outcome}`);
  await fault("after_dispatch_before_record");

  await DBOS.runStep(async () => {
    await app.query(`update attempts set status=$2 where draft_id=$1 and n=1`, [draftId, outcome]);
    await app.query(`update drafts set status=$2 where id=$1 and status='executing'`, [draftId, outcome]);
  }, { name: "record" });
  out(`step record -> ${outcome}`);
  return outcome;
}
export const execWf = DBOS.registerWorkflow(execImpl, { name: "exec" });

DBOS.setConfig({ name: "drafthold-s2", systemDatabaseUrl: SYS_DB, applicationVersion: "s2", executorID: "worker-1", logLevel: "error", runAdminServer: false } as any);
await DBOS.launch();
await DBOS.registerQueue("exec_upstream_fake", { partitionConcurrency: 1, workerConcurrency: 4, minPollingIntervalMs: 100 });
out("LAUNCHED");

const start = process.env.START;
if (start) {
  const h = await DBOS.startWorkflow(execWf, {
    workflowID: `exec:${start}`, queueName: "exec_upstream_fake",
    enqueueOptions: { deduplicationID: start, queuePartitionKey: "repo:a/b" },
  })(start);
  out(`ENQUEUED ${h.workflowID}`);
  if (process.env.DOUBLE) {
    try {
      const h2 = await DBOS.startWorkflow(execWf, { workflowID: `exec:${start}`, queueName: "exec_upstream_fake", enqueueOptions: { deduplicationID: start, queuePartitionKey: "repo:a/b" } })(start);
      out(`DOUBLE_SAME_ID ok ${h2.workflowID}`);
    } catch (e: any) { out(`DOUBLE_SAME_ID threw ${e.constructor.name}: ${e.message.slice(0, 120)}`); }
    try {
      await DBOS.startWorkflow(execWf, { workflowID: `exec:${start}:other`, queueName: "exec_upstream_fake", enqueueOptions: { deduplicationID: start, queuePartitionKey: "repo:a/b" } })(start);
      out("DOUBLE_OTHER_ID enqueued");
    } catch (e: any) { out(`DOUBLE_OTHER_ID threw ${e.constructor.name}: ${e.message.slice(0, 120)}`); }
  }
}
const id = process.env.WAIT ?? start;
if (id) {
  const r = await DBOS.retrieveWorkflow(`exec:${id}`).getResult();
  out(`RESULT ${r}`);
  await DBOS.shutdown();
  process.exit(0);
}
