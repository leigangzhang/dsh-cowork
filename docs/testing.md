# Testing strategy

One home for how dsh-cowork decides that something is verified.

## Tiers

| Tier | Command | What it proves | When it is required |
|---|---|---|---|
| Unit | `npm test` | Edges, error paths, event order, real git/store behavior under temporary paths | Every pure module and contract change |
| Coverage | `npm run test:coverage` | Every owner-mapped unit module is at line 100; the merged report is reproducible | Every `src/**/*.ts` change |
| Layered coverage | `npm run test:coverage:layered -- --base <verified-base>` | Both lanes against one artifact identity; owner map satisfied and every non-blocked browser-owned file meets its floor | Before delivery or merge |
| Browser | `npm run test:browser` | The packed plugin boots in a temporary DSH web profile; one Chromium context drives the real sidebar and panel; DOM/ARIA/HTTP requests, client TSX coverage, and the expected TSX set are asserted | Every `src/client/**/*.tsx`, `tests/browser/**`, or browser-lane script change; after `npm run build` |
| Built artifact | `npm run test:host-smoke` | The packed `lib/` installs into a temporary DSH profile, boots the host, serves health, and proves the panel API rejects an unauthenticated request | Package, bundle-patch, build, or registration changes; after `npm run build` |
| Versioned E2E | `npm run test:e2e` | Keyless real-host sessions, tools, stores, and panel routes; a local scripted endpoint replaces the provider; `test:e2e:live` is observational | `tests/e2e/**`, `scripts/evidence/e2e.mjs`, `tools/e2e-coverage.mjs`, and every version change |
| PR gate | GitHub Actions `pr-gate` | Documentation conventions on every PR; the coverage lane additionally runs for non-docs changes | Every PR to `main` |
| Pre-merge | GitHub Actions `pre-merge` | A temporary merge of the current `main` and PR head passes the path-selected tests | Every PR before merge; rerun after `main` advances |
| Local build gate | Heavy lane | `typecheck`, `build`, host smoke, browser, keyless E2E, and observational host-bash where DSH or Chromium exists | Every affected same-repo PR after CI; non-docs PRs need it for `gate-artifact` |
| Derived gate | GitHub Actions `gate-artifact` status (required) | Review, `pr-gate`, current-main identity; `gate-artifact-v2` is display-only | Report mode uses legacy; block uses v2 + pre-merge. |

A same-process value is not evidence for a cross-process claim: session waking, workspace attach, and worktree merge need a real DSH run; host smoke proves loading.

## Verification contract

Promises live in the [invariant catalog](../tests/acceptance/invariants.json): each invariant names severity, owner, decisions, journeys, `reach`, checks, and reproductions. [journeys.json](../tests/acceptance/journeys.json) maps each user path to the product source globs it covers; every `src/**` file belongs to one. `reach` names the lanes a promise needs; later steps derive them. [verify-invariants.mjs](../tools/verify-invariants.mjs), run by `npm run check`, applies [invariant-catalog.mjs](../tools/invariant-catalog.mjs): two-way journey links, unique ids, source coverage, evidence-computed status, decision-record id references, and the `## Invariant impact` template section. `npm run check:self-test` proves a counterexample per rule. A promise is `holds` only when every check passes with a passed negative control; `violated` needs a reproduction that still reproduces; everything else keeps an owner and next action.

[environments.json](../tests/acceptance/environments.json) registers the environments checks run in: `fidelity` (`default`, `variant`, or `test-only`), a `reason` for anything not default or without a fixture, and the `fixture` factory that creates it. `holds` needs passing checks in a `default`-fidelity environment, so variant or test-only evidence cannot carry a promise alone.

[release.json](../tests/acceptance/evidence/release.json) is the only release evidence source. `npm run evidence:record` writes it from a clean worktree; `npm run verify:evidence` binds it to HEAD, the diff, the `tests/e2e` catalog, and the tarball, rejecting later changes outside evidence-only paths (`docs/`, `.agents/notes/`, `README.md`, `tests/acceptance/evidence/`). `npm run check` validates structure only, so a code PR may carry stale evidence while the release lane cannot.

## Coverage contract

Coverage discovery is mechanical: `npm run check` requires a reviewed floor for every non-blocked browser-owned TSX in [coverage-browser-floors.json](../tools/coverage-browser-floors.json) and a keyless scenario or reviewed debt entry for every public surface.

