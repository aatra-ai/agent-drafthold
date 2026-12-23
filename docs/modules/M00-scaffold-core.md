# M0: Scaffold and core utilities

Package: `packages/core` (private, `@drafthold/core`), plus the monorepo, tooling and CI.
Requirements: SEC-13 (encryption at rest), gate-invariants rule 6 (one idempotency-key function), rule 13 (no secrets in logs or errors).
V-tests fed: V11 (secret scan and dependency audit in CI, scaffold only).
Status: done 24 Nov 2026. Eight review rounds (rounds 4 to 8 mostly the secret-scan script, redesigned in round 5); integration cases 24 to 26 green; V11 scaffold in `test/release-gate/`.

## Purpose
Set up the workspace every later module builds on, and the small pure utilities that the safety rules depend on: one canonical JSON encoding so hashes are stable, one way to make ids and idempotency keys, envelope encryption for stored args and results, and a strict config loader that never leaks secrets.

## Decisions for you (proposed defaults)
| # | Question | Proposal |
|---|---|---|
| Q1 | Package layout | `packages/core` (private), `packages/agent-drafthold` (the published CLI and server; the current placeholder becomes it), later `packages/policy` and `packages/ui` (private). At release (M15) private packages are bundled into `agent-drafthold`, so users install one package |
| Q2 | Canonical JSON | Implement RFC 8785 (JCS) ourselves, about 50 lines, tested with the RFC's own vectors. No dependency |
| Q3 | Encryption keys | `GATE_ENCRYPTION_KEY` (base64, 32 bytes) is the active key. `GATE_ENCRYPTION_KEYS_OLD` (comma-separated) can only decrypt, for rotation. KMS support later, behind the same `Keyring` interface |
| Q4 | Spikes folder | Keep `spikes/` in the repo for reference, excluded from `pnpm check` and CI |
| Q5 | CI | GitHub Actions on push and PR: frozen install, typecheck, Biome, unit tests with coverage, gitleaks, `pnpm audit --audit-level=high`. Third-party actions pinned by commit SHA |

## Public interface (`@drafthold/core`)
```ts
// json.ts
export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
/** RFC 8785 canonical JSON. Throws GateError("invalid_json_value") for undefined, functions,
 *  symbols, bigint, NaN, Infinity, non-plain objects (Date, Map, class instances) and cycles. */
export function canonicalJson(value: unknown): string;

// hash.ts
export function sha256Hex(data: string | Uint8Array): string;
/** sha256Hex(canonicalJson(value)). Used for args_hash, tool fingerprints, audit rows. */
export function hashJson(value: unknown): string;

// ids.ts
export type DraftId = string & { readonly __brand: "DraftId" };
/** "d_" + 22 base62 chars from crypto randomness, unbiased (rejection sampling). ~131 bits. */
export function newDraftId(): DraftId;
export function isDraftId(s: unknown): s is DraftId;
/** The only place the idempotency key is computed: sha256Hex(`${draftId}:${revision}`).
 *  revision must be a positive integer. */
export function idempotencyKey(draftId: DraftId, revision: number): string;

// crypto.ts
export interface Encrypted { v: 1; kid: string; iv: string; tag: string; ct: string } // base64url fields
export interface Keyring { primary: { kid: string; key: Uint8Array }; others: Map<string, Uint8Array> }
/** Reads GATE_ENCRYPTION_KEY and GATE_ENCRYPTION_KEYS_OLD from the given env. kid = first 8 hex of sha256(key). */
export function keyringFromEnv(env: Record<string, string | undefined>): Keyring;
/** AES-256-GCM, fresh 12-byte IV per call. `aad` binds the ciphertext to its row,
 *  e.g. "draft_revisions:<draft_id>:<rev>", so it cannot be moved to another row. */
export function encryptJson(ring: Keyring, value: unknown, aad: string): Encrypted;
export function decryptJson<T = Json>(ring: Keyring, enc: Encrypted, aad: string): T;

// errors.ts
export type GateErrorCode =
  | "invalid_json_value" | "invalid_argument" | "config_invalid" | "config_env_missing"
  | "crypto_key_invalid" | "crypto_decrypt_failed" | "crypto_unknown_key";
export class GateError extends Error {
  readonly code: GateErrorCode;
  /** True when the message is safe to show to an agent or API caller. */
  readonly expose: boolean;
  constructor(code: GateErrorCode, message: string, opts?: { expose?: boolean; cause?: unknown });
}

// config.ts
/** Parses YAML, substitutes ${VAR} from env, validates with Zod (strict: unknown keys rejected). */
export function parseConfig(yamlText: string, env: Record<string, string | undefined>): GateConfig;
export type GateConfig = z.infer<typeof GateConfigSchema>;
```

