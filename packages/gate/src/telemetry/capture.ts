// Argument and result capture on spans (M14 D5, OBS-5). Off by default; nothing here runs unless the operator
// turns it on for a tenant.
import { compilePaths, type GateConfig, type Json, redact } from "@drafthold/core";

/** How much a span may carry. */
export type CaptureMode = "off" | "redacted" | "full";

/** The largest captured value, in characters; longer values are cut with a marker. */
export const CAPTURE_LIMIT = 4096;

/** The tenant's capture mode and redaction paths: its override, else the default. */
export function captureMode(config: GateConfig, tenantId: string): { mode: CaptureMode; paths: readonly string[] } {
  const o = config.observability;
  const t = o.tenants[tenantId];
  return { mode: t?.capture ?? o.capture, paths: t?.redact_paths ?? o.redact_paths };
}

/** A value as a span attribute under a mode: undefined when off; JSON, redacted or not, cut to the limit. */
export function captured(mode: CaptureMode, value: unknown, paths: readonly string[] = []): string | undefined {
  if (mode === "off" || value === undefined) return undefined;
  let v = value as Json;
  if (mode === "redacted") {
    try {
      v = redact(v, compilePaths(paths));
    } catch {
      // A value the redactor cannot walk is not captured at all rather than captured unredacted.
      return undefined;
    }
  }
  let text: string;
  try {
    text = JSON.stringify(v) ?? "null";
  } catch {
    return undefined;
  }
  return text.length > CAPTURE_LIMIT ? `${text.slice(0, CAPTURE_LIMIT)}…[truncated]` : text;
}

/** Text that is not JSON is never captured in redacted mode: it cannot be redacted by key. */
export const TEXT_NOT_CAPTURED = "[text not captured in redacted mode]";

/**
 * A tool result as a span attribute (review M14). The upstream's `_meta` is never captured. In redacted mode,
 * text content that is JSON is redacted like any value (results usually carry their data as JSON text), and
 * other text is replaced, since secrets in free text cannot be found by key.
 */
export function capturedResult(mode: CaptureMode, result: unknown, paths: readonly string[] = []): string | undefined {
  if (mode === "off" || !result || typeof result !== "object") return undefined;
  const { _meta: _drop, ...rest } = result as Record<string, unknown>;
  if (mode === "full") return captured("full", rest);
  const content = Array.isArray(rest.content)
    ? (rest.content as Array<Record<string, unknown>>).map((b) => {
        if (b?.type !== "text" || typeof b.text !== "string") return { type: b?.type ?? "unknown" };
        try {
          return { type: "text", json: JSON.parse(b.text) as unknown };
        } catch {
          return { type: "text", text: TEXT_NOT_CAPTURED };
        }
      })
    : undefined;
  return captured("redacted", { ...rest, ...(content ? { content } : {}) }, paths);
}
