# Scripts index

List scripts called by `package.json`, workflows or scripts with purpose and caller. `index-coverage` verifies paths and registration.

## Build and shared entry

| File | Responsibility | Called by |
|---|---|---|
| [build/build-artifact.mjs](build/build-artifact.mjs) | Claims one producer, compiles privately and publishes verified records. | build.sh and standalone consumers |
| [build/build.sh](build/build.sh) | Host build; `--no-emit` is typecheck. | `npm run build`, `npm run check:typescript` |
| [build/build-client.mjs](build/build-client.mjs) | Builds the browser bundle. | `npm run dev:build-client`; [build/build.sh](build/build.sh) |
| [build/checkout-paths.mjs](build/checkout-paths.mjs) | Detects checkout-dependent output paths. | imported by build-client and evidence-compose |
| [cli-entry.mjs](cli-entry.mjs) | Shared command-entry plumbing and errors. | imported by closeout, session-cost, evidence, review, gate scripts |

## CI and publishing

| File | Responsibility | Called by |
|---|---|---|
| [ci/base-recheck.mjs](ci/base-recheck.mjs) | Re-adds the recheck label after main advances. | `ci.yml` job `base-recheck` |
| [ci/classify-change.mjs](ci/classify-change.mjs) | Classifies PR paths and heavy scope outputs. | `ci.yml` job `scope` |
| [ci/github-response.mjs](ci/github-response.mjs) | GitHub API read helpers for CI. | imported by [publish-heavy.mjs](ci/publish-heavy.mjs) |

| [ci/heavy-nightly.mjs](ci/heavy-nightly.mjs) | Heavy Nightly runner commands. | `heavy-nightly.yml` |
| [ci/heavy-prepare.mjs](ci/heavy-prepare.mjs) | Runner Node check, cache, git default, ledger. | `ci.yml` job `heavy` |
| [ci/heavy-unit-coverage.mjs](ci/heavy-unit-coverage.mjs) | Reuses same-run unit coverage or requests unit mode. | `ci.yml` job `heavy` |

| | [ci/heavy-nightly-summary.mjs](ci/heavy-nightly-summary.mjs) | Heavy Nightly job summary. | [heavy-nightly.mjs](ci/heavy-nightly.mjs) |
| [ci/heavy-summary.mjs](ci/heavy-summary.mjs) | Heavy job summary. | [publish-heavy.mjs](ci/publish-heavy.mjs) |
| [ci/mutation-nightly-summary.mjs](ci/mutation-nightly-summary.mjs) | Mutation Nightly plan/shard/collect summaries. | [mutation-nightly.mjs](ci/mutation-nightly.mjs) |
| [ci/nightly-issue.mjs](ci/nightly-issue.mjs) | Nightly issue CLI. | both nightlies |
| [ci/nightly-issue-lifecycle.mjs](ci/nightly-issue-lifecycle.mjs) | Issue lifecycle. | [nightly-issue.mjs](ci/nightly-issue.mjs) |
| [ci/nightly-issue-render.mjs](ci/nightly-issue-render.mjs) | Issue template/classes. | issue orchestrator, tests |
| [ci/nightly-issue-steps.mjs](ci/nightly-issue-steps.mjs) | Nightly step outcomes and YAML labels. | issue modules, both nightlies |
| [ci/publish-heavy.mjs](ci/publish-heavy.mjs) | Writes head-bound `heavy-result.json`. | `ci.yml` job `heavy` |
| [ci/publish-mutation-baseline.mjs](ci/publish-mutation-baseline.mjs) | Publishes mutation cache to its orphan branch. | `mutation-nightly.yml` job `collect` |
| [ci/require-heavy-nightly.mjs](ci/require-heavy-nightly.mjs) | Requires a successful Heavy Nightly on release head. | [release-precheck.mjs](ci/release-precheck.mjs) |
| [ci/release-precheck.mjs](ci/release-precheck.mjs) | Release head checks: main, PR check, push CI, nightly. | `release.yml` job `publish` |
| [ci/mutation-nightly.mjs](ci/mutation-nightly.mjs) | Mutation Nightly runner commands. | `mutation-nightly.yml` |
| [ci/nightly-common.mjs](ci/nightly-common.mjs) | Shared Nightly helpers. | both Nightly scripts |
| [ci/workflow-steps.mjs](ci/workflow-steps.mjs) | Step labels from YAML. | Nightly scripts, guards |
| [ci/require-jobs.mjs](ci/require-jobs.mjs) | Applies the pr-gate need rule. | `ci.yml` job `pr-gate` |
| [ci/review-verdict.mjs](ci/review-verdict.mjs) | Validates a review-verdict marker for its commit. | [verdict-marker.mjs](review/verdict-marker.mjs) |

