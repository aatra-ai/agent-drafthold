# @drafthold/ui

## 0.2.0

### Minor Changes

- 1dfc2d6: A tool that its server changed can be accepted again: the Changed tools page shows what is different since it was last accepted, and an approver accepts exactly that version.
- 68e64f2: M20: upstreams that need an OAuth sign-in. Set `auth: { mode: oauth, scopes: [...] }` and an approver connects the server on the new Connections page. The gate stores the sign-in encrypted and renews it. An approved write is never sent again after a 401 or 403, and a new sign-in cancels approvals that have not run. Run `drafthold migrate`: there is one new migration.

### Patch Changes

- 8beab8d: M18: the JSON, hashing, redaction, UI and audit-format code that other Aatra tools need now lives in `@aatra/core`, `@aatra/ui` and `@aatra/audit-format`. No change in behaviour.
- Updated dependencies [1dfc2d6]
- Updated dependencies [8beab8d]
- Updated dependencies [68e64f2]
  - @aatra/ui@0.1.0

## 0.1.0

### Minor Changes

- 7715260: M11: the reconciler. A draft whose outcome is unknown is checked with the upstream: the gate embeds a marker in the call and a per-tool probe searches for it. Found becomes `reconciled_succeeded`; an authoritative "not found" allows one retry with the same idempotency key; anything else goes to the human reconcile queue (API and UI: mark succeeded or failed, retry, abandon, each with a reason and audited). A sweep flags attempts stuck in flight, safely even if the old worker comes back.
- da87f3f: M16: release gate and hardening. `upstreams[].write_concurrency`; a smaller, pinned and scanned container image; OAuth protected resource metadata (RFC 9728) at `/.well-known/oauth-protected-resource`, named in the 401 challenge, when `auth.jwt` is set; the draft page shows what will run before the author's explanation, and says who wrote it.
- M17: a new look. Orange marks only the action that waits for you, agents' words are violet, and Drafthold has a logo. The gate reports its real version to MCP clients, to upstreams and in telemetry.
- ec0031c: M9: approval UI at `/ui`. Approvers sign in with their token (signed, HttpOnly, SameSite=Strict session cookie) and get an inbox, a draft page (risk badges, every revision with its args, hash and diff, comments, a timeline of audit events) with Approve as shown, Edit and approve (a form generated from the tool's schema), Request changes and Reject, plus audit (with chain verification) and reconcile pages. No JavaScript, strict CSP, CSRF tokens on every POST, and every agent or upstream string is escaped.
- 91904ca: M9b: approval UI rebuild. A design system with contrast-tested light and dark tokens, a component set, and every page rebuilt for WCAG 2.2 AA (checked by axe-core in CI): an inbox with state tabs, counts, filters and paging; a draft page that leads with what will run and one decision panel; the outcome with the tool's result and attempts; plain-language risk and activity; a reconcile queue with the last probe outcome; a filterable, paged audit log; sign-in that returns you to the page you asked for; a light, dark or system theme. One first-party script enhances pages that all work without it (CSP `script-src 'self'`).
