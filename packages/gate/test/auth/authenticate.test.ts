import { inspect } from "node:util";
import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { createAuthenticator, type Principal } from "../../src/index.ts";
import {
  bearerHeaders,
  ISSUER,
  localJwks,
  makeConfig,
  makeSigner,
  PUBLIC_URL,
  refusal,
  TOKEN_BOT,
  TOKEN_LAST,
  TOKEN_OPS,
} from "./helpers.ts";

const reason = (msg: string) => msg.replace(/^Authentication failed: /, "");

describe("bearer tokens", () => {
  const auth = createAuthenticator(makeConfig());

  it("M3-2: a configured token gives the agent's principal", async () => {
    await expect(auth.authenticate(bearerHeaders(TOKEN_BOT))).resolves.toEqual({
      tenantId: "acme",
      agentId: "bot",
      userId: null,
      authKind: "bearer",
    });
    await expect(auth.authenticate(bearerHeaders(TOKEN_OPS))).resolves.toMatchObject({
      tenantId: "globex",
      agentId: "ops",
    });
    await expect(auth.authenticate(bearerHeaders(TOKEN_LAST))).resolves.toMatchObject({ agentId: "last" });
  });

  it.each(["bearer", "BEARER", "BeArEr"])("M3-2: the scheme %s is matched without case", async (scheme) => {
    const p = await auth.authenticate(new Headers({ authorization: `${scheme} ${TOKEN_BOT}` }));
    expect(p.agentId).toBe("bot");
  });

  it.each([
    ["no authorization header", new Headers(), "missing credentials"],
    ["an empty header", new Headers({ authorization: "" }), "missing credentials"],
    ["the Basic scheme", new Headers({ authorization: "Basic Ym90OnB3" }), "malformed credentials"],
    ["a scheme without a token", new Headers({ authorization: "Bearer" }), "malformed credentials"],
    ["two tokens", new Headers({ authorization: `Bearer ${TOKEN_BOT} ${TOKEN_OPS}` }), "malformed credentials"],
    [
      "two authorization headers",
      (() => {
        const h = new Headers();
        h.append("authorization", `Bearer ${TOKEN_BOT}`);
        h.append("authorization", `Bearer ${TOKEN_OPS}`);
        return h;
      })(),
      "malformed credentials",
    ],
    ["a character outside the token alphabet", bearerHeaders(`${TOKEN_BOT}!`), "malformed credentials"],
    ["a token over 16384 characters", bearerHeaders("a".repeat(16385)), "malformed credentials"],
    ["a tab instead of a space", new Headers({ authorization: `Bearer\t${TOKEN_BOT}` }), "malformed credentials"],
    [
      "an unknown token",
      bearerHeaders(["dh", "unknownTokenValue0123456789abcdefghijklmnop"].join("_")),
      "invalid token",
    ],
    ["a configured token with one character changed", bearerHeaders(`${TOKEN_BOT.slice(0, -1)}v`), "invalid token"],
  ])("M3-3: %s is refused", async (_label, headers, want) => {
    const err = await refusal(auth.authenticate(headers));
    expect(err.code).toBe("unauthenticated");
    expect(err.expose).toBe(true);
    expect(reason(err.message)).toBe(want);
  });

  it("M3-3: a JWT-shaped token is just an invalid token when JWT is not configured", async () => {
    const err = await refusal(auth.authenticate(bearerHeaders("aaa.bbb.ccc")));
    expect(reason(err.message)).toBe("invalid token");
  });

  it("M3-5: caller-set headers never change the principal", async () => {
    const plain = await auth.authenticate(bearerHeaders(TOKEN_BOT));
    const noisy = await auth.authenticate(
      bearerHeaders(TOKEN_BOT, {
        "x-drafthold-user": "mallory",
        "x-tenant-id": "globex",
        "x-agent-id": "ops",
        "drafthold-run-id": "r_forged",
        "mcp-session-id": "s1",
        cookie: "session=ops",
        "x-forwarded-user": "admin",
      }),
    );
    expect(noisy).toEqual(plain);
  });
});

