# M9b: Approval UI rebuild
Package: `packages/ui` (design system, components, pages, the first-party script), `packages/gate/src/ui` (routes, data for the new views).
Requirements: AUD-6 (one page tells the whole story), DRAFT-7 UI part (reviewers see and edit exactly what will run), COMM-2 reviewer side, DUR-11 human queue (M11 D8: last probe outcome), SEC (escaping, CSRF, CSP). Gate invariants 7, 9, 12, 13, 14.
V-tests kept green: V3 UI part, V13 reviewer part (M9 cases), plus every M9, M11 and M13 UI test.

Branch `m9b-ui`, cut after M13 (committed as 3189224) plus the Referrer-Policy fix.

## Purpose
The approver is the one human in the loop, often deciding in seconds on a phone, so the UI must make the right decision easy and the wrong one hard: what will run, why, how risky it is, and what happens next, before any id or hash. Rebuild every page on a small design system that meets WCAG 2.2 AA and the conventions people expect from a good open-source tool, without adding a framework or a build step.

## Audit of the current UI (25 Nov 2026, real browser, demo data)
From the approver's point of view, worst first:
1. **The decision is at the bottom of a long page** (about 2,500 px): metadata, the tool description, every revision as raw JSON, then four separate forms, each with its own reason box. You scroll past everything to act, and four look-alike forms invite the wrong click. Reject has no confirmation.
2. **"What will run" is raw JSON** with escaped quotes (`\"quoted\"`), and it sits under ids and hashes. The agent's rationale, which is stored with every revision, is not shown.
3. **After approval, nothing shows the outcome.** The page doesn't show the upstream result, an error or the attempt history; you have to read the audit log.
4. **Timestamps are raw ISO UTC** (`2026-11-25T12:06:06.738Z`) everywhere. Nothing says "in 2 days", "overdue" or local time. `decide_by` urgency is invisible.
5. **The inbox rows are ids, not work.** Every row reads `tracker__create_issue · pending · claude`, so the drafts can't be told apart without opening each one. Tabs have no counts, there's no filter or paging (it silently stops at 200), and the rows aren't clickable apart from the id.
6. **Accessibility:** visited links turn the browser default purple on the dark background (about 2:1 contrast). There's no visible focus style, no skip link, no table captions or header scope, and no error summary linked to its field. Labels like "title *" have no explanation.
7. **The jargon is the model's, not the user's:** `write-non-idempotent`, `open world`, `/body`, `args hash`, `draft.changes_requested`, `system demo-worker`.
8. **The audit log is dominated by payload JSON.** There's no filter by event or actor, and no paging.
9. **The reconcile queue is a bare list** with no age, no explanation and no last probe outcome (M11 D8 Low).
10. **The sign-in page** is a small card offset to one side, with no product mark, no explanation of where a token comes from, and no way to return to the page that sent you there.
11. **No identity:** no logo, no favicon, and the navigation has no active state or counts.

