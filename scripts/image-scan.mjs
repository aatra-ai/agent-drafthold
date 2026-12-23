#!/usr/bin/env node
// Container image scan (M16 V11, D5) with a pinned Grype image.
//   node scripts/image-scan.mjs              builds deploy/Dockerfile as agent-drafthold:scan, then scans it
//   node scripts/image-scan.mjs <image>      scans an image that already exists locally
// Exit code: 0 pass, 1 findings that fail the policy, 2 the scan could not be trusted (Docker, build or
// scanner error, or a scan that did not identify the image's distro).
//
// Policy: a finding above low (or of unknown severity) that has a released fix fails the scan, since fixing it is a rebuild or a
// version bump. A finding above low with no fix released yet is listed but does not fail, so the scan goes
// red the day a fix ships. Grype over Trivy: Trivy's v0.69.4 to v0.69.6 releases and images were compromised
// in 2026 (GHSA-69fq-xp46-6x23), and Docker Hub tags can be repointed.
//
// The image is exported with `docker save` into `.image-scan/` inside the repo (gitignored) and mounted
// read-only, so the scanner never gets the Docker socket. The vulnerability database is cached in the
// `drafthold-grype-db` volume.
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const GRYPE = "anchore/grype@sha256:13113eeceab017260370cf540e1d25442c59665fd07d1b09b66d63bb0c282887"; // v0.121.3
const FAILING = new Set(["Medium", "High", "Critical", "Unknown"]);

const repo = resolve(import.meta.dirname, "..");
const work = join(repo, ".image-scan");

class ScanError extends Error {}

function docker(args, opts = {}) {
  const r = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...opts });
  if (r.error) throw new ScanError(`could not run docker: ${r.error.message}`);
  return r;
}

function main() {
  let image = process.argv[2];
  if (!image) {
    image = "agent-drafthold:scan";
    console.error(`Building ${image} from deploy/Dockerfile ...`);
    const b = docker(["build", "-q", "-f", "deploy/Dockerfile", "-t", image, "."], { cwd: repo, stdio: "inherit" });
    if (b.status !== 0) throw new ScanError("docker build failed");
  }
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  try {
    const s = docker(["save", image, "-o", join(work, "image.tar")]);
    if (s.status !== 0) throw new ScanError(`docker save ${image} failed: ${s.stderr}`);
    console.error(`Scanning ${image} with Grype v0.121.3 ...`);
    const g = docker([
      ...["run", "--rm", "-v", `${work}:/work:ro`, "-v", "drafthold-grype-db:/cache"],
      ...["-e", "GRYPE_DB_CACHE_DIR=/cache", GRYPE, "docker-archive:/work/image.tar", "-o", "json", "-q"],
    ]);
    if (g.status !== 0) throw new ScanError(`the scanner failed (exit ${g.status}): ${g.stderr.slice(0, 2000)}`);
    let report;
    try {
      report = JSON.parse(g.stdout);
    } catch {
      throw new ScanError(`the scanner produced no report (exit ${g.status}): ${g.stderr.slice(0, 2000)}`);
    }
    // A scan that could not read the image finds nothing; it must not pass as clean.
    if (!report.distro?.name) throw new ScanError("the scan did not identify the image's distro");
    const above = report.matches.filter((m) => FAILING.has(m.vulnerability.severity));
    const fixable = above.filter((m) => m.vulnerability.fix?.state === "fixed");
    const waiting = above.filter((m) => m.vulnerability.fix?.state !== "fixed");
    const line = (m) =>
      `  ${m.vulnerability.severity.padEnd(8)} ${m.vulnerability.id.padEnd(20)} ${m.artifact.name}@${m.artifact.version}` +
      (m.vulnerability.fix?.versions?.length ? ` -> ${m.vulnerability.fix.versions.join(", ")}` : "");
    console.log(`${report.distro.name} ${report.distro.version}: ${report.matches.length} findings in all`);
    if (waiting.length) {
      console.log(`Above low, no fix released yet (listed, not failing): ${waiting.length}`);
      for (const m of waiting) console.log(line(m));
    }
    if (fixable.length) {
      console.log(`Above low with a fix available (failing): ${fixable.length}`);
      for (const m of fixable) console.log(line(m));
      return 1;
    }
    console.log("Image scan passed: no finding above low has a released fix.");
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

try {
  process.exit(main());
} catch (e) {
  if (e instanceof ScanError) {
    console.error(`Image scan could not be trusted: ${e.message}`);
    process.exit(2);
  }
  throw e;
}
