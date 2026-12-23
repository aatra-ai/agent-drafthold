// A JSON diff for revisions (M9 D8): what an approver or the agent changed, by JSON pointer.

/** One difference between two JSON values (M9 D8). */
export interface DiffEntry {
  readonly path: string;
  readonly kind: "added" | "removed" | "changed";
  readonly before?: unknown;
  readonly after?: unknown;
}

const ptr = (k: string | number) => String(k).replace(/~/g, "~0").replace(/\//g, "~1");
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function walk(a: unknown, b: unknown, path: string, out: DiffEntry[]): void {
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const p = `${path}/${i}`;
      if (i >= b.length) out.push({ path: p, kind: "removed", before: a[i] });
      else if (i >= a.length) out.push({ path: p, kind: "added", after: b[i] });
      else walk(a[i], b[i], p, out);
    }
    return;
  }
  if (isObj(a) && isObj(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const p = `${path}/${ptr(k)}`;
      if (!Object.hasOwn(b, k)) out.push({ path: p, kind: "removed", before: a[k] });
      else if (!Object.hasOwn(a, k)) out.push({ path: p, kind: "added", after: b[k] });
      else walk(a[k], b[k], p, out);
    }
    return;
  }
  if (!same(a, b)) out.push({ path: path || "/", kind: "changed", before: a, after: b });
}

/** Differences by JSON pointer, sorted by path. Arrays compare by index. */
export function diffArgs(before: unknown, after: unknown): DiffEntry[] {
  const out: DiffEntry[] = [];
  walk(before, after, "", out);
  return out.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
}