describe("JWT via JWKS", () => {
  async function setup(opts: Parameters<typeof makeConfig>[0] = {}) {
    const k1 = await makeSigner("k1");
    const auth = createAuthenticator(makeConfig({ jwt: true, ...opts }), { jwks: localJwks(k1) });
    return { k1, auth };
  }
  const bearer = (t: string) => bearerHeaders(t);

  it("M3-6: client_id names the agent and a different sub is the delegating user", async () => {
    const { k1, auth } = await setup();
    const p = await auth.authenticate(bearer(await k1.sign({ client_id: "ci-client", sub: "alice" })));
    expect(p).toEqual({ tenantId: "acme", agentId: "ci", userId: "alice", authKind: "jwt" });
  });

  it("M3-6: sub equal to client_id means no delegating user", async () => {
    const { k1, auth } = await setup();
    const p = await auth.authenticate(bearer(await k1.sign({ client_id: "ci-client", sub: "ci-client" })));
    expect(p.userId).toBeNull();
  });

  it("M3-7: azp names the agent when client_id is absent", async () => {
    const { k1, auth } = await setup();
    const p = await auth.authenticate(bearer(await k1.sign({ azp: "ci-client", sub: "bob" })));
    expect(p).toMatchObject({ agentId: "ci", userId: "bob" });
  });

  it("M3-7 (review 1): sub alone is refused unless client_credentials_sub is on", async () => {
    // A user token from the same issuer could otherwise pass as the agent whose client_id equals its sub.
    const { k1, auth } = await setup();
    const err = await refusal(auth.authenticate(bearer(await k1.sign({ sub: "ci-client" }))));
    expect(reason(err.message)).toBe("invalid claims");
  });

  it("M3-7 (review 1): with client_credentials_sub, sub alone is a client-credentials agent with no user", async () => {
    const { k1, auth } = await setup({ clientCredentialsSub: true });
    const p = await auth.authenticate(bearer(await k1.sign({ sub: "ci-client" })));
    expect(p).toMatchObject({ agentId: "ci", userId: null });
  });

  it.each([
    ["client_id different from azp", { client_id: "ci-client", azp: "other" }],
    ["a non-string sub", { client_id: "ci-client", sub: 42 }],
    ["a non-string client_id", { client_id: ["ci-client"] }],
    ["an empty client_id", { client_id: "" }],
    ["no client_id, azp or sub", { scope: "x" }],
  ])("M3-7: %s is refused as invalid claims", async (_label, claims) => {
    const { k1, auth } = await setup();
    const err = await refusal(auth.authenticate(bearer(await k1.sign(claims as never)))); // bad claim types on purpose
    expect(err.code).toBe("unauthenticated");
    expect(reason(err.message)).toBe("invalid claims");
  });

  it.each([
    ["no aud", null, "wrong audience"],
    ["another aud", "https://other.example.com", "wrong audience"],
    ["an aud list without ours", ["https://a.example.com", "https://b.example.com"], "wrong audience"],
    ["our URL with a trailing slash", `${PUBLIC_URL}/`, "wrong audience"],
  ])("M3-8: %s is refused", async (_label, aud, want) => {
    const { k1, auth } = await setup();
    const err = await refusal(auth.authenticate(bearer(await k1.sign({ client_id: "ci-client" }, { aud }))));
    expect(reason(err.message)).toBe(want);
  });

  it("M3-8: an aud list containing the gate's URL passes, and the default audience is public_url", async () => {
    const { k1, auth } = await setup();
    const t = await k1.sign({ client_id: "ci-client" }, { aud: ["https://a.example.com", PUBLIC_URL] });
    await expect(auth.authenticate(bearer(t))).resolves.toMatchObject({ agentId: "ci" });
  });

  it("M3-8: a configured audience replaces public_url", async () => {
    const { k1, auth } = await setup({ audience: "urn:drafthold" });
    const ok = await k1.sign({ client_id: "ci-client" }, { aud: "urn:drafthold" });
    await expect(auth.authenticate(bearer(ok))).resolves.toMatchObject({ agentId: "ci" });
    const err = await refusal(auth.authenticate(bearer(await k1.sign({ client_id: "ci-client" }))));
    expect(reason(err.message)).toBe("wrong audience");
  });

  it("M3-9: the wrong issuer is refused", async () => {
    const { k1, auth } = await setup();
    const t = await k1.sign({ client_id: "ci-client" }, { iss: "https://evil.example.com/" });
    expect(reason((await refusal(auth.authenticate(bearer(t)))).message)).toBe("wrong issuer");
  });

  it("M3-9: a token without exp is refused", async () => {
    const { k1, auth } = await setup();
    const t = await k1.sign({ client_id: "ci-client" }, { exp: null });
    expect(reason((await refusal(auth.authenticate(bearer(t)))).message)).toBe("invalid claims");
  });

  it("M3-9: an expired token is refused, beyond the 30 s tolerance", async () => {
    const { k1, auth } = await setup();
    const now = Math.floor(Date.now() / 1000);
    const late = await k1.sign({ client_id: "ci-client" }, { exp: now - 31 });
    expect(reason((await refusal(auth.authenticate(bearer(late)))).message)).toBe("token expired");
    const withinTolerance = await k1.sign({ client_id: "ci-client" }, { exp: now - 5 });
    await expect(auth.authenticate(bearer(withinTolerance))).resolves.toMatchObject({ agentId: "ci" });
  });

  it("M3-9: a token not yet valid is refused", async () => {
    const { k1, auth } = await setup();
    const t = await k1.sign({ client_id: "ci-client", nbf: Math.floor(Date.now() / 1000) + 120 });
    expect(reason((await refusal(auth.authenticate(bearer(t)))).message)).toBe("token not yet valid");
  });

  it("M3-9: an HS256 token is refused even if the secret were the public key", async () => {
    const { k1, auth } = await setup();
    const secret = new TextEncoder().encode(JSON.stringify(k1.jwk));
    const t = await new SignJWT({ client_id: "ci-client" })
      .setProtectedHeader({ alg: "HS256", kid: "k1" })
      .setIssuer(ISSUER)
      .setAudience(PUBLIC_URL)
      .setExpirationTime("5m")
      .sign(secret);
    expect(reason((await refusal(auth.authenticate(bearer(t)))).message)).toBe("algorithm not allowed");
  });

  it("M3-9: an unsigned token (alg none) is refused", async () => {
    const { auth } = await setup();
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const exp = Math.floor(Date.now() / 1000) + 300;
    const t = `${b64({ alg: "none", typ: "JWT" })}.${b64({ client_id: "ci-client", iss: ISSUER, aud: PUBLIC_URL, exp })}.`;
    const err = await refusal(auth.authenticate(bearer(t)));
    expect(err.code).toBe("unauthenticated");
    expect(reason(err.message)).toBe("algorithm not allowed");
  });

  it("M3-9: a token signed by another key with the same kid fails the signature check", async () => {
    const { auth } = await setup();
    const impostor = await makeSigner("k1");
    const t = await impostor.sign({ client_id: "ci-client" });
    expect(reason((await refusal(auth.authenticate(bearer(t)))).message)).toBe("invalid signature");
  });

  it("M3-9: a token with an unknown kid is refused", async () => {
    const { auth } = await setup();
    const other = await makeSigner("k9");
    const t = await other.sign({ client_id: "ci-client" });
    expect(reason((await refusal(auth.authenticate(bearer(t)))).message)).toBe("unknown signing key");
  });

  it("M3-9: a tampered payload fails the signature check", async () => {
    const { k1, auth } = await setup();
    const [h, , s] = (await k1.sign({ client_id: "ci-client", sub: "alice" })).split(".");
    const exp = Math.floor(Date.now() / 1000) + 300;
    const forged = Buffer.from(
      JSON.stringify({ client_id: "ci-client", sub: "admin", iss: ISSUER, aud: PUBLIC_URL, exp }),
    ).toString("base64url");
    const err = await refusal(auth.authenticate(bearer(`${h}.${forged}.${s}`)));
    expect(reason(err.message)).toBe("invalid signature");
  });

  it("M3-10: with tenant_claim, the claim picks the tenant", async () => {
    const { k1, auth } = await setup({ tenantClaim: "org" });
    await expect(
      auth.authenticate(bearer(await k1.sign({ client_id: "ci-client", org: "acme" }))),
    ).resolves.toMatchObject({
      tenantId: "acme",
      agentId: "ci",
    });
    await expect(
      auth.authenticate(bearer(await k1.sign({ client_id: "ci-client", org: "globex" }))),
    ).resolves.toMatchObject({
      tenantId: "globex",
      agentId: "ci-globex",
    });
  });

  it.each([
    ["a tenant where the client is not configured", { org: "initech" }, "unknown agent"],
    ["a missing claim", {}, "invalid claims"],
    ["an invalid tenant id", { org: "Acme Corp" }, "invalid claims"],
    ["a non-string claim", { org: ["acme"] }, "invalid claims"],
  ])("M3-10: with tenant_claim, %s is refused", async (_label, extra, want) => {
    const { k1, auth } = await setup({ tenantClaim: "org" });
    const err = await refusal(auth.authenticate(bearer(await k1.sign({ client_id: "ci-client", ...extra }))));
    expect(reason(err.message)).toBe(want);
  });

  it("M3-10: without tenant_claim, a tenant-looking claim is ignored", async () => {
    const { k1, auth } = await setup();
    const p = await auth.authenticate(
      bearer(await k1.sign({ client_id: "ci-client", org: "globex", tenant: "globex", tenant_id: "globex" })),
    );
    expect(p.tenantId).toBe("acme");
  });

  it("M3-11: a client that is not configured is an unknown agent", async () => {
    const { k1, auth } = await setup();
    const err = await refusal(auth.authenticate(bearer(await k1.sign({ client_id: "stranger" }))));
    expect(reason(err.message)).toBe("unknown agent");
  });

  it("M3-11: a bearer agent's id used as a JWT client is an unknown agent", async () => {
    const { k1, auth } = await setup();
    const err = await refusal(auth.authenticate(bearer(await k1.sign({ client_id: "bot" }))));
    expect(reason(err.message)).toBe("unknown agent");
  });

  it("M3-2 (review 1): RFC 6750 allows several spaces after the scheme", async () => {
    const { auth } = await setup();
    await expect(auth.authenticate(new Headers({ authorization: `Bearer   ${TOKEN_BOT}` }))).resolves.toMatchObject({
      agentId: "bot",
    });
  });

  it("M3-6 (review 1): a JWT larger than 4096 characters is accepted", async () => {
    const { k1, auth } = await setup();
    const t = await k1.sign({ client_id: "ci-client", groups: Array.from({ length: 300 }, (_, i) => `group-${i}`) });
    expect(t.length).toBeGreaterThan(4096);
    await expect(auth.authenticate(bearer(t))).resolves.toMatchObject({ agentId: "ci" });
  });

  it("M3-9 (review 1): with several keys and no kid, the key that verifies is used", async () => {
    const k1 = await makeSigner("k1");
    const k2 = await makeSigner("k2");
    const strip = ({ kid: _k, ...jwk }: typeof k1.jwk) => jwk;
    const { createLocalJWKSet } = await import("jose");
    const auth = createAuthenticator(makeConfig({ jwt: true }), {
      jwks: createLocalJWKSet({ keys: [strip(k1.jwk), strip(k2.jwk)] }),
    });
    for (const s of [k1, k2]) {
      const t = await s.sign({ client_id: "ci-client" }, { kid: null });
      await expect(auth.authenticate(bearer(t))).resolves.toMatchObject({ agentId: "ci" });
    }
    const stranger = await makeSigner("k3");
    const err = await refusal(
      auth.authenticate(bearer(await stranger.sign({ client_id: "ci-client" }, { kid: null }))),
    );
    expect(reason(err.message)).toBe("invalid signature");
  });

  it("M3-9 (code review 2): with several keys and no kid, a claim failure on the signing key is reported, not a later signature failure", async () => {
    const k1 = await makeSigner("k1");
    const k2 = await makeSigner("k2");
    const strip = ({ kid: _k, ...jwk }: typeof k1.jwk) => jwk;
    const { createLocalJWKSet } = await import("jose");
    const auth = createAuthenticator(makeConfig({ jwt: true }), {
      jwks: createLocalJWKSet({ keys: [strip(k1.jwk), strip(k2.jwk)] }),
    });
    const expired = await k1.sign({ client_id: "ci-client" }, { kid: null, exp: Math.floor(Date.now() / 1000) - 600 });
    expect(reason((await refusal(auth.authenticate(bearer(expired)))).message)).toBe("token expired");
    const wrongAud = await k2.sign({ client_id: "ci-client" }, { kid: null, aud: "https://other.example.com" });
    expect(reason((await refusal(auth.authenticate(bearer(wrongAud)))).message)).toBe("wrong audience");
  });

  it("M3-9 (code review 2): with auth.jwt.typ set, a token of another type is refused", async () => {
    const { k1, auth } = await setup({ typ: "at+jwt" });
    const err = await refusal(auth.authenticate(bearer(await k1.sign({ client_id: "ci-client" }))));
    expect(reason(err.message)).toBe("wrong token type");
    const ok = await k1.sign({ client_id: "ci-client" }, { typ: "at+jwt" });
    await expect(auth.authenticate(bearer(ok))).resolves.toMatchObject({ agentId: "ci" });
  });

  it("M3-9 (code review 3): with several kid-less keys, an unusable key listed first does not block the key that signed", async () => {
    const { exportJWK, generateKeyPair, SignJWT, createLocalJWKSet } = await import("jose");
    const { generateKeyPairSync } = await import("node:crypto");
    // jose refuses RSA keys under 2048 bits at verify time with a TypeError, not a signature failure.
    const weak = generateKeyPairSync("rsa", { modulusLength: 1024 });
    const weakJwk = { ...(await exportJWK(weak.publicKey)), alg: "RS256" };
    const strong = await generateKeyPair("RS256", { extractable: true });
    const strongJwk = { ...(await exportJWK(strong.publicKey)), alg: "RS256" };
    const auth = createAuthenticator(makeConfig({ jwt: true }), {
      jwks: createLocalJWKSet({ keys: [weakJwk, strongJwk] }),
    });
    const t = await new SignJWT({ client_id: "ci-client" })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(ISSUER)
      .setAudience(PUBLIC_URL)
      .setExpirationTime("5m")
      .sign(strong.privateKey);
    await expect(auth.authenticate(bearer(t))).resolves.toMatchObject({ agentId: "ci" });
  });

  it("M3-9 (code review 3): a resolver that throws a bare JWKSMultipleMatchingKeys gives a GateError, not a TypeError", async () => {
    const { errors } = await import("jose");
    const k1 = await makeSigner("k1");
    const auth = createAuthenticator(makeConfig({ jwt: true }), {
      jwks: async () => {
        throw new errors.JWKSMultipleMatchingKeys();
      },
    });
    const err = await refusal(auth.authenticate(bearer(await k1.sign({ client_id: "ci-client" }))));
    expect(err.code).toBe("unauthenticated");
    expect(reason(err.message)).toBe("unknown signing key");
  });

  it.each([
    ["https://gate.example.com", "https://gate.example.com"],
    ["https://gate.example.com/", "https://gate.example.com"],
    ["https://gate.example.com/", "https://gate.example.com/mcp"],
    ["https://GATE.example.com", "https://gate.example.com/mcp"],
  ])("M3-8 (code review 4): with public_url %s, the default audience accepts %s", async (publicUrl, aud) => {
    const { k1, auth } = await setup({ publicUrl });
    await expect(auth.authenticate(bearer(await k1.sign({ client_id: "ci-client" }, { aud })))).resolves.toMatchObject({
      agentId: "ci",
    });
  });

  it.each([
    ["https://gate.example.com/"],
    ["https://gate.example.com/mcp/"],
    ["https://gate.example.com/ui"],
    ["gate.example.com"],
  ])("M3-8 (code review 4): the default audience still refuses %s", async (aud) => {
    const { k1, auth } = await setup({ publicUrl: "https://gate.example.com/" });
    const err = await refusal(auth.authenticate(bearer(await k1.sign({ client_id: "ci-client" }, { aud }))));
    expect(reason(err.message)).toBe("wrong audience");
  });

  it.each([
    ["a JWT client id", [{ id: "ci2", tenant: "globex", auth: { kind: "jwt" as const, client_id: "ci-client" } }]],
    [
      "a bearer hash",
      [
        { id: "bot2", tenant: "globex", auth: { kind: "bearer" as const, token_hash: "0".repeat(64) } },
        { id: "bot3", tenant: "acme", auth: { kind: "bearer" as const, token_hash: "0".repeat(64) } },
      ],
    ],
  ])(
    "M3-15 (code review 4): a config that skipped parseConfig with a duplicate %s is refused by createAuthenticator",
    (_label, extra) => {
      // parseConfig refuses these; build the config by hand, the way a later sync path might.
      const good = makeConfig({ jwt: true });
      const cfg = { ...good, agents: [...good.agents, ...extra] };
      let err: unknown;
      try {
        createAuthenticator(cfg, {
          jwks: async () => {
            throw new Error("unused");
          },
        });
      } catch (e) {
        err = e;
      }
      expect((err as { code?: string }).code).toBe("config_invalid");
    },
  );

  it("M3-9 (code review 5): with several kid-less keys, a bad payload from the signing key is reported, not 'invalid signature'", async () => {
    const { CompactSign, createLocalJWKSet, exportJWK, generateKeyPair } = await import("jose");
    const a = await generateKeyPair("ES256", { extractable: true });
    const b = await generateKeyPair("ES256", { extractable: true });
    const jwk = async (k: Parameters<typeof exportJWK>[0]) => ({ ...(await exportJWK(k)), alg: "ES256" });
    const auth = createAuthenticator(makeConfig({ jwt: true }), {
      jwks: createLocalJWKSet({ keys: [await jwk(a.publicKey), await jwk(b.publicKey)] }),
    });
    // A JWS whose payload is a JSON array, not a claims object: jose rejects it only after the signature verifies.
    const t = await new CompactSign(new TextEncoder().encode("[1]"))
      .setProtectedHeader({ alg: "ES256" })
      .sign(b.privateKey);
    expect(reason((await refusal(auth.authenticate(bearer(t)))).message)).toBe("invalid token");
  });

  it("M3-18 (code review 5): a private key in a key set that loaded is a refusal, not auth_unavailable", async () => {
    const { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } = await import("jose");
    const kp = await generateKeyPair("ES256", { extractable: true });
    const auth = createAuthenticator(makeConfig({ jwt: true }), {
      jwks: createLocalJWKSet({ keys: [{ ...(await exportJWK(kp.privateKey)), kid: "kp", alg: "ES256" }] }),
    });
    const t = await new SignJWT({ client_id: "ci-client" })
      .setProtectedHeader({ alg: "ES256", kid: "kp" })
      .setIssuer(ISSUER)
      .setAudience(PUBLIC_URL)
      .setExpirationTime("5m")
      .sign(kp.privateKey);
    const err = await refusal(auth.authenticate(bearer(t)));
    expect(err.code).toBe("unauthenticated");
    expect(reason(err.message)).toBe("unknown signing key");
  });

  it("M3-3: static tokens still work when JWT is configured", async () => {
    const { auth } = await setup();
    await expect(auth.authenticate(bearerHeaders(TOKEN_BOT))).resolves.toMatchObject({
      agentId: "bot",
      authKind: "bearer",
    });
  });

  it("M3-18 (unit): a key resolver failure is auth_unavailable, never a principal", async () => {
    const k1 = await makeSigner("k1");
    const auth = createAuthenticator(makeConfig({ jwt: true }), {
      jwks: async () => {
        throw new TypeError("fetch failed");
      },
    });
    const err = await refusal(auth.authenticate(bearer(await k1.sign({ client_id: "ci-client" }))));
    expect(err.code).toBe("auth_unavailable");
    expect(err.expose).toBe(true);
  });

  it("M3-5: caller-set headers never change a JWT principal", async () => {
    const { k1, auth } = await setup();
    const t = await k1.sign({ client_id: "ci-client", sub: "alice" });
    const plain = await auth.authenticate(bearer(t));
    const noisy = await auth.authenticate(bearerHeaders(t, { "x-drafthold-user": "mallory", "x-tenant-id": "globex" }));
    expect(noisy).toEqual(plain);
  });
});

