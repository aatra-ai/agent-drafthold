# M3: Identity
Package: `packages/gate` (`src/auth`, migration `20261124000005_run_state_per_agent.sql`), plus `packages/core` (`config.ts` typed `agents` and `auth` sections, `ids.ts` tenant id rule, two error codes).
Requirements: SEC-1 (agent token verified, never passed through; on-behalf-of user only from the token), SEC-3/4 (constant-time comparison of token hashes), TASK-1 (run and agent from verified identity). Gate invariants 10 and 11.
V-tests fed: none (the module table lists none).

Status: done 24 Nov 2026, uncommitted on branch `m03-identity` (no commit grant for M3). Five review rounds; 18 cases plus review tests green. Decisions D1 to D12 are mine, for the user's later review.

## Purpose
Turn the `Authorization` header of a downstream request into a verified `Principal` (`tenant_id`, `agent_id`, `user_id`) using either a static per-agent bearer token (stored as a hash) or a JWT checked against a JWKS. Resolve `run_id` separately, as attribution only, so nothing in `_meta` or a caller-set header can change who the caller is.

## Decisions (mine, for later review)
| # | Decision | Reason |
|---|---|---|
| D1 | Static tokens are `dh_` + 43 base64url characters (32 random bytes). The config stores `token_hash = sha256Hex(token)` (64 lower-case hex). A plain SHA-256 is enough because the token carries 256 bits of entropy; a slow KDF would only add latency | HLD 5.2 "hashed"; same approach as GitHub and Stripe tokens |
| D2 | v0.1 reads agents and their hashes from `gate.yaml` (`agents[]`), not from the `agents` table, so authentication needs no database round trip and no cross-tenant lookup under RLS. Syncing config into the table is M15 (CLI) work | RLS needs a tenant before a query; the token is what tells us the tenant |
| D3 | The bearer check hashes the presented token once and compares it with **every** configured hash using `timingSafeEqual`, with no early exit. Duplicate hashes are a config error | SEC-3/4; time does not depend on which agent matched or how many bytes matched |
| D4 | JWT agent id: `client_id` claim, else `azp`, else `sub` (client credentials). `client_id` and `azp` both present and different is refused. A token naming no client (only `sub`) is refused unless `auth.jwt.client_credentials_sub: true` (review 1: otherwise a user token whose `sub` equals a `client_id` passes as that agent). `user_id` = `sub` only when the agent came from `client_id`/`azp` and `sub` differs from it; otherwise null. The returned `agent_id` is the configured agent's `id`, matched on `auth.client_id` | HLD 5.2 |
| D5 | Tenant: with `auth.jwt.tenant_claim` set, the claim (must be a valid tenant id) picks the tenant and the agent must be configured in that tenant with that `client_id`. Without it, the agent's configured tenant is used, and a `client_id` may appear in only one tenant. A claim is never read unless `tenant_claim` names it | HLD 5.2; fail closed |
| D6 | Audience is required and must equal `auth.jwt.audience`; by default it must equal one of the gate's canonical resource URIs, `public_url` with a lower-case scheme and host and no trailing slash, or that plus `/mcp` (review 4; MCP clients request the endpoint's canonical URI). `iss` must equal `auth.jwt.issuer`; `exp` is required. Algorithms are an allowlist of asymmetric ones (RS256, PS256, ES256, EdDSA, Ed25519 by default); HS* and `none` cannot be configured. Clock tolerance defaults to 30 s, at most 300 s | RFC 8707 / MCP auth spec audience binding; alg confusion |
| D7 | JWKS via `jose` `createRemoteJWKSet` (jose 6.2.17, zero dependencies): 5 s timeout, 30 s cooldown between refetches, 10 min cache. `jwks_uri` must be https, except for loopback hosts (dev and tests). A failed or timed-out JWKS fetch is `auth_unavailable` (retryable), never success. `jwks_uri` may not carry userinfo. A token without a usable `kid` that matches several keys is tried against up to 8 of them (review 1) | Rotation works by refetch on an unknown `kid`; fail closed |
| D8 | Errors are `GateError("unauthenticated", "Authentication failed: <reason>", { expose: true })` with reasons from a fixed list (missing credentials, malformed credentials, invalid token, token expired, token not yet valid, wrong audience, wrong issuer, algorithm not allowed, unknown signing key, invalid signature, unknown agent, invalid claims, wrong token type). No token, claim value or hash ever appears in a message or `cause` | Agents need a correctable reason; secrets stay out of logs |
| D9 | `run_id`: `_meta["ai.aatra.gate/run_id"]`, else header `Drafthold-Run-Id`, else derived from the conversation key (`r_` + first 22 base64url chars of `sha256(JSON.stringify([tenant, agent, user, key]))`, user null when none; reviews 4 and 5), else random (`r_` + 22 base62). A supplied value must be 1 to 128 chars of `[A-Za-z0-9._:-]`; anything else is `invalid_argument`. `resolveRunId` takes the principal and returns only `{ runId, source }` | HLD 5.2; attribution only (invariant 10) |
| D10 | "Agent token never sent upstream" is tested here at the only outbound call M3 makes (the JWKS fetch) and by the rule that a `Principal` holds no token material. The end-to-end check with a fake upstream moves to M4 (upstream client) and M6 (V1), where an upstream call exists | Nothing in M3 calls an upstream |
| D12 | `run_state` is keyed `(tenant_id, agent_id, run_id)` (migration `20261124000005`), so a caller-chosen run id never reaches another agent's run row. An empty, null or missing `_meta` run id counts as absent, like an empty header. Optional `auth.jwt.typ` (for example `at+jwt`) refuses other token types such as ID tokens | Code review 2 |
| D11 | The tenant id rule moves to `@drafthold/core` (`isTenantId`), and `gate/db/tx.ts` imports it, so config and the database agree on one rule | One definition |

