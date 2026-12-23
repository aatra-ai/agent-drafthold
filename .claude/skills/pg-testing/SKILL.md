---
name: pg-testing
description: How agent-drafthold tests against real Postgres - testcontainers, dbmate migrations, per-file databases, RLS and role tests, concurrency tests. Use when writing integration tests or migrations.
---

# Postgres testing

- **One container per test run.** `test/setup/global-pg.ts` (Vitest `globalSetup`) starts Postgres 17 with testcontainers, runs `dbmate up` into a database `gate_template`, and exports the URL.
- **One database per test file.** `createTestDb()` runs `CREATE DATABASE t_<random> TEMPLATE gate_template` and drops it in `afterAll`. Never share mutable rows between files.
- **Two connections in every DB test:** `owner` (migrations, setup) and `app` (the runtime role). Assertions about behaviour always use `app`.
- **RLS tests:** set `SET gate.tenant_id = '<A>'` on the app connection, insert as A, then switch to B and assert zero rows. Also assert that a query with the setting unset returns zero rows, not an error that leaks.
- **Grant tests:** as `app`, `UPDATE audit_events` and `DELETE FROM audit_events` must fail with `42501`.
- **Concurrency tests (CAS):** run N concurrent transitions with `Promise.all` on N separate connections; assert exactly one success and N-1 "lost race" results. Use N = 20.
- **Migrations:** every migration has a down step; CI runs up, down, up.
- **Never** connect to a real or shared database from tests. Docker missing means integration tests fail loudly, they do not skip.