M0 config schema covers `server` (`public_url`, `listen`), `database_url`, and `roles` (`serve | worker | all`, default `all`). `agents`, `upstreams` and `policies` are accepted as arrays of objects with a required `id` and are tightened by M3, M4 and M5.

## Invariants
1. `canonicalJson` output is identical for values that differ only in key order (supports gate-invariants rules 5 and 7 via stable hashes).
2. `idempotencyKey` is the only code that builds an idempotency key (rule 6).
3. Decryption fails closed: a wrong key, a changed byte, a different `aad` or an unknown `kid` throws, never returns data.
4. No error message, log line or thrown value from `core` contains a secret: env values, key bytes or plaintext (rule 13).
5. Config loading fails on a missing env var. It never substitutes an empty string.

## Acceptance cases
| # | Given | When | Then | Layer |
|---|---|---|---|---|
| 1 | `{b:1,a:2}` and `{a:2,b:1}` | `canonicalJson` | Same string `{"a":2,"b":1}` | unit |
| 2 | RFC 8785 test vectors (numbers, Unicode, escapes, nested) | `canonicalJson` | Byte-exact expected output | unit |
| 3 | Keys `"é"`, `"e"`, `"€"`, `"😀"` | `canonicalJson` | Sorted by UTF-16 code units, as RFC 8785 requires | unit |
| 4 | `undefined`, a function, a symbol, `10n`, `NaN`, `Infinity`, a `Date`, a `Map`, a class instance, a cycle | `canonicalJson` | Throws `GateError` with code `invalid_json_value`, naming the JSON path | unit |
| 5 | Arrays with `undefined` holes, `-0` | `canonicalJson` | Throws on holes; `-0` serialises as `0` | unit |
| 6 | A known string | `sha256Hex` | Matches the NIST vector for "abc" | unit |
| 7 | Two key-order variants | `hashJson` | Equal hashes; a changed value gives a different hash | unit |
| 8 | — | `newDraftId` × 10,000 | All match `^d_[0-9A-Za-z]{22}$`, all distinct | unit |
| 9 | 200,000 generated ids | Count each base62 character | No character is more than 5% off the uniform frequency (catches modulo bias) | unit |
| 10 | `"d_abc"`, `"x_..."`, 23 chars, non-string | `isDraftId` | `false`; a real id gives `true` | unit |
| 11 | Same draft, revision 1 twice; revision 2 | `idempotencyKey` | Stable for (draft, 1); different for revision 2; matches `sha256Hex("d_…:1")` | unit |
| 12 | Revision `0`, `-1`, `1.5`, `NaN` | `idempotencyKey` | Throws `invalid_argument` | unit |
| 13 | A value and aad | `encryptJson` then `decryptJson` | Round-trips; two encryptions of the same value differ (fresh IV) | unit |
| 14 | One flipped byte in `ct`, `iv` or `tag` | `decryptJson` | Throws `crypto_decrypt_failed`; message contains no plaintext or key | unit |
| 15 | Ciphertext made with aad A | `decryptJson` with aad B | Throws `crypto_decrypt_failed` | unit |
| 16 | Data encrypted under an old key now in `GATE_ENCRYPTION_KEYS_OLD` | `decryptJson` | Succeeds; new encryptions use the primary `kid` | unit |
| 17 | `kid` not in the keyring | `decryptJson` | Throws `crypto_unknown_key` | unit |
| 18 | Key missing, not base64, or not 32 bytes | `keyringFromEnv` | Throws `crypto_key_invalid`; message never includes the value | unit |
| 19 | Valid YAML with `${DATABASE_URL}` set | `parseConfig` | Typed config with the value substituted; `roles` defaults to `all` | unit |
| 20 | `${MISSING}` referenced | `parseConfig` | Throws `config_env_missing` naming `MISSING` only | unit |
| 21 | Unknown top-level key `serverr` | `parseConfig` | Throws `config_invalid` with the path `serverr` | unit |
| 22 | Invalid value where a secret was substituted | `parseConfig` | Error names the path but never contains the substituted value | unit |
| 23 | `$${LITERAL}` | `parseConfig` | Produces the literal text `${LITERAL}` (escape) | unit |
| 24 | Fresh copy of the repo, no `node_modules` | `pnpm install --frozen-lockfile && pnpm check` | Succeeds; `spikes/` not checked | integration |
| 25 | A planted fake secret in a scratch file | `pnpm secrets:scan` (gitleaks) | Fails; clean tree passes | integration |
| 26 | — | `pnpm audit --audit-level=high` | No high or critical advisories | integration |