describe("no token material in principals or errors", () => {
  function leaks(haystack: string, needles: string[]): string[] {
    return needles.filter((n) => haystack.includes(n));
  }

  it("M3-12 (review 3): tenant-claim refusals and auth_unavailable hold no claim values or cause", async () => {
    const k1 = await makeSigner("k1");
    const withClaim = createAuthenticator(makeConfig({ jwt: true, tenantClaim: "org" }), { jwks: localJwks(k1) });
    const down = createAuthenticator(makeConfig({ jwt: true }), {
      jwks: async () => {
        throw new TypeError("fetch failed for claim-value-9c1d");
      },
    });
    const cases: Array<[ReturnType<typeof createAuthenticator>, string, string]> = [];
    for (const org of ["Acme Corp", "initech"])
      cases.push([withClaim, await k1.sign({ client_id: "ci-client", org }), org]);
    cases.push([down, await k1.sign({ client_id: "ci-client", sub: "claim-value-9c1d" }), "claim-value-9c1d"]);
    for (const [auth, t, value] of cases) {
      const err = await refusal(auth.authenticate(bearerHeaders(t)));
      const text = `${err.message}${JSON.stringify(err)}${inspect(err, { showHidden: true, depth: 9 })}`;
      expect(err.cause).toBeUndefined();
      expect(leaks(text, [t, value, "fetch failed"])).toEqual([]);
    }
  });

  it("M3-12: a bearer principal and a bearer refusal hold no token or hash", async () => {
    const { createHash } = await import("node:crypto");
    const auth = createAuthenticator(makeConfig());
    const hash = createHash("sha256").update(TOKEN_BOT).digest("hex");
    const p: Principal = await auth.authenticate(bearerHeaders(TOKEN_BOT));
    expect(leaks(`${JSON.stringify(p)}${inspect(p, { showHidden: true, depth: 9 })}`, [TOKEN_BOT, hash])).toEqual([]);
    const wrong = `${TOKEN_BOT.slice(0, -1)}v`;
    const err = await refusal(auth.authenticate(bearerHeaders(wrong)));
    const text = `${err.message}${JSON.stringify(err)}${inspect(err, { showHidden: true, depth: 9 })}`;
    expect(err.cause).toBeUndefined();
    // Review 1: also the hash of the token actually presented, the one hash the refusal path computes.
    const wrongHash = createHash("sha256").update(wrong).digest("hex");
    expect(leaks(text, [wrong, hash, wrongHash, wrongHash.slice(0, 12)])).toEqual([]);
  });

  it("M3-12: a JWT principal and JWT refusals hold no token or claim values", async () => {
    const k1 = await makeSigner("k1");
    const auth = createAuthenticator(makeConfig({ jwt: true }), { jwks: localJwks(k1) });
    const good = await k1.sign({ client_id: "ci-client", sub: "alice" });
    const p = await auth.authenticate(bearerHeaders(good));
    expect(
      leaks(`${JSON.stringify(p)}${inspect(p, { showHidden: true, depth: 9 })}`, [good, good.split(".")[2] ?? "x"]),
    ).toEqual([]);
    expect(Object.getOwnPropertySymbols(p)).toEqual([]);
    expect(Object.getOwnPropertyNames(p).sort()).toEqual(["agentId", "authKind", "tenantId", "userId"]);
    const secretish = "claim-value-7f3a";
    for (const t of [
      await k1.sign({ client_id: "ci-client", sub: secretish }, { aud: "https://other.example.com" }),
      await k1.sign({ client_id: secretish }),
      await k1.sign({ client_id: "ci-client", sub: secretish }, { exp: Math.floor(Date.now() / 1000) - 600 }),
    ]) {
      const err = await refusal(auth.authenticate(bearerHeaders(t)));
      const text = `${err.message}${JSON.stringify(err)}${inspect(err, { showHidden: true, depth: 9 })}`;
      expect(err.cause).toBeUndefined();
      expect(leaks(text, [t, secretish, "other.example.com"])).toEqual([]);
    }
  });
});
