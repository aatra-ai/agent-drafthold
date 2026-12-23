---
name: module-cycle
description: The agent-drafthold module loop (brief, red, green, refactor, test gate, review, revise, integration, done). Use when starting, continuing or finishing any module M0 to M16, or when asked "what's next" in this repo.
---

# Module cycle

The module list, order and acceptance cases live in `docs/plan/06-build-plan-tdd.md` section 5. Work on exactly one module at a time. Find the current one in `docs/modules/STATUS.md` (one line per module: `Mxx | step n | branch`). Update that line whenever the step changes.

## Steps

1. **Brief.** Create `docs/modules/Mxx-<name>.md` from the template below. Stop and show it to the user before writing tests.
2. **Red.** One failing test per acceptance case, named `Mxx-<case#>: <behaviour>`. Stub only types and signatures so tests compile. Run them and confirm they fail for the right reason.
3. **Green.** Follow `mattpocock-skills:tdd`: one test at a time, smallest change.
4. **Refactor.** Tests stay green. No new behaviour.
5. **Test gate.** `pnpm check` (typecheck, Biome, unit, coverage). Thresholds: line 90%, branch 85%; 100% branch for files under `state/` and `executor/`.
6. **Review.** Run both, independently:
   - the `code-review` skill on the module diff (`git diff main...HEAD`)
   - the `invariant-reviewer` agent, passing only the diff path list and the brief path. Do not pass your own reasoning or conclusions.
7. **Revise.** For each confirmed finding: write a failing test first, then fix. Record rejected findings with a one-line reason under "Review log" in the brief. Return to step 5. Repeat until both reviews are clean.
8. **Integration.** Write the brief's integration cases, red then green, using `pg-testing`, `mcp-sdk-v2` and `dbos-executor` as relevant. Add the module's V-tests to `test/release-gate/`. Run `pnpm test:int`.
9. **Done.** Tick the DoD below in the brief, update `docs/plan/04-requirements-traceability.md` (mark rows "built in Mxx"), add a changeset, then tell the user the module is ready to merge. Do not merge without the user's go-ahead. Do not start the next module in the same turn.

## Brief template

```markdown
# Mxx: <name>
Package: `packages/...`   Requirements: ...   V-tests: ...

## Purpose
<two sentences>

## Public interface
<TypeScript types and function signatures only>

## Invariants
<numbered; cite gate-invariants rule numbers where they apply>

## Acceptance cases
| # | Given | When | Then | Layer (unit/int) |

## Out of scope
## Review log
## DoD
- [ ] every case has a named test
- [ ] pnpm check and pnpm test:int green
- [ ] both reviews clean or reasoned
- [ ] no skipped tests, no TODO without an issue
- [ ] exported types have TSDoc
- [ ] traceability updated, V-tests present
- [ ] model-facing text passes the wording rule
- [ ] changeset added
```

## Rules
- **Never run `git commit` or `git push`.** The user reviews and commits. At the end of each step, list the changed files and a suggested commit message (`test(Mxx): red`, `feat(Mxx): ...`, `refactor(Mxx): ...`, `fix(Mxx): review finding ...`), then stop for review.
- Never weaken or delete a test to get green. If a test is wrong, say so and say so in the step summary with the reason.
- Pin new dependencies to releases at least two weeks old.
- If a step needs a decision only the user can make (scope, naming, a guarantee's wording), stop and ask.
