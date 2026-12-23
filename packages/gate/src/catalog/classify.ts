import type { ClassSource, SideEffectClass, Tool, UpstreamTrust } from "./types.ts";

/** Input to `deriveSideEffectClass`. */
export interface ClassInput {
  readonly tool: Tool;
  readonly trust: UpstreamTrust;
  /** The operator's `side_effect_class` for this tool, which always wins (M4 D5). */
  readonly override?: SideEffectClass;
}

// Whole words of a tool name that mean it sends something to someone (M4 D3).
const SEND_VERBS: ReadonlySet<string> = new Set([
  "send",
  "post",
  "publish",
  "email",
  "mail",
  "message",
  "notify",
  "reply",
  "forward",
  "share",
  "invite",
  "comment",
  "broadcast",
  "tweet",
  "sms",
]);

/** Splits `slack.chat-post`, `send_email` and `sendEmail` into lower-case words. */
function words(name: string): string[] {
  return (
    name
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      // An acronym before a capitalised word: "SMSSend" -> "SMS Send", "APIPost" -> "API Post" (code review CR-7).
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      // Letters and digits: "send2slack" -> "send 2 slack" (code review round 3).
      .replace(/([A-Za-z])(\d)/g, "$1 $2")
      .replace(/(\d)([A-Za-z])/g, "$1 $2")
      .split(/[\s_.-]+/)
      .filter((w) => w !== "")
      .map((w) => w.toLowerCase())
  );
}

// Words that start like a send verb but are not one ("postgres_drop_database" must stay destructive).
const NOT_SEND_PREFIXES: readonly string[] = ["postgres", "posture", "postpone", "postmortem", "postal"];

/**
 * True when the name holds a send word (with `prefixes`, also one that starts a longer word). The name is split both with and without acronym boundaries, so
 * "SMSSend" (SMS + Send) and "SMSes" (one plural word) are both seen (invariant review round 8).
 */
function sendWordIn(name: string, prefixes: boolean): boolean {
  const plain = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Za-z])(\d)/g, "$1 $2")
    .replace(/(\d)([A-Za-z])/g, "$1 $2")
    .split(/[\s_.-]+/)
    .filter((w) => w !== "")
    .map((w) => w.toLowerCase());
  const all = [...words(name), ...plain];
  if (all.some(isSendWord)) return true;
  // On an untrusted upstream a send verb run into the next word ("sendemail", "postmessage") counts too:
  // a false match only makes the tool more cautious (code review round 11).
  return (
    prefixes &&
    all.some(
      (w) =>
        !NOT_SEND_PREFIXES.some((x) => w.startsWith(x)) &&
        [...SEND_VERBS].some((v) => w.length > v.length && w.startsWith(v)),
    )
  );
}

/**
 * A send verb, or its plural or third-person form ("messages", "replies", "publishes"); the word itself is
 * tried first, so "sms" stays "sms" (code review round 7).
 */
function isSendWord(w: string): boolean {
  if (SEND_VERBS.has(w)) return true;
  if (w.endsWith("ies") && SEND_VERBS.has(`${w.slice(0, -3)}y`)) return true;
  // "publishes", "smses" (invariant review round 8).
  if (w.endsWith("es") && SEND_VERBS.has(w.slice(0, -2))) return true;
  return w.endsWith("s") && SEND_VERBS.has(w.slice(0, -1));
}

/** A hint counts only when it is a boolean; anything else is absent (M4 D3). */
function hint(annotations: unknown, key: string): boolean | undefined {
  if (annotations === null || typeof annotations !== "object") return undefined;
  const v = (annotations as Record<string, unknown>)[key];
  return typeof v === "boolean" ? v : undefined;
}

/**
 * The tool's side-effect class and where it came from (TOOL-13; M4 D3 to D5). The operator's override
 * wins. Otherwise, in order: read-only, external-communication, destructive, write-idempotent, and
 * write-non-idempotent by default. On an untrusted upstream, hints can only make a tool more cautious:
 * `readOnlyHint`, `idempotentHint` and `openWorldHint: false` are ignored (gate invariant 8).
 */
export function deriveSideEffectClass(input: ClassInput): { sideEffectClass: SideEffectClass; source: ClassSource } {
  if (input.override !== undefined) return { sideEffectClass: input.override, source: "operator" };
  const a = input.tool.annotations;
  const trusted = input.trust === "trusted";
  if (trusted && hint(a, "readOnlyHint") === true) return { sideEffectClass: "read-only", source: "annotations" };
  // openWorldHint defaults to true in the MCP spec, so only an explicit false rules this out, and only
  // on a trusted upstream: an untrusted one cannot talk its way out of this class (invariant review F2).
  // Untrusted hints cannot lower a class (D4), so the prefix rule does not look at destructiveHint; words
  // that only start like a send verb are excluded instead (invariant review rounds 12 and 13).
  const prefixes = !trusted;
  if ((!trusted || hint(a, "openWorldHint") !== false) && sendWordIn(input.tool.name, prefixes)) {
    return { sideEffectClass: "external-communication", source: "annotations" };
  }
  if (hint(a, "destructiveHint") === true) return { sideEffectClass: "destructive", source: "annotations" };
  if (trusted && hint(a, "idempotentHint") === true) {
    return { sideEffectClass: "write-idempotent", source: "annotations" };
  }
  return { sideEffectClass: "write-non-idempotent", source: "default" };
}
