---
name: dbos-executor
description: How agent-drafthold uses DBOS (TypeScript SDK 5.6) for the executor, sweeps and reconciler, and how to write crash tests. Use when touching packages/gate/executor, reconcile, sweeps, or worker startup.
---

# DBOS executor

**Status: confirmed by spike S2 (`docs/spikes/S2.md`) on DBOS 5.4.0** (5.6.0 was inside the 14-day release-age window). For anything not listed, check `node_modules/@dbos-inc/dbos-sdk/dist/src/*.d.ts`. Patterns already used in Aatra code (aatra-sync-demo, DBOS 5.3): `DBOS.setConfig({ name, systemDatabaseUrl, applicationVersion })`, `await DBOS.launch()`, `DBOS.registerWorkflow(impl, { name })`, `DBOS.runStep(fn, { name, retriesAllowed })`, `DBOS.registerQueue(name, { workerConcurrency, partitionConcurrency })`, `DBOS.shutdown()`.

## Shape (fixed)
- Workflow id `exec:<draft_id>`; reconcile `reconcile:<draft_id>:<n>`. Enqueue with deduplication on `draft_id`.
- Steps in order: `reserve` (txn), `intent` (txn), `dispatch` (step, no retries), `record` (txn), `notify`. See gate-invariants 1 to 7.
- **DBOS re-runs a step that was in progress at a crash, even with `retriesAllowed: false`** (that flag only stops retries after errors). So `dispatch` first does a committed guard write: `update attempts set dispatch_started_at = now() where draft_id = $1 and n = $2 and dispatch_started_at is null returning 1`. Zero rows means a previous run started: return `unknown`, do not call.
- A crash after `dispatch` returned ends `succeeded` (its output was checkpointed). Only a crash between sending and the checkpoint ends `unknown`.
- On launch a worker recovers **every** pending workflow under its executor id. Use a stable executor id per worker, and a fresh database per test file.
- Pending drafts are rows. Never start a workflow before approval. Never use DBOS `suspend` or require Conductor.
- Sweeps (expiry, reminders, stuck) are scheduled workflows every minute doing guarded CAS updates.
- Only the `worker` role launches DBOS executors. `serve` only enqueues.
- Workflow code is deterministic: no `Date.now()`, random or I/O outside steps.

## Crash tests
- `test/crash/harness.ts` spawns `drafthold worker` as a child process with `GATE_FAULT=<point>` and `SIGKILL`s it when the point is reached (the fault hook writes a line to stdout and blocks).
- Points: `after_reserve`, `in_dispatch_after_send`, `after_dispatch_before_record`.
- After kill, restart the worker with the same executor id and assert: fake upstream call count, final draft status, attempt rows, audit events.
- Fault hooks live in `src/fault.ts` and are a no-op unless `NODE_ENV=test`.
- PR CI runs 10 iterations per point; nightly runs 100.

## Confirmed API (DBOS 5.4.0)
- `DBOS.setConfig({ name, systemDatabaseUrl, applicationVersion, executorID, logLevel, runAdminServer: false })`; `await DBOS.launch()`; `await DBOS.shutdown()`.
- `const wf = DBOS.registerWorkflow(impl, { name })` before launch.
- `await DBOS.runStep(fn, { name, retriesAllowed, maxAttempts, intervalSeconds, backoffRate, timeoutMS })`.
- `await DBOS.registerQueue(name, { workerConcurrency, partitionConcurrency, partitionRateLimit, rateLimit, minPollingIntervalMs })` after launch.
- `await DBOS.startWorkflow(wf, { workflowID, queueName, enqueueOptions: { deduplicationID, queuePartitionKey, priority, delaySeconds } })(...args)`; same `workflowID` again returns the existing handle; another id with the same `deduplicationID` throws `DBOSQueueDuplicatedError`.
- `DBOS.retrieveWorkflow(id).getResult()`, `DBOS.getWorkflowStatus(id)`, `DBOS.send/recv`, `DBOS.setEvent/getEvent`.
- System tables: `dbos.workflow_status` (status, recovery_attempts, executor_id, queue_name), `dbos.operation_outputs` (step checkpoints).
- Crash harness pattern proven in `spikes/s2-dbos/src/harness.ts`: spawn `node --import tsx` with `detached: true`, kill the process group with `process.kill(-pid, "SIGKILL")` on the `FAULT_REACHED <point>` line.
