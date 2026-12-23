// The one first-party script at `/ui/static/app.js` (M9b D1). It only enhances pages that already work without
// it: local and relative times, copy buttons, show or hide the token, confirm dialogs, live status while a draft
// runs, inbox keyboard shortcuts, closing menus, and no double submits. No inline script, no eval, no network
// beyond the same-origin state endpoint.

/** The script, served as an ES module. */
export const APP_JS = `
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const live = document.createElement("div");
live.className = "sr-only";
live.setAttribute("role", "status");
document.body.append(live);
const say = (t) => { live.textContent = ""; setTimeout(() => { live.textContent = t; }, 50); };

// Times: the server writes UTC; show the viewer's local time, and keep relative times fresh.
const abs = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const rel = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const UNITS = [["year", 31536e3], ["month", 2592e3], ["day", 864e2], ["hour", 36e2], ["minute", 60]];
function relative(ms) {
  const s = Math.round((ms - Date.now()) / 1000);
  if (Math.abs(s) < 45) return "just now";
  for (const [u, n] of UNITS) if (Math.abs(s) >= n) return rel.format(Math.round(s / n), u);
  return rel.format(Math.sign(s), "minute");
}
function times() {
  for (const t of $$("time[data-time]")) {
    const ms = Date.parse(t.getAttribute("datetime") || "");
    if (Number.isNaN(ms)) continue;
    const local = abs.format(ms);
    t.title = local;
    t.textContent = t.dataset.time === "abs" ? local : relative(ms);
  }
}
times();
setInterval(times, 30000);

// Copy buttons are hidden until the script can make them work.
for (const b of $$("button[data-copy]")) {
  b.hidden = false;
  b.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(b.dataset.copy || "");
      b.classList.add("done");
      say("Copied");
      setTimeout(() => b.classList.remove("done"), 1500);
    } catch { say("Copy failed. Select the text and copy it."); }
  });
}

// Show or hide the token.
for (const b of $$("button[data-reveal]")) {
  const input = document.getElementById(b.dataset.reveal || "");
  if (!input) continue;
  b.hidden = false;
  b.addEventListener("click", () => {
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    b.setAttribute("aria-pressed", String(show));
    const label = b.querySelector("span");
    if (label) label.textContent = show ? "Hide" : "Show";
    input.focus();
  });
}

// Confirm before a consequential submit, with a native dialog (never alert).
const dialog = document.getElementById("confirm");
for (const f of $$("form[data-confirm]")) {
  f.addEventListener("submit", (e) => {
    if (!dialog || f.dataset.confirmed === "1") return;
    e.preventDefault();
    document.getElementById("confirm-text").textContent = f.dataset.confirm || "";
    dialog.returnValue = "";
    dialog.showModal();
    dialog.addEventListener("close", () => {
      if (dialog.returnValue === "ok") { f.dataset.confirmed = "1"; f.requestSubmit(); }
    }, { once: true });
  });
}

// No double submits: unnamed submit buttons are disabled once their form is on its way.
document.addEventListener("submit", (e) => {
  const f = e.target;
  if (!(f instanceof HTMLFormElement) || e.defaultPrevented || f.method === "dialog") return;
  setTimeout(() => {
    if (e.defaultPrevented) return;
    f.setAttribute("aria-busy", "true");
    for (const b of $$("button:not([name])", f)) b.disabled = true;
  }, 0);
});

// Live status while a draft is approved or running: reload when it changes. Checks every 2 s, up to 60 checks;
// a hidden tab does not use up the budget, and coming back to the tab resumes. An ended session (401) reloads,
// so the sign-in page shows instead of a stale spinner.
const watch = document.querySelector("[data-live]");
if (watch) {
  let left = 60;
  let timer = 0;
  const schedule = () => { clearTimeout(timer); if (left > 0) timer = setTimeout(tick, 2000); };
  const tick = async () => {
    if (document.hidden) return;
    left--;
    try {
      const r = await fetch(watch.dataset.url, { headers: { accept: "application/json" }, credentials: "same-origin", cache: "no-store" });
      if (r.status === 401) { location.reload(); return; }
      if (r.ok) {
        const s = await r.json();
        if (s.status !== watch.dataset.status || String(s.revision) !== watch.dataset.revision) { location.reload(); return; }
      }
    } catch {}
    schedule();
  };
  document.addEventListener("visibilitychange", () => { if (!document.hidden) schedule(); });
  schedule();
}

// A page restored from the back/forward cache gets its buttons back.
window.addEventListener("pageshow", (e) => {
  if (!e.persisted) return;
  for (const f of $$("form[aria-busy]")) f.removeAttribute("aria-busy");
  for (const b of $$("button[disabled]")) b.disabled = false;
});

// Inbox shortcuts: j and k move through the list, / focuses search.
const list = document.querySelector("[data-list]");
document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const el = document.activeElement;
  if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
  if (e.key === "/") {
    const q = document.getElementById("q");
    if (q) { e.preventDefault(); q.focus(); }
    return;
  }
  if (!list || (e.key !== "j" && e.key !== "k")) return;
  const rows = $$("a.row", list);
  if (!rows.length) return;
  const i = rows.indexOf(el);
  const n = e.key === "j" ? Math.min(i + 1, rows.length - 1) : Math.max(i - 1, 0);
  e.preventDefault();
  rows[i === -1 ? 0 : n].focus();
});

// Menus close on Escape and on a click outside.
document.addEventListener("click", (e) => {
  for (const m of $$("details.menu[open]")) if (!m.contains(e.target)) m.open = false;
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  for (const m of $$("details.menu[open]")) { m.open = false; m.querySelector("summary").focus(); }
});
`;