## Out of scope
- Database code, migrations, RLS (M1). Audit hashing chain (M2; it will use `hashJson`).
- KMS keyrings; config sections beyond the top level (M3 to M5).
- Publishing, bundling and the CLI (M15). `agent-drafthold` only gets an empty `src/index.ts` and its build wiring.
- Pre-commit hooks or anything that runs `git commit`.

## Tooling (pinned at install to releases at least 14 days old)
pnpm 11 workspaces, TypeScript 5.9 (strict, `noUncheckedIndexedAccess`), Vitest with v8 coverage, fast-check (property tests for cases 1, 7, 13), Zod 4, `yaml`, Biome, changesets, gitleaks (CI action and a local script). Scripts: `check`, `check:changed`, `test:int`, `secrets:scan`.

After M0, the dev-kit hooks (`.claude/settings.json`) get switched on, since `check:changed` will exist.

## Review log
Round 1 (23 Nov 2026): `code-review` (high) and `invariant-reviewer` on `2ee9d94..f3ea578`. Every fix has a failing test first, named `M0-<case> (review): ...`.

| # | Finding | Source | Outcome |
|---|---|---|---|
| 1 | `encryptJson` used `JSON.stringify`: NaN, Date, Map changed silently; undefined, bigint threw raw TypeErrors | both | Fixed: encodes with `canonicalJson`, `value: Json` (M0-13) |
| 2 | YAML warnings (e.g. unknown tag) printed the source line, including literal credentials, to stderr | both | Partly fixed in round 1 (parse-time warnings only); reopened and closed in round 2, item R2-1 |
| 3 | `${DB:-x}`, `${db-url}`, `${ X }`, unclosed `${` stayed in the config as literal text | code-review | Fixed: any unescaped `${` that is not `${NAME}` fails with its path, never its text (M0-20) |
| 4 | `public_url` accepted `javascript:`, `file:`, `ftp:` | both | Fixed: http and https only (M0-21) |
| 5 | Unpaired surrogates accepted in strings and keys (not I-JSON, hash not reproducible elsewhere) | invariant | Fixed: rejected with `invalid_json_value` (M0-4); TS lib raised to ES2024 for `isWellFormed` |
| 6 | `decryptJson(null)` threw a raw TypeError | code-review | Fixed: malformed envelope fails as `crypto_decrypt_failed` (M0-14) |
| 7 | Error paths printed `agents.[0].id` | code-review | Fixed (M0-21) |
| 8 | Bad old key named by its index after empty entries were dropped | code-review | Fixed: position in the variable (M0-18) |
| 9 | STATUS.md and this brief overstated progress | both | Fixed |
| 10 | Cases 24 to 26 untested, no `.gitleaks.toml`, no CI workflow, no changeset | both | Accepted, scheduled for step 8 and step 9 (not yet due) |
| 11 | `pnpm-workspace.yaml` lists `spikes/*`, so `pnpm audit` would include spike dependencies (contradicts Q4) | invariant | Accepted, step 8 |

Rejected: none.

Round 2 (24 Nov 2026): both reviewers on `f3ea578..709de21` (the round 1 fixes). Tests named `M0-<case> (review 2): ...`.

| # | Finding | Source | Outcome |
|---|---|---|---|
| R2-1 | `doc.toJS()` still printed a warning quoting config text when a key was a list or map; the unknown-key error then echoed that key | both | Fixed: `logLevel: "silent"`; list or map keys rejected by line and column before conversion (M0-22) |
| R2-2 | An alias bomb threw a raw `ReferenceError` (round 1 removed the try/catch) | both | Fixed: conversion errors become `config_invalid`, no cause (M0-21) |
| R2-3 | `encryptJson` errors carried `expose: true` and key paths of the protected value | code-review | Fixed: rethrown as non-exposed `invalid_json_value` with no path or cause (M0-13) |
| R2-4 | `${constructor}`, `${__proto__}` resolved to Object.prototype members (pre-existing) | code-review | Fixed: own string properties only (M0-20) |
| R2-5 | Untrusted stored `kid` echoed into `crypto_unknown_key` at any length or content (pre-existing) | code-review | Fixed: kid must be 8 lower-case hex, else `crypto_decrypt_failed` (M0-14) |
| R2-6 | Missing-variable error did not name the config path | code-review | Fixed (M0-20) |
| R2-7 | STATUS.md said "uncommitted" after the commit; review log overstated item 2 | both | Fixed |

