# Testing strategy

How dsh-cowork decides that something is verified.

## Tiers

| Tier | Command | What it proves | When it is required |
|---|---|---|---|
| Unit | `npm test` | Edges, errors, event order, real git/store under temporary paths | Every pure module and contract change |
| Coverage | `npm run test:coverage` | Owner-mapped modules at 100% lines; reproducible merge | Every `src/**/*.ts` change |
| Layered coverage | `npm run test:coverage:layered -- --base <verified-base>` | Both lanes on one identity; owner map and browser floors | Before delivery or merge |
| Browser | `npm run test:browser` | Packed plugin boots; one Chromium drives the real sidebar; DOM/ARIA/HTTP and TSX coverage | Every `src/client/**/*.tsx`, `tests/browser/**`, or browser-lane script; after build |
| Built artifact | `npm run test:host-smoke` | Packed `lib/` installs, boots, serves health, refuses an unauthenticated call | Package, bundle, build, or registration changes; after build |
| Versioned E2E | `npm run test:e2e` | Keyless real-host sessions, tools, stores, panel routes | `tests/e2e/**`, `scripts/evidence/e2e.mjs`, `tools/e2e-coverage.mjs`, every version change |
| Live + budget | `test:e2e:live`, `test:budget` | Real-provider trials and real-host p50/p95; missing identity fails preflight | Before release evidence |
| Release gate | `npm run verify:release` | Recorded blocking lanes; critical/high hold; medium/low owned | Before release, and after evidence changes |
| Seam | `npm test` | Real producer/consumer; only host, model, network, clock replaced | `tests/acceptance/seams/**` and every seam check |
| Transcript | `npm run transcripts:check` | Real-host prompts and tool schemas match the decision-bound snapshot | `tests/acceptance/transcripts/**`, transcript capture |
| PR gate | GitHub `pr-gate` | Conventions on every PR; coverage for non-docs; affected invariants against merge base | Every PR to `main` |
| Pre-merge | GitHub `pre-merge` | Temporary merge of current `main` and PR head | Every PR before merge; rerun after `main` advances |
| Local build gate | Heavy lane | Typecheck, build, host smoke, browser, keyless E2E, transcript, delta | Affected same-repo PR after CI |
| Derived gate | GitHub `gate-artifact` | Review, `pr-gate`, current-main identity; `v2` display-only | Required; block mode uses v2 + pre-merge |

Same-process values cannot prove cross-process claims: session waking, workspace attach, and merge need a real DSH run; host smoke only proves loading.

## Verification contract

Promises live in the [invariant catalog](../tests/acceptance/invariants.json): severity, owner, decisions, journeys, `reach`, checks, reproductions. [journeys.json](../tests/acceptance/journeys.json) maps each user path to its source globs; every `src/**` file belongs to one, every e2e scenario declares its journeys, and a `core: true` journey needs keyless `default` evidence. [verify-invariants.mjs](../tools/verify-invariants.mjs), run by `npm run check`, applies [invariant-catalog.mjs](../tools/invariant-catalog.mjs): two-way links, unique ids, source coverage, evidence-computed status, decisions, and `## Invariant impact` (mandatory for records dated 2026-12-01 or later); `npm run check:self-test` proves a counterexample per rule. `holds` needs every check passing with a passed control; `violated` needs a live reproduction. Controls: `mutation` for unit/seam, lane `fault` for keyless/browser/live, `budget-fixture` for budget. A `transcript:<suite>#<claim>` resolves only to [suites.mjs](../tests/acceptance/transcripts/suites.mjs); a snapshot change needs a decision record citing INV-COST-1 or INV-COMM-1.

[environments.json](../tests/acceptance/environments.json) registers each environment: `fidelity` (`default`, `variant`, `test-only`), a `reason` unless default, and its fixture factory. `holds` needs a passing check at default fidelity; variant or test-only evidence cannot carry a promise alone.

[release.json](../tests/acceptance/evidence/release.json) is the only release evidence source. `npm run evidence:record` rebuilds `lib/` in release mode from a clean worktree; `npm run verify:evidence` binds it to HEAD, the diff, the `tests/e2e` catalog, and the tarball, rejecting later changes outside evidence-only paths (`docs/`, `.agents/notes/`, `tests/acceptance/evidence/`). `npm run verify:release` then applies the severity gate: `critical`/`high` must hold, `medium`/`low` need an owner and a `nextAction` or KI, and build, unit, keyless E2E, browser, live, budget, negative controls, and reproductions must each have a recorded zero-exit command. It consumes the committed evidence rather than re-running lanes, because release CI has no provider key or Chromium.