`npm run coverage:gaps -- --base <verified-base>` reuses reports whose gate-artifact identity matches, otherwise runs the layered lane, then prints changed uncovered lines and public keys absent from scenario `covers` in [the E2E manifest](../tests/e2e/manifest.json). It writes only gitignored data; heavy posts the bounded report observationally ([runbook](heavy-runner.md)).

A new interactive surface names its browser scenario in the owning test or review evidence. Review judges assertion meaning, negative controls, mocks, and unrun lanes. Docs-only changes are exempt; every other PR needs a head-bound `heavy-gate`; `gate-artifact` stays the only required context.

## Commands

```sh
npm run check              # executable conventions
npm run check:self-test    # prove the guards can fail
npm test                   # node:test contract and behavior tests
npm run test:coverage      # deterministic per-file unit coverage gate
npm run test:coverage:layered -- --base <ref>  # both lanes, one identity
npm run coverage:check     # re-check existing reports without running tests
npm run coverage:gaps -- --base <ref>  # changed uncovered lines + missing covers
npm run test:e2e           # keyless real-host E2E
npm run verify:negative    # run every declared negative control
npm run reproduce          # run every active reproduction
npm run evidence:record    # run the lanes, write release evidence
npm run verify:evidence    # bind evidence to HEAD, catalog, tarball
npm run test:browser       # real host + Chromium panel lane
npm run test:host-smoke    # pack current lib/ and boot a temporary DSH profile
npx playwright install chromium  # install Chromium
npm run typecheck          # TypeScript, when dependencies are installed
npm run build              # host build
npm run check:clean        # run the conventions in a copy without local runtime data
npm run gate-artifact -- --base <verified-base>  # record gate identity
```

Both `npm test` and `test:coverage` discover `tests/**/*.test.mjs` through [test-coverage.mjs](../scripts/evidence/test-coverage.mjs), so a moved test cannot be skipped.

`test:coverage` runs each test file in its own process and merges LCOV by union; the gate is [coverage-check.mjs](../scripts/evidence/coverage-check.mjs) with `tools/coverage-map.json` and `tools/coverage-debt.json`.

Each source file has exactly one owner: `unit`, `browser`, or `dev`. `notice.tsx` stays blocked until `ctx.sessionNotices` exists (KI-40); type-only files need no report; a runtime file no test loads fails.

Every owner-mapped unit module must be at 100% line coverage. `tools/coverage-debt.json` is the reviewed exception list and is empty; a stale report is red.

The unit loader strips TypeScript in line-preserving mode; every `src` file must stay strip-compatible. [coverage-policy.test.mjs](../tests/guards/coverage-policy.test.mjs) pins that.

`test:coverage:layered` rebuilds `lib/`, binds both lanes to one `gate-artifact`, and rejects missing lanes, mismatched identities, incomplete surfaces, floor violations, and undeclared navigation. Standalone `test:browser` is diagnostic; release evidence runs from a clean commit.

`lib/` is gitignored build output. After changing `src/`, run `npm run build` before packaging, `test:browser`, or `test:host-smoke`; those read the current `lib/`, and a stale build is not detected by a source hash.

`test:host-smoke` uses a temporary `DSH_HOME`, npm cache, and port; it never touches the real profile or a model. Missing `dsh` skips; `DSH_HOST_SMOKE_STRICT=1` is fatal.

`test:e2e` packs `lib/`, boots a temporary host, and points the real adapter at a local scripted endpoint; scenarios create their environment's fixture and drive real sessions, tools, and panel routes. Temporary paths are removed in `finally`; `.dsh-cowork/e2e/` run data is kept. Missing `dsh` skips (`DSH_E2E_STRICT=1` fatal); an out-of-range minor fails. A scenario's check names are a static ledger: the runner rejects a name it cannot read and records every check it ran. `--fault <id>` injects one registered boundary fault and expects the named check to fail; `npm run verify:negative` is that runner. `--mode live` needs `DEEPSEEK_API_KEY`, is observational, runs reasoning-off with a per-turn budget, and skips dependants on failure. `npm run test:e2e:bash` is observational.

`test:browser` packs the same artifact, creates temporary workspaces and fixtures, opens the real right sidebar in one Chromium context, and removes every path in `finally`. Missing `dsh` or Chromium prints a named skip; `DSH_BROWSER_STRICT=1` makes either fatal. A standalone strict run needs a clean worktree; page errors fail the run.

## Determinism