Kept by design: an unknown plain (scalar) key is still named in the error (`serverr: unknown key`), as case M0-21 requires.

Rejected: none.

Round 3 (24 Nov 2026): both reviewers on `709de21..3693fcc` (the round 2 fixes). Invariant reviewer: code clean, one stale status line. Tests named `M0-<case> (review 3): ...`.

| # | Finding | Source | Outcome |
|---|---|---|---|
| R3-1 | A self-referencing alias (`agents: &a [ {id: a, s: *a} ]`) overflowed the stack in substitution: raw `RangeError` | code-review | Fixed: cycle detection in `substituteDeep`, `config_invalid` (M0-21) |
| R3-2 | `hashJson` errors were marked safe to show callers and named key paths (pre-existing) | code-review | Fixed: `canonicalJson` errors are not exposed; the path stays in the message for operators, as case 4 requires (M0-4) |
| R3-3 | An alias key pointing at an anchored scalar printed that value as an unknown key | code-review | Fixed: every non-scalar key (list, map, alias) is rejected by position (M0-22) |
| R3-4 | Control characters in key names reached error messages | code-review | Fixed: shown as `\xNN` (M0-22) |
| R3-5 | A keyring not built by `keyringFromEnv` could write envelopes that never decrypt | code-review | Fixed: `encryptJson` rejects a primary kid of the wrong shape (M0-13) |
| R3-6 | STATUS.md stale; one M0-22 assertion matched the generic YAML error too | both | Fixed: status updated; assertion now matches the key-check message |

Round 4 (24 Nov 2026): both reviewers on `3693fcc..ea9b00f` (round 3 fixes plus step 8). No blockers or majors.

| # | Finding | Source | Outcome |
|---|---|---|---|
| R4-1 | Secret scan read gitignored files (a local `.env` failed the clean-tree check) | both | Fixed: default scan copies only the files git would include (M0-25 review 4) |
| R4-2 | CI scanned only the working tree, not history | invariant | Fixed: default scan also runs `gitleaks git` over every commit; CI checks out with `fetch-depth: 0` |
| R4-3 | Key escaping missed C1 controls, U+2028/2029 and bidi controls | both | Fixed: all shown as `\u{hex}` (M0-22 review 4) |
| R4-4 | A local gitleaks of any version was used instead of the pinned one | code-review | Fixed: local binary only if it reports 8.28.0, else the pinned image |
| R4-5 | gitleaks exit 1 is both "leaks" and "fatal error"; a missing path scanned an empty Docker mount | code-review | Fixed: `--exit-code 3` mapped to 1, other failures to 2; missing path is exit 2 (M0-25 review 4) |
| R4-6 | CI `cancel-in-progress` cancelled runs on main | code-review | Fixed: only pull-request runs are cancelled |
| R4-7 | Wrong-length primary key gave a raw `RangeError` (pre-existing) | code-review | Fixed: `crypto_key_invalid` (M0-13 review 4) |
| R4-8 | Deep YAML nesting could overflow the stack (pre-existing, suspected) | code-review | Not reproducible: the yaml library stops at about 750 levels with a parse error (`config_invalid`). Kept as a regression test at 50,000 levels (M0-21 review 4) |

Round 5 (24 Nov 2026): both reviewers on `ea9b00f..dc77344` (round 4 fixes). Mostly the secret-scan script, which was then redesigned rather than patched again.