Every H/L finding in `docs/handoff/*_RECON.md` needs exactly one home: an invariant `sources` entry or a reason-bearing row in [dispositions.json](../tests/acceptance/dispositions.json) (`known-issue`, `deferred` to an R step, `no-defect`, `host-boundary`). `npm run check` rejects unmapped, duplicate, and dangling findings and KIs. `npm run invariant-delta -- --base <ref>` compares affected invariants (record change, journey path, or evidence file) with the merge base and rejects a lost passing check, a dropped evidence reference without a change to its owning lane, a `holds` regression, or a removed invariant; unaffected existing reds stay report-only.

## Coverage contract

Coverage discovery is mechanical: `npm run check` requires a floor for every non-blocked browser TSX in [coverage-browser-floors.json](../tools/coverage-browser-floors.json) and a keyless scenario or debt entry per public surface.

`npm run coverage:gaps -- --base <verified-base>` reuses reports whose gate-artifact identity matches, else runs the layered lane, then prints changed uncovered lines and public keys absent from scenario `covers`. It writes only gitignored data; heavy posts the bounded report ([runbook](heavy-runner.md)).

A new interactive surface names its browser scenario in the owning test or review evidence; review judges meaning, controls, mocks, and unrun lanes. Docs-only changes are exempt; other PRs need a head-bound `heavy-gate`.

## Commands

```sh
npm run check              # executable conventions
npm run check:self-test    # prove the guards can fail
npm test                   # node:test contract and behavior tests
npm run test:coverage      # per-file unit coverage
npm run test:coverage:layered -- --base <ref>  # both lanes
npm run coverage:check     # re-check existing reports
npm run coverage:gaps -- --base <ref>  # gaps + missing covers
npm run test:e2e           # keyless real-host E2E
npm run test:e2e:live      # real-provider set (needs key/mode)
npm run test:budget        # real-host budgets
npm run transcripts:check  # preset prompt/tool snapshot
npm run transcripts:record # update with --decision/--reason
npm run verify:negative    # run declared controls
npm run reproduce          # run active reproductions
npm run evidence:record    # record release evidence
npm run verify:evidence    # bind to HEAD/artifact
npm run verify:release     # severity/lane gate
npm run invariant-delta -- --base <ref>  # catalog delta
npm run test:browser       # host + Chromium panel
npm run test:host-smoke    # boot a temporary profile
npx playwright install chromium  # install Chromium
npm run typecheck          # TypeScript
npm run build              # host build
npm run check:clean        # conventions in a clean copy
npm run gate-artifact -- --base <verified-base>  # gate identity
```

Test discovery is recursive through [test-coverage.mjs](../scripts/evidence/test-coverage.mjs); a moved test cannot be skipped.

`test:coverage` runs each file in its own process, merges LCOV by union, then [coverage-check.mjs](../scripts/evidence/coverage-check.mjs) applies the owner map and debt.

Each source file has one owner: `unit`, `browser`, or `dev`; `notice.tsx` waits on `ctx.sessionNotices` (KI-40), type-only files need no report, and an unloaded runtime file fails.

Every owner-mapped unit module must reach 100% lines; debt is empty and a stale report is red.

The unit loader strips TypeScript in line-preserving mode; every `src` file must stay strip-compatible ([coverage-policy.test.mjs](../tests/guards/coverage-policy.test.mjs) pins it).

`test:coverage:layered` rebuilds `lib/` and binds both lanes to one `gate-artifact`, rejecting missing lanes, mismatched identities, incomplete surfaces, floor violations, and undeclared navigation; standalone `test:browser` is diagnostic.

`lib/` is gitignored. After changing `src/`, build before packaging, browser, or host smoke; no hash detects a stale build.

`test:host-smoke` uses a temporary `DSH_HOME`, cache, and port; a missing `dsh` skips unless `DSH_HOST_SMOKE_STRICT=1`.

`test:e2e` packs `lib/`, boots a temporary host against a scripted provider, and drives real sessions, tools, and panel routes; `.dsh-cowork/e2e/` run data is kept. Missing `dsh` skips (`DSH_E2E_STRICT=1` fatal). Check names are a static ledger; `--fault <id>` expects the named check to fail, and `verify:negative` runs every control. `--mode live` needs `DEEPSEEK_API_KEY`, `DEEPSEEK_MODE`, and `DEEPSEEK_MODE_LEVEL`; missing values fail preflight, never skip. Each scenario runs three trials and records model/effort, tokens, latency, cost, and external state; a below-threshold scenario fails, and live controls replay the assertion keyless.

`transcripts:check` boots a host, creates a session per preset, and compares prompt hash/length, tool names, and schema hashes with [snapshots.json](../tests/acceptance/transcripts/snapshots.json); drift fails until `transcripts:record --decision <path> --reason <text>` accepts it. Captures normalize the temporary path and wall-clock timestamps; everything else is compared byte for byte, and a missing `dsh` fails.

