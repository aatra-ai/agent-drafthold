# M9: Approval UI
Package: new `packages/ui` (pure rendering: pages, schema form, args diff, escaping), plus `packages/gate/src/ui` (the `/ui` routes, approver sessions, CSRF) mounted by `createGate`.
Requirements: AUD-6 (draft timeline on one page), DRAFT-7 UI part (reviewers see and edit exactly what will run), COMM-2 reviewer side (request changes with a comment), SEC (escaping of all agent and upstream text; CSRF; session cookies). COMM-1 (anchored comments) is v0.2. Gate invariants 7, 9, 12, 13.
V-tests fed: V3 UI part (edit 500 → 50 and approve; the page shows both hashes), V13 reviewer part (request changes, then approve revision 2).

Branch `m09-ui`, cut from `m08-decisions` (M6 to M8 not yet committed).

## Purpose
Give approvers a browser page for each draft behind the approval link: what the agent asked for, from which tool, with what risk, how it changed across revisions, and buttons to approve (optionally after editing), reject or ask for changes. Everything an agent or upstream wrote is shown as text, never as markup.

## Decisions (mine, for later review)
| # | Decision | Reason |
|---|---|---|
| D1 | **Server-rendered HTML, no JavaScript.** Plain forms post to the gate; pages set `Content-Security-Policy: default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`. One CSS file at `/ui/static/app.css` | HLD 5.6 "no SPA build"; no script means no script injection |
| D2 | **Escaping**: every value is rendered through one `escapeHtml` (`& < > " '`) inside a tagged-template helper that escapes every interpolation unless it is a value the helper itself produced. JSON args are pretty-printed and then escaped. Links are built only from draft ids that pass `isDraftId` | The plan's "escaping of all agent text" |
| D3 | **Login**: `GET/POST /ui/login` takes an approver token (M8 credential) and sets a session cookie `dh_session` = base64url(payload) + "." + HMAC-SHA256, keyed from the keyring by HKDF (`info: "agent-drafthold/ui-session"`), payload `{ t: tenant, a: approver, exp }`, 8 h. Flags: `HttpOnly`, `SameSite=Strict`, `Path=/ui`, `Secure` when `public_url` is https. The approver must still be in config at each request (removing one ends its sessions). `POST /ui/logout` clears it. OIDC login is later | HLD 5.2 v0.1 "local" approver credential; no server-side session table needed |
| D4 | **CSRF**: every POST needs a hidden `csrf` field equal to HMAC(session cookie value, `"csrf"`), and an `Origin` that is `public_url`'s origin when present. Login is protected by SameSite plus the Origin check | Cookies are sent automatically; bearer API calls (M8) are not affected |
| D5 | **Pages**: `/ui` inbox (tabs: pending, changes requested, approved, all; columns: draft, tool, agent, user, age, decide by); `/ui/d/:id` detail; `/ui/audit` (the tenant's latest 200 events, optional `draft` filter, and a "verify chain" result from M2 `verifyChain`); `/ui/reconcile` (drafts in `unknown`, empty until M10/M11). A draft of another tenant is 404 | HLD 5.6 views |
| D6 | **Detail page** (AUD-6): tool, upstream, side-effect class and the upstream annotations as risk badges (destructive, open world, read-only, idempotent; "changed since draft" when the fingerprint differs); agent, user, run, rule, status, decide by; every revision with its author, args hash and args; the diff of each revision against the previous one; the timeline (audit events with this draft id, oldest first, plus comments); and, while decidable, the decision forms | One page for the whole story |
| D7 | **Schema form**: top-level properties of type string (text, or a select for `enum`), number, integer and boolean (a select true/false) become fields, prefilled from the current revision; anything else (object, array, unions, `$ref`) becomes a JSON textarea for that property. Submitted values are coerced by type (`""` for an optional field means absent); a value that cannot be coerced is a 422 shown on the page. The result goes to M8's `decide` as `args_final`, which validates against the schema | Plan: "form generation from `inputSchema`" |
| D8 | **Diff**: `diffArgs(before, after)` walks both JSON values and returns `{ path (JSON pointer), kind: added \| removed \| changed, before?, after? }`, sorted by path; arrays compare by index | Plan: "diff renderer" |
| D9 | *(Changed in review:)* two approve forms: **Approve as shown** sends no `args_final`; **Edit and approve** (pending only) sends `args_final` only when the parsed args differ from the current revision. Multi-line strings render as a textarea (CRLF normalised to LF); a value a field cannot give back unchanged is shown as JSON. **Decisions** go through M8's `decide` (same binding, SoD, exactly-once). The `decision_id` is a hidden field minted when the page renders (random), so a double submit of one page is one decision. After the POST the page redirects (303) to the detail page with a fixed status message | Reuse M8; V4 for browsers |
| D10 | **Tests**: unit tests for escaping, form generation and parsing, and the diff; integration tests drive the routes over HTTP with real cookies and forms. **Playwright is not added** (it needs a browser download); the brief's Playwright cases are covered at the HTTP level, and the page is checked by eye in a real browser at the end | Keep the dependency set small |

## Public interface
```ts
// packages/ui
export function escapeHtml(s: string): string;
export interface Html { readonly __html: string }
export function html(strings: TemplateStringsArray, ...values: unknown[]): Html;
export interface FormField { name: string; label: string; kind: "text" | "number" | "integer" | "boolean" | "enum" | "json"; required: boolean; value: string; options?: string[]; description?: string }
export function schemaFields(schema: unknown, args: Record<string, unknown>): FormField[];
export function parseFields(fields: FormField[], form: Record<string, string>): { ok: true; args: Record<string, unknown> } | { ok: false; field: string; message: string };
export interface DiffEntry { path: string; kind: "added" | "removed" | "changed"; before?: unknown; after?: unknown }
export function diffArgs(before: unknown, after: unknown): DiffEntry[];
export function loginPage(...): Html; export function inboxPage(...): Html; export function draftPage(...): Html; export function auditPage(...): Html; export function reconcilePage(...): Html;
export const APP_CSS: string;
// packages/gate/src/ui
export function mountUi(app: Hono, deps: UiDeps): void;
```

## Invariants
1. No agent or upstream text reaches a page unescaped; pages run no script (CSP) (SEC).
2. Only an approver session reaches `/ui` pages other than login; every POST carries a valid CSRF token (gate invariant 9).
3. A decision from the UI is an M8 decision: same binding, SoD and exactly-once (gate invariant 7).
4. An approver sees only its tenant's drafts and audit (gate invariant 12).
5. Session cookies are HttpOnly, SameSite=Strict, signed, expiring, and invalid once the approver leaves config.

## Acceptance cases
| # | Given | When | Then | Layer |
|---|---|---|---|---|
| 1 | Strings with `<script>`, quotes, `&` | `escapeHtml`, `html` | escaped; nested `html` values not double-escaped; arrays joined | unit |
| 2 | A schema with string, enum, integer, number, boolean, object and array properties | `schemaFields` | the right kinds, required flags, prefilled values | unit |
| 3 | Form values | `parseFields` | coerced; empty optional omitted; bad integer or JSON is an error naming the field | unit |
| 4 | Two JSON values | `diffArgs` | added, removed, changed by pointer; nested; arrays; no entries when equal | unit |
| 5 | No session | any `/ui` page | 303 to `/ui/login`; static CSS is public | int |
| 6 | Login with an approver token; with an agent token; with nothing | `POST /ui/login` | cookie with the flags and 303 to `/ui`; 401 page twice; no token echoed | int |
| 7 | A forged, expired or tampered cookie; an approver removed from config | a page | treated as no session | int |
| 8 | A session | `/ui` | the tenant's pending drafts only; tabs filter | int |
| 9 | A draft whose args, title and tool description hold markup | detail page | shown escaped; CSP and security headers set | int |
| 10 | **V3 UI part**: transfer `{ amount: 500 }` | edit amount to 50 in the form and approve | approved at revision 2; the page shows both revisions, the diff `/amount 500 → 50` and both hashes | int |
| 11 | **V13 reviewer part** | request changes with a comment; the agent revises; approve revision 2 | timeline shows created, changes requested, revised, approved; comments shown | int |
| 12 | A POST without or with a wrong CSRF token, or a foreign Origin | decision or logout | 403; nothing changes | int |
| 13 | The same page's form submitted twice | approve | one decision (M8 replay) | int |
| 14 | Another tenant's draft id | detail, decision | 404 | int |
| 16 | *(review)* A draft with multi-line text and an empty optional field | approve as shown; the edit form submitted unchanged (CRLF) | approved at revision 1, no new revision | int |
| 17 | *(review)* A draft in `blocked_tool_changed` | approve as shown from the page | re-confirmed (`approved`); no edit form offered | int |
| 15 | A session | `/ui/audit`, `/ui/reconcile` | the tenant's events with a chain verify result; the unknown-draft list | int |

## Out of scope
OIDC login and passkey step-up; anchored comments (COMM-1, v0.2); remediation metadata and last-N run calls on the detail page (M10/M11 data); live updates; Playwright and the cassette client matrix (M16).

## Review log
One combined round (code review at medium plus the invariant reviewer). Fixed findings got a failing test first. Process note: the routes were written before their integration tests; the tests were run once with the UI unmounted (11 of 11 failed) before running green.

- **R1 (both, important), fixed:** the approve form always sent `args_final`, so a lapsed or tool-changed draft could never be approved from the page (M8 refuses `args_final` outside `pending`). Now "Approve as shown" sends none, and the edit form is only offered while pending. Test M9-17.
- **R2 (both, important), fixed:** "approve as shown" could silently change args: a text input drops line breaks, an empty optional field read back as absent, a non-integer in an integer field or an enum value outside its options could not round-trip. Now: an unchanged form is never an edit (hash compare), multi-line text is a textarea, and values a field cannot give back exactly are shown as JSON. Tests M9-16 and two unit tests.
- **R3 (code review, important), fixed:** the inbox and reconcile lists ran the full detail read (decryption, comments, catalog) per row. Now one `getDraft` per row and `draftSummary`.
- **Found while fixing:** the numeric `inputmode` attribute was an interpolated string, so `html` escaped it into broken markup; now literal. And M9-7's tampered MAC was a no-op 1 time in 64 (replacing the first character with `x`); it now always changes it.
- **Nits fixed:** an audit filter that is not a draft id shows nothing (not everything); a `__proto__` key survives the form; the HKDF info string in D3 now matches the code.
- **Recorded (Low):** an unparsable field redirects with a generic message rather than re-rendering with the submitted values (D7 said 422 on the page); logout clears only the browser cookie, so a copied cookie lives until its 8 h expiry, and rotating an approver's token does not end sessions; a POST without `Origin` relies on CSRF (and login on SameSite); badges, description and schema on the detail page come from the current catalog definition, not the one at draft time (the "tool changed" badge says so); M9-15 checks a tool name, not every audit row, for tenant filtering; no Playwright (D10); the visual check in a real browser was not done (the Chrome extension was not connected).

## DoD
- [x] every case has a named test
- [x] pnpm check and pnpm test:int green
- [x] both reviews clean or reasoned
- [x] no skipped tests, no TODO without an issue
- [x] exported types have TSDoc
- [x] traceability updated, V-tests present
- [x] model-facing text passes the wording rule
- [x] changeset added
