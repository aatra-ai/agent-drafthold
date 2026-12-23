import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { JWK } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuthenticator } from "../../src/index.ts";
import { bearerHeaders, makeConfig, makeSigner, refusal } from "./helpers.ts";

interface Seen {
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
}

/** A local JWKS endpoint whose key set the test can change, recording every request. */
async function jwksServer() {
  let keys: JWK[] = [];
  let delayMs = 0;
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    seen.push({ url: req.url ?? "", headers: req.headers });
    setTimeout(() => {
      if (req.url !== "/jwks") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys }));
    }, delayMs);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    uri: `http://127.0.0.1:${port}/jwks`,
    seen,
    setKeys: (k: JWK[]) => {
      keys = k;
    },
    setDelay: (ms: number) => {
      delayMs = ms;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

describe("JWKS over HTTP", () => {
  let srv: Awaited<ReturnType<typeof jwksServer>>;
  beforeAll(async () => {
    srv = await jwksServer();
  });
  afterAll(async () => {
    await srv.close();
  });

  it("M3-16: rotation: a new kid is fetched, and a removed key stops working once the cache expires", async () => {
    const k1 = await makeSigner("k1");
    const k2 = await makeSigner("k2");
    srv.setKeys([k1.jwk]);
    const auth = createAuthenticator(makeConfig({ jwt: true, jwksUri: srv.uri }), {
      jwksOptions: { cooldownDuration: 0, cacheMaxAge: 200 },
    });
    const t1 = await k1.sign({ client_id: "ci-client" });
    const t2 = await k2.sign({ client_id: "ci-client" });
    await expect(auth.authenticate(bearerHeaders(t1))).resolves.toMatchObject({ agentId: "ci" });

    // The IdP publishes k2 next to k1: a token with the new kid triggers a refetch.
    srv.setKeys([k1.jwk, k2.jwk]);
    await expect(auth.authenticate(bearerHeaders(t2))).resolves.toMatchObject({ agentId: "ci" });

    // The IdP retires k1. After the cache age, the fresh key set no longer has it.
    srv.setKeys([k2.jwk]);
    await new Promise((r) => setTimeout(r, 300));
    const err = await refusal(auth.authenticate(bearerHeaders(t1)));
    expect(err.code).toBe("unauthenticated");
    expect(err.message).toBe("Authentication failed: unknown signing key");
    await expect(auth.authenticate(bearerHeaders(t2))).resolves.toMatchObject({ agentId: "ci" });
  });

  it("M3-17: the JWKS request carries no agent credential and goes only to jwks_uri", async () => {
    const k1 = await makeSigner("k1");
    srv.setKeys([k1.jwk]);
    srv.seen.length = 0;
    const auth = createAuthenticator(makeConfig({ jwt: true, jwksUri: srv.uri }));
    const token = await k1.sign({ client_id: "ci-client", sub: "alice" });
    // Review 1: watch every fetch the process makes, not only those reaching this server.
    const realFetch = globalThis.fetch;
    const fetched: string[] = [];
    globalThis.fetch = (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      fetched.push(input instanceof Request ? input.url : String(input));
      return realFetch(input, init);
    };
    try {
      await auth.authenticate(bearerHeaders(token, { cookie: "session=abc" }));
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(fetched.length).toBeGreaterThan(0);
    expect(new Set(fetched)).toEqual(new Set([srv.uri]));
    expect(srv.seen.length).toBeGreaterThan(0);
    const [header, payload, signature] = token.split(".") as [string, string, string];
    for (const req of srv.seen) {
      expect(req.url).toBe("/jwks");
      expect(req.headers.authorization).toBeUndefined();
      expect(req.headers.cookie).toBeUndefined();
      const all = `${req.url}${JSON.stringify(req.headers)}`;
      for (const part of [header, payload, signature]) expect(all).not.toContain(part);
    }
  });

  it("M3-18: a JWKS endpoint that is down is auth_unavailable", async () => {
    const down = await jwksServer();
    const uri = down.uri;
    await down.close();
    const k1 = await makeSigner("k1");
    const auth = createAuthenticator(makeConfig({ jwt: true, jwksUri: uri }));
    const err = await refusal(auth.authenticate(bearerHeaders(await k1.sign({ client_id: "ci-client" }))));
    expect(err.code).toBe("auth_unavailable");
  });

  it("M3-18: a JWKS endpoint slower than the timeout is auth_unavailable", async () => {
    const k1 = await makeSigner("k1");
    srv.setKeys([k1.jwk]);
    srv.setDelay(500);
    try {
      const auth = createAuthenticator(makeConfig({ jwt: true, jwksUri: srv.uri }), {
        jwksOptions: { timeoutDuration: 100 },
      });
      const err = await refusal(auth.authenticate(bearerHeaders(await k1.sign({ client_id: "ci-client" }))));
      expect(err.code).toBe("auth_unavailable");
    } finally {
      srv.setDelay(0);
    }
  });

  it("M3-18: a JWKS endpoint that answers 404 is auth_unavailable", async () => {
    const k1 = await makeSigner("k1");
    const auth = createAuthenticator(makeConfig({ jwt: true, jwksUri: srv.uri.replace("/jwks", "/missing") }));
    const err = await refusal(auth.authenticate(bearerHeaders(await k1.sign({ client_id: "ci-client" }))));
    expect(err.code).toBe("auth_unavailable");
  });
});
