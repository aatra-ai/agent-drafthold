import { describe, expect, it, vi } from "vitest";

// Wrap the real timingSafeEqual so the test sees every comparison the authenticator makes.
const calls = vi.hoisted(() => ({ n: 0 }));
vi.mock("node:crypto", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:crypto")>();
  return {
    ...real,
    timingSafeEqual: (a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView) => {
      calls.n++;
      return real.timingSafeEqual(a, b);
    },
  };
});

const { createAuthenticator } = await import("../../src/index.ts");
const { bearerHeaders, makeConfig, TOKEN_BOT, TOKEN_LAST } = await import("./helpers.ts");

describe("constant-time bearer matching through the authenticator", () => {
  it.each([
    ["the first agent's token", TOKEN_BOT],
    ["the last agent's token", TOKEN_LAST],
    ["an unknown token", ["dh", "unknownTokenValue0123456789abcdefghijklmnop"].join("_")],
  ])("M3-4 (review 1): %s is compared with timingSafeEqual against all three hashes", async (_label, token) => {
    const auth = createAuthenticator(makeConfig());
    calls.n = 0;
    await auth.authenticate(bearerHeaders(token)).catch(() => undefined);
    expect(calls.n).toBe(3);
  });
});
