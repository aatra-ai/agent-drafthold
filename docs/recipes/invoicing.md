# Recipe: invoicing and refunds

Let an agent look up customers and prepare invoices and refunds. A person approves everything that moves money, and large refunds are refused outright.

## What happens

| Tool | Result |
|---|---|
| `billing__list_invoices`, `billing__get_customer` | Passes |
| `billing__create_invoice` | Held |
| `billing__create_refund`, amount 500 or less | Held. You can correct the amount before you approve |
| `billing__create_refund`, amount over 500 | Refused |
| `billing__create_refund` with no amount | Refused, because the limit cannot be checked |
| `billing__void_invoice`, `billing__delete_customer` | Refused |

## Config

The server address and tool names are examples. Use the ones your accounting or billing server has.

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
  - id: billing
    tenant: demo
    transport: http
    url: https://billing-mcp.example.com/mcp
    auth: { mode: service_token, token: "${BILLING_TOKEN}" }
    trust: trusted
    tools:
      create_refund:
        # Only if your tool accepts a key like this.
        idempotency: { mode: arg, name: idempotency_key }

policies:
  - id: no-deletes
    match: { tool: billing__delete_* }
    action: deny
    reason: Agents may not delete billing records
  - id: no-voids
    match: { tool: billing__void_* }
    action: deny
    reason: A person voids invoices in the billing system
  - id: refund-limit
    match: { tool: billing__create_refund, args: amount > 500 }
    action: deny
    reason: Refunds over 500 are made by a person in the billing system
  - id: reads-pass
    match: { annotations: { readOnlyHint: true }, upstream_trust: trusted }
    action: auto
  # Everything else, including invoices and smaller refunds, is held for you.
```

## Good to know

- **Check the unit.** Some tools count in cents. If yours does, 500 means 5.00 and the limit should be `amount > 50000`.
- **The idempotency key** is a value that stays the same if one approved call is ever sent a second time, so the billing system can spot the repeat. Set it only if your tool accepts such an argument, and use that argument's name. Otherwise delete the `tools` block, or the tool may reject the call.
- The refund limit is per call. Drafthold cannot yet limit the total for a day.
- After a crash a refund may show as **Outcome unknown**. Look in the billing system first, then record what you found on the draft's page.
