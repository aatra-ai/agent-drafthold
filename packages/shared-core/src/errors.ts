/** The codes this package throws. A host adds its own through the type parameter. */
export type CoreErrorCode = "invalid_json_value" | "invalid_argument";

/** An error with a stable, machine-readable code. Messages never contain secrets. */
export class AatraError<Code extends string = CoreErrorCode> extends Error {
  readonly code: Code;
  /** True when the message is safe to show to an agent or API caller. */
  readonly expose: boolean;
  constructor(code: Code, message: string, opts?: { expose?: boolean; cause?: unknown }) {
    super(message, opts?.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "AatraError";
    this.code = code;
    this.expose = opts?.expose ?? false;
  }
}
