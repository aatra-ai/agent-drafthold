# M17: the look
Package: `packages/ui` (`src/design`), plus one version constant in `packages/gate`.
Requirements: NFR accessibility (WCAG 2.2 AA, M9b). No behaviour changes on any page.

Branch `m17-look`, cut from `m16-release`.

## Purpose
Give Drafthold the family look of Aatra's own products, so an approver sees at once which single thing waits for them.

## Decisions
| # | Decision | Reason |
|---|---|---|
| D1 | **Orange means "yours to do now"** and appears only on the primary button. Chosen things are ink (near black on paper, paper on graphite); a state is a coloured dot beside words; violet marks what an agent wrote | An approval page has one important control. One colour with one meaning makes it findable |
| D2 | **The mark**: a D held by the swoosh, on a dark tile, the same drawing in the page and the favicon *(option A of three; the maintainer may still pick another, it is one constant)* | Belongs to the same family |
| D3 | **Shape**: pill buttons and navigation, 12 px rows, 20 px cards, 44 px touch targets | Approvals happen on phones |
| D4 | **System fonts stay** | No font files to serve, no third-party request (M9b CSP) |
| D5 | **One version** (`src/version.ts`): the CLI, telemetry and the names given to MCP clients and upstreams report the released version. Clients were told `0.0.0` | Found when cutting v0.1.0 |
| D6 | The product is **Drafthold** on screen; `agent-drafthold` stays the package and repo name | One name for people |

## Acceptance cases
| # | Given | When | Then | Layer |
|---|---|---|---|---|
| 1 | Both themes | contrast is computed | every text pair reaches 4.5:1, every control edge 3:1 | unit (M9b-1) |
| 2 | The stylesheet | the primary colour is searched | only the primary button uses it | unit |
| 3 | A page and the favicon | both are rendered | the same drawing; hidden from screen readers in the page, where the name is beside it | unit |
| 4 | The package version | an MCP client connects | it is told that version | int |

## Later
- The MCP server's `title` and `icons`, as Aatra OS sends them.

## Review log
- One pass by the author, 23 Dec 2026, with the draft page looked at in light, dark and at 500 px. The M9b accessibility suite (axe-core) passes unchanged.
- **Found by the release run:** `executor.sweep()` could return before a notification was delivered when a background delivery was already under way (production only delivered it up to 5 s later). Fixed, with a test that forces the overlap (M12-10).

## DoD
- [x] every case has a named test
- [x] every check green on the tagged tree: `pnpm gates check <commit>`
- [x] changeset added
