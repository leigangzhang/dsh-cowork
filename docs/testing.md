# Testing strategy

One home for how dsh-cowork decides that something is verified.

## Tiers

| Tier | Command | What it proves | When it is required |
|---|---|---|---|
| Unit | `npm test` | Edges, error paths, event order, real git/store behavior under temporary paths | Every pure module and contract change |
| Coverage | `npm run test:coverage` | Every owner-mapped unit module is at line 100; the merged report is reproducible | Every `src/**/*.ts` change |
| Layered coverage | `npm run test:coverage:layered -- --base <verified-base>` | Both lanes against one artifact identity; owner map satisfied and every non-blocked browser-owned file meets its floor | Before delivery or merge |
| Browser | `npm run test:browser` | The packed plugin boots in a temporary profile; one Chromium context drives the real sidebar; DOM/ARIA/HTTP, TSX coverage, and the expected TSX set are asserted | Every `src/client/**/*.tsx`, `tests/browser/**`, or browser-lane script change; after build |
| Built artifact | `npm run test:host-smoke` | The packed `lib/` installs into a temporary profile, boots, serves health, and refuses an unauthenticated panel API call | Package, bundle-patch, build, or registration changes; after build |
| Versioned E2E | `npm run test:e2e` | Keyless real-host sessions, tools, stores, and panel routes; a scripted endpoint replaces the provider | `tests/e2e/**`, `scripts/evidence/e2e.mjs`, `tools/e2e-coverage.mjs`, and every version change |
| Live + budget | `test:e2e:live`, `test:budget` | Real-provider trials and real-host p50/p95 budgets; identity missing fails preflight | Before release evidence |
| Seam | `npm test` | Real producer and consumer modules; only host, model, network, and clock are replaced | `tests/acceptance/seams/**` and every seam check |
| Transcript | `npm run transcripts:check` | A real host's preset prompts and mounted tool schemas match the decision-bound snapshot; claims cover role isolation and prompt promises | `tests/acceptance/transcripts/**`, `scripts/evidence/transcripts.mjs` |
| PR gate | GitHub Actions `pr-gate` | Documentation conventions on every PR; the coverage lane additionally runs for non-docs changes | Every PR to `main` |
| Pre-merge | GitHub Actions `pre-merge` | A temporary merge of the current `main` and PR head passes the path-selected tests | Every PR before merge; rerun after `main` advances |
| Local build gate | Heavy lane | `typecheck`, `build`, host smoke, browser, keyless E2E, transcript snapshot, and observational host-bash | Every affected same-repo PR after CI; non-docs PRs need it for `gate-artifact` |
| Derived gate | GitHub Actions `gate-artifact` status (required) | Review, `pr-gate`, current-main identity; `gate-artifact-v2` is display-only | Report mode uses legacy; block uses v2 + pre-merge. |

A same-process value cannot prove a cross-process claim: session waking, workspace attach, and worktree merge need a real DSH run; host smoke only proves loading.

## Verification contract

Promises live in the [invariant catalog](../tests/acceptance/invariants.json): severity, owner, decisions, journeys, `reach`, checks, reproductions. [journeys.json](../tests/acceptance/journeys.json) maps each user path to its source globs; every `src/**` file belongs to one, every e2e scenario declares its journeys, and a `core: true` journey needs keyless `default` evidence. [verify-invariants.mjs](../tools/verify-invariants.mjs), run by `npm run check`, applies [invariant-catalog.mjs](../tools/invariant-catalog.mjs): two-way links, unique ids, source coverage, evidence-computed status, decisions, and `## Invariant impact`; `npm run check:self-test` proves a counterexample per rule. `holds` needs every check passing with a passed control; `violated` needs a live reproduction. Controls: `mutation` for unit/seam, lane `fault` for keyless/browser/live, `budget-fixture` for budget. A `transcript:<suite>#<claim>` resolves only to [suites.mjs](../tests/acceptance/transcripts/suites.mjs); a snapshot change needs a decision record citing INV-COST-1 or INV-COMM-1.

[environments.json](../tests/acceptance/environments.json) registers each environment: `fidelity` (`default`, `variant`, `test-only`), a `reason` unless default with a fixture, and its fixture factory. `holds` needs a passing check in a default-fidelity environment; variant or test-only evidence cannot carry a promise alone.

