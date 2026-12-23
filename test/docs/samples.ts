// Reads the config samples out of the docs, so the tests and the site build use the same text the reader sees.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const REPO = resolve(import.meta.dirname, "../..");

/** The user-facing docs whose samples are checked. Plans, module briefs and spikes are internal. */
export function userDocs(): string[] {
  const md = (dir: string) =>
    readdirSync(join(REPO, dir))
      .filter((f) => f.endsWith(".md"))
      .map((f) => join(dir, f));
  return ["README.md", ...md("docs"), ...md("docs/recipes")];
}

/** The fenced blocks of one language in a Markdown file, with the fence's own indentation removed. */
export function fences(file: string, lang: string): string[] {
  const out: string[] = [];
  let open: { indent: number; lines: string[] } | undefined;
  for (const line of readFileSync(join(REPO, file), "utf8").split("\n")) {
    const fence = /^( *)```(\w*)\s*$/.exec(line);
    if (open && fence) {
      out.push(open.lines.join("\n"));
      open = undefined;
    } else if (open) open.lines.push(line.slice(open.indent));
    else if (fence?.[2] === lang) open = { indent: (fence[1] ?? "").length, lines: [] };
  }
  return out;
}