- No fixed waits (`setTimeout`, `sleep`) for readiness: wait on state or a bounded retry with a deadline. Host smoke waits for the printed URL and the response; the browser lane waits for selectors or responses.
- Tests use temporary paths and remove them; package, host smoke, and browser tests pass their own cache and `DSH_HOME`. Never write into `~/.dsh` or a real profile.
- Coverage merging is a set union, so process order does not affect the result; the guard requires identical merged LCOV from a two-file collection.
- Line attribution is proven: the loader is strip-only, every `src` TypeScript file is checked for strip compatibility, and a fixture with one executed and one unexecuted line stays exact.
- Every guard must have a negative control: `npm run check:self-test` must show synthetic violations go red, including the coverage checker's unlisted gaps, regressions, stale improvements, missing lanes, and mismatched identities, and the browser mapper's synthetic unexecuted line. Every `passing` check also declares a negative control that `npm run verify:negative` executes.
- Structural guards carry theirs in the owning test: [architecture](../tests/guards/architecture.test.mjs) feeds a synthetic bad graph, [typecheck-policy](../tests/guards/typecheck-policy.test.mjs) makes the compiler reject an unused local and parameter, and [source-budget](../tests/guards/source-budget.test.mjs) computes violations from synthetic entries.

## Blocking and observational lanes

- Blocking: `npm test`, `npm run test:coverage`, `npm run typecheck`, `npm run build`, and `npm run test:host-smoke` for package/bundle changes when DSH is available. `npm run test:coverage:layered` blocks delivery and merge: a missing lane, incomplete surface, or file below its floor is red.
- Release-blocking: the keyless lane's committed evidence for the current version. Observational: `test:e2e:live`, `test:e2e:bash`, standalone browser, and host-specific checks; they never decide delivery or constitute release evidence.

## Flake policy

A flaky test is not fixed by a longer timeout, a retry, or a weaker assertion: find the state dependency and synchronize on it. Only a transient external-provider failure may be retried at that boundary.

## Evidence per change

First run `npm run change-scope -- --base <verified-base>` and record the identity with `npm run gate-artifact -- --base <verified-base>`, accounting for committed, staged, unstaged, and untracked paths. [docs/agent-teams.md](agent-teams.md) owns artifact reuse and scope reconciliation. Then pick the owning surface from `tools/workflow.json`:

- `src/**`, `scripts/**` → `npm run test:coverage` + typecheck + build + host smoke; add layered for delivery.
- `tools/coverage-map.json`, `tools/coverage-debt.json`, `tools/coverage-browser-floors.json` → `npm run test:coverage` + `npm run coverage:check` + `npm run test:coverage:layered -- --base <verified-base>` + `npm run check`.
- `src/client/**/*.tsx`, `tests/browser/**`, browser-lane scripts → `npm run build` + `npm run test:browser`; keep the page-error and mapping negative controls green; add the layered command for delivery.
- `tests/*` → `npm test` + `npm run test:coverage`, and watch the new test fail for the regression it pins.
- `tests/e2e/**`, `scripts/evidence/e2e.mjs`, `tools/e2e-coverage.mjs` → `npm run test:e2e` + `npm run check` + `npm test` + `npm run verify:negative` + `npm run reproduce`.
- `tests/acceptance/**`, `scripts/evidence/{negative-controls,verification-report}.mjs`, `tools/invariant-evidence.mjs` → `npm run check` + `npm run check:self-test` + `npm run verify:negative` + `npm run reproduce` + `npm run evidence:record` + `npm run verify:evidence`.
- `package.json`, `cordis.patch.yml`, build config → `npm run check` + typecheck + `npm test` + build + host smoke.
- `tools/workflow.json`, `tools/check-invariants.mjs`, `tools/invariant-*.mjs`, `tools/verify-invariants.mjs`, `.gitignore` → `npm run check` + `npm run check:self-test`.
- `tools/fallow-health-baseline.json`, `.fallowrc.jsonc` → `npm run fallow:health` (zero new findings) and `npm run fallow:audit -- --base <verified-base>` (zero introduced and zero worsened complexity findings); the PR `code-health` job also asserts both counters with [scripts/ci/fallow-gate.mjs](../scripts/ci/fallow-gate.mjs). Refresh the baseline only in a dedicated maintenance PR naming the pinned CLI version and HEAD.
- `AGENTS.md`, `docs/*` → `npm run check` and read the changed section as its reader.

A delivery is not verified unless the final report names the commands that ran, their three-state result, and what did not run.
