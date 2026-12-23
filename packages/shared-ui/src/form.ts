// The edit form generated from a tool's input schema (M9 D7). Simple top-level types become fields; anything
// else is a JSON textarea for that property. M8's `decide` validates the result against the full schema.

/** One generated form field (M9 D7). */
export interface FormField {
  readonly name: string;
  readonly label: string;
  readonly kind: "text" | "number" | "integer" | "boolean" | "enum" | "json";
  readonly required: boolean;
  readonly value: string;
  readonly options?: readonly string[];
  readonly description?: string;
}

type Prop = { type?: unknown; enum?: unknown; description?: unknown; title?: unknown };

function kindOf(p: Prop): FormField["kind"] {
  if (Array.isArray(p.enum) && p.enum.every((e) => typeof e === "string")) return "enum";
  switch (p.type) {
    case "string":
      return "text";
    case "integer":
      return "integer";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    default:
      return "json";
  }
}

function show(kind: FormField["kind"], v: unknown): string {
  if (v === undefined) return "";
  if (kind === "json") return JSON.stringify(v, null, 2);
  return typeof v === "string" ? v : String(v);
}

/** Fields for a tool's input schema, prefilled from args; arg keys the schema does not list get JSON fields. */
export function schemaFields(schema: unknown, args: Record<string, unknown>): FormField[] {
  const s = (schema ?? {}) as { properties?: Record<string, Prop>; required?: unknown };
  const props = s.properties && typeof s.properties === "object" ? s.properties : {};
  const required = new Set(Array.isArray(s.required) ? s.required.filter((x) => typeof x === "string") : []);
  const fields: FormField[] = Object.entries(props).map(([name, p]) => {
    const kind = kindOf(p ?? {});
    // A value that does not fit its declared scalar type is shown as JSON, so it is never silently changed.
    const v = args[name];
    // Only a value the field can give back unchanged is shown as that field (review M9: the round trip must
    // be exact); "" in an optional field would read back as absent, so it is shown as JSON too.
    const optionalEmpty = v === "" && !required.has(name);
    const fits =
      v === undefined ||
      (kind === "text" && typeof v === "string" && !optionalEmpty) ||
      (kind === "enum" && typeof v === "string" && !optionalEmpty && (p.enum as unknown[]).includes(v)) ||
      (kind === "integer" && Number.isSafeInteger(v)) ||
      (kind === "number" && typeof v === "number" && Number.isFinite(v)) ||
      (kind === "boolean" && typeof v === "boolean") ||
      kind === "json";
    const k = fits ? kind : "json";
    return {
      name,
      label: typeof p?.title === "string" ? p.title : name,
      kind: k,
      required: required.has(name),
      value: show(k, v),
      ...(k === "enum" ? { options: (p.enum as string[]).slice() } : {}),
      ...(typeof p?.description === "string" ? { description: p.description } : {}),
    };
  });
  for (const [name, v] of Object.entries(args)) {
    if (!Object.hasOwn(props, name))
      fields.push({ name, label: name, kind: "json", required: false, value: show("json", v) });
  }
  return fields;
}

const INT = /^-?\d+$/;
const NUM = /^-?(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?$/;

/** Turns submitted form values back into args. An empty optional field is omitted. */
export function parseFields(
  fields: readonly FormField[],
  form: Record<string, string>,
): { ok: true; args: Record<string, unknown> } | { ok: false; field: string; message: string } {
  const args: Record<string, unknown> = {};
  // defineProperty, so a key named __proto__ is an own key, not the prototype (code review M9).
  const put = (k: string, v: unknown) =>
    Object.defineProperty(args, k, { value: v, enumerable: true, writable: true, configurable: true });
  for (const f of fields) {
    const raw = form[f.name] ?? "";
    if (raw.trim() === "" && f.kind !== "text") {
      if (f.required) return { ok: false, field: f.name, message: "is required" };
      continue;
    }
    if (raw === "" && f.kind === "text" && !f.required) continue;
    switch (f.kind) {
      case "text":
      case "enum":
        // A textarea submits CRLF; the stored value used LF.
        put(f.name, f.kind === "text" ? raw.replace(/\r\n/g, "\n") : raw);
        break;
      case "integer":
        if (!INT.test(raw.trim()) || !Number.isSafeInteger(Number(raw))) {
          return { ok: false, field: f.name, message: "must be a whole number" };
        }
        put(f.name, Number(raw));
        break;
      case "number":
        if (!NUM.test(raw.trim()) || !Number.isFinite(Number(raw)))
          return { ok: false, field: f.name, message: "must be a number" };
        put(f.name, Number(raw));
        break;
      case "boolean":
        if (raw !== "true" && raw !== "false") return { ok: false, field: f.name, message: "must be true or false" };
        put(f.name, raw === "true");
        break;
      case "json":
        try {
          put(f.name, JSON.parse(raw));
        } catch {
          return { ok: false, field: f.name, message: "must be valid JSON" };
        }
        break;
    }
  }
  return { ok: true, args };
}
