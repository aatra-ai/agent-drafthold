// The website: built from its sources, with working local links, no request to another host, and claims that
// match the product.
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { render } from "../../site/build.ts";
import { REPO } from "./samples.ts";

const files = render({ demoIsLive: true });
const site = JSON.parse(readFileSync(join(REPO, "site/site.json"), "utf8")) as Record<string, string>;
const page = (name: string) => new JSDOM(files[name] as string).window.document;
const exists = (path: string) => path in files || existsSync(join(REPO, "site/src", path));
const AXE = readFileSync(createRequire(join(REPO, "package.json")).resolve("axe-core/axe.min.js"), "utf8");

describe("the website", () => {
  it.each(["index.html", "404.html"])("%s: local links, pictures and anchors exist", (name) => {
    const doc = page(name);
    const refs = [...doc.querySelectorAll("[href], [src], [srcset]")].flatMap((e) =>
      ["href", "src", "srcset"].map((a) => e.getAttribute(a)).filter((v): v is string => v !== null),
    );
    for (const ref of refs.filter((r) => !/^https:/.test(r))) {
      if (ref.startsWith("#")) expect(doc.getElementById(ref.slice(1)), ref).not.toBeNull();
      else {
        const [path, anchor] = ref.replace(/^\//, "").split("#") as [string, string?];
        expect(path === "" || exists(path), ref).toBe(true);
        if (anchor) expect(page(path || "index.html").getElementById(anchor), ref).not.toBeNull();
      }
    }
  });

  it("loads nothing from another host", () => {
    for (const name of ["index.html", "404.html"]) {
      const loaded = [...page(name).querySelectorAll("script, img, source, iframe, link:not([rel=canonical])")];
      for (const e of loaded) {
        for (const a of ["src", "srcset", "href"]) expect(e.getAttribute(a) ?? "").not.toMatch(/^(https?:)?\/\//);
      }
    }
    expect(files["style.css"]).not.toMatch(/url\("?(https?:|\/\/)|@import/);
    for (const [, path] of (files["style.css"] as string).matchAll(/url\("\/([^"]+)"\)/g))
      expect(exists(path as string)).toBe(true);
    for (const js of ["hero.js"]) expect(files[js]).not.toMatch(/fetch\(|https?:/);
  });

  it("takes the demo, GitHub and Aatra addresses from site.json only", () => {
    const sources = ["index.html", "404.html", "style.css", "hero.js"].map((f) =>
      readFileSync(join(REPO, "site/src", f), "utf8"),
    );
    for (const key of ["demoUrl", "githubUrl", "aatraUrl", "siteUrl"]) {
      for (const text of sources) expect(text).not.toContain(site[key] as string);
      expect(files["index.html"]).toContain(site[key] as string);
    }
  });

  it("sends visitors to GitHub, and to the demo only when it is there", () => {
    const hrefs = (html: string) =>
      [...new JSDOM(html).window.document.querySelectorAll("a")].map((a) => a.getAttribute("href") ?? "");
    const closed = render({ demoIsLive: false })["index.html"] as string;
    expect(hrefs(closed)).not.toContain(site.demoUrl);
    expect(hrefs(files["index.html"] as string)).toContain(site.demoUrl);
    expect(new JSDOM(closed).window.document.querySelector(".hero .primary")?.getAttribute("href")).toBe(
      site.githubUrl,
    );
    expect(closed).not.toMatch(/\{\{|ask for access|private beta/i);
  });

  it("links to guides that exist in this repository", () => {
    const prefix = `${site.githubUrl}/blob/main/`;
    const links = [...page("index.html").querySelectorAll("a")].map((a) => a.getAttribute("href") ?? "");
    const guides = links.filter((l) => l.startsWith(prefix));
    expect(guides.length).toBeGreaterThan(4);
    for (const l of guides) expect(existsSync(join(REPO, l.slice(prefix.length))), l).toBe(true);
  });

  it("names Aatra once at the top and once in the footer, and nowhere else", () => {
    const doc = page("index.html");
    for (const place of ["header", "footer"]) {
      expect(doc.querySelector(`${place} a[href="${site.aatraUrl}"] svg[aria-label="Aatra"]`), place).not.toBeNull();
    }
    expect(doc.querySelector("main")?.textContent).not.toContain("Aatra");
  });

  it("the approval card can be approved, rejected and started again", () => {
    const dom = new JSDOM(files["index.html"] as string, { runScripts: "outside-only" });
    dom.window.eval(files["hero.js"] as string);
    const $ = (q: string) => dom.window.document.querySelector(q) as HTMLElement;
    const press = (what: string) => $(`[data-do=${what}]`).click();
    press("approved");
    expect($(".result").textContent).toContain("once");
    expect($(".acts").hidden).toBe(true);
    press("waiting");
    expect($(".acts").hidden).toBe(false);
    press("rejected");
    expect($(".result").textContent).toContain("Nothing was sent");
    dom.window.close();
  });

  it("has no accessibility violation that can be found without a layout", async () => {
    for (const name of ["index.html", "404.html"]) {
      const dom = new JSDOM(files[name] as string, { runScripts: "outside-only", pretendToBeVisual: true });
      dom.window.eval(AXE);
      const { axe } = dom.window as unknown as {
        axe: { run(ctx: unknown, o: unknown): Promise<{ violations: { id: string }[] }> };
      };
      const r = await axe.run(dom.window.document, { rules: { "color-contrast": { enabled: false } } });
      expect(r.violations.map((v) => v.id)).toEqual([]);
      dom.window.close();
    }
  });
});

describe("links between the docs", () => {
  const slug = (h: string) =>
    h
      .toLowerCase()
      .replace(/[^\p{L}\p{N} _-]/gu, "")
      .replaceAll(" ", "-");
  const body = (file: string) => readFileSync(join(REPO, file), "utf8").replace(/^( *)```[\s\S]*?^\1```/gm, "");

  it.each([
    "README.md",
    "docs/quickstart.md",
    "docs/how-to-run.md",
    "docs/your-own-tool.md",
    "docs/README.md",
    "docs/own-domain.md",
    "docs/release-gate.md",
    "CONTRIBUTING.md",
    "SECURITY.md",
    ...["issue-tracker", "email", "invoicing", "database"].map((r) => `docs/recipes/${r}.md`),
  ])("%s: every local link and heading exists", (file) => {
    for (const [, target] of body(file).matchAll(/\]\((?!https?:)([^)\s]+)\)/g)) {
      const [path, anchor] = (target as string).split("#") as [string, string?];
      const to = path === "" ? file : join(file, "..", path);
      expect(existsSync(join(REPO, to)), `${file} -> ${target}`).toBe(true);
      if (anchor) {
        const headings = [...body(to).matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1] as string));
        expect(headings, `${file} -> ${target}`).toContain(anchor);
      }
    }
  });
});
