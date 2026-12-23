// M0 integration case 24: a fresh copy of the repository installs and passes pnpm check.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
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

afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

describe("M0 repository", () => {
  it("M0-24: a fresh copy installs from the lockfile and passes pnpm check; spikes are not installed or checked", () => {
    // Tracked and new (not ignored) files only, i.e. what a clone of this tree would contain.
    const files = run("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], REPO)
      .out.split("\0")
      .filter((f) => f && existsSync(join(REPO, f)));
    const copy = tempDir("drafthold-fresh-");
    for (const f of files) {
      cpSync(join(REPO, f), join(copy, f));
    }
    expect(existsSync(join(copy, "node_modules"))).toBe(false);

    const install = run("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], copy);
    expect(install.status, install.out).toBe(0);
    // Each spike package would get its own node_modules if the root workspace included it.
    const spikes = readdirSync(join(copy, "spikes"), { withFileTypes: true }).filter((d) => d.isDirectory());
    expect(spikes.length).toBeGreaterThan(0);
    for (const d of spikes) expect(existsSync(join(copy, "spikes", d.name, "node_modules")), d.name).toBe(false);
    expect(existsSync(join(copy, "spikes", "node_modules"))).toBe(false);

    const check = run("pnpm", ["check"], copy);
    expect(check.status, check.out).toBe(0);
    expect(check.out).not.toMatch(/spikes\//);
  }, 300_000);
});