| # | Finding | Source | Outcome |
|---|---|---|---|
| R5-1 | Nothing proved the default scan read anything; an empty Docker mount (colima, snap, remote daemon) passed silently | both | Fixed by design: files are staged inside the repo (`.secrets-scan/`, gitignored) with a random canary token; gitleaks must report the canary or the scan exits 2. New test plants a secret in an untracked file and expects exit 1 |
| R5-2 | The copy step swallowed every error, so unreadable files went unscanned | both | Fixed: only missing files, symlinks and gitlinks are skipped; anything else is exit 2 (test with a mode-000 file) |
| R5-3 | A git or temp-dir failure exited 1 ("leaks") | both | Fixed: top-level catch, exit 2 (test with no git on PATH); `maxBuffer` raised |
| R5-4 | A tool error outranked a leak | code-review | Fixed: any leak is exit 1, with the history error printed alongside |
| R5-5 | Pending CI runs on main could still cancel each other | both | Fixed: pushes use a per-commit concurrency group |
| R5-6 | Escaping missed U+061C, zero-width and other format characters, lone surrogates; a literal backslash made escapes ambiguous | both | Fixed: escape by Unicode category (`\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}`) plus `\` (M0-22 review 4 and 5) |
| R5-7 | Wrong-length key on decrypt reported as tampering (pre-existing) | code-review | Fixed: `crypto_key_invalid` (M0-14 review 5) |
| R5-8 | A rejected local gitleaks version was silent | code-review | Fixed: prints both versions before using the image |

Round 6 (24 Nov 2026): invariant reviewer on `19c8e8e..2541e43` (the scan redesign); code review raised the same `<dir>` issue.

| # | Finding | Source | Outcome |
|---|---|---|---|
| R6-1 | The history scan had no proof it read anything; from a worktree it scanned 0 commits and passed | invariant | Fixed: if the repo has commits, gitleaks must report a nonzero "commits scanned", else exit 2. Verified by hand from a `git worktree` (exit 2) |
| R6-2 | `<dir>` mode on the repo or a parent always exited 2 (staging folder inside the target) | both | Fixed: a directory walker skips the staging folder, `.git` and `node_modules` (M0-25 review 6) |
| R6-3 | The mode-000 test fails when run as root | code-review | Fixed: a FIFO in `<dir>` mode; anything not a regular file is exit 2 |

Round 7 (24 Nov 2026): both reviewers on `433c76b`.

| # | Finding | Source | Outcome |
|---|---|---|---|
| R7-1 | `<dir>` through a symlinked path missed the staging folder and copied it into itself | both | Fixed: target and staging folder compared after `realpath`; the target check follows symlinks |
| R7-2 | The "scan the repo itself" test failed on machines with a local `.env` | both | Fixed: it asserts only "not a tool error", for the real and a symlinked path |
| R7-3 | The zero-commits history check had no automated test | invariant | Fixed: test from a real `git worktree` (M0-25 review 7) |
| R7-4 | `<dir>` mode skipped `.git` and `node_modules` at any depth, silently | code-review | Fixed: only at the top level of the target, and each skip is printed |

Round 8 (24 Nov 2026): both reviewers on `eb91117`. Invariant reviewer: no code defects.

| # | Finding | Source | Outcome |
|---|---|---|---|
| R8-1 | `<dir>` mode copied nested `node_modules` and `.git` (excluded by the gitleaks config anyway) | code-review | Fixed: skipped at any depth, each skip printed |
| R8-2 | The worktree test could pass on a tool failure before reaching the zero-commit branch | invariant | Fixed: it asserts the "read no commits" message |

Step 8 notes (integration, 24 Nov 2026):
- Spikes moved to their own pnpm workspace (`spikes/pnpm-workspace.yaml`, own lockfile). pnpm skips nested workspaces, so the root install, check, CI and audit never include them. Same pinned versions (MCP SDK 2.4.0, DBOS 5.4.0); S1 check re-run and passing.
- `pnpm secrets:scan` runs `scripts/secrets-scan.mjs`: a local gitleaks binary if present, else the gitleaks v8.28.0 Docker image pinned by digest. No third-party gitleaks action (it needs a licence for organisations).
- Case 24 test bug found by mutation (it checked `spikes/node_modules`, which never exists); fixed to check each spike package.
- CI: `.github/workflows/ci.yml`, actions pinned by SHA (checkout v7.0.1, pnpm/action-setup v6.1.1, setup-node v7.1.0, all released 21+ days ago). Not yet run on GitHub: it runs on the next push.

## DoD
- [x] every case has a named test
- [x] pnpm check and pnpm test:int green
- [x] both reviews clean or reasoned
- [x] no skipped tests, no TODO without an issue
- [x] exported types have TSDoc
- [x] traceability updated, V-tests present
- [x] model-facing text passes the wording rule (none in M0)
- [x] changeset added