Note for M5 (not M3 scope): `run_id` is caller-chosen, so taint keyed only by `run_id` (SEC-8/9) could be reset by sending a new run id. M5 must key taint so a new run id cannot clear it (for example per agent and conversation, or treat an unseen run as tainted).

## Public interface
```ts
// packages/core/src/config.ts (additions)
agents: Array<{ id: string; tenant: string; name?: string;
  auth: { kind: "bearer"; token_hash: string } | { kind: "jwt"; client_id: string } }>;
auth: { jwt?: { issuer: string; jwks_uri: string; audience?: string;
  algorithms?: Array<"RS256"|"RS384"|"RS512"|"PS256"|"PS384"|"PS512"|"ES256"|"ES384"|"ES512"|"EdDSA"|"Ed25519">;
  tenant_claim?: string; client_credentials_sub: boolean /* default false */; typ?: string;
  clock_tolerance_seconds: number } };

// packages/core/src/ids.ts
export function isTenantId(s: unknown): s is string;

// packages/gate/src/auth/tokens.ts
export function generateAgentToken(): string;          // "dh_" + 43 base64url
export function hashAgentToken(token: string): string; // sha256 hex

// packages/gate/src/auth/principal.ts
export interface Principal { readonly tenantId: string; readonly agentId: string;
  readonly userId: string | null; readonly authKind: "bearer" | "jwt" }
export interface Authenticator { authenticate(headers: Headers): Promise<Principal> }
export function createAuthenticator(config: GateConfig, opts?: { jwks?: JWTVerifyGetKey; jwksOptions?: RemoteJWKSetOptions }): Authenticator;

// packages/gate/src/auth/run-id.ts
export const RUN_ID_META_KEY = "ai.aatra.gate/run_id";
export const RUN_ID_HEADER = "drafthold-run-id";
export function resolveRunId(input: { principal: Principal; meta?: unknown; header?: string | null;
  conversationKey?: string | null }): { runId: string; source: "meta" | "header" | "conversation" | "generated" };
```

## Invariants
1. Identity comes only from a verified credential plus config (gate invariant 10). `authenticate` reads only the `authorization` header.
2. `run_id` and `_meta` never change `tenantId`, `agentId` or `userId` (invariant 10).
3. A `Principal` and every error hold no token material: not the token, not its hash, not a claim value (invariant 11, SEC-1).
4. Bearer comparison is constant time over all configured hashes (SEC-3/4).
5. Fail closed: any doubt (bad claim type, ambiguous agent, JWKS down, unknown alg) is a refusal.

