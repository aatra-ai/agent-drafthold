import { type GateConfig, GateError, isTenantId } from "@drafthold/core";
import {
  createRemoteJWKSet,
  type JWTPayload,
  type JWTVerifyGetKey,
  errors as joseErrors,
  jwtVerify,
  type RemoteJWKSetOptions,
} from "jose";
import { matchTokenHash, tokenDigest } from "./tokens.ts";

/** Who is calling, from a verified credential plus config. Holds no token material (gate invariant 11). */
export interface Principal {
  readonly tenantId: string;
  /** The configured agent's `id`. */
  readonly agentId: string;
  /** The delegating user (JWT `sub`), or null when the agent acts for itself. */
  readonly userId: string | null;
  readonly authKind: "bearer" | "jwt";
}

/** Verifies the `authorization` header of a downstream request. */
export interface Authenticator {
  /**
   * Resolves a principal, or throws `unauthenticated` (bad or unknown credential) or `auth_unavailable`
   * (the key set could not be fetched; retry later). Reads only the `authorization` header, so no other
   * caller-set header can change who the caller is (SEC-1, gate invariant 10).
   */
  authenticate(headers: Headers): Promise<Principal>;
}

/** Options for tests and advanced setups. */
export interface AuthenticatorOptions {
  /** Key resolver to use instead of fetching `auth.jwt.jwks_uri`. */
  readonly jwks?: JWTVerifyGetKey;
  /** Overrides for the remote JWKS fetcher (timeouts, cooldown, cache age). */
  readonly jwksOptions?: RemoteJWKSetOptions;
}

/** Fixed refusal reasons (M3 D8). Messages never carry a token, hash or claim value. */
type Reason =
  | "missing credentials"
  | "malformed credentials"
  | "invalid token"
  | "token expired"
  | "token not yet valid"
  | "wrong audience"
  | "wrong issuer"
  | "algorithm not allowed"
  | "unknown signing key"
  | "invalid signature"
  | "unknown agent"
  | "invalid claims"
  | "wrong token type";

function refuse(reason: Reason): GateError {
  return new GateError("unauthenticated", `Authentication failed: ${reason}`, { expose: true });
}

// RFC 6750 b64token, capped so hashing and parsing work on bounded input.
const TOKEN_RE = /^[A-Za-z0-9\-._~+/]+=*$/;
const MAX_TOKEN_LENGTH = 16_384; // JWTs with group or role claims are often over 4 KiB
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;

const DEFAULT_JWKS_OPTIONS: RemoteJWKSetOptions = {
  timeoutDuration: 5_000,
  cooldownDuration: 30_000,
  cacheMaxAge: 600_000,
};
const DEFAULT_ALGORITHMS = ["RS256", "PS256", "ES256", "EdDSA", "Ed25519"];

function bearerToken(headers: Headers): string {
  const value = headers.get("authorization");
  if (value === null || value === "") throw refuse("missing credentials");
  // "<scheme> 1*SP <token>" (RFC 6750); a second header is joined with ", " and so fails the token pattern.
  const space = value.indexOf(" ");
  if (space < 0) throw refuse("malformed credentials");
  const scheme = value.slice(0, space);
  const token = value.slice(space + 1).replace(/^ +/, "");
  if (scheme.toLowerCase() !== "bearer") throw refuse("malformed credentials");
  if (token.length > MAX_TOKEN_LENGTH || !TOKEN_RE.test(token)) throw refuse("malformed credentials");
  return token;
}

interface BearerEntry {
  readonly digest: Uint8Array;
  readonly principal: Principal;
}

function principal(
  tenantId: string,
  agentId: string,
  userId: string | null,
  authKind: Principal["authKind"],
): Principal {
  return Object.freeze({ tenantId, agentId, userId, authKind });
}

/** Marks a key-set fetch failure so it maps to `auth_unavailable`, never to a refusal or a success. */
class KeySetUnavailable extends Error {}

// Errors from the key resolver that mean "the key set answered, and the key is not usable".
// A key set that loaded but holds a key that cannot be used (private, malformed) is a refusal too:
// retrying will not help (code review 5).
const KEY_LOOKUP_CODES = new Set([
  "ERR_JWKS_NO_MATCHING_KEY",
  "ERR_JWKS_MULTIPLE_MATCHING_KEYS",
  "ERR_JOSE_NOT_SUPPORTED",
  "ERR_JWKS_INVALID",
  "ERR_JWK_INVALID",
]);

