# Scripts index

Scripts invoked by `package.json`, workflows, or other scripts. Register with purpose and caller; `index-coverage` verifies listed paths exist and referenced paths are listed.

## Build and shared entry

| File | Responsibility | Called by |
|---|---|---|
| [build/build.sh](build/build.sh) | Host build; `--no-emit` is the typecheck entry. | `npm run build`, `npm run check:typescript` |
| [build/build-client.mjs](build/build-client.mjs) | Builds the browser half into its bundle. | `npm run dev:build-client`; invoked by [build/build.sh](build/build.sh) |
| [build/checkout-paths.mjs](build/checkout-paths.mjs) | Detects checkout-dependent build output paths. | imported by build-client and evidence-compose |
| [cli-entry.mjs](cli-entry.mjs) | Shared command-entry plumbing and error reporting. | imported by closeout, session-cost, evidence, review, and gate scripts |

## CI and publishing

| File | Responsibility | Called by |
|---|---|---|
| [ci/base-recheck.mjs](ci/base-recheck.mjs) | Re-adds the recheck label on open non-draft PRs after main advances. | `ci.yml` job `base-recheck` |
| [ci/classify-change.mjs](ci/classify-change.mjs) | Classifies PR paths and decides the heavy scope outputs. | `ci.yml` job `scope` |
| [ci/fallow-audit.mjs](ci/fallow-audit.mjs) | Local `dev:fallow-audit` entry point. | `npm run dev:fallow-audit` |
| [ci/fallow-health.mjs](ci/fallow-health.mjs) | Concise `dev:fallow-health` log and full report in the summary. | `npm run dev:fallow-health` |
| [ci/fallow-gate.mjs](ci/fallow-gate.mjs) | Gates a saved fallow report on severity-aware complexity findings. | `ci.yml` job `unit` (code-health step) |
| [ci/fallow-report.mjs](ci/fallow-report.mjs) | Local, report-only half of the code-health gate. | `npm run dev:fallow-report` |
| [ci/fallow-script-support.mjs](ci/fallow-script-support.mjs) | Shared plumbing for the fallow scripts. | imported by the three fallow scripts |
| [ci/github-response.mjs](ci/github-response.mjs) | GitHub API read helpers for CI scripts. | imported by [publish-heavy.mjs](ci/publish-heavy.mjs) |
| [ci/heavy-contract.mjs](ci/heavy-contract.mjs) | Heavy command and test-unit reuse table. | imported by [publish-heavy.mjs](ci/publish-heavy.mjs), [heavy-unit-coverage.mjs](ci/heavy-unit-coverage.mjs), and guard tests |
| [ci/heavy-nightly.mjs](ci/heavy-nightly.mjs) | Heavy Nightly runner commands. | `heavy-nightly.yml` |
| [ci/heavy-prepare.mjs](ci/heavy-prepare.mjs) | Runner Node check, npm cache, git default, command ledger. | `ci.yml` job `heavy` |
| [ci/heavy-unit-coverage.mjs](ci/heavy-unit-coverage.mjs) | Reuses same-run unit coverage by identity or requests the unit mode. | `ci.yml` job `heavy` |
| [ci/heavy-visual-baselines.mjs](ci/heavy-visual-baselines.mjs) | Mirrors the machine-local visual baselines into the heavy checkout. | `ci.yml` job `heavy`, `heavy-nightly.yml` |
| [ci/invariant-delta.mjs](ci/invariant-delta.mjs) | Compares affected invariants against a base commit. | `npm run check:invariant-delta` |
| [ci/job-summary.mjs](ci/job-summary.mjs) | Shared job-summary format and 1 MiB writer. | imported by CI scripts |
| [ci/nightly-issue.mjs](ci/nightly-issue.mjs) | Nightly issue template, classes, lifecycle. | both nightlies |
| [ci/publish-heavy.mjs](ci/publish-heavy.mjs) | Writes the head-bound `heavy-result.json` artifact. | `ci.yml` job `heavy` |
| [ci/publish-mutation-baseline.mjs](ci/publish-mutation-baseline.mjs) | Publishes the nightly mutation cache to its orphan branch. | `mutation-nightly.yml` job `collect` |
| [ci/require-heavy-nightly.mjs](ci/require-heavy-nightly.mjs) | Requires a successful Heavy Nightly run on the release head. | imported by [release-precheck.mjs](ci/release-precheck.mjs) |
| [ci/release-precheck.mjs](ci/release-precheck.mjs) | Release head checks: main, PR check, push CI, Heavy Nightly. | `release.yml` job `publish` |
| [ci/mutation-nightly.mjs](ci/mutation-nightly.mjs) | Mutation Nightly runner commands. | `mutation-nightly.yml` |
| [ci/nightly-common.mjs](ci/nightly-common.mjs) | Shared Nightly helpers. | imported by both Nightly scripts |
| [ci/workflow-steps.mjs](ci/workflow-steps.mjs) | Step labels from YAML. | Nightly scripts, guards |
| [ci/require-jobs.mjs](ci/require-jobs.mjs) | Applies the pr-gate need rule: success, or a skip scope declared. | `ci.yml` job `pr-gate` |
| [ci/review-verdict.mjs](ci/review-verdict.mjs) | Validates a review-verdict marker for the reviewed commit. | imported by [verdict-marker.mjs](review/verdict-marker.mjs) |