## Acceptance cases
| # | Given | When | Then | Layer |
|---|---|---|---|---|
| 1 | — | `hashAgentToken("abc")`; `generateAgentToken()` twice | Known SHA-256 vector; tokens match `^dh_[A-Za-z0-9_-]{43}$` and differ | unit |
| 2 | A bearer agent in config | Request with `Authorization: Bearer <token>` (scheme any case) | Principal `{ tenantId, agentId, userId: null, authKind: "bearer" }` | unit |
| 3 | A bearer agent | Missing header, other scheme, wrong token, two tokens, bad characters, over 16384 chars (several spaces after the scheme are allowed, RFC 6750) | `unauthenticated` with the matching fixed reason | unit |
| 4 | Three bearer agents | Token matches the first, the last, or none | The matcher compares all three hashes with `timingSafeEqual` every time | unit |
| 5 | A valid credential | Extra caller headers (`x-drafthold-user`, `x-tenant-id`, `drafthold-run-id`, `mcp-session-id`, `cookie`) | Principal is identical to the one without them | unit |
| 6 | JWT config and a jwt agent | Token with `client_id` = agent's client and a different `sub` | `agentId` = config id, `userId` = `sub`, tenant = agent's tenant | unit |
| 7 | JWT config | Token with only `azp`; only `sub`; `client_id` ≠ `azp`; non-string `sub` | azp → agent; sub-only → agent with `userId: null`; mismatch and bad types refused | unit |
| 8 | JWT config | `aud` missing, wrong, an array without ours, an array with ours; audience defaulting to `public_url` | Only the last two pass | unit |
| 9 | JWT config | Wrong `iss`; no `exp`; expired; `nbf` in the future; HS256 token; `alg: none`; bad signature; unknown `kid` | Each refused with its fixed reason | unit |
| 10 | `tenant_claim: org` | Claim present and configured; claim for a tenant without that client; claim missing or invalid; no `tenant_claim` but token has `org` | Claim picks tenant; others refused; last case uses config tenant | unit |
| 11 | JWT config | Token for a `client_id` not configured | `unknown agent` | unit |
| 12 | Any refusal or success | Inspect principal (JSON, `util.inspect`) and error (message, cause, JSON) | No token, hash or claim value appears | unit |
| 13 | A principal | `resolveRunId` with meta, header, conversation key, nothing; bad values | Precedence meta > header > conversation > generated; derived id stable per (tenant, agent, key) and differs across agents; bad values `invalid_argument` | unit |
| 14 | A principal | `resolveRunId` with any run id | Result has only `runId` and `source`; the principal object is unchanged | unit |
| 15 | Config text | Bad `token_hash`, malformed or credential-bearing `jwks_uri`, duplicate agent, duplicate hash, jwt agent without `auth.jwt`, duplicate `client_id` without `tenant_claim`, HS256 or `none` in algorithms, http `jwks_uri` on a public host, tolerance over 300 | Each is `config_invalid` naming the path; valid config parses | unit |
| 16 | Local JWKS server with key k1 | Rotate to k1+k2, then k2 only | k2 token passes after rotation (refetch on unknown kid); k1 token refused once k1 is gone and the cache expires | int |
| 17 | Local JWKS server | Authenticate a JWT | The JWKS request carries no `Authorization`/`Cookie` header and no part of the agent token, and goes only to `jwks_uri` | int |
| 18 | JWKS server down or slow | Authenticate a JWT | `auth_unavailable`, never a principal | int |

## Out of scope
- RFC 9728 metadata endpoint and the `WWW-Authenticate` header (built in M16 D9).
- Approver authentication (M8). Client credentials extension and CIMD (v0.2). stdio identity (M6/M15).
- Syncing config agents into the `agents` table (M15). Config `name` is optional while the table's `name` is NOT NULL; the sync uses the agent `id` when `name` is absent (code review 3, CR3-5).
- End-to-end "token never reaches the upstream" with a fake upstream (M4/M6, see D10).

## Review log
**Round 1** (code-review skill, invariant-reviewer, and a security review by a separate agent, since the `security-review` skill reads only committed diffs).
- Invariant reviewer: no code violations. Four tests would pass with the guarded behaviour removed; all fixed in tests only:
  - R1-1 case 4 tested only `matchTokenHash`; added `constant-time.test.ts`, which counts real `timingSafeEqual` calls through `createAuthenticator` (mutations "early-exit findIndex" and "non-constant default comparator" now fail).
  - R1-2 case 12 bearer refusal did not search for the hash of the presented token; now it does.
  - R1-3 case 12 JWT principal was checked with JSON only; now also `util.inspect`, own symbols and the exact property names.
  - R1-4 case 17 could not see requests to other hosts; now every `fetch` in the process is recorded and must equal `jwks_uri`.
