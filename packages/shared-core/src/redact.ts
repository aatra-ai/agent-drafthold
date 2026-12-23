import { AatraError } from "./errors.ts";
import type { Json } from "./json.ts";

/** The value that replaces a redacted field. */
export const REDACTED = "[REDACTED]";

/**
 * Secret key names redacted by default at any depth (M2 D4; review rounds 1 to 3). Keys and entries are
 * normalised (lower case, `-` and `_` removed) and an entry matches anywhere in a key, so
 * `aws_secret_access_key`, `x-session-id`, `access_tokens` and `password_confirmation` are all secret.
 * A number is kept only when "token" is the sole reason a key matched (token counts such as
 * `max_tokens: 4096`); under any other secret word (`password: 482913`) it is redacted (review R4-1).
 * Header lists are covered too: `{ name | key: <secret>, value }` in any letter case, and flat
 * `[name, value, name, value, ...]` string lists (Node's `rawHeaders`, two-element tuples).
 *
 * The rules lean to redacting: in an append-only audit log a missed secret cannot be removed, while an
 * extra redaction only hides a value. Operators who need a field kept use bodies mode `full` with paths.
 */
export const DEFAULT_SECRET_KEYS: readonly string[] = [
  "password",
  "passwd",
  "passphrase",
  "secret",
  "token",
  "api_key",
  "apikey",
  "access_key",
  "authorization",
  "cookie",
  "private_key",
  "credential",
  "session_id",
];

function normaliseKey(k: string): string {
  return k.toLowerCase().replace(/[-_]/g, "");
}

/** How a name matched the secret words: not at all, only through "token" words, or through a strong word. */
type SecretMatch = "none" | "token_only" | "strong";

/** Builds the secret-name test for a list of entries (see `DEFAULT_SECRET_KEYS`). */
function secretMatcher(entries: readonly string[]): (name: string) => SecretMatch {
  const words = entries.map(normaliseKey).filter((e) => e !== "");
  return (name) => {
    const n = normaliseKey(name);
    const hits = words.filter((w) => n.includes(w));
    if (hits.length === 0) return "none";
    return hits.every((w) => w.includes("token")) ? "token_only" : "strong";
  };
}

/** One path segment: a key, an index, `*` (any key or index at one level) or `**` (any depth). */
type Segment = { key: string } | { index: number } | { any: true } | { deep: true };

/** Field paths compiled by `compilePaths`. */
export interface CompiledPaths {
  readonly paths: readonly (readonly Segment[])[];
}

const KEY_RE = /^[A-Za-z0-9_-]+$/;

function parsePath(path: string): Segment[] {
  const bad = () => new AatraError("invalid_argument", `Invalid redaction path: ${JSON.stringify(path)}`);
  if (!path.startsWith("$")) throw bad();
  const segs: Segment[] = [];
  let i = 1;
  while (i < path.length) {
    if (path[i] === ".") {
      const m = /^[^.[]+/.exec(path.slice(i + 1));
      if (!m) throw bad();
      const name = m[0];
      if (name === "*") segs.push({ any: true });
      else if (name === "**") segs.push({ deep: true });
      else if (KEY_RE.test(name)) segs.push({ key: name });
      else throw bad();
      i += 1 + name.length;
    } else if (path[i] === "[") {
      const m = /^\[(\*|\d+)\]/.exec(path.slice(i));
      if (!m) throw bad();
      const inner = m[1] as string;
      segs.push(inner === "*" ? { any: true } : { index: Number(inner) });
      i += m[0].length;
    } else {
      throw bad();
    }
  }
  // `$` alone and a trailing `**` would match nothing useful; redact a named subtree instead (`$.args`).
  const last = segs.at(-1);
  if (!last || "deep" in last) throw bad();
  return segs;
}

/**
 * Parses field paths: `$` is the root, then `.key`, `[n]`, `*` (any key or index at one level) and
 * `**` (any depth, including none; not last). Keys are letters, digits, `_` and `-`. Throws `invalid_argument`.
 */
export function compilePaths(paths: readonly string[]): CompiledPaths {
  return { paths: paths.map(parsePath) };
}

function matches(seg: Segment, key: string | number): boolean {
  if ("any" in seg) return true;
  if ("key" in seg) return typeof key === "string" && key === seg.key;
  if ("index" in seg) return typeof key === "number" && key === seg.index;
  return false;
}

/** A position in one path: `p` is the path, `i` the next segment to match. Encoded as "p:i" for a Set. */
type States = Set<string>;

/** States after stepping into child `key`, de-duplicated so `**` cannot multiply them (review R1-8). */
function step(paths: CompiledPaths["paths"], states: States, key: string | number): { next: States; hit: boolean } {
  const next: States = new Set();
  let hit = false;
  const visit = (p: number, i: number) => {
    const seg = paths[p]?.[i];
    if (!seg) return;
    if ("deep" in seg) {
      // `**` matches zero levels (try the next segment here) or one more level (stay on `**`).
      visit(p, i + 1);
      next.add(`${p}:${i}`);
      return;
    }
    if (matches(seg, key)) {
      if (i + 1 === (paths[p]?.length ?? 0)) hit = true;
      else next.add(`${p}:${i + 1}`);
    }
  };
  for (const st of states) {
    const [p, i] = st.split(":").map(Number) as [number, number];
    visit(p, i);
  }
  return { next, hit };
}

function isPlainObject(v: object): boolean {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Returns a copy of `value` in which every field matched by `paths`, and every secret key (see
 * `DEFAULT_SECRET_KEYS`; override with `secretKeys`, `[]` turns it off) at any depth, is replaced by
 * `REDACTED`. Copies have a null prototype, so a `__proto__` key stays ordinary data. Values that are
 * not arrays or plain objects (a Date, a Buffer) are returned unchanged for `canonicalJson` to reject.
 * The input is not changed.
 */
export function redact(value: Json, paths: CompiledPaths, opts: { secretKeys?: readonly string[] } = {}): Json {
  const match = secretMatcher(opts.secretKeys ?? DEFAULT_SECRET_KEYS);
  const isSecret = (name: string) => match(name) !== "none";
  const start: States = new Set(paths.paths.map((_, p) => `${p}:0`));
  const walk = (v: Json, states: States): Json => {
    if (Array.isArray(v)) {
      // A flat header list: [name, value, name, value, ...], all strings.
      const flat = v.length >= 2 && v.length % 2 === 0 && v.every((x) => typeof x === "string");
      return v.map((item, i) => {
        const { next, hit } = step(paths.paths, states, i);
        const secretValue = flat && i % 2 === 1 && isSecret(v[i - 1] as string);
        return hit || secretValue ? REDACTED : walk(item, next);
      });
    }
    if (v === null || typeof v !== "object" || !isPlainObject(v)) return v;
    // A header object: { name | key: <secret name>, value }, any letter case.
    const entries = Object.entries(v);
    const lower = (k: string) => k.toLowerCase();
    const secretPair = entries.some(
      ([k, x]) => (lower(k) === "name" || lower(k) === "key") && typeof x === "string" && isSecret(x),
    );
    const out = Object.create(null) as { [k: string]: Json };
    for (const [k, child] of entries) {
      const { next, hit } = step(paths.paths, states, k);
      // A number under a token-only name is a count (max_tokens: 4096); under any other secret word it is redacted.
      const m = match(k);
      const secretKey = m === "strong" || (m === "token_only" && typeof child !== "number");
      out[k] = hit || secretKey || (secretPair && lower(k) === "value") ? REDACTED : walk(child, next);
    }
    return out;
  };
  return walk(value, start);
}
