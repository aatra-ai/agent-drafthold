import { RE2JS } from "re2js";
// Argument predicates for policy rules (M5 D2, D3): `<path> <op> <value>`, parsed once at load.

/** A comparison operator. */
export type PredicateOp = "==" | "!=" | ">" | ">=" | "<" | "<=" | "in" | "matches";

/** A JSON primitive a predicate compares with. */
export type Primitive = string | number | boolean | null;

/** A parsed predicate. */
export interface Predicate {
  readonly source: string;
  readonly path: readonly string[];
  readonly op: PredicateOp;
  readonly value: Primitive | readonly Primitive[];
  readonly regex?: RE2JS;
  /** Compiled RE2 program size, which with the input length bounds the cost of a match. */
  readonly programSize?: number;
}

/** Longest `matches` pattern (D2). */
export const MAX_PATTERN_LENGTH = 256;
/** Largest count in one `{n,m}` repeat, and the most all counts in a pattern may add up to (D2). */
export const MAX_REPEAT = 100;
export const MAX_REPEAT_TOTAL = 400;
/** Largest compiled RE2 program allowed for a pattern (four `a{1,100}` repeats compile to about 800). */
export const MAX_PROGRAM_SIZE = 1000;
/** Most input length x program size one match may cost (about 20 ms; review round 6). */
export const MATCH_BUDGET = 1_000_000;
/** Most total match cost (input length x program size) one policy evaluation may spend (invariant review 7). */
export const CALL_MATCH_BUDGET = 5_000_000;

/** A match budget shared by the predicates of one evaluation. */
export interface MatchBudget {
  left: number;
  /** Set when a predicate could not be evaluated because this budget ran out (invariant review 15). */
  exhausted?: boolean;
}

/** Longest string a `matches` predicate is tested against (D2). */
export const MAX_MATCH_INPUT = 10_000;

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const OPS: readonly PredicateOp[] = ["==", "!=", ">=", "<=", ">", "<"];

class Reader {
  i = 0;
  readonly s: string;
  // No parameter properties: they cannot run under Node's type stripping (invariant review 1).
  constructor(s: string) {
    this.s = s;
  }
  ws(): void {
    while (this.i < this.s.length && /\s/.test(this.s[this.i] as string)) this.i++;
  }
  peek(): string {
    return this.s[this.i] ?? "";
  }
}

function fail(msg: string): never {
  throw new Error(msg);
}

function readString(r: Reader, raw = false): string {
  const quote = r.peek();
  r.i++;
  let out = "";
  while (r.i < r.s.length) {
    const ch = r.s[r.i] as string;
    // Escapes: \<quote> is the quote and \\ is one backslash; any other backslash and the character after
    // it are kept as written, so regex escapes such as \b, \d and \s survive (invariant reviews 1 and 3).
    if (ch === "\\") {
      const next = r.s[r.i + 1];
      if (next === undefined) fail("unterminated string");
      // A backslash before a raw break (a shell-style continuation) would keep the break (invariant review 17).
      if (next === "\t" || next === "\n" || next === "\r") {
        fail("a quoted value cannot contain a raw tab, newline or carriage return; keep it on one line");
      }
      // Outside a regex, \n, \t and \r could mean a control character or a path such as C:\temp; either
      // reading would silently be wrong for some rules, so they are refused (invariant review 18; CR17-4).
      // Outside a regex only \<quote> and \\ are escapes; any other (\n, \x40, \u00e9, \' inside double
      // quotes) would load as two characters and never match (invariant review 18, code review 23).
      if (!raw && next !== quote && next !== "\\") {
        fail(`\\${next} is not an escape outside a regex: write \\\\ for a backslash`);
      }
      out += next === quote ? quote : next === "\\" && !raw ? "\\" : `\\${next}`;
      r.i += 2;
      continue;
    }
    if (ch === quote) {
      r.i++;
      return out;
    }
    // Inside a value these are not whitespace: a value wrapped inside a literal block would carry a newline
    // into the regex or string, so a deny could stop matching (invariant review 16). Write \n or \t instead.
    if (ch === "\t" || ch === "\n" || ch === "\r") {
      fail("a quoted value cannot contain a raw tab, newline or carriage return; keep it on one line");
    }
    out += ch;
    r.i++;
  }
  return fail("unterminated string");
}