- Security review: nothing exploitable. Notes, accepted with reasons:
  - S1 Auth0 client-credentials tokens carry `azp` = client and `sub` = "<client>@clients", so `userId` becomes "<client>@clients". Not attacker-chosen (the IdP signs it); attribution only. Recorded for M8 (SoD must not trust `userId` alone for "requester"). Accepted.
  - S2 A key the runtime cannot import: jose reports `ERR_JOSE_NOT_SUPPORTED`, which is passed through and refused as "invalid token" (corrected in round 3; the round 1 note said `auth_unavailable`). Fails closed either way. Accepted.
  - S3 No `kid` with several matching keys was refused. Fixed with code-review CR-2.
  - S4 While the IdP is down, jose's cooldown does not apply, so unknown-kid tokens can cause back-to-back fetches, one at a time with a 5 s timeout. Low impact. Accepted; a per-process limit can come with M14 metrics if needed.
  - S5 A caller may reuse another agent's run id. Attribution only; see the M5 note above.
- Code review (high): three important, four nits.
  - CR-1 (important) a malformed `jwks_uri` threw a raw `TypeError` whose `input` held the value. Fixed: one refine guarded by `URL.canParse`, one message, no userinfo allowed (CR-6 folded in).
  - CR-2 (important) several matching keys refused valid tokens. Fixed: `verifyJwt` iterates jose's candidates (at most 8).
  - CR-3 (important) a user token with `sub` = a `client_id` passed as that agent on IdPs that name the client in other claims. Fixed: sub-only tokens need `client_credentials_sub: true`. Test changed: "sub alone is a client-credentials agent" now has the flag on, and a new test shows it refused by default.
  - CR-4 (nit) 4096 cap too small for JWTs; single space only. Fixed: cap 16384, `1*SP` allowed. Test changed: the "two spaces" refusal case was wrong per RFC 6750 and is removed; a positive test replaces it.
  - CR-5 (nit) `auth_unavailable` hides why the key set failed. Rejected for M3: there is no server log sink yet; M14 adds a redacted category to logs and metrics.
  - CR-6 (nit) userinfo in `jwks_uri`. Fixed with CR-1.
  - CR-7 (nit) an empty `drafthold-run-id` header failed the request. Fixed: treated as absent. Test changed: the "empty header is invalid_argument" case is replaced by one showing it is absent.

**Round 2** (invariant-reviewer and code-review high, after the round 1 fixes).
- Invariant reviewer: no violations. One test title claimed more than it checked ("the default comparator is crypto.timingSafeEqual"); renamed to what it checks. Constant time is covered by `constant-time.test.ts`.
- Code review: one important, three nits.
  - CR2-1 (important) caller-chosen run ids were not scoped by agent, and `run_state` was keyed `(tenant_id, run_id)`. Fixed: new migration keys it by `(tenant_id, agent_id, run_id)`; int test `run-state.int.test.ts` (D12).
  - CR2-2 (nit) with several kid-less keys, a claim failure on the signing key was overwritten by a later signature failure. Fixed: only a signature mismatch moves to the next key.
  - CR2-3 (nit) an empty or null `_meta` run id failed the request, unlike an empty header. Fixed: counts as absent. Test changed: the "empty meta run id is invalid_argument" case is replaced by tests showing "", null and undefined are absent.
  - CR2-4 (nit) no `typ` check, so an ID token could pass when `audience` is a value the IdP also puts in ID tokens. Fixed: optional `auth.jwt.typ`, refusal reason "wrong token type". Left optional because many IdPs issue access tokens typed `JWT`.

**Round 3** (invariant-reviewer and code-review high, after the round 2 fixes).
- Invariant reviewer: no violations, every case tested. Side notes, all handled:
  - the down migration fails once two agents share a run id; kept deliberately (no silent row deletion) and documented in the migration.
  - the S2 note above was wrong about the outcome; corrected.
  - leak checks extended to the tenant-claim refusals and to `auth_unavailable` (case 12).

