#!/usr/bin/env node
// The local release gates and their stamp. Hosted CI minutes are limited while the repo is private, so a merge
// to main or a tag rests on this instead.
//   pnpm gates                  on a clean worktree, runs every step; if all pass and nothing changed meanwhile,
//                               writes a stamp
//   pnpm gates check [commit]   exit 0 when that commit's tree (default HEAD) has a stamp, else 1
// The stamp is keyed by the git tree, not the commit: a clean merge that ends at the tested tree is tested too.
// Stamps live in ${GATES_STATE_DIR:-~/.local/state/agent-drafthold/gates}/<tree>. Exit 2: could not be run.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "..");
const dir = process.env.GATES_STATE_DIR ?? join(homedir(), ".local/state/agent-drafthold/gates");
// `release-gate` runs the whole unit and integration suites with their coverage thresholds; `test:cov` is quicker
// and holds the unit suite to its own.
const STEPS = [
  ["typecheck"],
  ["lint"],
  ["test:cov"],
  ["secrets:scan"],
  ["audit", "--audit-level=high"],
  ["release-gate"],
  ["image:scan"],
];

function git(...args) {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  if (r.error || r.status !== 0) stop(2, `git ${args.join(" ")} failed: ${r.error?.message ?? r.stderr.trim()}`);
  return r.stdout.trim();
}
function stop(code, message) {
  console.error(`gates: ${message}`);
  process.exit(code);
}
const treeOf = (commit) => git("rev-parse", "--verify", `${commit}^{tree}`);

const [mode, commit = "HEAD"] = process.argv.slice(2);
if (mode === "check") {
  const tree = treeOf(commit);
  if (existsSync(join(dir, tree))) stop(0, `${commit} passed (tree ${tree})`);
  stop(1, `${commit} (tree ${tree}) has no stamp; check it out on a clean worktree and run pnpm gates`);
}
if (mode !== undefined) stop(2, "usage: pnpm gates | pnpm gates check [commit]");

const dirty = () => git("status", "--porcelain");
if (dirty()) stop(2, `the worktree is not clean, so a stamp could not say what was tested:\n${dirty()}`);
const tree = treeOf("HEAD");
for (const step of STEPS) {
  console.error(`gates: pnpm ${step.join(" ")}`);
  const r = spawnSync("pnpm", step, { cwd: repo, stdio: "inherit" });
  if (r.error || r.status !== 0) stop(1, `FAILED at ${step[0]}; no stamp written`);
}
if (dirty() || treeOf("HEAD") !== tree) stop(1, "the worktree changed while the gates ran; no stamp written");
mkdirSync(dir, { recursive: true });
writeFileSync(
  join(dir, tree),
  `tree=${tree}\ncommit=${git("rev-parse", "HEAD")}\ndate=${new Date().toISOString()}\nnode=${process.version}\n`,
);
stop(0, `passed; stamped tree ${tree}`);
