# tests/ rules

Rules that hold only when changing code under `tests/`. The always-loaded rules are in the root [AGENTS.md](../AGENTS.md); the test strategy — tiers, determinism, lane severity, evidence per change — is [docs/testing.md](../docs/testing.md). This file adds the directory conventions that strategy assumes; lane rules that depend on their own data files live beside them in [acceptance.md](acceptance.md) and [mutation.md](mutation.md).

## Composition

`tests/` mirrors the `src/` layers: `app/`, `platform/`, `store/`, `domains/`, `panel/`, `client/`, plus `guards/` (executable conventions), `acceptance/` (invariants and journeys), `browser/` (real host and Chromium), `e2e/`, `support/` and `tools/`. Put a test beside its layer; a guard test lives with the guard it proves.

## Rules

- **Tests describe behavior.** Assert what the code owns, returns, persists or refuses — not the steps it takes. A change to tested behavior updates its test deliberately; never weaken or delete an assertion merely to get green.
- **Coverage is ownership.** [tools/coverage-map.json](../tools/coverage-map.json) maps each source file to its exclusive test owner; the unit gate requires 100% per-file line coverage. [tools/coverage-debt.json](../tools/coverage-debt.json) is a reviewed exception list and stays empty by default. Browser-owned files are floored in [tools/coverage-browser-floors.json](../tools/coverage-browser-floors.json).
- **Do not mock the object under test.** Mock only process-external dependencies: host ports, the file system boundary that belongs to the host, subprocesses, network. Same-process collaborators run for real.
- **Determinism is part of the test.** No network, no sleeps as readiness, a fresh temporary directory per test, no shared mutable fixture between files. One process per test file, merged by union in the coverage gate. Follow [test-reliability](../.agents/skills/test-reliability/SKILL.md) for execution topology, atomic allocation, global-state restoration, timeout budgets, and quiescent teardown.
- **Guards prove they can fail.** A changed guard carries a negative case; `npm run check:rules-self-test` runs the self-tests that show the guard rejects an invalid fixture. A guard without a failing case is not evidence.
- **Tests mirror source paths.** `tests/<layer>/<module>/x.test.mjs` verifies `src/<layer>/<module>/x.ts`; each guard is listed in [guards/README.md](guards/README.md).

## Source plane and artifact plane

Tests resolve `src`; the built-artifact smoke consumes the local `lib/`. Do not mix the two planes to hide a missing build. After changing `src/`, run `npm run build` before packaging or `npm run test:host-smoke`; a stale `lib/` is not detected by source hashes.

## Verification

The `tests` surface in [tools/workflow.json](../tools/workflow.json) owns the evidence set. A new or changed regression test names the scenario, the failure it pins, and the command that shows it red before the fix — `npm test` alone is not proof that the test can fail.
