#!/usr/bin/env node
// Secret scan with gitleaks and .gitleaks.toml.
//   node scripts/secrets-scan.mjs          scans (1) the files git would include (tracked, plus untracked
//                                          files that are not ignored) and (2) every commit in history
//   node scripts/secrets-scan.mjs <dir>    scans only that directory
// Exit code: 0 clean, 1 leaks found, 2 the scan could not be trusted (tool, Docker, copy or git error).
//
// Files are staged into `.secrets-scan/` inside the repo (gitignored), with a random canary token added.
// gitleaks must report the canary, which proves it really read the staged files (a Docker bind mount the
// daemon cannot see would otherwise scan an empty folder and pass). The canary is then dropped from the
// results. Uses a local gitleaks binary only if it is the pinned version, otherwise the pinned image.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

const VERSION = "8.28.0";
const IMAGE = "zricethezav/gitleaks@sha256:cdbb7c955abce02001a9f6c9f602fb195b7fadc1e812065883f695d1eeaba854";
// gitleaks exits 1 on fatal errors too, so findings get their own exit code.
const FINDINGS_EXIT = 3;
const CANARY_FILE = ".gitleaks-canary.env";

const repo = resolve(import.meta.dirname, "..");
const config = join(repo, ".gitleaks.toml");

class ScanError extends Error {}

function localGitleaks() {
  const v = spawnSync("gitleaks", ["version"], { encoding: "utf8" });
  if (v.error || v.status !== 0) return false;
  const found = v.stdout.trim().replace(/^v/, "");
  if (found === VERSION) return true;
  console.error(`secrets-scan: local gitleaks is ${found}, pinned is ${VERSION}; using the pinned Docker image`);
  return false;
}
const useLocal = localGitleaks();

/**
 * Runs gitleaks in `mode` ("dir" or "git") on `target`, writing a JSON report into `stage`.
 * Returns the findings and gitleaks' log output. Throws ScanError if gitleaks did not run cleanly.
 */
function gitleaks(mode, target, stage) {
  const flags = ["--redact", "--no-banner", "--exit-code", String(FINDINGS_EXIT), "--report-format", "json"];
  const report = join(stage, `report-${mode}.json`);
  // stdout and stderr are captured (and echoed) so the history scan can prove it read commits.
  const io = { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 };
  const run = useLocal
    ? spawnSync("gitleaks", [mode, target, ...flags, "--report-path", report, "-c", config], io)
    : spawnSync(
        "docker",
        [
          "run",
          "--rm",
          "-v",
          `${target}:/target:ro`,
          "-v",
          `${stage}:/stage`,
          "-v",
          `${config}:/gitleaks.toml:ro`,
          IMAGE,
          mode,
          "/target",
          ...flags,
          "--report-path",
          `/stage/report-${mode}.json`,
          "-c",
          "/gitleaks.toml",
        ],
        io,
      );
  const log = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  process.stderr.write(log);
  if (run.error) throw new ScanError(`could not run ${useLocal ? "gitleaks" : "docker"}: ${run.error.message}`);
  if (run.status !== 0 && run.status !== FINDINGS_EXIT)
    throw new ScanError(`gitleaks ${mode} failed (exit ${run.status})`);
  if (!existsSync(report)) throw new ScanError(`gitleaks ${mode} wrote no report`);
  const prefix = useLocal ? `${target}/` : "/target/";
  const findings = JSON.parse(readFileSync(report, "utf8")).map((f) => ({
    rule: f.RuleID,
    file: String(f.File ?? "").replace(prefix, ""),
    line: f.StartLine,
    commit: f.Commit || undefined,
  }));
  return { findings, log };
}

/**
 * Copies a directory for `<dir>` mode. Skips the staging folder (it may be inside `dir`; paths are
 * compared after realpath, so symlinked routes cannot miss it) and symlinks. `.git` and `node_modules`
 * are skipped at any depth (the gitleaks config excludes them), and each skip is printed. Anything that is not a
 * regular file or a directory (a FIFO, a socket, a device) is a ScanError rather than silently left out.
 */
function copyTree(from, to, skip) {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const src = join(from, name);
    if (skip.has(src)) continue;
    // Excluded by .gitleaks.toml at any depth anyway (dependencies and git internals); copying them would
    // only cost time. Each skip is printed so the narrower coverage is visible (reviews R7-4, R8).
    if (name === ".git" || name === "node_modules") {
      console.error(`secrets-scan: not scanning ${src} (${name})`);
      continue;
    }
    const st = lstatSync(src);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) copyTree(src, join(to, name), skip);
    else if (st.isFile()) copyFileSync(src, join(to, name));
    else throw new ScanError(`${src} is not a regular file`);
  }
}

