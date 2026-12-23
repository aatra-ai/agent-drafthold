// Components as pure functions from plain data to escaped `Html`; every value goes through `html`, so it is
// always text.
import { type IconName, icon } from "./design/icons.ts";
import { type Html, html } from "./escape.ts";
import type { FormField } from "./form.ts";
import { formatTime, relativeTime } from "./time.ts";

/** A colour role for chips, badges and callouts. */
export type Tone = "neutral" | "info" | "success" | "warning" | "danger";

/** A page heading with optional breadcrumb, secondary line and actions. */
export function pageHead(o: {
  readonly title: Html | string;
  readonly sub?: Html | string | null;
  readonly crumbs?: ReadonlyArray<readonly [string, string | null]>;
  readonly eyebrow?: Html | string | null;
  readonly chips?: Html | null;
  readonly actions?: Html | null;
}): Html {
  return html`${
    o.crumbs
      ? html`<nav class="crumbs" aria-label="Breadcrumb"><ol>${o.crumbs.map(([label, href]) =>
          href ? html`<li><a href="${href}">${label}</a></li>` : html`<li aria-current="page">${label}</li>`,
        )}</ol></nav>`
      : null
  }<div class="page-head"><div><h1>${o.title}</h1>${o.eyebrow ? html`<p class="eyebrow">${o.eyebrow}</p>` : null}${
    o.sub ? html`<p class="sub">${o.sub}</p>` : null
  }${o.chips ? html`<div class="chips">${o.chips}</div>` : null}</div>${o.actions ? html`<div class="row-flex">${o.actions}</div>` : null}</div>`;
}

/** A small coloured label. */
export function chip(text: string, tone: Tone, o: { readonly title?: string; readonly plain?: boolean } = {}): Html {
  return html`<span class="chip ${tone}${o.plain ? " plain" : ""}"${o.title ? html` title="${o.title}"` : null}>${text}</span>`;
}

/** A time: relative text, with the readable UTC time as its title (the script switches to local time). */
export function time(iso: string | null, now: Date, mode: "rel" | "abs" = "rel"): Html {
  if (!iso) return html`<span class="muted">—</span>`;
  const abs = formatTime(iso);
  return html`<time datetime="${iso}" title="${abs}" data-time="${mode}">${mode === "rel" ? relativeTime(iso, now) : abs}</time>`;
}

/** A long value shortened for display, with the full value on hover and a copy button (shown by the script). */
export function copyable(value: string, label: string, keep = 12): Html {
  const short = value.length > keep + 4 ? `${value.slice(0, keep)}…` : value;
  return html`<span class="copy"><code title="${value}">${short}</code><button type="button" class="icon-btn" data-copy="${value}" aria-label="Copy ${label}" hidden>${icon("copy")}</button></span>`;
}

/** A status message after an action; announced politely. */
export function flash(
  m: { readonly kind: "ok" | "err"; readonly text: string } | undefined,
  extra?: Html | null,
): Html | null {
  if (!m) return null;
  return html`<div class="callout ${m.kind === "ok" ? "success" : "danger"} flash" role="${m.kind === "ok" ? "status" : "alert"}">${icon(
    m.kind === "ok" ? "check" : "alert",
  )}<div><strong>${m.text}</strong>${extra ?? null}</div></div>`;
}

/** A coloured explanation box. */
export function callout(tone: Tone, title: string | Html, body?: Html | string | null, ic?: IconName): Html {
  const name: IconName =
    ic ?? (tone === "success" ? "check" : tone === "danger" || tone === "warning" ? "alert" : "info");
  return html`<div class="callout ${tone}">${icon(name)}<div><strong>${title}</strong>${body ? html`<p>${body}</p>` : null}</div></div>`;
}

/** What an empty list means and what to do. */
export function emptyState(title: string, text: string, action?: Html | null, ic: IconName = "inbox"): Html {
  return html`<div class="empty">${icon(ic)}<h2>${title}</h2><p>${text}</p>${action ?? null}</div>`;
}