## Dev utilities

| File | Responsibility | Called by |
|---|---|---|
| [dev/closeout-record.mjs](dev/closeout-record.mjs) | Writes a stage closeout from ledgers and session cost. | `npm run dev:closeout-record` |
| [dev/heavy-lock.mjs](dev/heavy-lock.mjs) | Serializes gate runs with a machine-wide lock. | gate runner (internal); gate input |
| [dev/heavy-lock-holder.mjs](dev/heavy-lock-holder.mjs) | Holds the machine lock until registered processes exit, then releases it. | tools/gates/lock.mjs; heavy-lock manual CLI |
| [dev/heavy-runner-action-cache.mjs](dev/heavy-runner-action-cache.mjs) | Prefills/checks heavy runner action cache. | runner maintenance; `--check` |
| [dev/hooks-install.mjs](dev/hooks-install.mjs) | Installs local git hooks in this worktree. | `npm run dev:hooks-install` |
| [dev/plugin-profile.sh](dev/plugin-profile.sh) | Manages the local plugin profile. | `npm run dev:plugin-*` |
| [dev/session-cost.mjs](dev/session-cost.mjs) | Reports token, step, and context pressure. | `npm run dev:session-cost`; closeout tools |

## Lanes

| File | Responsibility | Called by |
|---|---|---|
| [lanes/browser-panel.mjs](lanes/browser-panel.mjs) | Real DSH browser panel lane. | `npm run test:browser` |
| [lanes/budget.mjs](lanes/budget.mjs) | Budget lane for non-functional targets. | `npm run test:budget` |
| [lanes/clean-check.mjs](lanes/clean-check.mjs) | Runs conventions in a tree without local runtime data. | `npm run dev:clean-check` |
| [lanes/coverage-layered.mjs](lanes/coverage-layered.mjs) | Runs both coverage lanes on one artifact identity. | `npm run coverage:layered` |
| [lanes/e2e.mjs](lanes/e2e.mjs) | Versioned E2E lane: keyless, live, and bash modes. | `npm run test:e2e`, `test:e2e:live`, `test:e2e:bash` |
| [lanes/host-smoke.mjs](lanes/host-smoke.mjs) | Built-artifact host smoke in a temporary profile. | `npm run test:host-smoke` |
| [lanes/mutation.mjs](lanes/mutation.mjs) | Mutation-testing CLI. | `npm run test:mutation` |
| [lanes/mutation-cache.mjs](lanes/mutation-cache.mjs) | Mutation cache, snapshot, and shard status. | `npm run evidence:mutation-cache`; nightlies |
| [lanes/mutation/baseline.mjs](lanes/mutation/baseline.mjs) | Mutation score floors, equivalent entries, exceptions. | mutation tools, [check-invariants.mjs](../tools/check-invariants.mjs) |
| [lanes/mutation/cache.mjs](lanes/mutation/cache.mjs) | Shared mutation cache and cold-run journal. | mutation publisher, cache, engine, project, shards |
| [lanes/mutation/engine.mjs](lanes/mutation/engine.mjs) | Generates mutants, selects tests, classifies mutants. | [mutation.mjs](lanes/mutation.mjs) |
| [lanes/mutation/operator-names.mjs](lanes/mutation/operator-names.mjs) | The operator names in table order. | baseline, operators, project |
| [lanes/mutation/operators.mjs](lanes/mutation/operators.mjs) | AST mutation operators. | engine and project |
| [lanes/mutation/project.mjs](lanes/mutation/project.mjs) | Discovery, isolated copy, changed lines, test baseline. | [engine.mjs](lanes/mutation/engine.mjs) |
| [lanes/mutation/self-test.mjs](lanes/mutation/self-test.mjs) | Negative controls for the mutation gate. | [check-invariants.mjs](../tools/check-invariants.mjs) |
| [lanes/mutation/shards.mjs](lanes/mutation/shards.mjs) | Shard planning and merging for mutation runs. | mutation CLI, engine, self-test, check-invariants |
| [lanes/negative-controls.mjs](lanes/negative-controls.mjs) | Negative-control runner. | `npm run test:negative-controls` |
| [lanes/preflight.mjs](lanes/preflight.mjs) | Local CI preflight. | `npm run dev:preflight` |
| [lanes/preflight/gates.mjs](lanes/preflight/gates.mjs) | Gate results and coverage snapshots. | preflight |
| [lanes/preflight/process.mjs](lanes/preflight/process.mjs) | Child process cleanup. | gates |
| [lanes/preflight/complexity.mjs](lanes/preflight/complexity.mjs) | Focused coverage and complexity diagnostics. | preflight |
| [lanes/test-coverage.mjs](lanes/test-coverage.mjs) | Unit coverage lane; isolates lane environment. | `npm run test:unit` |
| [lanes/transcripts.mjs](lanes/transcripts.mjs) | Transcript lane capturing prompts and mounted tools. | `npm run check:transcripts`, `evidence:transcripts-record` |
| [lanes/ui-capture.mjs](lanes/ui-capture.mjs) | Replayable UI screenshot matrix. | `npm run evidence:ui-capture` |

