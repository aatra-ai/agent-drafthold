# Recipe: database or admin tool

Let an agent answer questions from a database. Hold every change, and refuse the statements that destroy tables.

Drafthold does not understand SQL, so it cannot tell a safe query from an unsafe one. This recipe lets the database do that part. It runs the same MCP server twice, with two database logins: one that can only read, and one that can write.

## What happens

| Tool | Result |
|---|---|
| Anything on `db-read` | Passes. The database login cannot change data |
| `db-write__execute_sql` with an `UPDATE` | Held. You see the full statement |
| `db-write__execute_sql` with `DROP` or `TRUNCATE` | Refused |
| Any other tool on `db-write` | Held |

## Config

The path and tool names are examples. Use your own database MCP server.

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
  - id: db-read
    tenant: demo
    transport: stdio
    command: node
    args: [/servers/your-database-server/index.js]
    env: { DB_URL: "${SHOP_DB_READONLY_URL}" }
    auth: { mode: none }
  - id: db-write
    tenant: demo
    transport: stdio
    command: node
    args: [/servers/your-database-server/index.js]
    env: { DB_URL: "${SHOP_DB_WRITE_URL}" }
    auth: { mode: none }

policies:
  - id: no-drops
    match:
      tool: db-write__execute_sql
      args: sql matches "(?i)\b(drop|truncate)\b"
    action: deny
    reason: Agents may not drop or empty tables
  - id: reads-pass
    match: { upstream: db-read }
    action: auto
  # Everything on db-write is held for you.
```

## Good to know

- **The read-only login is what makes this safe.** Create it in the database with read rights only. If that login can write, so can the agent, without asking you.
- The `no-drops` rule is a safety net, not a parser. A statement can be destructive without those words, for example a `DELETE` with no `WHERE`. Read each statement before you approve it.
- `no-drops` looks at an argument called `sql`. If your tool uses another name, such as `query`, change it in the rule. Until you do, the rule cannot be checked and every call to that tool is refused.
- A read can still be slow or return private data. Limit what the login can see.
- `SHOP_DB_READONLY_URL` and `SHOP_DB_WRITE_URL` are the database the agent works with. `DATABASE_URL` is Drafthold's own. Keep them apart.
- To make the server file available to Drafthold in Docker, see [A server that runs as a program](../your-own-tool.md#a-server-that-runs-as-a-program-stdio).