function readPrimitive(r: Reader, raw = false): Primitive {
  r.ws();
  const ch = r.peek();
  if (ch === "'" || ch === '"') return readString(r, raw);
  const m = /^(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(r.s.slice(r.i));
  if (!m) return fail("expected a number, a quoted string, true, false or null");
  r.i += m[0].length;
  const t = m[0];
  if (t === "true") return true;
  if (t === "false") return false;
  if (t === "null") return null;
  const n = Number(t);
  if (!Number.isFinite(n)) return fail("number out of range");
  // An integer beyond 2^53 would be rounded and match a different value (code review 24).
  // Any whole value beyond 2^53, however written (1e16, 9007199254740993.0), is refused (invariant review 25).
  if (Number.isInteger(n) && !Number.isSafeInteger(n)) return fail("integer is too large to compare exactly");
  // A nonzero literal that underflows to 0 would mean something else (code review 26).
  if (n === 0 && /[1-9]/.test(t.split(/[eE]/)[0] ?? "")) return fail("number is too small to compare exactly");
  // At or beyond 2^52 a double holds no fraction, so a fractional literal there is rounded (invariant review 26).
  // A fractional literal there would be rounded; a whole number in exponent form (5e15) is exact if safe
  // (code review 28).
  if (!integralText(t) && Math.abs(n) >= 2 ** 52) return fail("number is too large to compare exactly");
  return n;
}

/** Whether a number literal's text names a whole number (`12`, `1.50e2`, `5e15`), whatever its form. */
function integralText(t: string): boolean {
  const m = /^-?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(t);
  if (!m) return false;
  // digits x 10^shift is the value; it is whole when shift >= 0 or the digits end in enough zeros (invariant
  // review 29: 45035996273704970e-1).
  const digits = `${m[1]}${m[2] ?? ""}`;
  const shift = Number(m[3] ?? "0") - (m[2] ?? "").length;
  const zeros = digits.length - digits.replace(/0+$/, "").length;
  return shift >= 0 || zeros >= -shift;
}

function readValue(r: Reader, raw = false): Primitive | Primitive[] {
  r.ws();
  if (r.peek() !== "[") return readPrimitive(r, raw);
  r.i++;
  const items: Primitive[] = [];
  r.ws();
  if (r.peek() === "]") {
    r.i++;
    return items;
  }
  for (;;) {
    items.push(readPrimitive(r));
    r.ws();
    const ch = r.peek();
    r.i++;
    if (ch === "]") return items;
    if (ch !== ",") fail("expected , or ] in a list");
  }
}

/** Parses a predicate. Throws an Error with a short message (no input echoed) when it is not valid. */
export function parsePredicate(source: string): Predicate {
  // A control character here is almost always a YAML double-quote escape (\b became a backspace), which
  // would load cleanly and never match (invariant review 4).
  // Tab, newline and carriage return are whitespace (code review 5).
  // Characters that display differently from how they behave are refused too: C1 controls, format characters
  // (bidi overrides, zero-width), line and paragraph separators, lone surrogates (code review 10).
  const control = [...source].find((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === "\t" || ch === "\n" || ch === "\r") return false;
    // Spaces other than the ASCII space (U+00A0 and the like) and characters that render blank are refused
    // too (invariant review 17); combining marks stay allowed, since many scripts need them.
    return (
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      /[\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Default_Ignorable_Code_Point}\u115F\u1160\u2800\u3164\uFFA0]/u.test(ch) ||
      (code !== 0x20 && /\p{Zs}/u.test(ch))
    );
  });
  if (control !== undefined) {
    const hex = (control.codePointAt(0) ?? 0).toString(16).padStart(4, "0");
    fail(
      `contains control or invisible character U+${hex}; write rules in single-quoted YAML, where \\b stays a regex word boundary (use single quotes)`,
    );
  }
  const r = new Reader(source);
  r.ws();
  const pathMatch = /^[^\s=!<>]+/.exec(source.slice(r.i));
  if (!pathMatch) fail("expected an argument path");
  // A leading dot roots the path at the arguments, so a parameter that is itself named `args` can be tested
  // deeply (`.args.env`; code review 26).
  const rooted = pathMatch[0].startsWith(".");
  const path = (rooted ? pathMatch[0].slice(1) : pathMatch[0]).split(".");
  if (!path.every((p) => IDENT.test(p))) fail("an argument path is names joined by dots");
  // Paths are relative to the arguments already; `args.amount` would never resolve (code review 2).
  // A single `args` is a tool parameter of that name, which some tools have (code review 12).
  if (!rooted && path[0] === "args" && path.length > 1) {
    fail(
      // No path echoed (code review 30).
      "argument paths are relative to args: drop the leading 'args.', or start with '.' for a parameter named args",
    );
  }
  r.i += pathMatch[0].length;
  r.ws();
  let op: PredicateOp | undefined = OPS.find((o) => source.startsWith(o, r.i));
  if (op) r.i += op.length;
  else {
    // A word operator may be followed by a space, a list or a quote (code review 3).
    const word = /^(in|matches)(?=[\s['"])/.exec(source.slice(r.i));
    if (!word) fail("expected an operator (== != > >= < <= in matches)");
    op = word[1] as PredicateOp;
    r.i += word[0].length;
  }
  // In a regex pattern \\ stays a regex-escaped backslash (code review 5).
  const value = readValue(r, op === "matches");
  // Literals must be in Unicode NFC, the form arguments are judged in: a non-NFC pattern or value could never
  // match (invariant review 28).
  const literalStrings = (Array.isArray(value) ? value : [value]).filter((x): x is string => typeof x === "string");
  if (literalStrings.some((x) => x !== x.normalize("NFC"))) {
    fail("a quoted value must be in Unicode NFC form (retype it rather than pasting it)");
  }
  r.ws();
  if (r.i !== source.length) fail("unexpected text after the value");
  if ([">", ">=", "<", "<="].includes(op) && typeof value !== "number") fail(`${op} needs a number`);
  if (op === "in" && !Array.isArray(value)) fail("in needs a list");
  // An empty list can never match (code review 24).
  if (op === "in" && (value as Primitive[]).length === 0) fail("in needs at least one value");
  if (op !== "in" && Array.isArray(value)) fail(`${op} cannot take a list`);
  if (op === "matches") {
    if (typeof value !== "string") fail("matches needs a quoted pattern");
    if (value.length > MAX_PATTERN_LENGTH) fail(`a pattern may be at most ${MAX_PATTERN_LENGTH} characters`);
    // RE2 (linear time): patterns run against arguments an agent controls, and a backtracking engine can be
    // stalled for seconds by `.*a.*b` on a long string (invariant reviews 2 and 3). RE2 also refuses
    // backreferences and lookarounds.
    // RE2 is linear in input times program size; large counted repeats make the program large enough to
    // block for seconds on a 10,000-character input, so they are capped (invariant review 4).
    let total = 0;
    for (const bound of countedRepeats(value)) {
      if (bound > MAX_REPEAT) fail(`a counted repeat may be at most {${MAX_REPEAT}}`);
      total += bound;
    }
    if (total > MAX_REPEAT_TOTAL) fail(`counted repeats in one pattern may add up to at most ${MAX_REPEAT_TOTAL}`);
    let regex: RE2JS;
    try {
      regex = RE2JS.compile(value);
    } catch {
      // Neutral: the cause may be a backreference, a lookaround, or RE2's own size limit (review round 6).
      return fail("not a pattern RE2 can compile (check the RE2 syntax; repeat sizes are limited)");
    }
    // The real bound on cost is the compiled program size (input x program): it catches escaped or nested
    // repeats that the count caps above miss (code review 5). Uses re2js's public programSize(); fails closed if it is missing (code review 7).
    const size = typeof regex.programSize === "function" ? regex.programSize() : undefined;
    if (size === undefined || size > MAX_PROGRAM_SIZE)
      fail("the pattern is too complex (its compiled program is too large)");
    return { source, path, op, value, regex, programSize: size as number };
  }
  return { source, path, op, value };
}

/**
 * The counts of `{n}`, `{n,}` and `{n,m}` repeats in a pattern. Escapes are skipped as units, including
 * `\x{...}`, `\p{...}` and `\P{...}`, whose braces are not repeats (review round 6).
 */
function countedRepeats(src: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") {
      const n = src[i + 1];
      if (n === "Q") {
        const end = src.indexOf("\\E", i + 2);
        i = end < 0 ? src.length : end + 1;
        continue;
      }
      if ((n === "x" || n === "p" || n === "P") && src[i + 2] === "{") {
        const close = src.indexOf("}", i + 3);
        i = close < 0 ? src.length : close;
      } else {
        i++;
      }
      continue;
    }
    // `{n}` inside a character class or a \Q...\E literal is not a repeat (code review 10).
    if (c === "[") {
      i = classEnd(src, i);
      continue;
    }
    if (c === "{") {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(src.slice(i));
      if (m) out.push(Math.max(Number(m[1]), m[2] ? Number(m[2]) : 0));
    }
  }
  return out;
}