## Shared libraries

| File | Responsibility | Called by |
|---|---|---|
| [lib/build-record.mjs](lib/build-record.mjs) | Validates immutable outputs, generation completion and run bindings. | build, gates and evidence |
| [lib/browser-evidence.mjs](lib/browser-evidence.mjs) | Bounded, sanitized browser failure evidence. | [browser-panel.mjs](lanes/browser-panel.mjs) |
| [lib/catalog.mjs](lib/catalog.mjs) | Content identity of the E2E catalog. | evidence-compose, verification-report |
| [lib/checks.mjs](lib/checks.mjs) | Static check-name ledger for E2E scenarios. | e2e lane, invariants |
| [lib/cli-support.mjs](lib/cli-support.mjs) | Shared CLI plumbing for evidence scripts. | coverage, evidence-compose, coverage checks |
| [lib/client-coverage.mjs](lib/client-coverage.mjs) | Maps client Chromium coverage to sources. | browser-panel, coverage-check |
| [lib/context.mjs](lib/context.mjs) | E2E scenario context and host lifecycle. | e2e lane, budget lane, scenarios |
| [lib/coverage-check.mjs](lib/coverage-check.mjs) | Per-file coverage gate for the layered policy. | `npm run evidence:coverage-check`; coverage lanes |
| [lib/coverage-istanbul.mjs](lib/coverage-istanbul.mjs) | Converts merged LCOV to Istanbul JSON. | [test-coverage.mjs](lanes/test-coverage.mjs) |
| [lib/coverage-lcov.mjs](lib/coverage-lcov.mjs) | Parses LCOV records shared by coverage gates. | coverage and mutation scripts |
| [lib/coverage-merge.mjs](lib/coverage-merge.mjs) | Merges the two coverage lanes from existing reports. | `npm run evidence:coverage-merge` |
| [lib/coverage-owners.mjs](lib/coverage-owners.mjs) | Coverage ownership policy. | coverage-check, [coverage-gaps.mjs](../tools/coverage-gaps.mjs) |
| [lib/dsh-host-session.mjs](lib/dsh-host-session.mjs) | Shared temporary DSH host lifecycle and signal cleanup. | browser, E2E, host-smoke, transcript, UI capture |
| [lib/evidence-publication.mjs](lib/evidence-publication.mjs) | Commits staged evidence after ledger validation. | `gates record`, `evidence:compose` |
| [lib/evidence-sanitize.mjs](lib/evidence-sanitize.mjs) | Replaces credential-shaped substrings with a marker. | evidence lanes, snapshots |
| [lib/faults.mjs](lib/faults.mjs) | E2E fault registry for negative controls. | e2e, negative-controls, invariants |
| [lib/file-walk.mjs](lib/file-walk.mjs) | Recursive file walker. | coverage owners, lane results, coverage lanes |
| [lib/fixture.mjs](lib/fixture.mjs) | Throwaway repository and profile fixtures. | E2E, budget, transcripts, scenarios |
| [lib/host-client.mjs](lib/host-client.mjs) | HTTP client for a DSH host. | transcripts, E2E context |
| [lib/identity.mjs](lib/identity.mjs) | Worktree and artifact diff identities. | coverage, evidence, reviews, gates |
| [lib/gate-summary-fragments.mjs](lib/gate-summary-fragments.mjs) | Gate summary fragments and unit/code-health renderers. | gates, code-health, test coverage |
| [lib/heavy-contract.mjs](lib/heavy-contract.mjs) | Heavy commands and test-unit reuse table. | publish-heavy, heavy-unit-coverage, guard tests |
| [lib/heavy-environment.mjs](lib/heavy-environment.mjs) | Heavy summary runner, tool, and visual baseline metadata. | [heavy-summary.mjs](ci/heavy-summary.mjs), [heavy-nightly-summary.mjs](ci/heavy-nightly-summary.mjs) |
| [lib/heavy-visual-baselines.mjs](lib/heavy-visual-baselines.mjs) | Mirrors machine-local visual baselines. | `ci.yml` job `heavy`, `heavy-nightly.yml` |
| [lib/job-summary.mjs](lib/job-summary.mjs) | Mode summary assembly and fragment CLI. | CI scripts, gates, code-health |
| [lib/summary-format.mjs](lib/summary-format.mjs) | Job-summary format and 1 MiB writer. | summary modules |
| [lib/summary-steps.mjs](lib/summary-steps.mjs) | Step rows shared by nightly summaries. | nightly summary modules |
| [lib/nightly-support.mjs](lib/nightly-support.mjs) | Pure nightly process and worktree helpers. | nightly scripts, tests |
| [lib/lane-environment.mjs](lib/lane-environment.mjs) | Isolates runner lane environment switches. | test-coverage, tests |
| [lib/lane-result.mjs](lib/lane-result.mjs) | Machine-readable lane result record. | lanes, evidence, gate tooling |
| [lib/lane-timeouts.mjs](lib/lane-timeouts.mjs) | Timing model for versioned E2E scenarios. | e2e lane, live scenarios |
| [lib/live-budget.mjs](lib/live-budget.mjs) | Loopback proxy enforcing live request and token budgets. | e2e lane |
| [lib/live-host-ownership.mjs](lib/live-host-ownership.mjs) | Verifies live host process identities before signaling. | e2e lane |
| [lib/live-runner.mjs](lib/live-runner.mjs) | Monitors the runner connection and confirms live lane completion. | gate runner, e2e lane |
| [lib/pack-artifact.mjs](lib/pack-artifact.mjs) | Normalizes package files and hashes the tarball. | host smoke and evidence |
| [lib/playwright-version.mjs](lib/playwright-version.mjs) | Reads the installed Playwright version with Node built-ins only. | [ui-capture.mjs](lanes/ui-capture.mjs), [heavy-environment.mjs](lib/heavy-environment.mjs) |
| [lib/runner-paths.mjs](lib/runner-paths.mjs) | Runner-local path override resolution and validation. | [heavy-prepare.mjs](ci/heavy-prepare.mjs), [heavy-nightly.mjs](ci/heavy-nightly.mjs), [heavy-environment.mjs](lib/heavy-environment.mjs) |
| [lib/scripted-model.mjs](lib/scripted-model.mjs) | Deterministic Anthropic Messages endpoint. | lanes, scenarios |
| [lib/turns.mjs](lib/turns.mjs) | Per-turn ledger for live scenarios. | E2E context, tests |
| [lib/ui-capture-support.mjs](lib/ui-capture-support.mjs) | Shared plumbing for browser evidence lanes. | browser-panel, ui-capture |
| [lib/versions.mjs](lib/versions.mjs) | DSH host version parser and compatibility. | host session, e2e, host matrix |

