# Recipe: issue tracker and code host

Let an agent read issues and code freely. Hold every issue, comment and pull request it writes. Never let it merge or delete.

This recipe uses GitHub's own hosted MCP server with a personal access token. For another tracker, change the `url` and the tool names.

## What happens

| Tool | Result |
|---|---|
| `gh__list_issues`, `gh__issue_read`, `gh__search_code` | Passes |
| `gh__issue_write`, `gh__add_issue_comment`, `gh__create_pull_request` | Held for you |
| `gh__merge_pull_request` | Refused |
| `gh__delete_file`, `gh__delete_repository` | Refused |

## Config

```yaml
server:
  public_url: ${PUBLIC_URL}
  listen: 0.0.0.0:8080
database_url: ${DATABASE_URL}
worker:
  executor_id: gate-1

agents:
  - { id: claude, tenant: demo, auth: { kind: bearer, token_hash: "${AGENT_TOKEN_HASH}" } }
approvers:
  - { id: you, tenant: demo, name: You, auth: { kind: bearer, token_hash: "${APPROVER_TOKEN_HASH}" } }

upstreams:
  - id: gh
    tenant: demo
    transport: http
    url: https://api.githubcopilot.com/mcp/
    auth: { mode: service_token, token: "${GITHUB_TOKEN}" }
    trust: trusted
    tools:
      add_issue_comment:
        # Adds the draft id to the comment, invisible on the page, so you can trace it later.
        marker: { path: body, format: "\n\n<!-- drafthold:{draft_id} -->" }

policies:
  - id: no-deletes
    match: { tool: gh__delete_* }
    action: deny
    reason: Agents may not delete files or repositories
  - id: no-merges
    match: { tool: gh__merge_pull_request }
    action: deny
    reason: A person merges pull requests
  - id: reads-pass
    match: { annotations: { readOnlyHint: true }, upstream_trust: trusted }
    action: auto
  # Everything else is held for you.
```

## Set it up

1. Create a fine-grained GitHub token for only the repositories the agent needs, with only the permissions it needs. The token is the second line of defence if a rule is wrong.
2. Give Drafthold the token as `GITHUB_TOKEN`. See [A server on the web](../your-own-tool.md#a-server-on-the-web-http).
3. Remove every other route from the agent to GitHub: the direct connector, the `gh` command and any token in its environment. See [Make it the only route](../your-own-tool.md#step-5-make-it-the-only-route).

## Good to know

- `issue_write` both creates and edits issues, so both are held. To let the agent do one of them without asking, add a rule on the argument, for example `args: method == "create"`.
- Do not put a `marker` on `issue_write`. When a call has no `body`, the marker becomes the body, and on an edit that would replace the text of the issue.
- The tool names come from GitHub's documentation in December 2026. Check them against the list your agent sees.
