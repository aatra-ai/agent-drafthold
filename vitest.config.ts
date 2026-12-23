import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", include: ["packages/*/test/**/*.test.ts", "test/docs/**/*.test.ts"], exclude: ["**/*.int.test.ts"] } },
      {
        test: {
          name: "int",
          include: ["packages/*/test/**/*.int.test.ts", "test/**/*.int.test.ts"],
          testTimeout: 120_000,
          hookTimeout: 120_000,
          globalSetup: ["packages/gate/test/setup/global-pg.ts"],
        },
      },
      // Recorders that spend model tokens (M16 D4). Never part of `test`, `test:int` or the release gate:
      // run only on purpose with `pnpm record:v9`.
      {
        test: {
          name: "record",
          include: ["packages/gate/dev/**/*.record.ts"],
          testTimeout: 900_000,
          hookTimeout: 120_000,
          globalSetup: ["packages/gate/test/setup/global-pg.ts"],
        },
      },
    ],
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**/*.ts"],
      // Database- and network-backed code is measured by `pnpm test:int:cov` (it needs Postgres or an
      // upstream server), not by unit tests.
      exclude: [
        "packages/*/src/db/**",
        "packages/*/src/audit/**",
        "packages/gate/src/catalog/store.ts",
        "packages/gate/src/catalog/pool.ts",
        "packages/gate/src/catalog/service.ts",
        "packages/gate/src/connections/index.ts",
        "packages/gate/src/policy/store.ts",
        "packages/gate/src/server/call.ts",
        "packages/gate/src/server/index.ts",
        "packages/gate/src/server/meta.ts",
        "packages/gate/src/drafts/store.ts",
        "packages/gate/src/api/index.ts",
        "packages/gate/src/api/decide.ts",
        "packages/gate/src/api/views.ts",
        "packages/gate/src/ui/index.ts",
        "packages/ui/src/pages.ts",
        "packages/gate/src/executor/index.ts",
        "packages/gate/src/executor/steps.ts",
        "packages/gate/src/executor/fault.ts",
        "packages/gate/src/reconcile/steps.ts",
        "packages/gate/src/notify/outbox.ts",
        "packages/gate/src/cli/main.ts",
        "packages/gate/src/cli/bin.ts",
        "packages/gate/src/ops/migrate.ts",
        "packages/gate/src/ops/roles.ts",
        "packages/gate/src/ops/wake.ts",
        "packages/gate/src/ops/demo-upstream.ts",
        "packages/gate/src/telemetry/sdk.ts",
        "packages/gate/src/telemetry/spans.ts",
        "packages/gate/src/telemetry/queues.ts",
        "packages/gate/src/telemetry/metrics.ts",
      ],
      thresholds: {
        lines: 90,
        branches: 85,
        functions: 90,
        statements: 90,
        // The state machine and (later) the executor need every branch tested.
        "packages/*/src/state/**": { branches: 100 },
        "packages/*/src/executor/**": { branches: 100 },
      },
    },
  },
});