function guardKeyResolver(getKey: JWTVerifyGetKey): JWTVerifyGetKey {
  return async (header, token) => {
    try {
      return await getKey(header, token);
    } catch (e) {
      if (e instanceof joseErrors.JOSEError && KEY_LOOKUP_CODES.has(e.code)) throw e;
      throw new KeySetUnavailable();
    }
  };
}

function mapJwtError(e: unknown): GateError {
  if (e instanceof KeySetUnavailable) {
    return new GateError(
      "auth_unavailable",
      "Authentication is unavailable: the signing key set could not be fetched",
      {
        expose: true,
      },
    );
  }
  if (e instanceof joseErrors.JWTExpired) return refuse("token expired");
  if (e instanceof joseErrors.JWTClaimValidationFailed) {
    if (e.claim === "aud") return refuse("wrong audience");
    if (e.claim === "iss") return refuse("wrong issuer");
    if (e.claim === "nbf") return refuse("token not yet valid");
    if (e.claim === "typ") return refuse("wrong token type");
    return refuse("invalid claims");
  }
  if (e instanceof joseErrors.JOSEAlgNotAllowed) return refuse("algorithm not allowed");
  if (
    e instanceof joseErrors.JWKSNoMatchingKey ||
    e instanceof joseErrors.JWKSMultipleMatchingKeys ||
    e instanceof joseErrors.JWKSInvalid ||
    e instanceof joseErrors.JWKInvalid
  ) {
    return refuse("unknown signing key");
  }
  if (e instanceof joseErrors.JWSSignatureVerificationFailed) return refuse("invalid signature");
  return refuse("invalid token");
}

// Keys tried when a token without a usable kid matches several keys in the set (review 1).
const MAX_CANDIDATE_KEYS = 8;

async function verifyJwt(
  token: string,
  getKey: JWTVerifyGetKey,
  options: Parameters<typeof jwtVerify>[2],
): Promise<JWTPayload> {
  try {
    return (await jwtVerify(token, getKey, options)).payload;
  } catch (e) {
    if (!(e instanceof joseErrors.JWKSMultipleMatchingKeys)) throw mapJwtError(e);
    // jose does not try the candidates itself; the error iterates them. Accept the first that verifies.
    // jose checks claims only after the signature verifies, so a claim error proves this key signed the
    // token: report it (code review 2). Any other error (signature mismatch, a key jose will not use,
    // such as RSA under 2048 bits) says nothing about the token: try the next key (code review 3).
    let sawBadSignature = false;
    let firstKeyError: unknown;
    let tried = 0;
    for await (const key of e) {
      if (++tried > MAX_CANDIDATE_KEYS) break;
      try {
        return (await jwtVerify(token, key, options)).payload;
      } catch (inner) {
        // JWTInvalid (payload not a claims object) is also raised only after verification (code review 5).
        if (
          inner instanceof joseErrors.JWTExpired ||
          inner instanceof joseErrors.JWTClaimValidationFailed ||
          inner instanceof joseErrors.JWTInvalid
        ) {
          throw mapJwtError(inner);
        }
        if (inner instanceof joseErrors.JWSSignatureVerificationFailed) sawBadSignature = true;
        else firstKeyError ??= inner;
      }
    }
    // No key verified. Prefer "invalid signature" when any key was tried and did not match; otherwise
    // report why the keys could not be used; with no candidates at all, the original "no single key" error.
    if (sawBadSignature) throw refuse("invalid signature");
    throw mapJwtError(firstKeyError ?? e);
  }
}

/**
 * The gate's canonical resource URIs (RFC 8707, MCP authorization): `public_url` with a lower-case
 * scheme and host and no trailing slash, and the same with `/mcp`, where the MCP endpoint is served.
 * A token's `aud` must equal one of them exactly (code review 4).
 */
function defaultAudiences(publicUrl: string): string[] {
  const resource = mcpResource(publicUrl);
  return [resource.slice(0, -"/mcp".length), resource];
}

