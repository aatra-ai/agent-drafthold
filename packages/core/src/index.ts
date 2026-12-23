// Shared with the other Aatra tools; re-exported so the gate has one place to import from.
export {
  type CompiledPaths,
  canonicalJson,
  compilePaths,
  DEFAULT_SECRET_KEYS,
  hashJson,
  type Json,
  REDACTED,
  redact,
  sha256Hex,
} from "@aatra/core";
export {
  type GateConfig,
  GateConfigSchema,
  JWT_ALGORITHMS,
  parseConfig,
  SIDE_EFFECT_CLASSES,
  type SideEffectClass,
} from "./config.ts";
export { decryptJson, type Encrypted, encryptJson, type Keyring, keyringFromEnv } from "./crypto.ts";
export { GateError, type GateErrorCode } from "./errors.ts";
export { type DraftId, idempotencyKey, isDraftId, isTenantId, isUpstreamId, newDraftId } from "./ids.ts";
export {
  CALL_MATCH_BUDGET,
  evaluatePredicate,
  MAX_MATCH_INPUT,
  MAX_PATTERN_LENGTH,
  type MatchBudget,
  type Predicate,
  type PredicateOp,
  type Primitive,
  parsePredicate,
} from "./predicate.ts";
