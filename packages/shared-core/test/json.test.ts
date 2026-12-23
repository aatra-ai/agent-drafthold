import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AatraError, canonicalJson } from "../src/index.ts";

function expectInvalid(value: unknown, path?: string) {
  let err: unknown;
  try {
    canonicalJson(value);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(AatraError);
  expect((err as AatraError).code).toBe("invalid_json_value");
  if (path) expect((err as AatraError).message).toContain(path);
}

describe("canonicalJson", () => {
  it("M0-1: key order does not change the output", () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(canonicalJson({ a: 2, b: 1 })).toBe('{"a":2,"b":1}');
    expect(canonicalJson({ z: { y: [3, { d: 1, c: 2 }] }, a: null })).toBe('{"a":null,"z":{"y":[3,{"c":2,"d":1}]}}');
  });

  it("M0-1: property: reordering keys never changes the output", () => {
    fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (obj) => {
        const reversed = Object.fromEntries(Object.entries(obj).reverse());
        expect(canonicalJson(reversed)).toBe(canonicalJson(obj));
      }),
    );
  });

  it("M0-2: RFC 8785 section 3.2.2 example (numbers, string escapes, literals)", () => {
    // Verbatim from RFC 8785 section 3.2.2; the escape sequences are what this case tests.
    // biome-ignore format: keep the RFC's escape sequences exactly
    const input = JSON.parse(String.raw`{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],"string":"\u20ac$\u000F\u000aA'\u0042\u0022\u005c\\\"\/","literals":[null,true,false]}`);
    expect(canonicalJson(input)).toBe(
      String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\u000f\nA'B\"\\\\\"/"}`,
    );
  });

  it.each([
    [1e21, "1e+21"],
    [1e20, "100000000000000000000"],
    [1e-7, "1e-7"],
    [0.000001, "0.000001"],
    [5e-324, "5e-324"],
    [9007199254740992, "9007199254740992"],
    [1.7976931348623157e308, "1.7976931348623157e+308"],
    [-1.5, "-1.5"],
  ])("M0-2: RFC 8785 number serialisation %s -> %s", (n, expected) => {
    expect(canonicalJson(n)).toBe(expected);
  });

  it("M0-3: keys sort by UTF-16 code units (RFC 8785 section 3.2.3 example)", () => {
    const input = {
      "€": "Euro Sign",
      "\r": "Carriage Return",
      דּ: "Hebrew Letter Dalet With Dagesh",
      "1": "One",
      "😀": "Emoji: Grinning Face",
      "\u0080": "Control",
      ö: "Latin Small Letter O With Diaeresis",
    };
    expect(canonicalJson(input)).toBe(
      '{"\\r":"Carriage Return","1":"One","\u0080":"Control","ö":"Latin Small Letter O With Diaeresis","€":"Euro Sign","😀":"Emoji: Grinning Face","דּ":"Hebrew Letter Dalet With Dagesh"}',
    );
    expect(canonicalJson({ é: 1, e: 2 })).toBe('{"e":2,"é":1}');
  });

  class Thing {
    x = 1;
  }
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;

  it.each([
    ["undefined", undefined],
    ["function", () => 1],
    ["symbol", Symbol("s")],
    ["bigint", 10n],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["Date", new Date(0)],
    ["Map", new Map()],
    ["class instance", new Thing()],
    ["cycle", cyclic],
  ])("M0-4: rejects %s", (_label, value) => {
    expectInvalid(value);
  });

  it("M0-4: the error names the JSON path of the bad value", () => {
    expectInvalid({ a: { b: [1, undefined] } }, "$.a.b[1]");
    expectInvalid({ ok: 1, when: new Date(0) }, "$.when");
  });

  it("M0-5: rejects array holes", () => {
    // biome-ignore lint/suspicious/noSparseArray: the hole is the point of the test
    expectInvalid([1, , 3], "$[1]");
  });

  it("M0-5: -0 serialises as 0", () => {
    expect(canonicalJson(-0)).toBe("0");
    expect(canonicalJson({ n: -0 })).toBe('{"n":0}');
  });

  it("M0-5: objects with a null prototype are plain objects", () => {
    const o = Object.create(null) as Record<string, unknown>;
    o.b = 1;
    o.a = true;
    expect(canonicalJson(o)).toBe('{"a":true,"b":1}');
  });

  it("M0-4 (review): rejects strings and keys with an unpaired surrogate (not I-JSON)", () => {
    const lone = String.fromCharCode(0xd800);
    expectInvalid({ s: `a${lone}` }, "$.s");
    expectInvalid({ [lone]: 1 }, "$");
    const emoji = String.fromCodePoint(0x1f600);
    expect(canonicalJson(emoji)).toBe(JSON.stringify(emoji));
  });
});
