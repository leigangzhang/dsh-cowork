# Testing strategy

How dsh-cowork decides that something is verified. Lane rules that depend on their own data files live beside the data: verification in [tests/acceptance.md](../tests/acceptance.md), mutation in [tests/mutation.md](../tests/mutation.md), test-code conventions in [tests/AGENTS.md](../tests/AGENTS.md).

## Tiers

| Tier | Command | What it proves | When it is required |
|---|---|---|---|
| Unit | `npm test` | Edges, errors, event order, real git/store under temporary paths | Every pure module and contract change |
| Coverage | `npm run test:coverage` | Owner-mapped modules at 100% lines; worker-count-independent merge | Every `src` change |
| Layered coverage | `npm run test:coverage:layered -- --base <verified-base>` | Both lanes on one identity; owner map and browser floors | Before delivery or merge |
| Browser | `npm run test:browser` | Packed plugin boots; one Chromium drives the sidebar; DOM/ARIA/HTTP and TSX coverage | `src/client/**/*.tsx`, `tests/browser/**`, browser scripts; after build |
| Visual (darwin) | `npm run test:visual` | Host shell + theme tokens in four states against local baselines | `src/client/**`, `tests/visual/**`; `heavy`/`nightly`/`record` on the heavy Mac |
| Built artifact | `npm run test:host-smoke` | Packed `lib/` installs, boots, serves health, refuses an unauthenticated call | Package, bundle, build, or registration changes |
| Versioned E2E | `npm run test:e2e` | Keyless real-host sessions, tools, stores, panel routes | `tests/e2e/**`, e2e scripts, version change |
| Live + budget | `test:e2e:live`, `test:budget` | Real-provider trials and real-host p50/p95; missing identity fails preflight | Before release evidence |
| Mutation | `npm run test:mutation` | A mutant on a changed line of an invariant-owner file is killed or registered equivalent; scoped files stay at or above their floor ([rules](../tests/mutation.md)) | Every PR: the changed-line `mutation` gate blocks `pr` and same-repository `heavy` on invariant-owner survivors and ratchet violations; the full sweep is nightly ([status](../tests/mutation.md#门禁状态)) |
| Release gate | `npm run verify:release` | Recorded blocking lanes; critical/high hold; medium/low owned ([contract](../tests/acceptance.md#release-evidence)) | Before release, after evidence changes |
| Seam | `npm test` | Real producer/consumer; only host, model, network, clock replaced | Seams and every seam check |
| Transcript | `npm run transcripts:check` | Real-host prompts and tool schemas match normalized decision-bound snapshots ([contract](../tests/acceptance.md#transcripts)) | Transcript capture |
| Static | `npm run gates -- static --base <merge-base>` | Repository rules, rule-checker self-tests, invariant delta check, and TypeScript check | Every PR, including docs-only |
| PR gate | `pr-gate` | Static on every PR; coverage for non-docs; heavy per `scope` | Every PR to `main` |
| Heavy | Heavy lane | Build, host smoke, browser, keyless E2E, transcript, layered coverage, mutation | Same-repo PR when `heavy_run` is true |

Same-process values cannot prove cross-process claims (session waking, workspace attach, merge); host smoke proves loading.

Visual baselines are darwin-only and gitignored; sync them between Macs with `rsync -a --delete` (`mac-mini:Workspace/dsh-cowork/tests/visual/__screenshots__/`). Run `npm run test:visual:update` only for intentional changes. The heavy/nightly/record checkout holds them locally; missing ones fail the lane; no linux lane.

## 开发中定向验证、收尾全量

While iterating, run only the affected spec or one scenario; run full lanes once before the final push. `npm run test:visual -- --spec tests/visual/plan-dag.spec.ts --grep "DAG：默认视图"` filters by spec (repeatable, under `tests/visual/`) and test title; `--detail` replaces the default pass/fail count and failure summary with Playwright's per-test list. `npm run test:browser -- --scenario <id>` runs one manifest scenario, `--list` prints ids, and `--detail` adds per-scenario counts and per-file coverage lines to the default counts. `npm run test:coverage -- --summary` suppresses progress and prints only counts and coverage failures; omit `--summary` for the full report. The local `code-health` gate runs inside `gates -- quick --affected` (pre-push) and `pr`: with `coverage/istanbul/coverage-final.json` present it applies CI's `fallow-gate.mjs` judgement and fails on introduced or worsened complexity; without it, it warns and names `npm run test:coverage` instead of failing on static estimates. Pre-push adds audit time when coverage exists.

## Coverage contract

`npm run check` requires a floor for every non-blocked browser TSX in [coverage-browser-floors.json](../tools/coverage-browser-floors.json) and a keyless scenario or debt entry per public surface.

`npm run coverage:gaps -- --base <verified-base>` reuses identity-matching reports, else runs the layered lane, then prints changed uncovered lines and public keys absent from `covers`. It writes only gitignored data; heavy writes it to `heavy-result.json` ([runbook](./heavy-run.md)).

A new interactive surface names its browser scenario in the owning test or review evidence; review judges meaning, controls, mocks, and unrun lanes. Docs-only/core-only changes are exempt; others run the required `heavy` job.

`test:coverage` runs each file in its own process through a bounded worker pool (`--jobs` or `COVERAGE_JOBS`, default `min(cpus - 1, 6)`), merges LCOV by union, then [coverage-check.mjs](../scripts/evidence/coverage-check.mjs) applies the owner map and debt. Merged totals do not depend on worker count; a pass writes a `unit-coverage` lane result under `.dsh-cowork/lanes/<runId>/`.

The lane also writes `coverage/istanbul/coverage-final.json` from merged records because `coverage/unit.lcov` drops function ranges. `code-health` feeds it to `fallow audit --coverage`; [fallow-gate.mjs](../scripts/ci/fallow-gate.mjs) rejects a missing, empty, or unmatched input, blocks `error` findings, exempts `warn` only with fallow's `gate_exemption`, and keeps `complexity_worsened` strict. `npm run fallow:audit` derives both flags when the artifact exists and warns to run `test:coverage` when it does not. `--dupes-baseline tools/fallow-dupes-baseline.json` freezes reviewed `main` duplication; new groups fail.

Each source file has one owner: `unit`, `browser`, or `dev`; `notice.tsx` waits on `ctx.sessionNotices` (KI-40), type-only files need no report, and an unloaded runtime file fails. Every owner-mapped unit module must reach 100% lines; debt is empty and a stale report is red. The unit loader strips TypeScript in line-preserving mode; every `src` file must stay strip-compatible ([coverage-policy.test.mjs](../tests/guards/coverage-policy.test.mjs) pins it).

`test:coverage:layered` rebuilds `lib/` and binds both lanes to one `gate-artifact`, rejecting missing lanes, mismatched identities, incomplete surfaces, floor violations, and undeclared navigation; standalone `test:browser` is diagnostic. `coverage:merge` applies the same checks to existing reports without rerunning a lane or rebuilding `lib/`. `pr`, `record`, `heavy`, and `nightly` set `DSH_COVERAGE_MERGE_ONLY=1`; their layered gate merges the `unit-coverage` and `browser` gates without rerunning.

## Commands

`npm run gates -- <mode>` schedules [tools/gates/graph.mjs](../tools/gates/graph.mjs); `npm run check` rejects an aggregate or `gates:<mode>` marker the graph lacks, so no workflow or document copies the list.

| Aggregate | Command | Runs | When |
|---|---|---|---|
| `quick` | `npm run gates -- quick --affected` | Static gates, affected test gates, local `code-health` | Inner loop and pre-push hook |
| `pr` | `npm run gates -- pr --base <verified-base>` | Static gates, `code-health`, unit coverage, build, latest host, layered merge | Before opening/updating a PR |
| `static` | `npm run gates -- static --base <merge-base>` | Static gates: `repo-rules-check`, `rule-checker-test`, `invariant-delta-check`, `typescript-check` | Hosted `static` job; every PR, including docs-only |
| `unit` | `npm run gates -- unit --base <merge-base>` | Unit coverage; CI runs `code-health` in the same job | Hosted `unit` job on non-docs PRs |
| `heavy` | `npm run gates -- heavy --base <merge-base>` | Host channels on the heavy runner; merges the CI unit lane | Same-repo PR with `heavy_run` |
| `record` | `npm run gates -- record` | `pr` plus hosts (same-version floor reuses latest), live, budget, negatives, reproductions, release build, compose | After review on final HEAD |
| `nightly` | `npm run gates -- nightly --base <merge-base>` | `heavy` minus `mutation`/`coverage-gaps`, with `unit-coverage` and `typescript-check` plus floor hosts (same-version reuse); [graph.mjs](../tools/gates/graph.mjs) owns the list | Nightly on `main` |

`npm run gates -- report --since <ref>` summarises ledgers; a failing blocking gate fails its aggregate (`coverage-gaps`/`e2e-bash` stay observational). Test discovery is recursive through [test-coverage.mjs](../scripts/evidence/test-coverage.mjs), so a moved test cannot be skipped.

`test:host-smoke` uses a temporary `DSH_HOME`, cache, and port; missing `dsh` skips unless `DSH_HOST_SMOKE_STRICT=1`.

`test:e2e` packs `lib/`, boots a temporary host and drives real sessions, tools, and panel routes; `.dsh-cowork/e2e/` keeps run data. Missing `dsh` skips (`DSH_E2E_STRICT=1` fatal). Check names are static; `--fault <id>` expects that check to fail; `verify:negative` runs controls by shard. `--mode live` needs `DEEPSEEK_API_KEY`/`DEEPSEEK_MODE`/`DEEPSEEK_MODE_LEVEL`; missing values fail preflight. Each scenario runs three trials, records tokens/latency/cost; fails below threshold. live 使用独立 CI 账号（余额即硬上限）；护栏变量 `LIVE_MAX_REQUESTS`（默认 110）、`LIVE_MAX_TOKENS`（默认 2200000）、`LIVE_MAX_RETRIES`（默认 1），并发 1；超限非 0 退出并把 `hit the live budget: N requests / M tokens` 写入日志与 job summary，余额错误提示充值。

live 已暂停（GitHub 手动停用：`gh workflow disable live.yml`）；触发条件保留不动，重新启用前先完成重新设计。

`test:browser` packs the same artifact and drives the real right sidebar in one Chromium context; missing `dsh` or Chromium prints a named skip, `DSH_BROWSER_STRICT=1` is fatal, and page errors fail the run. Journey modules declare literal check names in [manifest.json](../tests/browser/manifest.json); the runner rejects a dynamic, duplicated, unexecuted, or unrecorded name. `--fault` expects its check to fail, and a full run writes the browser lane result that `evidence:compose` reads.

## Determinism

- No fixed waits for readiness: wait on state or a bounded retry.
- Tests use temporary paths and their own cache and `DSH_HOME`; never write `~/.dsh` or a real profile.
- Coverage merging is a set union; the guard requires identical LCOV at one and six workers.
- Line attribution is exact: the loader is strip-only and a two-line fixture proves it.
- Every guard needs a negative control: `check:self-test` proves synthetic violations go red; every `passing` check declares one that `verify:negative` executes.

## Blocking and observational lanes

- Blocking: every blocking gate of the `pr`, `static`, `unit`, and `heavy` aggregates; `transcripts` and `invariant-delta-check` block wherever their aggregate includes them.
- Release-blocking: `verify:release` over committed evidence plus recorded `live`/`budgets`; critical/high must hold. Live runs in a secret workflow, not a PR check. Observational: `coverage-gaps`, `e2e-bash`, standalone `test:browser`.

## Flake policy

A flaky test is not fixed by a longer timeout, retry, or weaker assertion: find the state dependency and synchronize on it. Only a transient provider failure may be retried.

## Test gaps

An uncovered line, a surviving mutant, and an unexplained timeout are one signal: code runs without a test that constrains it. Handle it in this order: add a test that asserts owned behavior and watch it fail for the gap; delete code that cannot run; record an exception that says why the gap is acceptable and when it ends; stop and report when the gap is a behavior defect. A fixture that is hard to build justifies test debt, never an equivalence or an ignore marker. The procedure is [test-gaps](../.agents/skills/test-gaps/SKILL.md); the mutation categories and timeout recheck are in [tests/mutation.md](../tests/mutation.md).

## Ratchets and exceptions

Every committed numeric floor only rises. Lowering a floor or accepting a gap needs a structured entry in that floor's exception file: a kind, a `reason`, and an exit condition (`exitWhen`; `exitCondition` in the e2e debt). The files are [coverage-debt.json](../tools/coverage-debt.json), [coverage-browser-floor-debt.json](../tools/coverage-browser-floor-debt.json), the [e2e debt](../tests/e2e/coverage-debt.json), and the `floorExceptions` and `equivalent` lists of [mutation-baseline.json](../tools/mutation-baseline.json); each owning check rejects a malformed entry. A reviewer other than the author judges whether a reason holds ([rationale](../.agents/notes/implemented/testing/2026-12-03-ratchet-rules.md)). Mutation floors ratchet on every `npm run test:mutation -- --base <ref>`; the changed-line gate blocks in `pr` and `heavy`, and the nightly collect enforces the floors ([status](../tests/mutation.md#门禁状态)).

## Evidence per change

Run `npm run change-scope -- --base <verified-base>` and record the identity with `npm run gate-artifact -- --base <verified-base>`; [docs/agent-teams.md](agent-teams.md) owns artifact reuse and scope reconciliation. [tools/workflow.json](../tools/workflow.json) maps each changed path to `gates:<mode>` (run that aggregate) or `gates:<mode>/<gate>` (the named gate inside it). A marker never restates a command list; prose notes beside it name the part a gate cannot judge.

Reports name run and unrun commands.
