// Outcome mapping and idempotency injection (M10 D5, D6).
import { GateError } from "@drafthold/core";
import { type CallToolResult, ProtocolError, SdkError } from "@modelcontextprotocol/client";

/** How one dispatch ended (M10 D6). */
export interface Outcome {
  readonly status: "succeeded" | "failed" | "unknown";
  readonly error?: { readonly code: string; readonly message: string; readonly reason?: string };
}

const MAX_MESSAGE = 500;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, MAX_MESSAGE);

/**
 * Maps a dispatch result or thrown error to an attempt status (M10 D6). `failed` only when the upstream
 * answered no, or when no connection was made (nothing sent); anything that may have reached it is `unknown`.
 */
export function classifyOutcome(r: { readonly result?: CallToolResult; readonly error?: unknown }): Outcome {
  if (r.result) {
    return r.result.isError === true
      ? { status: "failed", error: { code: "tool_error", message: "The upstream tool returned an error result" } }
      : { status: "succeeded" };
  }
  const e = r.error;
  // The upstream's own JSON-RPC error response: it answered, and said no.
  if (e instanceof ProtocolError) return { status: "failed", error: { code: String(e.code), message: msg(e) } };
  // The pool could not connect at all, so nothing was sent (M4 D12).
  if (e instanceof GateError && e.code === "upstream_unavailable") {
    return { status: "failed", error: { code: "upstream_unavailable", message: msg(e), reason: "not_sent" } };
  }
  // M20 D6: nothing was sent, because the gate is not signed in or signed in to another account since.
  if (e instanceof GateError && (e.code === "connection_required" || e.code === "connection_changed")) {
    return { status: "failed", error: { code: e.code, message: msg(e), reason: "not_sent" } };
  }
  // M20 D6: the upstream answered 401 or 403, so it refused the call. It is not sent again.
  if (e instanceof GateError && e.code === "upstream_unauthorized") {
    return { status: "failed", error: { code: e.code, message: msg(e), reason: "unauthorized" } };
  }
  // A local SDK error (timeout, closed stream) or anything else: the call may have run.
  return {
    status: "unknown",
    error: { code: e instanceof SdkError ? `sdk:${String(e.code)}` : "unexpected", message: msg(e) },
  };
}

/** A tool's injection setting (M10 D5). */
export type InjectionConfig =
  | { readonly mode: "none" }
  | { readonly mode: "meta" }
  | { readonly mode: "arg"; readonly name: string };

/**
 * Reads `upstreams[].tools.<name>.idempotency`. Absent is `none`. `header` is refused (the pool takes no
 * per-call headers, by design), as is any unknown mode: fail closed rather than run without the expected key.
 */
export function injectionFor(raw: unknown): InjectionConfig {
  if (raw === undefined) return { mode: "none" };
  const r = raw as { mode?: unknown; name?: unknown };
  if (raw !== null && typeof raw === "object") {
    if (r.mode === "none" || r.mode === "meta") return { mode: r.mode };
    if (r.mode === "arg" && typeof r.name === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(r.name)) {
      return { mode: "arg", name: r.name };
    }
  }
  throw new GateError(
    "config_invalid",
    "idempotency must be { mode: none }, { mode: meta } or { mode: arg, name: <field> } (header is not supported yet)",
  );
}

/** Applies the injection to a call's args; `meta` returns the key for `_meta` (M4 pool sends it). */
export function injectIdempotency(
  mode: InjectionConfig,
  args: Record<string, unknown>,
  key: string,
): { args: Record<string, unknown>; metaKey?: string } {
  switch (mode.mode) {
    case "none":
      return { args };
    case "meta":
      return { args, metaKey: key };
    case "arg":
      return { args: { ...args, [mode.name]: key } };
  }
}

/** A tool's `result_ref_path` (AUD-2): `$.a.b` over the result's `structuredContent`, or null when unset. */
export type RefPath = readonly string[] | null;

/** Reads and checks `upstreams[].tools.<name>.result_ref_path`. */
export function refPathFor(raw: unknown): RefPath {
  if (raw === undefined) return null;
  if (typeof raw !== "string" || !/^\$(\.[A-Za-z0-9_]+)+$/.test(raw)) {
    throw new GateError("config_invalid", "result_ref_path must look like $.field or $.a.b");
  }
  return raw.split(".").slice(1);
}

/** The downstream record id named by the path, as a string of at most 200 characters, or null (AUD-2). */
export function downstreamRef(path: RefPath, result: CallToolResult): string | null {
  if (!path) return null;
  let v: unknown = result.structuredContent;
  for (const k of path) {
    if (v === null || typeof v !== "object" || Array.isArray(v) || !Object.hasOwn(v, k)) return null;
    v = (v as Record<string, unknown>)[k];
  }
  return typeof v === "string" || typeof v === "number" ? String(v).slice(0, 200) : null;
}
