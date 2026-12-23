// Components of the approval UI (M9b D3). Pure functions from plain data to escaped `Html`; every value from
// an agent, upstream or request goes through `html`, so it is always text.
import { chip, type Html, html, type IconName, icon, type Tone } from "@aatra/ui";
import { brandMark } from "./brand.ts";
import { type Risk, statusInfo } from "./text.ts";

/** The viewer's theme choice; "system" follows `prefers-color-scheme`. */
export type Theme = "system" | "light" | "dark";

/** What every signed-in page needs for its shell. */
export interface Chrome {
  readonly approverId: string;
  readonly tenantId: string;
  readonly csrf: string;
  readonly theme?: Theme;
  /** Drafts needing a decision and drafts needing reconciliation, for the nav counts. */
  readonly counts?: {
    readonly decide: number;
    readonly reconcile: number;
    readonly reconnect?: number;
    readonly held?: number;
  };
  /** Whether the tenant has upstreams that need a sign-in; without any, the Connections item is left out (M20). */
  readonly connections?: boolean;
  /** The current path, so the theme switch returns here. */
  readonly path?: string;
}

/** Which nav item a page belongs to. */
export type Section = "inbox" | "reconcile" | "tools" | "connections" | "audit" | null;

/** Two items show only when there is something in them, so most gates keep a short menu. */
const shown = (key: Section, chrome: Chrome, section: Section): boolean =>
  key === section ||
  (key === "connections" ? chrome.connections === true : key === "tools" ? (chrome.counts?.held ?? 0) > 0 : true);

const NAV: ReadonlyArray<[Exclude<Section, null>, string, string, IconName]> = [
  ["inbox", "/ui", "Inbox", "inbox"],
  ["reconcile", "/ui/reconcile", "Reconcile", "reconcile"],
  ["tools", "/ui/tools", "Changed tools", "alert"],
  ["connections", "/ui/connections", "Connections", "link"],
  ["audit", "/ui/audit", "Audit log", "audit"],
];

const THEMES: ReadonlyArray<[Theme, string, IconName]> = [
  ["system", "System", "monitor"],
  ["light", "Light", "sun"],
  ["dark", "Dark", "moon"],
];

function navCount(n: number | undefined, tone: Tone, what: string): Html | null {
  if (!n) return null;
  return html`<span class="count ${tone}" aria-label="${String(n)} ${what}">${String(n)}</span>`;
}

function header(chrome: Chrome, section: Section): Html {
  const counts = chrome.counts;
  return html`<header class="topbar"><div class="topbar-inner">
<a class="brand" href="/ui">${brandMark()}<span>Drafthold</span></a>
<nav class="nav" aria-label="Main">${NAV.filter(([key]) => shown(key, chrome, section)).map(
    ([key, href, label, ic]) =>
      html`<a href="${href}"${key === section ? html` aria-current="page"` : null}>${icon(ic)}<span>${label}</span>${
        key === "inbox"
          ? navCount(counts?.decide, "warning", "need a decision")
          : key === "reconcile"
            ? navCount(counts?.reconcile, "danger", "need reconciling")
            : key === "connections"
              ? navCount(counts?.reconnect, "danger", "need connecting")
              : key === "tools"
                ? navCount(counts?.held, "danger", "waiting for a review")
                : null
      }</a>`,
  )}</nav>
<div class="account"><details class="menu"><summary aria-label="Account and theme for ${chrome.approverId}">${icon("user")}<span>${chrome.approverId}</span>${icon("chevron")}</summary>
<div class="menu-panel">
<p class="who small">Signed in as <strong>${chrome.approverId}</strong><br><span class="muted">Tenant ${chrome.tenantId}</span></p>
<form method="post" action="/ui/theme"><input type="hidden" name="csrf" value="${chrome.csrf}"><input type="hidden" name="back" value="${chrome.path ?? "/ui"}">
<p class="label" id="theme-label">Theme</p>
<div class="seg" role="group" aria-labelledby="theme-label">${THEMES.map(
    ([t, label, ic]) =>
      html`<button name="theme" value="${t}" aria-pressed="${(chrome.theme ?? "system") === t ? "true" : "false"}">${icon(ic)}${label}</button>`,
  )}</div></form>
<form method="post" action="/ui/logout"><input type="hidden" name="csrf" value="${chrome.csrf}"><button class="btn ghost block">${icon("signout")}Sign out</button></form>
</div></details></div>
</div></header>`;
}

/** The document and app shell: skip link, header, main landmark, footer and the confirm dialog. */
export function layout(o: {
  readonly title: string;
  readonly chrome: Chrome | null;
  readonly theme?: Theme;
  readonly section?: Section;
  readonly body: Html;
  /** Sign-in and other bare pages skip the header. */
  readonly bare?: boolean;
}): Html {
  const theme = o.chrome?.theme ?? o.theme ?? "system";
  return html`<!doctype html>
<html lang="en"${theme !== "system" ? html` data-theme="${theme}"` : null}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="referrer" content="same-origin">
<title>${o.title} · Drafthold</title><link rel="icon" href="/ui/static/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/ui/static/app.css"><script type="module" src="/ui/static/app.js"></script></head>
<body><a class="skip" href="#main">Skip to content</a>
${o.chrome && !o.bare ? header(o.chrome, o.section ?? null) : null}
${
  o.bare
    ? html`<main id="main" class="auth" tabindex="-1">${o.body}</main>`
    : html`<main id="main" class="main" tabindex="-1">${o.body}</main>
<footer class="footer"><div class="footer-inner"><span>Drafthold · actions your agents propose, decided by people</span><span>Every decision is recorded in the <a href="/ui/audit">audit log</a>.</span></div></footer>`
}
<dialog id="confirm" aria-labelledby="confirm-title"><form method="dialog" class="card-body"><h2 id="confirm-title">Are you sure?</h2><p id="confirm-text"></p>
<div class="row-flex"><button class="btn" value="cancel">Cancel</button><button class="btn danger" value="ok" id="confirm-ok">Confirm</button></div></form></dialog>
</body></html>`;
}

/** A draft status as a chip. */
export function statusChip(status: string): Html {
  const s = statusInfo(status);
  return chip(s.label, s.tone);
}

/** The plain-language risk as a chip, with its explanation for hover and assistive tech. */
export function riskChip(r: Risk): Html {
  return html`<span class="chip ${r.tone} plain" title="${r.detail}">${icon(r.tone === "danger" ? "alert" : "info")}${r.label}<span class="sr-only">: ${r.detail}</span></span>`;
}
