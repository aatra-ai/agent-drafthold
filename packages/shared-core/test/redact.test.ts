import { describe, expect, it } from "vitest";
import { AatraError, compilePaths, DEFAULT_SECRET_KEYS, type Json, REDACTED, redact } from "../src/index.ts";

const NONE = compilePaths([]);

describe("redact", () => {
  it("M2-1: redacts exactly the matched paths and leaves the input untouched", () => {
    const input: Json = {
      a: { b: "secret-b", c: "keep" },
      items: [{ ssn: "111", name: "x" }, { ssn: "222" }],
      deep: { x: { card: "4111" }, card: "4222", y: [{ card: "4333" }] },
      list: ["l0", "l1", "l2"],
    };
    const before = JSON.stringify(input);
    const out = redact(input, compilePaths(["$.a.b", "$.items[*].ssn", "$.**.card", "$.list[1]"]), { secretKeys: [] });
    expect(out).toEqual({
      a: { b: REDACTED, c: "keep" },
      items: [{ ssn: REDACTED, name: "x" }, { ssn: REDACTED }],
      deep: { x: { card: REDACTED }, card: REDACTED, y: [{ card: REDACTED }] },
      list: ["l0", REDACTED, "l2"],
    });
    expect(JSON.stringify(input)).toBe(before);
  });

  it("M2-1: `*` matches any key or index at one level, and whole subtrees can be redacted", () => {
    const out = redact({ a: { x: { v: 1 }, y: { v: 2 } }, b: [{ v: 3 }] }, compilePaths(["$.a.*.v", "$.b"]), {
      secretKeys: [],
    });
    expect(out).toEqual({ a: { x: { v: REDACTED }, y: { v: REDACTED } }, b: REDACTED });
  });

  it("M2-2: default secret keys are redacted at any depth, case-insensitively; look-alikes are kept", () => {
    expect(DEFAULT_SECRET_KEYS).toEqual(
      expect.arrayContaining(["password", "token", "api_key", "authorization", "secret", "private_key"]),
    );
    const out = redact(
      {
        Password: "p",
        nested: { API_KEY: "k", x: { token: "t" } },
        tokens_used: 12,
        auth_mode: "basic",
        list: [{ Authorization: "Bearer z" }],
      },
      NONE,
    );
    expect(out).toEqual({
      Password: REDACTED,
      nested: { API_KEY: REDACTED, x: { token: REDACTED } },
      tokens_used: 12,
      auth_mode: "basic",
      list: [{ Authorization: REDACTED }],
    });
  });

  it("M2-2 (review 1): key variants are normalised (case, - and _) and matched by suffix", () => {
    const out = redact(
      {
        accessToken: "a",
        refresh_token: "b",
        clientSecret: "c",
        privateKey: "d",
        "x-api-key": "e",
        "set-cookie": "f",
        github_token: "g",
        Credentials: "h",
        max_tokens: 100,
        tokens_used: 5,
        token_type: "bearer-type",
        headers: [
          { name: "Authorization", value: "Bearer z" },
          { name: "Accept", value: "json" },
        ],
      },
      NONE,
    );
    expect(out).toEqual({
      accessToken: REDACTED,
      refresh_token: REDACTED,
      clientSecret: REDACTED,
      privateKey: REDACTED,
      "x-api-key": REDACTED,
      "set-cookie": REDACTED,
      github_token: REDACTED,
      Credentials: REDACTED,
      max_tokens: 100,
      tokens_used: 5,
      // Review round 3: "token" matches anywhere unless the value is a number (fail closed).
      token_type: REDACTED,
      headers: [
        { name: "Authorization", value: REDACTED },
        { name: "Accept", value: "json" },
      ],
    });
  });

  it("M2-2 (review 2): secret words anywhere in a key are redacted; token-named numbers (counts) are kept", () => {
    const out = redact(
      {
        aws_secret_access_key: "a",
        secretAccessKey: "b",
        secret_key: "c",
        privateKeyPem: "d",
        password_confirmation: "e",
        passphrase: "f",
        AccessKeyId: "g",
        max_tokens: 1,
        token_type: "bearer",
        tokenizer: "x",
      },
      NONE,
    );
    expect(out).toEqual({
      aws_secret_access_key: REDACTED,
      secretAccessKey: REDACTED,
      secret_key: REDACTED,
      privateKeyPem: REDACTED,
      password_confirmation: REDACTED,
      passphrase: REDACTED,
      AccessKeyId: REDACTED,
      max_tokens: 1,
      token_type: REDACTED,
      tokenizer: REDACTED,
    });
  });

  it("M2-2 (review 3): session ids and token lists match anywhere; token counts are kept", () => {
    const out = redact(
      {
        session_id: "s",
        "x-session-id": "x",
        checkout_session_id: "cs_123",
        tokens: { access: "a" },
        access_tokens: ["gho_x"],
        api_tokens: "t",
        token_value: "v",
        next_page_token: "n",
        secrets: { x: 1 },
        input_tokens: 1200,
        max_tokens: 4096,
      },
      NONE,
    );
    expect(out).toEqual({
      session_id: REDACTED,
      "x-session-id": REDACTED,
      checkout_session_id: REDACTED,
      tokens: REDACTED,
      access_tokens: REDACTED,
      api_tokens: REDACTED,
      token_value: REDACTED,
      next_page_token: REDACTED,
      secrets: REDACTED,
      input_tokens: 1200,
      max_tokens: 4096,
    });
  });

  it("M2-2 (review 4): numbers under strong secret words are redacted; only token-only names keep numbers", () => {
    const out = redact(
      {
        password: 482913,
        secret: 4242,
        session_id: 987654321,
        card: { cvv_secret: 123 },
        api_key: 7,
        max_tokens: 4096,
      },
      NONE,
    );
    expect(out).toEqual({
      password: REDACTED,
      secret: REDACTED,
      session_id: REDACTED,
      card: { cvv_secret: REDACTED },
      api_key: REDACTED,
      max_tokens: 4096,
    });
  });

  it("M2-2 (review 3): flat name/value header lists (Node rawHeaders) are redacted", () => {
    const out = redact({ rawHeaders: ["Authorization", "Bearer x", "Accept", "json"] }, NONE);
    expect(out).toEqual({ rawHeaders: ["Authorization", REDACTED, "Accept", "json"] });
  });

  it("M2-2 (review 2): header tuples and capitalised or key-named header objects are redacted", () => {
    const out = redact(
      {
        raw: [
          ["Authorization", "Bearer X"],
          ["Accept", "json"],
        ],
        aws: [{ Name: "X-Api-Key", Value: "k" }],
        both: [{ name: "x", key: "Authorization", value: "V" }],
      },
      NONE,
    );
    expect(out).toEqual({
      raw: [
        ["Authorization", REDACTED],
        ["Accept", "json"],
      ],
      aws: [{ Name: "X-Api-Key", Value: REDACTED }],
      both: [{ name: "x", key: "Authorization", value: REDACTED }],
    });
  });

  it("M2-1 (review 1): a __proto__ key is kept as data and redacted like any other key", () => {
    const input = JSON.parse('{"args":{"__proto__":{"password":"x","note":"n"},"a":1},"__proto__":"top"}') as Json;
    const out = redact(input, NONE) as Record<string, unknown>;
    expect(Object.keys(out)).toEqual(["args", "__proto__"]);
    expect(JSON.stringify(out)).toBe(
      '{"args":{"__proto__":{"password":"[REDACTED]","note":"n"},"a":1},"__proto__":"top"}',
    );
  });

  it("M2-1 (review 1): non-JSON objects are passed through unchanged, not flattened", () => {
    const d = new Date(0);
    const out = redact({ when: d } as unknown as Json, NONE) as Record<string, unknown>;
    expect(out.when).toBe(d);
  });

  it("M2-1 (review 1): many ** segments over deep input stay fast", () => {
    let deep: Json = { x: "leaf" };
    for (let i = 0; i < 200; i++) deep = { n: deep };
    const t0 = performance.now();
    redact(deep, compilePaths(["$.**.**.**.**.x"]), { secretKeys: [] });
    expect(performance.now() - t0).toBeLessThan(500);
  });

  it.each([["a.b"], ["$."], ["$[x]"], ["$..a"], ["$.a..b"], ["$.a["], [""], ["$.a b"], ["$"], ["$.args.**"], ["$.**"]])(
    "M2-3: %j is not a valid path",
    (p) => {
      let err: unknown;
      try {
        compilePaths([p]);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(AatraError);
      expect((err as AatraError).code).toBe("invalid_argument");
    },
  );
});