## Dev utilities

| File | Responsibility | Called by |
|---|---|---|
| [dev/closeout-record.mjs](dev/closeout-record.mjs) | Writes a stage closeout record from gate ledgers and `dev:session-cost`. | `npm run dev:closeout-record` |
| [dev/heavy-lock.mjs](dev/heavy-lock.mjs) | Serializes gate runs with a machine-wide lock. | gate runner (internal); gate input in [graph.mjs](../tools/gates/graph.mjs) |
| [dev/heavy-runner-action-cache.mjs](dev/heavy-runner-action-cache.mjs) | Prefills/checks the heavy runner's action archive cache. | manual runner maintenance; `--check` |
| [dev/hooks-install.mjs](dev/hooks-install.mjs) | Installs local git hooks in the current worktree. | `npm run dev:hooks-install` |
| [dev/plugin-profile.sh](dev/plugin-profile.sh) | Manages the local plugin profile: status, install, uninstall, hot | `npm run dev:plugin-status`, `dev:plugin-install`, `dev:plugin-uninstall`, `dev:plugin-hot` |
| [dev/session-cost.mjs](dev/session-cost.mjs) | Reports token, step, and context pressure for teams/sessions. | `npm run dev:session-cost`; imported by [closeout-verify.mjs](../tools/closeout-verify.mjs) and [closeout-record.mjs](dev/closeout-record.mjs) |

## Evidence lanes

