# M18: shared packages
Packages: `packages/shared-core` (`@aatra/core`), `packages/shared-ui` (`@aatra/ui`), `packages/shared-audit-format` (`@aatra/audit-format`).
Requirements: none of Drafthold's own; behaviour must not change.

Branch `m18-shared`, cut from `main` at v0.1.0.

## Purpose
PR Desk and Agent Browser need the same hashing, masking, approval look and audit format. They should use one copy.

## Decisions
| # | Decision | Reason |
|---|---|---|
| D1 | **Shared packages live here** and Drafthold uses them through `workspace:*` | One owner per contract; the release gate checks every change to them |
| D2 | **The line is drawn at Drafthold's words.** Shared: escaping, tokens, CSS, icons, generic components, forms, diff, times. Kept: the mark, statuses, risk and event wording, pages | Another tool needs a chip, not "Needs decision" |
| D3 | **One error class.** `GateError` is `AatraError` typed with Drafthold's codes, not a subclass | An error thrown inside `@aatra/core` must still be a `GateError` to every existing check |
| D4 | **The audit event list stays with the host**; the row, hash, export and check are shared | The browser has other events; the chain is the same |
| D5 | **The old import paths stay**: `@drafthold/core` and `@drafthold/ui` re-export the shared code | Small diff; the gate's tests run unchanged |
| D6 | **Not published yet.** They ship TypeScript source, which Node will not run from `node_modules`, and the `@aatra` npm organisation is the maintainer's to create | Publishing adds a build step and a promise; PR Desk can start on a pinned git dependency or a vendored copy |

`@aatra/policy` follows as M19: it needs the engine separated from Drafthold's configuration first. It waits for Agent Browser M4, the first tool that needs it: splitting the engine that decides what runs is not worth the risk before someone uses the result.

## Acceptance cases
| # | Given | When | Then | Layer |
|---|---|---|---|---|
| 1 | The shared packages | their imports and manifests are read | nothing outside `@aatra/*` and Node | unit |
| 2 | Hostile text in every component | it is rendered | it stays text | unit |
| 3 | A fixed chain | it is hashed, exported, damaged | the pinned head hash (also computed outside this code); every damage found at its line | unit |
| 4 | Drafthold's own suite | it runs | passes with no test's meaning changed; only import paths moved | all |

## Review log
- One pass by the author. The moved files are unchanged but for the error class name and imports (`git log --follow`).

## DoD
- [x] every case has a named test
- [x] every check green on the merged tree: `pnpm gates check <commit>`
- [x] changeset added
