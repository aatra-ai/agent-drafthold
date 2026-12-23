# M20: Upstream OAuth
Package: `packages/core` (`config.ts`: auth mode `oauth`), `packages/gate` (`src/connections`: store, provider, flow; `src/catalog/pool.ts`; `src/ui`: Connections page), one migration.
Requirements: TOOL-12 (OAuth connectors, tokens encrypted), SEC-1, SEC-2, DRAFT-3 (`executed_as: service`). Gate invariants 1, 3, 5, 9, 11, 12, 13.
V-tests: V17 (new): an OAuth upstream is connected, its token expires, and an approved write still arrives exactly once.

Branch `m20-upstream-oauth`, cut from `main` at 8540f49. **Status: step 1, brief, waiting for the maintainer.**

## Purpose
Let the gate front any MCP server that needs an OAuth sign-in. A person connects the upstream once in the approval UI; the gate then keeps the token fresh, and neither the agent nor the model ever sees it.

## Facts checked (23 Dec 2026)
- SDK 2.4.0 ships the protocol parts: RFC 9728 and RFC 8414 discovery, PKCE, dynamic client registration, code exchange, refresh, issuer checks. We write storage, locking, the UI and the safety rules; no OAuth protocol code by hand.
- On a 401 the SDK's transport calls `onUnauthorized`, then **sends the same message again**. On a 403 `insufficient_scope` it can also re-authorize and resend. Both conflict with invariant 1 for writes (D6).
- Zoho's hosted MCP (the first real target) answers 401 with resource metadata, offers dynamic registration, authorization code with S256 PKCE, and refresh tokens. Its token endpoint is on a different host from its issuer. It lists 127 scopes across Books, CRM and Mail (D3).

- Our earlier OAuth connector for another hosted MCP server supplied the lessons behind D3, D7, D8, D11 and D13. Ideas only, no code copied.