| File | Responsibility | Called by |
|---|---|---|
| [evidence/browser-evidence.mjs](evidence/browser-evidence.mjs) | Bounded, sanitized evidence for the browser panel lane. | imported by [browser-panel.mjs](evidence/browser-panel.mjs) |
| [evidence/browser-panel.mjs](evidence/browser-panel.mjs) | Real DSH browser panel lane. | `npm run test:browser` |
| [evidence/budget.mjs](evidence/budget.mjs) | Budget lane for non-functional targets. | `npm run test:budget` |
| [evidence/clean-check.mjs](evidence/clean-check.mjs) | Runs executable conventions in a tree without local runtime data. | `npm run dev:clean-check` |
| [evidence/cli-support.mjs](evidence/cli-support.mjs) | Shared CLI plumbing for evidence scripts. | imported by coverage, evidence-compose, and coverage contract scripts |
| [evidence/client-coverage.mjs](evidence/client-coverage.mjs) | Maps Chromium coverage of the client bundle to client sources. | imported by [browser-panel.mjs](evidence/browser-panel.mjs) and [coverage-check.mjs](evidence/coverage-check.mjs) |
| [evidence/coverage-check.mjs](evidence/coverage-check.mjs) | Per-file coverage gate for the layered policy. | `npm run evidence:coverage-check`; imported by layered and merged coverage scripts |
| [evidence/coverage-istanbul.mjs](evidence/coverage-istanbul.mjs) | Converts merged LCOV into Istanbul `coverage-final.json`. | imported by [test-coverage.mjs](evidence/test-coverage.mjs) |
| [evidence/coverage-layered.mjs](evidence/coverage-layered.mjs) | Runs both coverage lanes against one artifact identity. | `npm run coverage:layered` |
| [evidence/coverage-lcov.mjs](evidence/coverage-lcov.mjs) | Parses LCOV records shared by coverage gates. | imported by coverage and mutation scripts |
| [evidence/coverage-merge.mjs](evidence/coverage-merge.mjs) | Merges the two coverage lanes from existing reports. | `npm run evidence:coverage-merge` |
| [evidence/coverage-owners.mjs](evidence/coverage-owners.mjs) | Coverage ownership policy: which lane owns which source file. | imported by [coverage-check.mjs](evidence/coverage-check.mjs) and [coverage-gaps.mjs](../tools/coverage-gaps.mjs) |
| [evidence/dsh-host-session.mjs](evidence/dsh-host-session.mjs) | Shared temporary DSH host lifecycle. | imported by browser, E2E, host-smoke, transcript, UI capture |
| [evidence/e2e.mjs](evidence/e2e.mjs) | Versioned E2E lane with keyless, live, and bash modes. | `npm run test:e2e`, `test:e2e:live`, `test:e2e:bash` |
| [evidence/evidence-compose.mjs](evidence/evidence-compose.mjs) | Composes release evidence from one run's lane results. | `npm run evidence:compose` |
| [evidence/evidence-sanitize.mjs](evidence/evidence-sanitize.mjs) | Replaces credential-shaped substrings with a stable marker. | imported by evidence lanes |
| [evidence/file-walk.mjs](evidence/file-walk.mjs) | Recursive file walker for evidence scripts. | imported by coverage owners, lane results, coverage lanes |
| [evidence/git-state.mjs](evidence/git-state.mjs) | Working-tree identity shared by coverage lanes and their checker. | imported by coverage, evidence, and verification scripts |
| [evidence/host-smoke.mjs](evidence/host-smoke.mjs) | Built-artifact host smoke in a temporary profile. | `npm run test:host-smoke` |
| [evidence/lane-result.mjs](evidence/lane-result.mjs) | Machine-readable lane result record for one run. | imported by evidence scripts and gate tooling |
| [evidence/mutation.mjs](evidence/mutation.mjs) | Mutation-testing CLI. | `npm run test:mutation` |
| [evidence/mutation-cache.mjs](evidence/mutation-cache.mjs) | Mutation cache, snapshot, and shard status command. | `npm run evidence:mutation-cache`; `mutation-nightly.yml` jobs `plan` and `collect` |
| [evidence/mutation/baseline.mjs](evidence/mutation/baseline.mjs) | Per-file mutation score floors, equivalent registrations, and exceptions. | imported by mutation engine, CLI, self-test, and [check-invariants.mjs](../tools/check-invariants.mjs) |
| [evidence/mutation/cache.mjs](evidence/mutation/cache.mjs) | Shared mutation cache and cold-run journal. | imported by mutation publisher, cache, engine, project, shards |
| [evidence/mutation/engine.mjs](evidence/mutation/engine.mjs) | Generates mutants, selects tests, and classifies every mutant. | imported by [mutation.mjs](evidence/mutation.mjs) |
| [evidence/mutation/operator-names.mjs](evidence/mutation/operator-names.mjs) | The operator names in table order. | imported by baseline, operators, and project scripts |
| [evidence/mutation/operators.mjs](evidence/mutation/operators.mjs) | AST mutation operators. | imported by engine and project scripts |
| [evidence/mutation/project.mjs](evidence/mutation/project.mjs) | Repository mechanics: discovery, isolated copy, changed lines, test baseline. | imported by [engine.mjs](evidence/mutation/engine.mjs) |
| [evidence/mutation/self-test.mjs](evidence/mutation/self-test.mjs) | Negative controls for the mutation gate. | imported by [check-invariants.mjs](../tools/check-invariants.mjs) |
| [evidence/mutation/shards.mjs](evidence/mutation/shards.mjs) | Shard planning and merging for mutation runs. | imported by mutation CLI, engine, self-test, and check-invariants |
| [evidence/negative-controls.mjs](evidence/negative-controls.mjs) | Negative-control runner. | `npm run test:negative-controls` |
| [evidence/release-gate.mjs](evidence/release-gate.mjs) | Proves recorded release evidence allows a release. | `npm run release:verify` |
| [evidence/test-coverage.mjs](evidence/test-coverage.mjs) | Unit coverage lane; isolates [lane-environment.mjs](evidence/lane-environment.mjs). | `npm run test:unit` |
| [evidence/transcripts.mjs](evidence/transcripts.mjs) | Transcript lane capturing preset prompts and mounted tools. | `npm run check:transcripts`, `evidence:transcripts-record` |
| [evidence/ui-capture-support.mjs](evidence/ui-capture-support.mjs) | Shared plumbing for the two browser evidence lanes. | imported by [browser-panel.mjs](evidence/browser-panel.mjs) and [ui-capture.mjs](evidence/ui-capture.mjs) |
| [evidence/ui-capture.mjs](evidence/ui-capture.mjs) | Replayable UI screenshot matrix. | `npm run evidence:ui-capture` |
| [evidence/verification-report.mjs](evidence/verification-report.mjs) | Generates and verifies the release evidence report. | `npm run evidence:verify` |