## Evidence assembly and verification

| File | Responsibility | Called by |
|---|---|---|
| [evidence/evidence-compose.mjs](evidence/evidence-compose.mjs) | Composes release evidence from lane results. | `npm run evidence:compose` |
| [evidence/release-gate.mjs](evidence/release-gate.mjs) | Proves recorded evidence allows a release. | `npm run release:verify` |
| [evidence/verification-report.mjs](evidence/verification-report.mjs) | Generates and verifies the release evidence report. | `npm run evidence:verify` |

## Release and review

| File | Responsibility | Called by |
|---|---|---|
| [release/pack-check.mjs](release/pack-check.mjs) | Validates publish artifact without a tarball. | `npm run release:pack-check` |
| [release/publish-guard.mjs](release/publish-guard.mjs) | Refuses local publish outside release workflow. | `prepublishOnly` |
| [review/change-scope.mjs](review/change-scope.mjs) | Reports committed, staged, unstaged, untracked paths. | `npm run dev:change-scope`; gates, coverage-gaps |
| [review/gate-artifact.mjs](review/gate-artifact.mjs) | Binds verification or review to one artifact identity. | `npm run dev:gate-artifact`; gates, coverage-gaps |
| [review/verdict-marker.mjs](review/verdict-marker.mjs) | Generates the v2 review-verdict marker. | `npm run dev:review-marker` |
