// Markers and probes (M11 D1 to D3): pure functions, so the outcome table is tested on its own.
import { GateError } from "@drafthold/core";
import type { CallToolResult } from "@modelcontextprotocol/client";

/** Per-tool marker setting (M11 D1): a top-level string arg and a format containing `{draft_id}`. */
export interface MarkerConfig {
  readonly path: string;
  readonly format: string;
}

/** Per-tool probe setting (M11 D2). */
export interface ProbeConfig {
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly match: string;
  readonly authoritative: boolean;
  /** Wait before probing, so an eventually consistent search can catch up (review M11). Default 30. */
  readonly delaySeconds: number;
}

/** A probe's verdict (M11 D3). */
export interface ProbeVerdict {
  readonly outcome: "found" | "not_found" | "inconclusive";
  readonly evidence?: unknown;
}

const NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const PATH = /^\$(\.[A-Za-z0-9_]+|\[\d{1,4}\])+$/;
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** Reads and checks `upstreams[].tools.<name>.marker`; absent is null. */
export function markerFor(raw: unknown): MarkerConfig | null {
  if (raw === undefined) return null;
  const r = raw as { path?: unknown; format?: unknown };
  if (isObj(raw) && typeof r.path === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(r.path)) {
    if (typeof r.format === "string" && r.format.includes("{draft_id}") && r.format.length <= 200) {
      return { path: r.path, format: r.format };
    }
  }
  throw new GateError(
    "config_invalid",
    "marker must be { path: <top-level arg>, format: <text containing {draft_id}> }",
  );
}

/** Reads and checks `upstreams[].tools.<name>.probe`; absent is null. */
export function probeFor(raw: unknown): ProbeConfig | null {
  if (raw === undefined) return null;
  const r = raw as {
    tool?: unknown;
    args?: unknown;
    match?: unknown;
    authoritative?: unknown;
    delay_seconds?: unknown;
  };
  const delay = r.delay_seconds === undefined ? 30 : r.delay_seconds;
  if (
    isObj(raw) &&
    typeof r.tool === "string" &&
    NAME.test(r.tool) &&
    isObj(r.args) &&
    typeof r.match === "string" &&
    PATH.test(r.match) &&
    (r.authoritative === undefined || typeof r.authoritative === "boolean") &&
    Number.isInteger(delay) &&
    (delay as number) >= 0 &&
    (delay as number) <= 3600
  ) {
    return {
      tool: r.tool,
      args: r.args,
      match: r.match,
      authoritative: r.authoritative === true,
      delaySeconds: delay as number,
    };
  }
  throw new GateError(
    "config_invalid",
    "probe must be { tool, args: {...}, match: $.path, authoritative?: boolean, delay_seconds?: 0..3600 }",
  );
}

/** Replaces `{draft_id}` in every string inside `v`. */
export function renderTemplate(v: unknown, draftId: string): unknown {
  if (typeof v === "string") return v.replaceAll("{draft_id}", draftId);
  if (Array.isArray(v)) return v.map((x) => renderTemplate(x, draftId));
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, renderTemplate(x, draftId)]));
  return v;
}

/**
 * Appends the rendered marker to its string arg. A missing arg stays missing: on a tool that edits a record,
 * setting it would replace the stored text (#11). Any other value is left alone too. Such a call is not
 * `embedded`, so "not found" never allows its retry (M11 D4).
 */
export function embedMarker(
  args: Record<string, unknown>,
  marker: MarkerConfig | null,
  draftId: string,
): { args: Record<string, unknown>; embedded: boolean } {
  if (!marker) return { args, embedded: false };
  const cur = args[marker.path];
  if (typeof cur !== "string") return { args, embedded: false };
  const text = marker.format.replaceAll("{draft_id}", draftId);
  return { args: { ...args, [marker.path]: cur + text }, embedded: true };
}

/**
 * Reads `$.a.b[0]` from the result's `structuredContent`, else from the JSON of its first text block.
 * `readable: false` when the reply cannot be read or a container on the way is missing (review M11): that
 * is never evidence that the call did not happen. A missing last key or index reads as `undefined`.
 */
export function readPath(path: string, result: CallToolResult): { readable: boolean; value?: unknown } {
  let root: unknown = result.structuredContent;
  if (root === undefined) {
    const first = result.content.find((c) => c.type === "text") as { text?: string } | undefined;
    try {
      root = JSON.parse(first?.text ?? "");
    } catch {
      return { readable: false };
    }
  }
  const steps = [...path.slice(1).matchAll(/\.([A-Za-z0-9_]+)|\[(\d+)\]/g)];
  let v: unknown = root;
  for (const [i, m] of steps.entries()) {
    const last = i === steps.length - 1;
    if (m[1] !== undefined) {
      if (!isObj(v)) return { readable: false };
      if (!Object.hasOwn(v, m[1])) return last ? { readable: true, value: undefined } : { readable: false };
      v = v[m[1]];
    } else {
      if (!Array.isArray(v)) return { readable: false };
      v = v[Number(m[2])];
      if (v === undefined) return { readable: true, value: undefined };
    }
  }
  return { readable: true, value: v };
}

/** The value `readPath` finds, or undefined. */
export function matchPath(path: string, result: CallToolResult): unknown {
  return readPath(path, result).value;
}

// Zero and false are answers that say "none", not a match (review M11).
const isEmpty = (v: unknown) =>
  v === undefined ||
  v === null ||
  v === "" ||
  v === 0 ||
  v === false ||
  (Array.isArray(v) && v.length === 0) ||
  (isObj(v) && Object.keys(v).length === 0);

/** The outcome table (M11 D3). Anything but a clean answer is inconclusive. */
export function probeOutcome(
  cfg: ProbeConfig | null,
  r: { readonly result?: CallToolResult; readonly error?: unknown },
): ProbeVerdict {
  if (!cfg || !r.result || r.result.isError === true) return { outcome: "inconclusive" };
  const read = readPath(cfg.match, r.result);
  if (!read.readable) return { outcome: "inconclusive" };
  if (!isEmpty(read.value)) return { outcome: "found", evidence: read.value };
  return { outcome: cfg.authoritative ? "not_found" : "inconclusive" };
}