## Decisions
| # | Decision | Reason |
|---|---|---|
| D1 | **Config**: `auth: { mode: oauth, scopes: [...], client?: { id, secret? } }`, on `http` upstreams only; https, or http on loopback. Without `client`, the gate registers itself (dynamic registration); with it, the pre-registered client is used | Covers servers with and without registration |
| D2 | **One connection per upstream**, shared by the tenant's agents (`executed_as: service`). Per-user connections come later | Matches what M10 records today |
| D3 | **`scopes` is required**, and the Connections page shows the scopes requested and granted. With none set, the SDK may ask for everything the server lists. Some servers have no read-only scope at all, so the docs say plainly that the policy, not the scope, is then the limit | Least privilege: a Books gate must not also hold Mail and CRM access |
| D4 | **Connecting is a person's act in the UI**: a Connections page with status, Connect, Reconnect and Disconnect, for signed-in approvers, with CSRF. No MCP tool and no agent credential can start or finish it. The agent only sees "upstream unavailable, needs an approver to connect it" | Invariant 9 |
| D5 | **Storage**: `upstream_connections` (tokens, client registration and discovery state, encrypted with the keyring; tenant RLS) and `upstream_auth_flows` (hashed `state`, encrypted PKCE verifier, the approver who started it, 10 minute expiry, single use). Tokens never appear in config, logs, audit, spans, errors or pages | Invariants 12, 13 |
| D6 | **A write is never resent after a 401 or 403.** The token is refreshed before the dispatch guard is claimed when it has under 2 minutes left. If the upstream still answers 401 or 403, the attempt is `failed` with reason `unauthorized`, and nothing is resent. Listings and passed-through reads may refresh and retry once | Invariants 1 and 4; the SDK default would resend |
| D7 | **One refresh at a time** across `serve` and `worker`, with **no database connection held during the HTTP call**: a short transaction claims a refresh lease (15 s) on the connection row, the refresh runs (10 s timeout), and a second transaction saves the result only if the grant is still the one that was refreshed. Others wait for the new token. A rotated refresh token is saved **before** its access token is used | Two refreshes at once can cancel a rotating grant; a rotated token that is used but not saved loses it; a slow sign-in server must not exhaust the pool; a refresh must lose to a new sign-in made meanwhile |
| D8 | **Lost grant**: `invalid_grant`, `invalid_client` or `unauthorized_client` sets the connection to `reconnect_required`, audits it and tells approvers once. For the client errors, reconnecting also registers a new client. A network or 5xx error keeps the connection and is tried again later | Servers may drop registered clients (one we use keeps only the 20 most recent). Do not make people reconnect for an outage |
| D9 | **Reconnecting may mean another account**, so each new sign-in raises the connection's `generation`. A draft approved under an older one goes to `approval_lapsed` and needs approval again. A plain refresh does not change it | Invariant 7: an approval must not run in an account the approver did not have in mind |
| D10 | **Callback** `GET /ui/connections/callback`: `state` must match an unused flow, and `iss` is checked when present. The page finishes in the same approver's session. If the session cookie is not sent on the cross-site return, a same-site step completes it; the cookie is not loosened | Login CSRF, server mix-up |
| D11 | **Outbound limits** for discovery, registration and token calls: https only (loopback http when the upstream itself is loopback); for a public upstream every resolved address must be public, checked when connecting; no redirects; 5 s for metadata, 10 s for tokens; 64 KiB cap. Endpoints may be on another host than the issuer (Zoho's are), so Connect shows the sign-in host before leaving | The upstream's metadata chooses URLs the gate will call |
| D12 | **Audit**: `connection.started`, `.connected`, `.refreshed`, `.reconnect_required`, `.disconnected`, with approver, scopes, issuer and generation. Never a token or a code | AUD |
| D13 | **Token life**: with no `expires_in`, a token is treated as lasting 15 minutes. A token refused within 60 s of being issued is not refreshed again; the call fails | No sign-in loop against a server that refuses every token |

## Public interface
```ts
// packages/core config
auth: { mode: "none" } | { mode: "service_token"; token: string }
    | { mode: "oauth"; scopes: string[]; client?: { id: string; secret?: string } };

// packages/gate/src/connections
export type ConnectionStatus = "not_connected" | "connected" | "reconnect_required";
export interface Connections {
  uses(tenantId: string, upstreamId: string): boolean;
  list(tenantId: string): Promise<ConnectionView[]>;
  generation(tenantId: string, upstreamId: string): Promise<number>;
  start(tenantId: string, upstreamId: string, approverId: string): Promise<URL>;
  finish(tenantId: string, approverId: string, callback: { state: string; code: string | null; iss?: string }): Promise<string>;
  disconnect(tenantId: string, upstreamId: string, approverId: string): Promise<void>;
  /** A token of sign-in `generation`, good for at least `minValidMs`, refreshed under the lease if needed (D7). */
  accessToken(tenantId: string, upstreamId: string, want: { generation: number; minValidMs: number; refused?: string }): Promise<string>;
}
```

## Acceptance cases
| # | Given | When | Then | Layer |
|---|---|---|---|---|
| 1 | Config | `oauth` without scopes, on stdio, or on public http | `config_invalid` | unit |
| 2 | A server with registration | An approver connects | Registered, tokens stored encrypted, tools listed | int |
| 3 | A pre-registered client | An approver connects | No registration call; that client id is used | int |
| 4 | Scopes `[a]`, server lists a, b, c | Connect | Only `a` is requested | int |
| 5 | A callback | Wrong, reused or expired `state`, another approver's session, or wrong `iss` | Refused; nothing stored; no code exchanged | int |
| 6 | An agent token | Calls any connection route, or lists tools | Sent to sign-in, 401 or 403; nothing starts; no connection tool exists | int |
| 7 | Not connected | The agent calls a tool | Clear "not run" reply; upstream receives nothing | int |
| 8 | Expired token, approved draft | The worker sends it | One refresh, then exactly one call | int |
| 9 | The upstream answers 401 to an approved write | Dispatch | `failed`, `unauthorized`; exactly one call in the log | int |
| 10 | The same with 403 `insufficient_scope` | Dispatch | As case 9; no new sign-in is started | int |
| 11 | A read answers 401 | Pass-through | One refresh and one retry | int |
| 12 | 20 concurrent uses of a stale token, two pools | Refresh | Exactly one refresh request | int |
| 13 | `invalid_grant` / a network error | Refresh | `reconnect_required` and one notice / still connected | int |
| 14 | A draft approved, then a new sign-in | Dispatch | `approval_lapsed`; nothing sent | int |
| 15 | Two tenants, same upstream id | Any access | Neither sees the other's connection (RLS) | int |
| 16 | Metadata naming a private address or http | Discovery | Refused; no request made | unit, int |
| 17 | A full flow | Search logs, audit, spans, errors and pages for the tokens, code and verifier | None found | int |
| 18 | Worker killed during a refresh | Restart | The draft is sent at most once; at worst `reconnect_required` | int |
| 19 | Connections page | Each status | axe-core finds no violations; works without JavaScript | int |
| 20 | A refresh in flight | An approver signs in again | The new sign-in wins; the late refresh is discarded | int |
| 21 | A lease holder dies | Another process needs a token | It takes over after the lease ends | int |
| 22 | `invalid_client`, then Reconnect | Connect | A new client is registered | int |
| 23 | A server that refuses every new token | A read | One refresh at most, then a clear failure | int |

## Out of scope
Per-user connections (`requester`, `approver`), the client credentials grant, DPoP, client ID metadata documents, OAuth for stdio upstreams, the device code grant (a good later addition for gates with no reachable callback URL).

## Review log
**Round 1 (23 Dec 2026), one independent reviewer, with experiments.** No path sends an approved write twice. Three high, six medium and eight low findings, all handled:
- **H1** The probe after a lost answer asked the account connected now, not the one the call was sent as, so a write that ran could be reported as not executed. The probe uses the attempt's sign-in; when that is gone the result is inconclusive.
- **H2** A person's retry after a new sign-in could never be sent and ended `failed`. It is refused with 409. A retry overtaken later leaves the draft `unknown` (`record`), unless a probe showed the first attempt did not run.
- **H3** An answer with a status such as 999 stopped the process. Refused as invalid.
- **M1** A refresh that outlasted its lease threw the new tokens away. It is saved if the grant is unchanged; the lease is 30 s, over the 10 s limit of the request.
- **M2** A client the server had forgotten could not be replaced. Dropped on `invalid_client` when connecting and on Disconnect; not reused for other scopes; one that cannot be decrypted counts as absent.
- **M3** Changing an upstream's `url` sent the old token to the new address. A grant names its upstream address.
- **M4** An upstream's DNS could open the private network to its metadata. That now needs `allow_private_network: true` or an upstream given by private address.
- **M5** An approved write failed in an outage of the sign-in server although its token was good. A token with 35 s left is used.
- **M6** A withdrawn token failed every write until a read renewed it. A refused write now renews it for the next call.
- **L1 to L8** Migration down for an owner that is not a superuser; origin only on the page; approvals name the sign-in the approver saw; Disconnect closes open connections; clearer messages; D9 wording below; `application_type`; no warnings for an upstream waiting for its sign-in. L1 and L4 have no test of their own.

**D9, precisely:** approvals not started when the sign-in changes become `approval_lapsed`. A draft already `executing` becomes `failed` with `connection_changed`, and nothing is sent.

## DoD
- [ ] every case has a named test
- [ ] pnpm check and pnpm test:int green
- [ ] both reviews clean or reasoned
- [ ] no skipped tests, no TODO without an issue
- [ ] exported types have TSDoc
- [ ] traceability updated, V-tests present
- [ ] model-facing text passes the wording rule
- [ ] how-to-run.md has a Zoho-style example
- [ ] changeset added
