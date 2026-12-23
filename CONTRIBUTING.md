# Contributing

Thanks for helping. Please open an issue before you start on a large change, so we can agree on the direction first.

## Setup

You need Node.js 24, pnpm 11 and Docker (the integration tests start their own Postgres).

```sh
pnpm install
pnpm check       # types, lint and unit tests
pnpm test:int    # integration tests
pnpm demo        # a local gate on http://127.0.0.1:8080/ui with a demo tool
```

No test needs an account or an API key for an AI model.

## Where things are

| Folder | What it is |
|---|---|
| `packages/gate` | The server: MCP, drafts, approvals, the executor, the command line |
| `packages/ui` | The approval pages |
| `packages/core`, `packages/policy` | Config, rules and shared types |
| `packages/shared-*` | Parts shared with other Aatra projects |
| `docs` | Guides, and how it was built |
| `site` | [drafthold.com](https://drafthold.com) (`pnpm site`) |

## Pull requests

- One change per pull request, with a test that fails without it.
- Add a changeset (`pnpm changeset`) if people who use Drafthold will notice the change.
- For the pages, check a phone-width screen and dark mode.
- Use made-up data only. No real names, addresses, tokens or customer text, also in screenshots.

Some promises must never break: a held call does not run without a person's decision, an approved call is sent at most once, and every decision is in the audit log. If your change touches these, say so in the pull request. More tests to run then: [Release gate](docs/release-gate.md).

Be kind, and see the [code of conduct](CODE_OF_CONDUCT.md).
