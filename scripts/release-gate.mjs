// `pnpm release-gate` (M16 D1, D3): runs the unit and integration suites once, with no model API keys and with
// the coverage thresholds of `test:int:cov` (the ones that cover the executor and database code), and
// reports V1 to V17 from the plan's verification table. A V passes when at least one test whose full name
// carries its tag (for example "V12" or "V5 b") passed and none failed. V10 passes when the whole run passes
// with the keys unset. Exit 1 if any V fails.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const out = join(mkdtempSync(join(tmpdir(), "release-gate-")), "results.json");
const env = { ...process.env, ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "", CLAUDE_API_KEY: "" };
console.error("Running the unit and integration suites with no model API keys ...");
const run = spawnSync("pnpm", ["test:int:cov", "--reporter=json", `--outputFile=${out}`], {
  env,
  stdio: ["ignore", "ignore", "inherit"],
});

let results;
try {
  results = JSON.parse(readFileSync(out, "utf8"));
} catch {
  console.error("The test run produced no results.");
  process.exit(1);
}
const tests = results.testResults.flatMap((f) =>
  f.assertionResults.map((a) => ({ name: a.fullName ?? a.title, status: a.status })),
);
const total = { passed: 0, failed: 0 };
for (const t of tests)
  if (t.status === "passed") total.passed++;
  else if (t.status === "failed") total.failed++;

const SCENARIO = {
  1: "Read passes, audited, one CLIENT span",
  2: "Write becomes a draft, upstream untouched",
  3: "Approver edits 500 to 50, runs once",
  4: "Same decision three times, one execution",
  5: "Worker killed at each point, restarted",
  6: "Unknown with no probe goes to a person",
  7: "Tool changed after approval is blocked",
  8: "Undecided draft expires",
  9: "Client matrix gets the right tier",
  10: "Passes with no model API keys",
  11: "Secret scan and dependency audit",
  12: "Load and chaos: p95 and zero duplicates",
  13: "Change request, revision 2 runs",
  14: "Taint after an untrusted read",
  15: "Tenant isolation in the API and RLS",
  16: "Stuck executing draft is flagged",
  17: "Refused write is sent once; old approvals never run",
};

const rows = [];
let failed = false;
for (let v = 1; v <= 17; v++) {
  let passed;
  let fails;
  if (v === 10) {
    passed = run.status === 0 && total.failed === 0 && total.passed > 0 ? 1 : 0;
    fails = total.failed;
  } else {
    const re = new RegExp(`\\bV${v}\\b`);
    const mine = tests.filter((t) => re.test(t.name));
    passed = mine.filter((t) => t.status === "passed").length;
    fails = mine.filter((t) => t.status === "failed").length;
  }
  const ok = passed > 0 && fails === 0;
  if (!ok) failed = true;
  rows.push(
    `| V${String(v).padEnd(2)} | ${(ok ? "pass" : "FAIL").padEnd(4)} | ${String(passed).padStart(3)} | ${String(fails).padStart(3)} | ${SCENARIO[v]}`,
  );
}
console.log("\n| V   | gate | ok  | bad | scenario");
console.log("|-----|------|-----|-----|---------");
for (const r of rows) console.log(r);
for (const t of tests) if (t.status === "failed") console.log(`failed: ${t.name}`);
console.log(`\nAll tests: ${total.passed} passed, ${total.failed} failed. Release gate: ${failed ? "FAIL" : "pass"}.`);
process.exit(failed ? 1 : 0);
