# Recipe: email or chat

Let an agent search and read mail and prepare replies. Nothing leaves until you have read it.

Mail is a good first use of Drafthold. A sent message cannot be taken back, and the mail an agent reads can contain instructions written by a stranger.

## What happens

| Tool | Result |
|---|---|
| `mail__search_messages`, `mail__read_message` | Passes |
| `mail__send_email` | Held. You see the recipient, subject and text, and can edit them |
| `mail__send_email` with a `bcc` | Refused |
| `mail__delete_message` | Refused |
| Any other tool on this server | Held |

## Config

The server address and tool names are examples. Use the ones your mail or chat server has.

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
  - id: mail
    tenant: demo
    transport: http
    url: https://mail-mcp.example.com/mcp
    auth: { mode: service_token, token: "${MAIL_TOKEN}" }
    trust: untrusted

policies:
  - id: no-deletes
    match: { tool: mail__delete_* }
    action: deny
    reason: Agents may not delete mail
  - id: no-hidden-recipients
    match: { tool: mail__send_*, args: bcc != null }
    action: deny
    reason: Put every recipient in the to or cc field
  - id: search-passes
    match: { tool: mail__search_* }
    action: auto
  - id: reading-passes
    match: { tool: mail__read_* }
    action: auto
  # Everything else, including every send, is held for you.

drafts:
  # A reply nobody approved within a day is probably out of date.
  decide_by_seconds: 86400
```

## Good to know

- `trust: untrusted` means Drafthold does not believe what the server says about its own tools. That is why the two read rules use tool names. A new tool on the server is held until you write a rule for it.
- `bcc != null` means "the call has a `bcc` value". Some mail servers send an empty `bcc` every time. If yours does, remove that rule and check the field when you approve.
- For chat, the same rules work with your server's names, for example `chat__post_message`.
- To hear about new drafts, add an [approver email or webhook](../your-own-tool.md#get-told-about-new-drafts).