[release.json](../tests/acceptance/evidence/release.json) is the only release evidence source. `npm run evidence:record` rebuilds `lib/` in release mode from a clean worktree; `npm run verify:evidence` binds it to HEAD, the diff, the `tests/e2e` catalog, and the tarball, rejecting later changes outside evidence-only paths (`docs/`, `.agents/notes/`, `tests/acceptance/evidence/`). It proves tree identity, not recorder execution. `npm run check` validates structure; a code PR may carry stale evidence, the release lane cannot. Transcript capture feeds claims and drift checks, not release evidence.

## Coverage contract

Coverage discovery is mechanical: `npm run check` requires a floor for every non-blocked browser-owned TSX in [coverage-browser-floors.json](../tools/coverage-browser-floors.json) and a keyless scenario or debt entry for every public surface.

`npm run coverage:gaps -- --base <verified-base>` reuses reports whose gate-artifact identity matches, otherwise runs the layered lane, then prints changed uncovered lines and public keys absent from scenario `covers`. It writes only gitignored data; heavy posts the bounded report observationally ([runbook](heavy-runner.md)).

A new interactive surface names its browser scenario in the owning test or review evidence; review judges meaning, controls, mocks, and unrun lanes. Docs-only changes are exempt; every other PR needs a head-bound `heavy-gate`.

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
npm run test:e2e:live      # real-provider evaluation set (needs DEEPSEEK_API_KEY/DEEPSEEK_MODE/DEEPSEEK_MODE_LEVEL)
npm run test:budget        # real-host budget lane (latency, progress rows, tool schema)
npm run transcripts:check  # real-host preset prompt and tool snapshot
npm run transcripts:record # update the snapshot with --decision and --reason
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

Both commands discover `tests/**/*.test.mjs` through [test-coverage.mjs](../scripts/evidence/test-coverage.mjs), so a moved test cannot be skipped.

`test:coverage` runs each file in its own process and merges LCOV by union; [coverage-check.mjs](../scripts/evidence/coverage-check.mjs) applies the owner map and debt.

Each source file has one owner: `unit`, `browser`, or `dev`. `notice.tsx` stays blocked until `ctx.sessionNotices` exists (KI-40); type-only files need no report; a runtime file no test loads fails.

Every owner-mapped unit module must be at 100% line coverage; the reviewed debt list is empty and a stale report is red.

The unit loader strips TypeScript in line-preserving mode; every `src` file must stay strip-compatible. [coverage-policy.test.mjs](../tests/guards/coverage-policy.test.mjs) pins that.

`test:coverage:layered` rebuilds `lib/`, binds both lanes to one `gate-artifact`, rejecting missing lanes, mismatched identities, incomplete surfaces, floor violations, and undeclared navigation. Standalone `test:browser` is diagnostic.

`lib/` is gitignored. After changing `src/`, build before packaging, browser, or host smoke; no hash detects a stale build.

`test:host-smoke` uses a temporary `DSH_HOME`, cache, and port; missing `dsh` skips, `DSH_HOST_SMOKE_STRICT=1` is fatal.

`test:e2e` packs `lib/`, boots a temporary host against a scripted provider, and drives real sessions, tools, and panel routes; temporary paths are removed in `finally`; `.dsh-cowork/e2e/` run data is kept. Missing `dsh` skips (`DSH_E2E_STRICT=1` fatal). Check names are a static ledger; `--fault <id>` expects the named check to fail, and `verify:negative` runs every control. `--mode live` needs `DEEPSEEK_API_KEY`, `DEEPSEEK_MODE`, and `DEEPSEEK_MODE_LEVEL`; missing values fail preflight, never skip. Each scenario runs three real-provider trials; the ledger records model/effort, tokens, latency, cost, and external state; a below-threshold scenario fails. Live controls replay the same assertion keyless.

`transcripts:check` boots a host, creates a session per preset, and compares prompt hash/length, tool names, and schema hashes with [snapshots.json](../tests/acceptance/transcripts/snapshots.json); drift fails until `transcripts:record --decision <path> --reason <text>` accepts it. Captures normalize the temporary repository path and wall-clock timestamps; everything else is compared byte for byte. A missing `dsh` fails the command.

