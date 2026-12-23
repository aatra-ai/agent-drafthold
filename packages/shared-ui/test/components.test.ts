import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { callout, chip, copyable, emptyState, flash, formControl, kv, pageHead, pager, tabs } from "../src/index.ts";

const EVIL = `"><img src=x onerror=alert(1)>`;
const ROOT = resolve(import.meta.dirname, "../..");
const files = (dir: string): string[] =>
  readdirSync(join(ROOT, dir, "src"), { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts"))
    .map((f) => join(ROOT, dir, "src", f));

describe("M18 shared UI", () => {
  it("M18-2: every component escapes what it is given", () => {
    const out = [
      chip(EVIL, "info", { title: EVIL }),
      callout("danger", EVIL, EVIL),
      emptyState(EVIL, EVIL),
      flash({ kind: "err", text: EVIL }),
      kv([[EVIL, EVIL]]),
      copyable(EVIL, EVIL),
      pageHead({ title: EVIL, sub: EVIL, eyebrow: EVIL, crumbs: [[EVIL, EVIL]] }),
      tabs(EVIL, [{ href: EVIL, label: EVIL, current: true, count: 1 }]),
      pager({ shown: EVIL, firstHref: EVIL, nextHref: EVIL }),
      formControl({ name: EVIL, label: EVIL, kind: "text", required: true, value: EVIL }, "f", EVIL),
    ];
    for (const h of out) expect(h?.__html).not.toContain("<img");
  });

  it("M18-1: the shared packages know nothing about Drafthold and add no dependency", () => {
    for (const dir of ["shared-core", "shared-ui", "shared-audit-format"]) {
      const pkg = JSON.parse(readFileSync(join(ROOT, dir, "package.json"), "utf8")) as {
        dependencies?: Record<string, string>;
      };
      for (const d of Object.keys(pkg.dependencies ?? {})) expect(d).toMatch(/^@aatra\//);
      for (const f of files(dir)) {
        const imports = [...readFileSync(f, "utf8").matchAll(/from "([^"]+)"/g)].map((m) => m[1] as string);
        for (const i of imports) expect(i, f).toMatch(/^(\.|node:|@aatra\/)/);
      }
    }
  });
});