/** The index of the `]` closing the character class that opens at `start`, or the end of the pattern. */
function classEnd(src: string, start: number): number {
  let i = start + 1;
  if (src[i] === "^") i++;
  if (src[i] === "]") i++;
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "[" && src[i + 1] === ":") {
      const end = src.indexOf(":]", i + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    if (c === "]") return i;
    i++;
  }
  return src.length;
}

function isPrimitive(v: unknown): v is Primitive {
  return v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

/**
 * Evaluates a predicate against call arguments: true, false, or undefined when it cannot be evaluated
 * (missing path, wrong type, string too long), which the caller resolves fail-closed (D3).
 */
export function evaluatePredicate(p: Predicate, args: unknown, budget?: MatchBudget): boolean | undefined {
  // A call with no `arguments` has no keys, like `{}` (code review 13).
  let v: unknown = args === undefined ? {} : args;
  // For == null and != null an absent key counts as null, so `api_key != null` reads "present and not
  // null" (code review 12). Any other comparison on an absent key cannot be evaluated (D3).
  // An `in` list holding null reads an absent key as null too (code review 18).
  const nullCheck =
    (p.value === null && (p.op === "==" || p.op === "!=")) ||
    (p.op === "in" && (p.value as readonly Primitive[]).includes(null));
  for (const key of p.path) {
    // Absent only under a null parent or an object without the key. A scalar or list parent is the wrong type
    // (it may be a JSON string a server parses), so the predicate cannot be evaluated (D3; invariant review 24
    // reverted code review 23).
    const absent = v === null || (typeof v === "object" && !Array.isArray(v) && !Object.hasOwn(v, key));
    if (absent && nullCheck) {
      v = null;
      break;
    }
    if (v === null || typeof v !== "object" || Array.isArray(v) || !Object.hasOwn(v, key)) return undefined;
    v = (v as Record<string, unknown>)[key];
  }
  // A string argument not in NFC cannot be evaluated (fail closed, D3): another Unicode form can neither dodge
  // a deny nor pass an allow-list as a value the upstream receives differently (code review 27, invariant
  // review 28). The check costs the string's length against the call budget; above MAX_MATCH_INPUT only an
  // exact match is definite.
  if (typeof v === "string" && p.value !== null) {
    const exact = Array.isArray(p.value) ? p.value.includes(v) : p.value === v;
    if (v.length > MAX_MATCH_INPUT) {
      if (!exact || p.op === "matches") return undefined;
    } else {
      if (budget) {
        if (v.length > budget.left) {
          budget.exhausted = true;
          return undefined;
        }
        budget.left -= v.length;
      }
      if (v !== v.normalize("NFC")) return undefined;
    }
  }
  switch (p.op) {
    case "==":
    case "!=": {
      // A different type cannot be compared (D3), except against a null literal ("is it null?"). A null
      // argument against a non-null literal cannot be compared either (invariant review 1).
      // Any present value can be compared with a null literal, objects and lists included (code review 10).
      if (p.value === null) return p.op === "==" ? v === null : v !== null;
      if (!isPrimitive(v)) return undefined;
      if (v === null || typeof v !== typeof p.value) return undefined;
      return p.op === "==" ? v === p.value : v !== p.value;
    }
    case ">":
    case ">=":
    case "<":
    case "<=": {
      if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
      const n = p.value as number;
      return p.op === ">" ? v > n : p.op === ">=" ? v >= n : p.op === "<" ? v < n : v <= n;
    }
    case "in":
      if (!isPrimitive(v)) return undefined;
      {
        const list = p.value as readonly Primitive[];
        // An argument of a type the list does not hold cannot be compared (D3; invariant review 1).
        const sameType = list.some((x) => (x === null ? v === null : v !== null && typeof x === typeof v));
        if (list.length > 0 && !sameType) return undefined;
        return list.some((x) => x === v);
      }
    case "matches":
      // Cost is about input length x program size; past the budget the predicate cannot be evaluated, which
      // fails closed (D3), so no single match can block the gate for long (review round 6).
      if (typeof v !== "string" || v.length > MAX_MATCH_INPUT) return undefined;
      {
        // The argument is NFC; its NFD form is the same text. Only one disagreement is unsafe: the decomposed form
        // matches but the NFC form does not (a pattern spelling the decomposed form, or a negated class a
        // decomposition slips through). Then the predicate cannot be evaluated: an auto rule does not match, and
        // a deny, draft or confirm rule matches uncertainly (D3). Otherwise the NFC result stands, so an NFC
        // pattern such as 'Zürich' matches its NFC value (code review 33, invariant review 34, code review 34).
        const nfd = v.normalize("NFD");
        const both = nfd !== v;
        const cost = (v.length + (both ? nfd.length : 0)) * (p.programSize ?? MAX_PROGRAM_SIZE);
        if (cost > MATCH_BUDGET) return undefined;
        // One call shares one budget across all its predicates (invariant review 7).
        if (budget) {
          if (cost > budget.left) {
            budget.exhausted = true;
            return undefined;
          }
          budget.left -= cost;
        }
        const onNfc = (p.regex as RE2JS).test(v);
        if (!both) return onNfc;
        return !onNfc && (p.regex as RE2JS).test(nfd) ? undefined : onNfc;
      }
  }
}
