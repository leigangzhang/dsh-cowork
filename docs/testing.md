# Testing strategy

How dsh-cowork decides that something is verified. A lane whose rules depend on its own data files keeps those rules beside the data: the verification contract (invariants, environments, release evidence, transcripts) in [tests/acceptance.md](../tests/acceptance.md), and mutation testing in [tests/mutation.md](../tests/mutation.md). Directory conventions for test code are in [tests/AGENTS.md](../tests/AGENTS.md).

## Tiers

| Tier | Command | What it proves | When it is required |
|---|---|---|---|
| Unit | `npm test` | Edges, errors, event order, real git/store under temporary paths | Every pure module and contract change |
| Coverage | `npm run test:coverage` | Owner-mapped modules at 100% lines; worker-count-independent merge | Every `src` change |
| Layered coverage | `npm run test:coverage:layered -- --base <verified-base>` | Both lanes on one identity; owner map and browser floors | Before delivery or merge |
| Browser | `npm run test:browser` | Packed plugin boots; one Chromium drives the sidebar; DOM/ARIA/HTTP and TSX coverage | `src/client/**/*.tsx`, `tests/browser/**`, browser scripts; after build |
| Visual (darwin) | `npm run test:visual` | Host shell + theme tokens in four states against local baselines | `src/client/**`, `tests/visual/**`; `heavy`/`record` on the heavy Mac |
| Built artifact | `npm run test:host-smoke` | Packed `lib/` installs, boots, serves health, refuses an unauthenticated call | Package, bundle, build, or registration changes |
| Versioned E2E | `npm run test:e2e` | Keyless real-host sessions, tools, stores, panel routes | `tests/e2e/**`, e2e scripts, version change |
| Live + budget | `test:e2e:live`, `test:budget` | Real-provider trials and real-host p50/p95; missing identity fails preflight | Before release evidence |
| Mutation | `npm run test:mutation` | A mutant on a changed line of an invariant-owner file is killed or registered equivalent; every scoped file stays at or above its floor ([rules](../tests/mutation.md)) | Every PR: the changed-line `mutation` gate runs in `pr` and, for same-repository PRs, in `heavy`; it blocks on invariant-owner survivors and ratchet violations, and the full sweep is nightly ([status](../tests/mutation.md#门禁状态)) |
| Release gate | `npm run verify:release` | Recorded blocking lanes; critical/high hold; medium/low owned ([contract](../tests/acceptance.md#release-evidence)) | Before release, after evidence changes |
| Seam | `npm test` | Real producer/consumer; only host, model, network, clock replaced | Seams and every seam check |
| Transcript | `npm run transcripts:check` | Real-host prompts and tool schemas match the normalized decision-bound snapshots ([contract](../tests/acceptance.md#transcripts)) | Transcript capture |
| PR gate | `pr-gate` | Conventions on every PR; coverage for non-docs; affected invariants against merge base | Every PR to `main` |
| Pre-merge | `pre-merge` | Temporary merge of current `main` and PR head | Every PR before merge; rerun after `main` advances |
| Local build gate | Heavy lane | Typecheck, build, host smoke, browser, keyless E2E, transcript, delta | Affected same-repo PR after CI |
| Derived gate | `gate-artifact` | Review, `pr-gate`, current-main identity; `v2` display-only | Required; block mode uses v2 + pre-merge |

Same-process values cannot prove cross-process claims: session waking, workspace attach, and merge need a real DSH run; host smoke only proves loading.

Visual baselines are darwin-only, gitignored. Push: `rsync -a --delete tests/visual/__screenshots__/ mac-mini:Workspace/dsh-cowork/tests/visual/__screenshots__/`; pull: `rsync -a --delete mac-mini:Workspace/dsh-cowork/tests/visual/__screenshots__/ tests/visual/__screenshots__/`. Run `npm run test:visual:update` only for intentional UI changes. The heavy/record persistent checkout must hold them under local `tests/visual/__screenshots__/`; missing, the lane fails; no linux lane.

## Coverage contract

`npm run check` requires a floor for every non-blocked browser TSX in [coverage-browser-floors.json](../tools/coverage-browser-floors.json) and a keyless scenario or debt entry per public surface.

`npm run coverage:gaps -- --base <verified-base>` reuses reports whose gate-artifact identity matches, else runs the layered lane, then prints changed uncovered lines and public keys absent from `covers`. It writes only gitignored data; heavy posts the bounded report ([runbook](./heavy-run.md)).

A new interactive surface names its browser scenario in the owning test or review evidence; review judges meaning, controls, mocks, and unrun lanes. Docs-only/core-only changes are exempt; other PRs need a head-bound `heavy-gate`.

`test:coverage` runs each file in its own process through a bounded worker pool (`--jobs` or `COVERAGE_JOBS`, default `min(cpus - 1, 6)`), merges LCOV by union in test-path order, then [coverage-check.mjs](../scripts/evidence/coverage-check.mjs) applies the owner map and debt. The merged report and totals do not depend on the worker count; a passing run writes a `unit-coverage` lane result under `.dsh-cowork/lanes/<runId>/`.

The lane also writes `coverage/istanbul/coverage-final.json` from merged records because `coverage/unit.lcov` drops function ranges. `code-health` feeds it to `fallow audit --coverage`; [fallow-gate.mjs](../scripts/ci/fallow-gate.mjs) rejects a missing, empty, or unmatched input, blocks `error` findings, exempts `warn` only with fallow's `gate_exemption`, and keeps `complexity_worsened` strict. Local `npm run fallow:audit` derives both flags when the artifact exists and warns to run `test:coverage` when it does not. `--dupes-baseline tools/fallow-dupes-baseline.json` freezes reviewed `main` duplication; new groups fail.

Each source file has one owner: `unit`, `browser`, or `dev`; `notice.tsx` waits on `ctx.sessionNotices` (KI-40), type-only files need no report, and an unloaded runtime file fails.

Every owner-mapped unit module must reach 100% lines; debt is empty and a stale report is red.

The unit loader strips TypeScript in line-preserving mode; every `src` file must stay strip-compatible ([coverage-policy.test.mjs](../tests/guards/coverage-policy.test.mjs) pins it).

`test:coverage:layered` rebuilds `lib/` and binds both lanes to one `gate-artifact`, rejecting missing lanes, mismatched identities, incomplete surfaces, floor violations, and undeclared navigation; standalone `test:browser` is diagnostic. `coverage:merge` applies the same checks to existing `coverage/unit.*` and `coverage/browser.*` reports without rerunning a lane or rebuilding `lib/`. `pr`, `record`, and `heavy` set `DSH_COVERAGE_MERGE_ONLY=1`, so their layered gate merges the `unit-coverage` and `browser` gates instead of rerunning either.

## Commands

`npm run gates -- <mode>` schedules [tools/gates/graph.mjs](../tools/gates/graph.mjs); `npm run check` rejects an aggregate or `gates:<mode>` marker the graph lacks, so no workflow or document copies the list.

| Aggregate | Command | Runs | When |
|---|---|---|---|
| `quick` | `npm run gates -- quick --affected` | Static gates plus affected test gates | Inner loop and pre-push hook |
| `pr` | `npm run gates -- pr --base <verified-base>` | Static gates, `code-health`, unit coverage, build, latest host, layered merge | Before opening/updating a PR |
| `ci-unit` | `npm run gates -- ci-unit --base <merge-base>` | Static gates and unit coverage; uploads `coverage/unit.lcov` and the run identity | Hosted `unit` job |
| `pre-merge` | `npm run gates -- pre-merge` | Conventions and unit coverage on the temp merge | Before merge |
| `heavy` | `npm run gates -- heavy --base <merge-base>` | Host channels on the heavy runner; merges the CI unit lane | Same-repository `agent/*` PRs after CI |
| `record` | `npm run gates -- record` | `pr` plus both hosts, live, budget, negative controls, reproductions, release build, compose | After review on the final HEAD |
| `nightly` | `npm run gates -- nightly --base <merge-base>` | `heavy` plus floor host | Nightly on `main` |

`npm run gates -- report --since <ref>` summarises the ledgers. A failing blocking gate fails its aggregate; `coverage-gaps`/`e2e-bash` stay observational.

Test discovery is recursive through [test-coverage.mjs](../scripts/evidence/test-coverage.mjs); a moved test cannot be skipped.

`record` replay time is the ledger's `summary.totalMs`; it reruns the static gates, `typecheck`, `unit-coverage`, `layered`, `negative`, `budget`, `release-build`, and `compose` (the release build starts from `lib/`); host lanes reuse and `transcripts` reruns.

`test:host-smoke` uses a temporary `DSH_HOME`, cache, and port; a missing `dsh` skips unless `DSH_HOST_SMOKE_STRICT=1`.

`test:e2e` packs `lib/`, boots a temporary host, and drives real sessions, tools, and panel routes; `.dsh-cowork/e2e/` run data is kept. Missing `dsh` skips (`DSH_E2E_STRICT=1` fatal). Check names are a static ledger; `--fault <id>` expects the named check to fail, and `verify:negative` runs every control or one `--shard <i>/<n>` slice. `--mode live` needs `DEEPSEEK_API_KEY`, `DEEPSEEK_MODE`, and `DEEPSEEK_MODE_LEVEL`; missing values fail preflight, never skip. Each scenario runs three trials and records model, tokens, latency, and cost; a below-threshold scenario fails.

`test:browser` packs the same artifact and drives the real right sidebar in one Chromium context. Missing `dsh` or Chromium prints a named skip; `DSH_BROWSER_STRICT=1` is fatal, and page errors fail the run. Journey modules declare literal check names in [manifest.json](../tests/browser/manifest.json); the runner rejects a dynamic, duplicated, unexecuted, or unrecorded name. `--fault` expects its check to fail, and a full run writes the browser lane result that `evidence:compose` reads.

## Determinism

- No fixed waits (`setTimeout`, `sleep`) for readiness: wait on state or a bounded retry. Readiness waits on printed URLs, selectors, or responses.
- Tests use temporary paths, pass their own cache and `DSH_HOME`, and never write into `~/.dsh` or a real profile.
- Coverage merging is a set union; the guard requires identical LCOV at one and six workers.
- Line attribution is exact: the loader is strip-only and a two-line fixture proves it.
- Every guard needs a negative control: `check:self-test` proves synthetic violations go red, and every `passing` check declares one that `verify:negative` executes.

## Blocking and observational lanes

- Blocking: every blocking gate of the `pr`, `ci-unit`, `pre-merge`, and `heavy` aggregates; `transcripts` and `invariant-delta` block wherever their aggregate includes them.
- Release-blocking: `verify:release` over committed evidence plus recorded `live`/`budgets`; critical/high must hold. Live runs in a secret workflow, not a PR check. Observational: `coverage-gaps`, `e2e-bash`, standalone `test:browser`.

## Flake policy

A flaky test is not fixed by a longer timeout, retry, or weaker assertion: find the state dependency and synchronize on it. Only a transient provider failure may be retried.

## Test gaps

An uncovered line, a surviving mutant, and an unexplained timeout are one signal: code runs without a test that constrains it. Handle it in this order: add a test that asserts owned behavior and watch it fail for the gap; delete code that cannot run; record an exception that says why the gap is acceptable and when it ends; stop and report when the gap is a behavior defect. A fixture that is hard to build justifies test debt, never an equivalence or an ignore marker. The procedure is [test-gaps](../.agents/skills/test-gaps/SKILL.md); the mutation categories and the timeout recheck are in [tests/mutation.md](../tests/mutation.md).

## Ratchets and exceptions

Every committed numeric floor (unit and browser coverage, latency budgets, mutation scores) only rises. Lowering a floor or accepting a known gap needs a structured entry in that floor's exception file: a kind, a `reason`, and an exit condition (`exitWhen`, or `exitCondition` in the e2e debt file). The files are [coverage-debt.json](../tools/coverage-debt.json), [coverage-browser-floor-debt.json](../tools/coverage-browser-floor-debt.json), the [e2e debt](../tests/e2e/coverage-debt.json), and the `floorExceptions` and `equivalent` lists of [mutation-baseline.json](../tools/mutation-baseline.json); each owning check rejects a malformed entry. A reviewer other than the author judges whether a reason holds ([rationale](../.agents/notes/implemented/testing/2026-12-03-ratchet-rules.md)). Mutation floors ratchet on every `npm run test:mutation -- --base <ref>`; the changed-line gate blocks in `pr` and `heavy`, and the nightly collect enforces the floors ([status](../tests/mutation.md#门禁状态)).

## Evidence per change

Run `npm run change-scope -- --base <verified-base>` and record the identity with `npm run gate-artifact -- --base <verified-base>`; [docs/agent-teams.md](agent-teams.md) owns artifact reuse and scope reconciliation. [tools/workflow.json](../tools/workflow.json) maps each changed path to an evidence marker: `gates:<mode>` means run that aggregate, and `gates:<mode>/<gate>` means the named gate inside it. A marker is a promise about the graph, so it never restates a command list; prose notes beside a marker name the part a gate cannot judge.

A delivery is unverified until the report names both run and unrun commands.
