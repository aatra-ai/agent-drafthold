import { describe, expect, it } from "vitest";
import { diffArgs, escapeHtml, html, parseFields, schemaFields } from "../src/index.ts";

describe("M9 escaping", () => {
  it("M9-1: escapes markup, quotes and ampersands", () => {
    expect(escapeHtml(`<script>alert("x")</script> & 'y'`)).toBe(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;",
    );
  });

  it("M9-1: html escapes every value, keeps nested html, joins arrays, drops null and false", () => {
    const evil = `<img src=x onerror="a()">`;
    const inner = html`<b>${evil}</b>`;
    const out = html`<p title="${evil}">${inner}${[html`<i>1</i>`, "<2>"]}${null}${false}${42}</p>`.__html;
    expect(out).toBe(
      '<p title="&lt;img src=x onerror=&quot;a()&quot;&gt;"><b>&lt;img src=x onerror=&quot;a()&quot;&gt;</b><i>1</i>&lt;2&gt;42</p>',
    );
  });

  it("M9-1: an object pretending to be Html is escaped", () => {
    const fake = { __html: "<script>" };
    expect(html`${fake}`.__html).not.toContain("<script>");
  });
});

describe("M9 schema form", () => {
  const schema = {
    type: "object",
    properties: {
      title: { type: "string", description: "Issue title" },
      priority: { type: "string", enum: ["low", "high"] },
      amount: { type: "integer" },
      ratio: { type: "number" },
      draft: { type: "boolean" },
      meta: { type: "object" },
      tags: { type: "array", items: { type: "string" } },
    },
    required: ["title", "amount"],
  };

  it("M9-2: each property gets the right kind, required flag and prefilled value", () => {
    const f = schemaFields(schema, { title: "T", amount: 500, tags: ["a"], draft: true });
    const by = Object.fromEntries(f.map((x) => [x.name, x]));
    expect(f.map((x) => x.name)).toEqual(["title", "priority", "amount", "ratio", "draft", "meta", "tags"]);
    expect(by.title).toMatchObject({ kind: "text", required: true, value: "T", description: "Issue title" });
    expect(by.priority).toMatchObject({ kind: "enum", options: ["low", "high"], value: "" });
    expect(by.amount).toMatchObject({ kind: "integer", required: true, value: "500" });
    expect(by.ratio?.kind).toBe("number");
    expect(by.draft).toMatchObject({ kind: "boolean", value: "true" });
    expect(by.meta?.kind).toBe("json");
    // JSON fields are pretty-printed for the textarea.
    expect(by.tags).toMatchObject({ kind: "json", value: JSON.stringify(["a"], null, 2) });
  });

  it("M9-2: args with keys the schema does not list keep them in an extra JSON field", () => {
    const f = schemaFields({ type: "object", properties: { a: { type: "string" } } }, { a: "x", extra: 1 });
    expect(f.at(-1)).toMatchObject({ name: "extra", kind: "json", value: "1" });
  });

  it("M9-3: submitted values are coerced, and empty optional fields are omitted", () => {
    const f = schemaFields(schema, {});
    const r = parseFields(f, {
      title: "Hi",
      priority: "",
      amount: "50",
      ratio: "0.5",
      draft: "false",
      meta: '{"k":1}',
      tags: "",
    });
    expect(r).toEqual({ ok: true, args: { title: "Hi", amount: 50, ratio: 0.5, draft: false, meta: { k: 1 } } });
  });

  it.each([
    ["amount", "5.5"],
    ["amount", "x"],
    ["ratio", "NaN"],
    ["meta", "{not json"],
    ["draft", "maybe"],
  ])("M9-3: a bad %s value %j is an error naming the field", (name, value) => {
    const f = schemaFields(schema, {});
    const r = parseFields(f, { title: "t", amount: "1", [name]: value });
    expect(r).toMatchObject({ ok: false, field: name });
  });
});

describe("M9 form round trip (review)", () => {
  const schema = {
    type: "object",
    properties: {
      n: { type: "integer" },
      level: { type: "string", enum: ["low", "high"] },
      cc: { type: "string" },
      ["__proto__"]: { type: "string" },
    },
    required: [],
  };

  it("M9-2: values a field cannot give back unchanged are shown as JSON", () => {
    const f = schemaFields(schema, { n: 2.5, level: "urgent", cc: "" });
    const by = Object.fromEntries(f.map((x) => [x.name, x]));
    expect(by.n).toMatchObject({ kind: "json", value: "2.5" });
    expect(by.level).toMatchObject({ kind: "json", value: '"urgent"' });
    expect(by.cc).toMatchObject({ kind: "json", value: '""' });
  });

  it("M9-3: unchanged fields parse back to the same args, including __proto__ and CRLF text", () => {
    const args = JSON.parse('{"n":2.5,"level":"urgent","cc":"","__proto__":"x"}');
    const f = schemaFields(schema, args);
    const form = Object.fromEntries(f.map((x) => [x.name, x.value]));
    const r = parseFields(f, form);
    expect(r.ok && JSON.stringify(r.args)).toBe(JSON.stringify(args));
    expect(r.ok && Object.getPrototypeOf(r.args)).toBe(Object.prototype);
    const t = schemaFields({ type: "object", properties: { body: { type: "string" } } }, { body: "a\nb" });
    expect(parseFields(t, { body: "a\r\nb" })).toEqual({ ok: true, args: { body: "a\nb" } });
  });
});

describe("M9 args diff", () => {
  it("M9-4: changes, additions and removals by JSON pointer, nested and in arrays", () => {
    expect(
      diffArgs(
        { amount: 500, to: { name: "a", iban: "x" }, tags: ["a", "b"], gone: 1 },
        { amount: 50, to: { name: "a" }, tags: ["a", "c", "d"], "new/key": true },
      ),
    ).toEqual([
      { path: "/amount", kind: "changed", before: 500, after: 50 },
      { path: "/gone", kind: "removed", before: 1 },
      { path: "/new~1key", kind: "added", after: true },
      { path: "/tags/1", kind: "changed", before: "b", after: "c" },
      { path: "/tags/2", kind: "added", after: "d" },
      { path: "/to/iban", kind: "removed", before: "x" },
    ]);
  });

  it("M9-4: equal values give no entries; a type change is one change", () => {
    expect(diffArgs({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toEqual([]);
    expect(diffArgs({ a: { b: 1 } }, { a: [1] })).toEqual([
      { path: "/a", kind: "changed", before: { b: 1 }, after: [1] },
    ]);
  });
});