function commitCount() {
  const r = spawnSync("git", ["rev-list", "--all", "--count"], { cwd: repo, encoding: "utf8" });
  if (r.error || r.status !== 0) throw new ScanError("git rev-list failed");
  return Number(r.stdout.trim());
}

/** Copies one path, skipping only what cannot hold committed content. Any other error is fatal. */
function copyOne(from, to) {
  let st;
  try {
    st = lstatSync(from);
  } catch (e) {
    if (e.code === "ENOENT") return; // listed by git but deleted in the working tree
    throw new ScanError(`cannot read ${from}: ${e.code ?? e.message}`);
  }
  // Symlinks: git stores the link text, not the target. Directories: submodule gitlinks.
  if (st.isSymbolicLink() || st.isDirectory()) return;
  if (!st.isFile()) throw new ScanError(`${from} is not a regular file`);
  try {
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  } catch (e) {
    throw new ScanError(`cannot copy ${from}: ${e.code ?? e.message}`);
  }
}

function gitVisibleFiles() {
  const list = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: repo,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (list.error || list.status !== 0) throw new ScanError("git ls-files failed");
  return list.stdout.split("\0").filter(Boolean);
}

function canaryToken() {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  return [...randomBytes(36)].map((b) => alphabet[b % alphabet.length]).join("");
}

function main() {
  const stageRoot = join(repo, ".secrets-scan");
  const stage = join(stageRoot, randomBytes(6).toString("hex"));
  const files = join(stage, "files");
  mkdirSync(files, { recursive: true });
  try {
    if (process.argv[2]) {
      const given = resolve(process.argv[2]);
      if (!existsSync(given) || !statSync(given).isDirectory()) throw new ScanError(`${given} is not a directory`);
      const dir = realpathSync(given);
      try {
        copyTree(dir, files, new Set([realpathSync(stageRoot)]));
      } catch (e) {
        if (e instanceof ScanError) throw e;
        throw new ScanError(`cannot copy ${dir}: ${e.code ?? e.message}`);
      }
    } else {
      for (const f of gitVisibleFiles()) copyOne(join(repo, f), join(files, f));
    }
    writeFileSync(join(files, CANARY_FILE), `GITHUB_TOKEN=ghp_${canaryToken()}\n`);

    const tree = gitleaks("dir", files, stage).findings;
    if (!tree.some((f) => f.file === CANARY_FILE)) {
      throw new ScanError("gitleaks did not see the staged files (canary not found); the scan cannot be trusted");
    }
    const findings = tree.filter((f) => f.file !== CANARY_FILE);
    // A leak outranks a tool error: if history fails after the tree found leaks, still report the leaks.
    let historyError;
    if (!process.argv[2]) {
      try {
        const history = gitleaks("git", repo, stage);
        // Proof the history scan read something: gitleaks logs "N commits scanned". In a worktree or
        // submodule the Docker mount cannot reach the git directory and it scans 0 commits.
        const scanned = Number(/(\d+) commits scanned/.exec(history.log)?.[1] ?? "0");
        if (commitCount() > 0 && scanned === 0) {
          throw new ScanError(
            "the history scan read no commits (worktree or submodule checkout?); it cannot be trusted",
          );
        }
        findings.push(...history.findings);
      } catch (e) {
        if (!(e instanceof ScanError)) throw e;
        historyError = e;
      }
    }

    if (findings.length === 0) {
      if (historyError) throw historyError;
      console.error("secrets-scan: no leaks found");
      return 0;
    }
    for (const f of findings) {
      console.error(
        `secrets-scan: ${f.rule} in ${f.file}:${f.line}${f.commit ? ` (commit ${f.commit.slice(0, 12)})` : ""}`,
      );
    }
    if (historyError) console.error(`secrets-scan: also, the history scan failed: ${historyError.message}`);
    console.error(`secrets-scan: ${findings.length} leak(s) found`);
    return 1;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

let code;
try {
  code = main();
} catch (e) {
  console.error(`secrets-scan: ${e instanceof ScanError ? e.message : `unexpected error: ${e?.message ?? e}`}`);
  code = 2;
}
process.exit(code);
