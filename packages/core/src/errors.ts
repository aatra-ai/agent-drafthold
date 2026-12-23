import { AatraError } from "@aatra/core";

/** Stable machine-readable error codes for `@drafthold/core`. */
export type GateErrorCode =
  | "invalid_json_value"
  | "invalid_argument"
  | "conflict"
  | "transaction_aborted"
  | "config_invalid"
  | "config_env_missing"
  | "crypto_key_invalid"
  | "crypto_decrypt_failed"
  | "crypto_unknown_key"
  | "unauthenticated"
  | "auth_unavailable"
  | "upstream_unavailable"
  | "upstream_unauthorized"
  | "connection_required"
  | "connection_changed"
  | "upstream_invalid";

/**
 * The one error type thrown by drafthold code: `AatraError` with Drafthold's codes. The same class, not a
 * subclass, so an error thrown by `@aatra/core` is a `GateError` too.
 */
export type GateError = AatraError<GateErrorCode>;
export const GateError: {
  new (code: GateErrorCode, message: string, opts?: { expose?: boolean; cause?: unknown }): GateError;
  readonly prototype: GateError;
} = AatraError;