/** A key-value list. */
export function kv(rows: ReadonlyArray<readonly [string, Html | string | null]>): Html {
  return html`<dl class="kv">${rows.map(([k, v]) => html`<dt>${k}</dt><dd>${v ?? html`<span class="muted">—</span>`}</dd>`)}</dl>`;
}

/** Tabs as links, with counts. */
export function tabs(
  label: string,
  items: ReadonlyArray<{
    readonly href: string;
    readonly label: string;
    readonly count?: number;
    readonly current: boolean;
  }>,
): Html {
  return html`<nav class="tabs" aria-label="${label}">${items.map(
    (t) =>
      html`<a href="${t.href}"${t.current ? html` aria-current="page"` : null}>${t.label}${
        t.count !== undefined ? html`<span class="count">${String(t.count)}</span>` : null
      }</a>`,
  )}</nav>`;
}

/** A pager: what is shown, a link to the first page, and the next page when there is one. */
export function pager(o: {
  readonly shown: string;
  readonly firstHref?: string | null;
  readonly nextHref?: string | null;
}): Html {
  return html`<nav class="pager" aria-label="Pages"><span>${o.shown}</span><span class="row-flex">${
    o.firstHref ? html`<a class="btn sm" href="${o.firstHref}">${icon("left")}First page</a>` : null
  }${o.nextHref ? html`<a class="btn sm" href="${o.nextHref}" rel="next">Next page${icon("right")}</a>` : null}</span></nav>`;
}

function valueHtml(v: unknown): Html {
  if (v === undefined) return html`<div class="val empty-val">not set</div>`;
  if (typeof v === "string")
    return v === "" ? html`<div class="val empty-val">empty text</div>` : html`<div class="val">${v}</div>`;
  return html`<div class="val code">${typeof v === "object" && v !== null ? JSON.stringify(v, null, 2) : String(v)}</div>`;
}

const show = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));

/** Arguments as a list of fields; with `before`, changed, added and removed fields are marked. */
export function fieldList(
  args: unknown,
  before?: unknown,
  descriptions: Readonly<Record<string, string>> = {},
  /** Field order, usually the tool schema's; other keys follow in their own order. */
  order: readonly string[] = [],
): Html {
  const now = (args && typeof args === "object" && !Array.isArray(args) ? args : {}) as Record<string, unknown>;
  const old =
    before && typeof before === "object" && !Array.isArray(before) ? (before as Record<string, unknown>) : null;
  const present = [...Object.keys(now), ...(old ? Object.keys(old).filter((k) => !Object.hasOwn(now, k)) : [])];
  const keys = [...order.filter((k) => present.includes(k)), ...present.filter((k) => !order.includes(k))];
  if (keys.length === 0) return html`<p class="muted">No arguments.</p>`;
  return html`<dl class="fields">${keys.map((k) => {
    const had = old !== null && Object.hasOwn(old, k);
    const has = Object.hasOwn(now, k);
    const changed = old !== null && has && had && JSON.stringify(old[k]) !== JSON.stringify(now[k]);
    const tag =
      old === null
        ? null
        : !has
          ? chip("Removed", "danger", { plain: true })
          : !had
            ? chip("Added", "success", { plain: true })
            : changed
              ? chip("Changed", "info", { plain: true })
              : null;
    return html`<div><dt><code>${k}</code>${tag}${descriptions[k] ? html`<span class="muted small">${descriptions[k]}</span>` : null}</dt><dd>${
      has ? valueHtml(now[k]) : html`<div class="val empty-val">removed</div>`
    }${
      (changed || !has) && old ? html`<p class="was"><span>Was</span><del>${show(old[k])}</del></p>` : null
    }</dd></div>`;
  })}</dl>`;
}