`test:browser` packs the same artifact and drives the real right sidebar in one Chromium context and cleans up in `finally`. Missing `dsh` or Chromium prints a named skip; `DSH_BROWSER_STRICT=1` is fatal, and page errors fail the run. Journey modules declare literal check names in [manifest.json](../tests/browser/manifest.json); the runner rejects a dynamic, duplicated, unexecuted, or unrecorded name. `--fault` expects its check to fail, `reproduce` matches browser reproductions, and `evidence:record` writes the browser rows into release.json; timing samples stay in the run file.

## Determinism

- No fixed waits (`setTimeout`, `sleep`) for readiness: wait on state or a bounded retry. Host smoke and the browser lane wait on printed URLs, selectors, or responses.
- Tests use temporary paths and remove them, and pass their own cache and `DSH_HOME`. Never write into `~/.dsh` or a real profile.
- Coverage merging is a set union; the guard requires identical LCOV.
- Line attribution is exact: the loader is strip-only and a two-line fixture proves it.
- Every guard needs a negative control: `check:self-test` must show synthetic violations go red, including coverage gaps, regressions, stale improvements, lanes, identities, and the browser mapper's unexecuted line. Every `passing` check declares one that `verify:negative` executes.
- Structural guards carry theirs in the owning test: [architecture](../tests/guards/architecture.test.mjs) feeds a bad graph, [typecheck-policy](../tests/guards/typecheck-policy.test.mjs) rejects an unused local and parameter, and [source-budget](../tests/guards/source-budget.test.mjs) computes violations from synthetic entries.

## Blocking and observational lanes

- Blocking: `npm test`, `test:coverage`, `typecheck`, `build`, `test:host-smoke` for package/bundle changes, and `transcripts:check` in the heavy lane. `test:coverage:layered` blocks delivery and merge: a missing lane, incomplete surface, or file below its floor is red.
- Release-blocking: committed keyless/transcript evidence plus recorded `live`/`budgets`. Live runs in a secret workflow, not a PR check. Observational: `test:e2e:bash`, standalone browser.

## Flake policy

A flaky test is not fixed by a longer timeout, retry, or weaker assertion: find the state dependency and synchronize on it. Only a transient provider failure may be retried.

## Evidence per change

First run `npm run change-scope -- --base <verified-base>` and record the identity with `npm run gate-artifact -- --base <verified-base>`, accounting for committed, staged, unstaged, and untracked paths. [docs/agent-teams.md](agent-teams.md) owns artifact reuse and scope reconciliation. Then pick the owning surface from `tools/workflow.json`:

- `src/**`, `scripts/**` → `test:coverage` + typecheck + build + host smoke; add layered for delivery.
- `tools/coverage-map.json`, `tools/coverage-debt.json`, `tools/coverage-browser-floors.json` → `test:coverage` + `coverage:check` + layered + `check`.
- `src/client/**/*.tsx`, `tests/browser/**`, browser-lane scripts → build + `test:browser`; keep the page-error and mapping controls green; add layered for delivery.
- `tests/*` → `npm test` + `test:coverage`; watch the new test fail for the regression it pins.
- `tests/e2e/**`, `scripts/evidence/{e2e,budget}.mjs`, `tools/e2e-coverage.mjs` → `test:e2e` + `check` + `test` + `verify:negative` + `reproduce`; live/budget changes run their lanes too.
- `tests/acceptance/**` (seams, transcripts, properties), `scripts/evidence/{negative-controls,transcripts,verification-report}.mjs`, `tools/invariant-evidence.mjs` → `npm run check` + `npm run check:self-test` + `npm run verify:negative` + `npm run reproduce` + `npm run transcripts:check` + `npm run evidence:record` + `npm run verify:evidence`.
- `package.json`, `cordis.patch.yml`, build config → `check` + typecheck + test + build + host smoke.
- `tools/workflow.json`, `tools/check-invariants.mjs`, `tools/invariant-*.mjs`, `tools/verify-invariants.mjs`, `.gitignore` → `check` + `check:self-test`.
- `tools/fallow-health-baseline.json`, `.fallowrc.jsonc` → `fallow:health` (zero new findings) and `fallow:audit -- --base <verified-base>` (zero introduced or worsened); the PR `code-health` job asserts both counters with [scripts/ci/fallow-gate.mjs](../scripts/ci/fallow-gate.mjs). Refresh the baseline only in a dedicated maintenance PR naming the CLI version and HEAD.
- `AGENTS.md`, `docs/*` → `npm run check` and read the changed section as its reader.

A delivery is unverified unless the report names the commands that ran and those that did not.
