import { createHash } from "node:crypto";
import { type GateConfig, GateError, parseConfig } from "@drafthold/core";
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWK, type JWTPayload, SignJWT } from "jose";
import { expect } from "vitest";

// Computed here, not with hashAgentToken, so the tests do not depend on the code under test.
const hashAgentToken = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");

export const PUBLIC_URL = "https://gate.example.com";
export const ISSUER = "https://idp.example.com/";

// Token-shaped fixtures are assembled at runtime so the secret scan does not flag them.
export const TOKEN_BOT = ["dh", "botTokenValue0123456789abcdefghijklmnopqrstu"].join("_");
export const TOKEN_OPS = ["dh", "opsTokenValue0123456789abcdefghijklmnopqrstu"].join("_");
export const TOKEN_LAST = ["dh", "lastTokenValue0123456789abcdefghijklmnopqrst"].join("_");

export interface ConfigOpts {
  readonly jwt?: boolean;
  readonly tenantClaim?: string;
  readonly audience?: string;
  readonly jwksUri?: string;
  readonly extraAgents?: string;
  readonly clientCredentialsSub?: boolean;
  readonly typ?: string;
  readonly publicUrl?: string;
}

/** A parsed config with three bearer agents and, optionally, JWT agents. */
export function makeConfig(o: ConfigOpts = {}): GateConfig {
  const jwt = o.jwt
    ? `auth:\n  jwt:\n    issuer: "${ISSUER}"\n    jwks_uri: "${o.jwksUri ?? "https://idp.example.com/jwks"}"\n` +
      (o.audience ? `    audience: "${o.audience}"\n` : "") +
      (o.tenantClaim ? `    tenant_claim: ${o.tenantClaim}\n` : "") +
      (o.clientCredentialsSub ? "    client_credentials_sub: true\n" : "") +
      (o.typ ? `    typ: "${o.typ}"\n` : "")
    : "";
  const jwtAgents = o.jwt
    ? "  - id: ci\n    tenant: acme\n    auth: { kind: jwt, client_id: ci-client }\n" +
      (o.tenantClaim ? "  - id: ci-globex\n    tenant: globex\n    auth: { kind: jwt, client_id: ci-client }\n" : "")
    : "";
  const yaml = `server:\n  public_url: ${o.publicUrl ?? PUBLIC_URL}\ndatabase_url: postgres://h/db\n${jwt}agents:
  - id: bot
    tenant: acme
    auth: { kind: bearer, token_hash: "${hashAgentToken(TOKEN_BOT)}" }
  - id: ops
    tenant: globex
    auth: { kind: bearer, token_hash: "${hashAgentToken(TOKEN_OPS)}" }
  - id: last
    tenant: acme
    auth: { kind: bearer, token_hash: "${hashAgentToken(TOKEN_LAST)}" }
${jwtAgents}${o.extraAgents ?? ""}`;
  return parseConfig(yaml, {});
}

export function bearerHeaders(token: string, extra: Record<string, string> = {}): Headers {
  return new Headers({ authorization: `Bearer ${token}`, ...extra });
}

export interface Signer {
  readonly kid: string;
  readonly jwk: JWK;
  sign(
    claims: JWTPayload,
    opts?: { aud?: string | string[] | null; iss?: string; exp?: number | null; kid?: string | null; typ?: string },
  ): Promise<string>;
}

/** An ES256 key pair with a `kid`, and a signer with sensible default claims. */
export async function makeSigner(kid: string): Promise<Signer> {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: "ES256", use: "sig" };
  return {
    kid,
    jwk,
    async sign(claims, opts = {}) {
      const now = Math.floor(Date.now() / 1000);
      const t = new SignJWT(claims)
        .setProtectedHeader(
          opts.kid === null
            ? { alg: "ES256", typ: opts.typ ?? "JWT" }
            : { alg: "ES256", kid: opts.kid ?? kid, typ: opts.typ ?? "JWT" },
        )
        .setIssuedAt(now);
      t.setIssuer(opts.iss ?? ISSUER);
      const aud = opts.aud === undefined ? PUBLIC_URL : opts.aud;
      if (aud !== null) t.setAudience(aud);
      const exp = opts.exp === undefined ? now + 300 : opts.exp;
      if (exp !== null) t.setExpirationTime(exp);
      return t.sign(privateKey);
    },
  };
}

export function localJwks(...signers: Signer[]) {
  return createLocalJWKSet({ keys: signers.map((s) => s.jwk) });
}

export async function refusal(p: Promise<unknown>): Promise<GateError> {
  const e = await p.then(
    () => {
      throw new Error("expected a refusal");
    },
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(GateError);
  return e as GateError;
}