## Decisions (mine, for later review)
| # | Decision | Reason |
|---|---|---|
| D1 | **Still server-rendered, no framework, no build step.** Every page and action works with JavaScript off. One first-party ES module `/ui/static/app.js` (< 8 KB) only enhances: local and relative times, copy buttons, show or hide the token, confirm dialogs (native `<dialog>`, never `alert`), keyboard shortcuts on the inbox, and live status while a draft executes. CSP adds `script-src 'self'` only: no inline script, no `eval`, no third party. All agent and upstream text still goes through `html` escaping (M9 D2). This replaces M9 D1's "no JavaScript": the injection protection comes from CSP plus escaping, and both stay | Users expect live status and local times; nothing depends on the script |
| D2 | **Design system in `packages/ui/src/design`:** tokens as CSS custom properties (a neutral scale; accent; semantic success, warning, danger and info, each with a text-safe and a surface shade; a 4 px spacing scale; a 1.2-ratio type scale; radii; focus ring). Light and dark from `prefers-color-scheme`, plus a manual Light, Dark or System switch kept in a cookie (no JS needed). System font stack with `ui-monospace` for values (no font download, self-hosting friendly). Icons are inline SVG constants (no external `<use>`, so nothing for CSP to load). Every text and token pair is checked at ≥ 4.5:1 (≥ 3:1 for large text and UI borders) by a unit test | One look everywhere; contrast proven, not eyeballed |
| D3 | **Components** (pure functions returning `Html`, each with a unit test): app shell (skip link, header with logo, nav with active state and counts, theme switch, account menu), page header, status chip, risk badge with a plain-language explanation, field list (an args viewer), inline diff, timeline, disclosure, tabs with counts, filter bar, keyset pager, empty state, flash message (`role="status"`), form controls with hint and error text linked by `aria-describedby`, error summary, confirm dialog, key-value list, copyable id (shortened with the full value in a title and copy), relative time (`<time datetime>`, server-rendered human UTC fallback) | Consistent pages; testable in isolation |
| D4 | **Standards:** WCAG 2.2 AA (contrast, visible focus, 24×24 px targets, keyboard-only flows, landmarks, one `h1`, labelled controls, error summary, reflow at 320 px and 200% zoom, `prefers-reduced-motion`). Semantic HTML first, ARIA only where HTML lacks it. Every page is checked by **axe-core 4.14.0** (released 5 Oct 2026) in **jsdom 30.1.3** (15 Oct 2026, matching `@types/jsdom` 30.0.0) as dev dependencies, with zero violations allowed | A measurable bar, enforced in CI |
| D5 | **Plain language:** side-effect classes and tool hints become short labels with a one-line explanation (for example `write-non-idempotent` becomes "Changes data · not safe to repeat"). Hints from the upstream are labelled "the tool says", because they are unverified. Audit events become sentences ("claude created this draft under rule default", "You requested changes"), with the raw event name and payload one click away. JSON pointers become field names. The model-facing wording rule still applies to anything an agent reads; the UI never says "guaranteed", "secure" or "prevents" | People decide on meaning, not identifiers |
| D6 | **Inbox `/ui`:** tabs Needs decision (pending, approval lapsed, blocked on a tool change), Changes requested, In progress (approved, executing), Needs reconcile (unknown), Done, All, each with a count. Each row is one link: tool display name and upstream, a one-line summary from the args (the first short string field such as `title`, `subject`, `name` or `message`, escaped and truncated), the risk badge, the agent and user, the age, and a due countdown (overdue in danger, under 25% of the window left in warning). A filter by agent, tool and text (the text matches the draft id, tool, agent, user and run; args are encrypted at rest, so they are not searched). Sorted by due date then age, 50 per page with a keyset pager. Empty states say what the tab means and what to do. On narrow screens rows stack | Triage at a glance |
| D7 | **Draft page `/ui/d/:id`:** a page header (tool, upstream, status chip, risk badge, due countdown); then two columns at ≥ 1024 px, stacked below that. **Main column:** "What will run" (the latest revision as a field list; each changed field marked against the previous revision, with the old value shown on hover or disclosure; the agent's rationale beside it), "Conversation" (revisions and comments in one thread, older revisions collapsed), "Outcome" (once executed: the result content rendered as text with structured JSON collapsible, or the error, or the unknown explanation; and the attempts), then "Activity" (the timeline sentences). **Side column (sticky):** the decision panel, then the details (agent, user, run, rule, upstream, created, decide by, the full ids and args hash as copyable values), then the upstream's tool description, labelled unverified. | Act without scrolling; the story stays one page (AUD-6) |
| D8 | **Decision panel:** one primary action, **Approve** (binds exactly the revision shown, and says which). Secondary actions: **Edit, then approve** (opens the schema form in place, with each field's description, type and required hint), **Request changes** (a comment is required) and **Reject** (danger; the reason is optional; confirmed by a dialog with JS, or by a second step without it). Only one action is expanded at a time (`<details>` groups, so this works without JS). Each form keeps its own `decision_id` (M9 D9 exactly-once is unchanged). A decided or executing draft shows the state and what happens next instead of the panel. After a decision the flash offers "Next draft needing a decision" | One clear primary action; a deliberate path for the rest |
| D9 | **Reconcile:** the queue `/ui/reconcile` lists each unknown draft with its age, tool, attempts, the last probe outcome and its time, and a one-line "what this means". The draft page's reconcile form is four radio cards, each saying its consequence (Mark succeeded: "Record that it ran; nothing is sent"; Retry: "Send it once more with the same idempotency key"; and so on), plus a required reason and an optional evidence link | Closes M11 D8; a person makes the call with the facts |
| D10 | **Audit `/ui/audit`:** the chain check as a banner that explains what it proves; filters by draft, event type and actor; a keyset pager; each event a sentence with its payload collapsed. A draft link goes to the draft page | Readable, still complete |
| D11 | **Sign-in:** a centered card with the product mark, one line on what the tool does, where a token comes from ("your operator's config, `approvers[].auth`"), show or hide, and an inline error linked to the field. `?next=` returns to the requested `/ui` page after sign-in (only same-site `/ui` paths are accepted; anything else goes to `/ui`). Sign-out lands on sign-in with "You are signed out" | The first screen sets the bar |
| D12 | **Error pages** (401, 403, 404, 409, 500): the app shell when signed in, a title, a plain explanation, and the next step. No request text is echoed (M9 D9 fixed messages) | Dead ends become directions |
| D13 | **Live status:** while a draft is approved or executing, the script polls `GET /ui/d/:id/state` (session only; it returns `{status, revision}`) every 2 s for up to 2 minutes, and reloads the page when the status changes. Without JS there's a Refresh link | See the result without guessing |
| D14 | **Testing:** unit tests per component and page (structure, escaping, labels); axe-core on every page in each state (light theme markup, since contrast is tested on the tokens); the contrast test on the tokens; HTTP integration tests for routes, filters, the pager, `next`, the theme cookie and the state endpoint. All M9, M11 and M13 UI tests stay as they are, except where markup they parse changes (each such change is listed in the review log). A visual check in a real browser at 1440, 768 and 375 px, in light and dark, is recorded in the review log. Playwright is still not added (M9 D10) | Behaviour and accessibility in CI; looks checked by eye |

## Public interface
```ts
// packages/ui
export * from "./design/tokens.ts";          // TOKENS, contrast(), APP_CSS
export * from "./components/*.ts";           // shell, chip, riskBadge, fieldList, diffInline, timeline, pager, emptyState, flash, field, errorSummary, copyable, time
export function loginPage(o: LoginView): Html;
export function inboxPage(o: InboxView): Html;
export function draftPage(o: DraftView): Html;
export function reconcilePage(o: ReconcileView): Html;
export function auditPage(o: AuditView): Html;
export function errorPage(o: ErrorView): Html;
export const APP_JS: string;                 // served at /ui/static/app.js
export const FAVICON_SVG: string;            // served at /ui/static/favicon.svg
export function riskOf(sideEffectClass: string, annotations: Record<string, unknown>): { label: string; detail: string; tone: Tone; hints: string[] };
export function eventSentence(e: EventView, me: string): string;
export function summaryOf(args: unknown, schema: unknown): string | null;
```

## Invariants
1. No agent or upstream text reaches a page unescaped; no inline or third-party script runs (CSP `script-src 'self'`); every page and action works with JavaScript off (SEC).
2. Only an approver session reaches `/ui` pages other than sign-in and static files; every POST carries the CSRF token and a same-origin Origin (gate invariant 9).
3. A UI decision is an M8 decision: the same binding to the revision shown, separation of duties, and exactly-once (gate invariant 7).
4. An approver sees only its tenant's drafts, counts and audit (gate invariant 12).
5. The UI never says a draft ran before it did, and the outcome shown is the stored outcome (gate invariant 14).
6. `next` only redirects within `/ui` (no open redirect).

## Acceptance cases
| # | Given | When | Then | Layer |
|---|---|---|---|---|
| 1 | The token pairs | contrast check | every text pair ≥ 4.5:1 and every UI border ≥ 3:1, in light and dark | unit |
| 2 | Every component with hostile text (`<script>`, quotes, `&`) | render | escaped; labels and `aria-describedby` wired | unit |
| 3 | Each side-effect class and hint set | `riskOf` | plain label, explanation and tone; hints marked as the tool's own claim | unit |
| 4 | Each audit event | `eventSentence` | a sentence with the actor ("You" for the viewer); an unknown event falls back to its name | unit |
| 5 | Args and schemas | `summaryOf` | the first short string field by preference order; truncated; null when none | unit |
| 6 | Every page in each state (empty, full, error, each draft status) | axe-core in jsdom | zero violations | unit |
| 7 | Every page | render | one `h1`, a skip link to `main`, the header nav with the current page marked `aria-current` | unit |
| 8 | A session; drafts in every status | `/ui` tabs | right membership and counts; tenant-only counts | int |
| 9 | 120 drafts; a filter by agent, tool and text | `/ui` | 50 per page, the pager reaches all, filters combine; text matches ids, tool, agent, user and run | int |
| 10 | A pending draft with a rationale and two revisions | draft page | "What will run" shows the latest args as fields, marks the changed fields, shows the rationale; the decision panel sits before the activity section in source order | int |
| 11 | Approve, edit-approve, request changes, reject from the new forms | POST | the same M8 decisions as before (V3, V13 and M9 cases still pass) | int |
| 12 | A succeeded, a failed and an unknown draft | draft page | the stored result, the error, the unknown explanation with the reconcile cards; never "executed" before it is | int |
| 13 | An executing draft | `GET /ui/d/:id/state` | `{status, revision}` with a session; 303 to sign-in without; another tenant's id is 404 | int |
| 14 | `/ui/d/x` without a session | sign in | lands on `/ui/d/x`; `next=https://evil.example` or `//evil` lands on `/ui` | int |
| 15 | The theme switch | POST | sets the cookie (CSRF-checked); pages render with `data-theme`; System clears it | int |
| 16 | The headers | any page | CSP with `script-src 'self'` and no `unsafe-inline`; the rest as M9 plus the Referrer-Policy fix | int |
| 17 | An unknown draft with probe rows | reconcile queue | age, attempts, the last probe outcome and its time | int |
| 18 | Audit filters by event and actor; more than one page | `/ui/audit` | filtered, paged, chain banner | int |
| 19 | 404, 403 and 500 | the error pages | the shell, a next step, no echo | int |

## Out of scope
OIDC sign-in (deferred since M9); anchored comments (COMM-1, v0.2); a delivery-log page (M12 Low, later); internationalisation (strings stay in one module so it can come later); Playwright visual tests.

## Review log
One combined round (code review at medium plus the invariant reviewer), plus a visual and keyboard check in a real browser. Fixed findings got a test.

- **Visual check (Chrome, 1440 and 390 px, light and dark), fixed:** opening "Edit, then approve" stretched the shared grid row and left a gap under "What will run" (the side column now flows into a flexible row); single-line edit inputs clipped long values in the narrow panel (text fields are growing textareas now); the "Needs decision" banner repeated the decision panel (dropped for pending, and the panel says "Nothing has run yet"); "Succeeded" showed three times (the side card and the outcome banner now appear only when they add something); filter rows misaligned under hints; the hidden skip link's shadow showed in the corner; spacing on sign-in and under the audit banner. Field order: stored schemas lose their key order (Postgres `jsonb`), so required fields come first. No horizontal scroll at 390 px; the decision follows "What will run" on a phone.
- **R1 (both, important), fixed:** the inbox pager could skip drafts. The cursor kept a millisecond JS Date while `created_at` has microseconds. The key is now read as full-precision text in SQL. Test M9b-20 (mutation-checked: reverting the fix fails it).
- **R2 (code review, important), fixed:** one draft whose args could not be decrypted made the whole inbox fail. It now shows no summary. Test M9b-21.
- **R3 (code review, important), fixed:** the filter options scanned every draft twice per inbox load. They now come from configuration (agents) and the tool catalog. M9b-22 checks the options (it passed before too; this was a cost fix).
- **R4 (invariant review), fixed:** errors under `/ui` returned plain text "Internal error". They now get a page with a next step, the security headers and no error text. Test M9b-19b.
- **R5 (code review), fixed:** the live-status endpoint redirected an ended session to sign-in HTML, so polling stalled silently and a later sign-in could land on JSON. It now answers 401 JSON and the script reloads. **Test change:** M9b-13 expects 401 instead of 303 (my own test from this module).
- **Nits fixed:** polling no longer spends its budget while the tab is hidden and resumes on return; buttons come back on a back/forward-cache restore; edit fields carry no native `required` (an empty value can be valid, the server checks); the theme switch no longer replays the one-time decision message (M9b-23); the queue says "No automatic check has run yet" instead of claiming none is configured; the summary truncates by character, not UTF-16 unit. Tests strengthened: `aria-describedby` targets exist on every page, text search by agent and tool, probe time shown, the actor filter cannot pass on an empty list; two tests renamed to the case they cover.
- **Rejected (reasoned):** "Reject has no second step without JavaScript" (invariant review, low). Without the script, Reject is still two deliberate steps (open the Reject panel, then press "Reject draft"), and rejecting cannot run anything. The brief's D8 wording is the intent; the dialog adds a third step with JS.
- **Test changes to earlier modules (markup only, explained in place):** M9-5 (a deep page's sign-in redirect carries `next`), M9-10 (the change is marked on the field instead of a diff table; both revision hashes are still on the page), M9-16 (the textarea has a hint and a guard newline).
- **Recorded (Low):** the reconcile queue stops at 200 rows with no pager; the tab counts query scans the tenant's drafts (indexed by tenant); the gate does not yet record `_meta["ai.aatra.gate/rationale"]` from the call, so "Why, in the agent's words" shows only when a rationale is stored; the browser extension used for the visual check injects an inline style that CSP blocks (not from these pages: no element has a `style` attribute).

## DoD
- [x] every case has a named test
- [x] pnpm check and pnpm test:int green
- [x] both reviews clean or reasoned, plus the visual and keyboard check
- [x] no skipped tests, no TODO without an issue
- [x] exported types have TSDoc
- [x] traceability updated (AUD-6, DRAFT-7, M11 D8)
- [x] UI text passes the wording rule
- [x] changeset added