/** The MCP endpoint's canonical resource URI: what a token is issued for, and what the metadata names. */
export function mcpResource(publicUrl: string): string {
  const u = new URL(publicUrl);
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}/mcp`;
}

function configInvalid(what: string): GateError {
  return new GateError("config_invalid", `Config is invalid: ${what}`);
}

function optionalString(payload: JWTPayload, name: string): string | undefined {
  if (!Object.hasOwn(payload, name)) return undefined;
  const v = payload[name];
  if (typeof v !== "string" || v === "") throw refuse("invalid claims");
  return v;
}

/**
 * Builds an authenticator from validated config: static bearer tokens from `agents[]` (compared in
 * constant time, M3 D3) and, when `auth.jwt` is set, JWTs verified against its JWKS (M3 D4 to D7).
 */
export function createAuthenticator(config: GateConfig, opts: AuthenticatorOptions = {}): Authenticator {
  const bearers: BearerEntry[] = [];
  // JWT agents by client id, keyed with the tenant when a tenant claim picks it (M3 D5).
  const jwtAgents = new Map<string, Principal>();
  const jwt = config.auth.jwt;
  const clientKey = (tenant: string, client: string) =>
    jwt?.tenant_claim === undefined ? client : `${tenant}\0${client}`;
  // parseConfig already refuses duplicates; check again so a config built another way cannot make one
  // credential resolve to whichever agent happens to come first or last (code review 4). Paths only.
  const seenHashes = new Set<string>();
  config.agents.forEach((a, i) => {
    if (a.auth.kind === "bearer") {
      if (seenHashes.has(a.auth.token_hash)) {
        throw configInvalid(`agents[${i}].auth.token_hash: duplicates an earlier agent's token hash`);
      }
      seenHashes.add(a.auth.token_hash);
      bearers.push({
        digest: Buffer.from(a.auth.token_hash, "hex"),
        principal: principal(a.tenant, a.id, null, "bearer"),
      });
    } else {
      const key = clientKey(a.tenant, a.auth.client_id);
      if (jwtAgents.has(key))
        throw configInvalid(`agents[${i}].auth.client_id: duplicates an earlier agent's client_id`);
      // Stored without a user; the user is filled in per token.
      jwtAgents.set(key, principal(a.tenant, a.id, null, "jwt"));
    }
  });
  const digests = bearers.map((b) => b.digest);

  const getKey =
    jwt === undefined
      ? undefined
      : guardKeyResolver(
          opts.jwks ?? createRemoteJWKSet(new URL(jwt.jwks_uri), { ...DEFAULT_JWKS_OPTIONS, ...opts.jwksOptions }),
        );
  const verifyOptions =
    jwt === undefined
      ? undefined
      : {
          issuer: jwt.issuer,
          audience: jwt.audience ?? defaultAudiences(config.server.public_url),
          algorithms: [...(jwt.algorithms ?? DEFAULT_ALGORITHMS)],
          clockTolerance: jwt.clock_tolerance_seconds,
          requiredClaims: ["exp", "iss", "aud"],
          ...(jwt.typ === undefined ? {} : { typ: jwt.typ }),
        };

  async function fromJwt(token: string): Promise<Principal> {
    if (getKey === undefined || verifyOptions === undefined || jwt === undefined) throw refuse("invalid token");
    const payload = await verifyJwt(token, getKey, verifyOptions);
    const clientId = optionalString(payload, "client_id");
    const azp = optionalString(payload, "azp");
    const sub = optionalString(payload, "sub");
    if (clientId !== undefined && azp !== undefined && clientId !== azp) throw refuse("invalid claims");
    const named = clientId ?? azp;
    // sub names the agent only when the operator says its IdP issues client-credentials tokens that way.
    const agentClient = named ?? (jwt.client_credentials_sub ? sub : undefined);
    if (agentClient === undefined) throw refuse("invalid claims");
    // A user delegated access only when the agent is named separately and sub is someone else (M3 D4).
    const userId = named !== undefined && sub !== undefined && sub !== named ? sub : null;
    let tenant = "";
    if (jwt.tenant_claim !== undefined) {
      const claimed = Object.hasOwn(payload, jwt.tenant_claim) ? payload[jwt.tenant_claim] : undefined;
      if (!isTenantId(claimed)) throw refuse("invalid claims");
      tenant = claimed;
    }
    const agent = jwtAgents.get(clientKey(tenant, agentClient));
    if (agent === undefined) throw refuse("unknown agent");
    return principal(agent.tenantId, agent.agentId, userId, "jwt");
  }

  return {
    async authenticate(headers: Headers): Promise<Principal> {
      const token = bearerToken(headers);
      // Always hash and compare against every static token first, whatever the token looks like.
      const i = matchTokenHash(tokenDigest(token), digests);
      if (i >= 0) return (bearers[i] as BearerEntry).principal;
      if (jwt !== undefined && JWT_SHAPE.test(token)) return fromJwt(token);
      throw refuse("invalid token");
    },
  };
}
