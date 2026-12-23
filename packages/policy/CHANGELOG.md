# @drafthold/policy

## 0.1.1

### Patch Changes

- Updated dependencies [8beab8d]
- Updated dependencies [68e64f2]
  - @drafthold/core@0.2.0

## 0.1.0

### Minor Changes

- 647fd1f: M5: policy engine. A new `@drafthold/policy` package compiles operator rules (YAML, first match, default `draft`) into decisions of `auto`, `confirm`, `draft` or `deny`, each naming its rule and the tenant's policy version. Rules match on upstream, tool, side-effect class, trust, annotations (relaxing nothing on untrusted upstreams), principal, run taint and argument predicates (`==`, `!=`, `<`, `>`, `in`, `matches` with RE2, bounded by per-match and per-call budgets; anything unevaluable fails closed). Guards keep unknown-class, changed, unlisted and uncatalogued tools from `auto`; per-rule and global shadow modes observe without loosening. `packages/core` adds the typed `policies` and `policy` config with strict load-time checks. `packages/gate` adds per-tenant policy versions audited as `policy.changed`, and run and principal taint (migration `20261124000007_run_taint.sql`).

### Patch Changes

- Updated dependencies [19c8e8e]
- Updated dependencies [7715260]
- Updated dependencies [1221a36]
- Updated dependencies [3ae6b22]
- Updated dependencies [681f9d6]
- Updated dependencies [7af8b48]
- Updated dependencies [425739b]
- Updated dependencies [ad9b1b7]
- Updated dependencies [647fd1f]
- Updated dependencies [e464845]
- Updated dependencies [7ed059f]
  - @drafthold/core@0.1.0
