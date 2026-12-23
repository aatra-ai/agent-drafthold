// Release gate V11 (supply chain), fed by M0 cases 25 and 26: secret scan and dependency audit.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const REPO = resolve(import.meta.dirname, "../..");
const temps: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function run(cmd: string, args: string[], cwd: string) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...process.env, CI: "true" } });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function token(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  return [...randomBytes(36)].map((b) => alphabet[b % alphabet.length]).join("");
}

afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

describe("V11 supply chain", () => {
  it("M0-25: the secret scan fails on a planted secret and passes on the clean tree", () => {
    const scratch = tempDir("drafthold-leak-");
    // Built at runtime so this test file never contains a token-shaped string.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const body = [...randomBytes(36)].map((b) => alphabet[b % alphabet.length]).join("");
    writeFileSync(join(scratch, "config.env"), `GITHUB_TOKEN=ghp_${body}\n`);

    const script = join(REPO, "scripts", "secrets-scan.mjs");
    const planted = run("node", [script, scratch], REPO);
    expect(planted.status, planted.out).toBe(1);
    expect(planted.out).not.toContain(body);

    const clean = run("node", [script], REPO);
    expect(clean.status, clean.out).toBe(0);
  }, 120_000);

  it("M0-25 (review 4): the default scan skips gitignored files such as a local .env", () => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const body = [...randomBytes(36)].map((b) => alphabet[b % alphabet.length]).join("");
    // `.env.*` is in .gitignore, so this file is never committed and must not fail the scan.
    const ignored = join(REPO, ".env.secrets-scan-test");
    writeFileSync(ignored, `GITHUB_TOKEN=ghp_${body}\n`);
    try {
      const scan = run("node", [join(REPO, "scripts", "secrets-scan.mjs")], REPO);
      expect(scan.status, scan.out).toBe(0);
    } finally {
      rmSync(ignored, { force: true });
    }
  }, 120_000);

  it("M0-25 (review 4): a tool error is reported as exit 2, never as a leak", () => {
    const scan = run(
      "node",
      [join(REPO, "scripts", "secrets-scan.mjs"), join(tempDir("drafthold-gone-"), "missing")],
      REPO,
    );
    expect(scan.status, scan.out).toBe(2);
  }, 120_000);

  it("M0-25 (review 5): the default scan finds a secret in an untracked, not-ignored file", () => {
    const planted = join(REPO, "secrets-scan-test-untracked.txt");
    writeFileSync(planted, `GITHUB_TOKEN=ghp_${token()}\n`);
    try {
      const scan = run("node", [join(REPO, "scripts", "secrets-scan.mjs")], REPO);
      expect(scan.status, scan.out).toBe(1);
      expect(scan.out).toContain("secrets-scan-test-untracked.txt");
    } finally {
      rmSync(planted, { force: true });
    }
  }, 120_000);

  it("M0-25 (review 6): a file that cannot be copied as a regular file is a tool error (exit 2)", () => {
    // A FIFO in <dir> mode: works the same for root and non-root (mode 000 does not stop root).
    // (git never lists FIFOs, so the default mode cannot meet one.)
    const dir = tempDir("drafthold-fifo-");
    writeFileSync(join(dir, "ok.txt"), "nothing\n");
    expect(spawnSync("mkfifo", [join(dir, "pipe")]).status).toBe(0);
    const scan = run("node", [join(REPO, "scripts", "secrets-scan.mjs"), dir], REPO);
    expect(scan.status, scan.out).toBe(2);
  }, 120_000);

  it("M0-25 (review 6): <dir> mode can scan the repo itself, also through a symlinked path", () => {
    // Exit 1 is possible on a developer machine with a local .env (dir mode scans ignored files too);
    // what matters here is that the staging folder inside the target is not a tool error.
    const link = join(tempDir("drafthold-link-"), "repo");
    symlinkSync(REPO, link);
    for (const target of [REPO, link]) {
      const scan = run("node", [join(REPO, "scripts", "secrets-scan.mjs"), target], REPO);
      expect(scan.status, scan.out).not.toBe(2);
    }
  }, 120_000);

  it("M0-25 (review 7): a history scan that reads no commits is never reported clean", () => {
    // In a git worktree, `.git` is a file pointing outside the checkout; the Docker image cannot reach
    // the git directory and scans 0 commits. The script must then exit 2 (a local gitleaks reads them).
    const wt = join(tempDir("drafthold-wt-"), "wt");
    expect(spawnSync("git", ["worktree", "add", "--detach", wt, "HEAD"], { cwd: REPO }).status).toBe(0);
    try {
      const scan = run("node", [join(wt, "scripts", "secrets-scan.mjs")], wt);
      const scanned = Number(/(\d+) commits scanned/.exec(scan.out)?.[1] ?? "0");
      if (scanned === 0) {
        expect(scan.status, scan.out).toBe(2);
        expect(scan.out).toContain("the history scan read no commits");
      } else expect(scan.status, scan.out).toBe(0);
    } finally {
      spawnSync("git", ["worktree", "remove", "--force", wt], { cwd: REPO });
    }
  }, 120_000);

  it("M0-25 (review 5): with no git available the scan exits 2, never 1", () => {
    const r = spawnSync(process.execPath, [join(REPO, "scripts", "secrets-scan.mjs")], {
      cwd: REPO,
      encoding: "utf8",
      env: { PATH: "/nonexistent" },
    });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(2);
  }, 120_000);

  it("M0-26: pnpm audit finds no high or critical advisories", () => {
    const audit = run("pnpm", ["audit", "--audit-level=high"], REPO);
    expect(audit.status, audit.out).toBe(0);
  }, 120_000);
});