`test:browser` packs the same artifact and drives the real right sidebar in one Chromium context. Missing `dsh` or Chromium prints a named skip; `DSH_BROWSER_STRICT=1` is fatal, and page errors fail the run. Journey modules declare literal check names in [manifest.json](../tests/browser/manifest.json); the runner rejects a dynamic, duplicated, unexecuted, or unrecorded name. `--fault` expects its check to fail, `reproduce` matches browser reproductions, `evidence:record` writes the browser rows into release.json, and timing samples stay in the run file.

`verify:release` fails on stale evidence (it runs `verify:evidence` first), an absent blocking lane, or a critical/high invariant that does not hold. It never re-records evidence or retries a failed lane.

## Determinism

- No fixed waits (`setTimeout`, `sleep`) for readiness: wait on state or a bounded retry. Readiness waits on printed URLs, selectors, or responses.
- Tests use temporary paths and remove them, and pass their own cache and `DSH_HOME`. Never write into `~/.dsh` or a real profile.
- Coverage merging is a set union; the guard requires identical LCOV.
- Line attribution is exact: the loader is strip-only and a two-line fixture proves it.
- Every guard needs a negative control: `check:self-test` must show synthetic violations go red, including coverage gaps, regressions, stale improvements, lanes, identities, and the browser mapper's unexecuted line. Every `passing` check declares one that `verify:negative` executes.
- Structural guards carry theirs in the owning test: [architecture](../tests/guards/architecture.test.mjs) feeds a bad graph, [typecheck-policy](../tests/guards/typecheck-policy.test.mjs) rejects an unused local and parameter, and [source-budget](../tests/guards/source-budget.test.mjs) computes violations from synthetic entries.

## Blocking and observational lanes

- Blocking: `npm test`, `test:coverage`, `typecheck`, `build`, `test:host-smoke` for package/bundle changes, `transcripts:check` in the heavy lane, and `invariant-delta` in `pr-gate`/heavy.
- Release-blocking: `verify:release` over committed evidence plus recorded `live`/`budgets`; critical/high must hold. Live runs in a secret workflow, not a PR check. Observational: `test:e2e:bash`, standalone browser.

## Flake policy

A flaky test is not fixed by a longer timeout, retry, or weaker assertion: find the state dependency and synchronize on it. Only a transient provider failure may be retried.

## Evidence per change

Run `npm run change-scope -- --base <verified-base>` and record the identity with `npm run gate-artifact -- --base <verified-base>`, accounting for committed, staged, unstaged, and untracked paths. [docs/agent-teams.md](agent-teams.md) owns artifact reuse and scope reconciliation. Pick the owning surface from [tools/workflow.json](../tools/workflow.json):

- `src/**`, `scripts/**` → `test:coverage` + typecheck + build + host smoke; layered for delivery.
- coverage policy data → `test:coverage` + `coverage:check` + layered + `check`.
- `src/client/**/*.tsx`, `tests/browser/**`, browser-lane scripts → build + `test:browser`; keep the page-error and mapping controls green; add layered for delivery.
- `tests/*` → `npm test` + `test:coverage`; watch the new test fail for the regression it pins.
- `tests/e2e/**`, `scripts/evidence/{e2e,budget}.mjs`, `tools/e2e-coverage.mjs` → `test:e2e` + `check` + `test` + `verify:negative` + `reproduce`; live/budget changes run their lanes too.
- `tests/acceptance/**`, evidence scripts, `tools/invariant-evidence.mjs`, `tools/release-gate.mjs` → `check` + `check:self-test` + `verify:negative` + `reproduce` + `transcripts:check` + `evidence:record` + `verify:evidence` + `verify:release`.
- recon/KI and delta guard data → `check` + `check:self-test` + `test`; `invariant-delta -- --base <ref>` when the catalog changes.
- `package.json`, `cordis.patch.yml`, build config → `check` + typecheck + test + build + host smoke.
- `tools/workflow.json`, `tools/check-invariants.mjs`, `tools/invariant-*.mjs`, `tools/verify-invariants.mjs`, `.gitignore` → `check` + `check:self-test`.
- code-health baseline/config → `fallow:health` (zero new findings) and `fallow:audit -- --base <verified-base>` (zero introduced/worsened); the PR `code-health` job asserts both counters with [fallow-gate.mjs](../scripts/ci/fallow-gate.mjs). Refresh the baseline only in a dedicated maintenance PR naming the CLI version and HEAD.
- `AGENTS.md`, `docs/*` → `npm run check` and read the changed section as its reader.

A delivery is unverified unless the report names the commands that ran and those that did not.