/** One form control from a schema field, with its label, hint and error wired for assistive tech. */
export function formControl(f: FormField, prefix = "f", error?: string): Html {
  const id = `${prefix}-${f.name}`;
  const hintId = `${id}-hint`;
  const errId = `${id}-err`;
  const kindHint =
    f.kind === "json"
      ? "JSON value"
      : f.kind === "integer"
        ? "Whole number"
        : f.kind === "number"
          ? "Number"
          : f.kind === "boolean"
            ? "Yes or no"
            : null;
  const hint = [f.description, kindHint, f.required ? null : "Leave empty to omit it"].filter(Boolean).join(" · ");
  const described = [hint ? hintId : null, error ? errId : null].filter(Boolean).join(" ");
  // No native "required": an empty value can be valid for the schema, and the server checks it (review M9b).
  const aria = html`${described ? html` aria-describedby="${described}"` : null}${error ? html` aria-invalid="true"` : null}`;
  const label = html`<label class="label" for="${id}"><code>${f.name}</code>${f.required ? null : html` <span class="opt">(optional)</span>`}</label>`;
  let control: Html;
  switch (f.kind) {
    case "enum":
    case "boolean": {
      const opts = f.kind === "enum" ? (f.options ?? []) : ["true", "false"];
      control = html`<select class="select" id="${id}" name="arg:${f.name}"${aria}>${f.required ? null : html`<option value="">Not set</option>`}${opts.map(
        (o) =>
          html`<option value="${o}"${o === f.value ? html` selected` : null}>${f.kind === "boolean" ? (o === "true" ? "Yes (true)" : "No (false)") : o}</option>`,
      )}</select>`;
      break;
    }
    case "json":
      control = html`<textarea class="textarea mono" id="${id}" name="arg:${f.name}"${aria} spellcheck="false">
${f.value}</textarea>`;
      break;
    case "text":
      // A single-line input would drop line breaks on submit (review M9), so multi-line text is a textarea.
      // Every textarea starts with a newline: the HTML parser drops one leading newline, so a value that
      // starts with one would otherwise come back changed.
      // Text is always a textarea (growing when single-line), so long values wrap in the narrow panel.
      control = html`<textarea class="textarea${f.value.includes("\n") ? "" : " grow"}" id="${id}" name="arg:${f.name}" rows="${f.value.includes("\n") ? "4" : "1"}"${aria}>
${f.value}</textarea>`;
      break;
    default:
      control = html`<input class="input mono" id="${id}" type="text" inputmode="decimal" name="arg:${f.name}" value="${f.value}"${aria}>`;
  }
  return html`<div class="field">${label}${control}${hint ? html`<span class="hint" id="${hintId}">${hint}</span>` : null}${
    error ? html`<span class="error-text" id="${errId}">${icon("alert")}${error}</span>` : null
  }</div>`;
}

/** A labelled text input or textarea for notes and reasons. */
export function textField(o: {
  readonly id: string;
  readonly name: string;
  readonly label: string;
  readonly optional?: boolean;
  readonly hint?: string;
  readonly multiline?: boolean;
  readonly required?: boolean;
  readonly type?: "text" | "url" | "password";
  readonly value?: string;
  readonly autocomplete?: string;
  readonly error?: string;
}): Html {
  const hintId = `${o.id}-hint`;
  const errId = `${o.id}-err`;
  const described = [o.hint ? hintId : null, o.error ? errId : null].filter(Boolean).join(" ");
  const attrs = html`${described ? html` aria-describedby="${described}"` : null}${o.required ? html` required` : null}${
    o.error ? html` aria-invalid="true"` : null
  }${o.autocomplete ? html` autocomplete="${o.autocomplete}"` : null}`;
  return html`<div class="field"><label class="label" for="${o.id}">${o.label}${o.optional ? html` <span class="opt">(optional)</span>` : null}</label>${
    o.multiline
      ? html`<textarea class="textarea" id="${o.id}" name="${o.name}"${attrs}>
${o.value ?? ""}</textarea>`
      : html`<input class="input" id="${o.id}" type="${o.type ?? "text"}" name="${o.name}" value="${o.value ?? ""}"${attrs}>`
  }${o.hint ? html`<span class="hint" id="${hintId}">${o.hint}</span>` : null}${
    o.error ? html`<span class="error-text" id="${errId}">${icon("alert")}${o.error}</span>` : null
  }</div>`;
}