- Code review: one important, four nits.
  - CR3-1 (important) the round 2 loop stopped at the first non-signature error, so an unusable key (RSA under 2048 bits) listed before the signing key refused a valid token. Fixed: claim errors (raised by jose only after the signature verified) are reported at once; any other error moves to the next key; if none verifies, "invalid signature" when some key did not match, else the key error. New test with a 1024-bit key first; reverting to the round 2 rule fails it.
  - CR3-2 (nit) "a bare JWKSMultipleMatchingKeys makes `for await` throw TypeError". Rejected with evidence: jose 6.2.17 gives the class a default empty async iterator (`util/errors.js:71`), so the loop runs zero times and the result is "unknown signing key". A test keeps that behaviour pinned.
  - CR3-3 (nit) down migration fails after duplicates: same as the invariant reviewer's note; documented in the migration.
  - CR3-4 (nit) brief out of date: D8 now lists "wrong token type"; the interface lists `client_credentials_sub` and `typ`.
  - CR3-5 (nit) optional config `name` vs NOT NULL column. Deferred to M15 with the rule stated under Out of scope (nothing writes config agents to the table yet).

**Round 4** (invariant-reviewer and code-review high, after the round 3 fixes).
- Invariant reviewer: clean. No violations; every case tested; likely mutations each fail a named test.
- Code review: one important, five nits.
  - CR4-1 (important) the default audience was `public_url` exactly as written, but MCP clients request the canonical endpoint URI (no trailing slash, `/mcp`). Fixed: default audiences are the canonical base and base + `/mcp`, compared exactly (D6). Tests: trailing slash and case in `public_url`, `/mcp` accepted; `/`, `/mcp/`, `/ui` and a bare host refused.
  - CR4-2 (nit) delegated users of one agent share caller-chosen run ids. Partly fixed: the conversation-derived id now includes the user (test changed: formula `tenant NUL agent NUL user NUL key`, with a no-user case). Caller-supplied ids stay per (tenant, agent) in `run_state`; M5 decides whether taint is also per user, alongside the note above.
  - CR4-3 (nit) a malformed or private key in a set that loaded is reported as `auth_unavailable`. Deferred with CR-5 to M14: fails closed either way, and the fix that matters is a logged category.
  - CR4-4 (nit) after the 10 min cache age, an IdP outage refuses every JWT although the old keys are known. Not done in M16; Later (availability, not safety): a stale-if-error wrapper around the key set. Fails closed.
  - CR4-5 (nit) `createAuthenticator` trusted `parseConfig` to have refused duplicates. Fixed: it checks again and throws `config_invalid` naming the path.
  - CR4-6 (nit) Ed25519 (RFC 9864) could not be configured. Fixed: allowed and in the defaults.

**Round 5** (code-review high; the invariant reviewer was already clean in round 4 and no invariant-bearing logic changed since, only the audience default, duplicate checks and run id derivation, which round 5's code review covered).
- Code review: no important findings; four nits, all fixed:
  - CR5-1 a broken key in a set that loaded (private or malformed) was `auth_unavailable`. Fixed: `ERR_JWKS_INVALID` and `ERR_JWK_INVALID` are refusals ("unknown signing key"). This also closes CR4-3 and the `auth_unavailable` half of CR-5.
  - CR5-2 the `audience` comment in config still said "exactly as written". Fixed.
  - CR5-3 `\0`-joined parts in the derived run id could collide when a part holds NUL. Fixed: hash of a JSON array. Test changed: the formula test now uses the array form, plus a collision test.
  - CR5-4 with several kid-less keys, a `JWTInvalid` from the signing key was reported as "invalid signature". Fixed: `JWTInvalid`, like claim errors, is raised only after verification and is reported at once.
- Outcome: both reviewers have no open important findings; deferred nits are CR-5 (logged category, M14), CR3-5 (M15) and CR4-4 (M16), each with its reason above.

## DoD
- [x] every case has a named test
- [x] pnpm check and pnpm test:int green
- [x] both reviews clean or reasoned
- [x] no skipped tests, no TODO without an issue
- [x] exported types have TSDoc
- [x] traceability updated, V-tests present (M3 owns no V-tests)
- [x] model-facing text passes the wording rule (refusal reasons are fixed, plain, and claim nothing about safety)
- [x] changeset added