## Orchestration

| File | Responsibility | Called by |
|---|---|---|
| [orchestration/api-digest.mjs](orchestration/api-digest.mjs) | Prints exported surfaces as a compact digest; exits 3 over `--budget`. | dispatcher sessions and `tests/orchestration/api-digest.test.mjs` |
| [orchestration/apply-profile.mjs](orchestration/apply-profile.mjs) | Installs the AgentTeams profile entry into a DSH profile patch. | imported by [check-invariants.mjs](../tools/check-invariants.mjs); CLI for profile install |
| [orchestration/dsh-orch.mjs](orchestration/dsh-orch.mjs) | Drives a running DSH host through its Node inspector. | imported by [event-watch.mjs](orchestration/event-watch.mjs); dispatcher sessions |
| [orchestration/event-watch.mjs](orchestration/event-watch.mjs) | Watches execution sessions: dedupe, pid lock, heartbeat, rediscovery; `--status`/`--ack`/`--once --dry-run`. | dispatcher sessions and orchestration tests |
| [orchestration/watch.sh](orchestration/watch.sh) | Starts event-watch.mjs detached with redirected stdio so prompts stay the only wake channel. | dispatcher sessions |
| [orchestration/session-stats.mjs](orchestration/session-stats.mjs) | Reports DSH session steps, context pressure, token usage, and cost from `session-pricing.json`. | dispatcher sessions and `tests/orchestration/session-stats.test.mjs` |

## Release and review

| File | Responsibility | Called by |
|---|---|---|
| [release/pack-check.mjs](release/pack-check.mjs) | Validates the publish artifact without writing a tarball. | `npm run release:pack-check` |
| [release/publish-guard.mjs](release/publish-guard.mjs) | Refuses local publish outside the release workflow. | `prepublishOnly` |
| [review/change-scope.mjs](review/change-scope.mjs) | Reports committed, staged, unstaged, and untracked paths. | `npm run dev:change-scope`; imported by gate-artifact, verdict-marker, runner, coverage-gaps |
| [review/gate-artifact.mjs](review/gate-artifact.mjs) | Binds verification or review to one artifact identity. | `npm run dev:gate-artifact`; heavy job; gate runner, coverage-gaps |
| [review/verdict-marker.mjs](review/verdict-marker.mjs) | Generates the v2 review-verdict marker for a review body. | `npm run dev:review-marker` |
