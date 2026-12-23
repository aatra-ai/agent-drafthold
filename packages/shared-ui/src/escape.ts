// HTML escaping for every page (M9 D2). One escape function and one template tag, so no page can forget.

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Escapes text for HTML element content and quoted attributes. */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ESCAPES[c] as string);
}

// Only values made by `html` are trusted; a look-alike object from parsed JSON is escaped like any other value.
const MADE = new WeakSet<object>();

/** Markup the `html` helper produced; never built from untrusted text directly. */
export interface Html {
  readonly __html: string;
}

function part(v: unknown): string {
  if (v === null || v === undefined || v === false) return "";
  if (Array.isArray(v)) return v.map(part).join("");
  if (typeof v === "object" && MADE.has(v)) return (v as Html).__html;
  return escapeHtml(typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v));
}

/** A template tag that escapes every interpolation except `Html` values; arrays are joined; null and false drop. */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Html {
  let out = strings[0] ?? "";
  for (let i = 0; i < values.length; i++) out += part(values[i]) + (strings[i + 1] ?? "");
  const h: Html = { __html: out };
  MADE.add(h);
  return h;
}

/** Wraps markup the caller built from constants only (never from input). */
export function trusted(markup: string): Html {
  const h: Html = { __html: markup };
  MADE.add(h);
  return h;
}
