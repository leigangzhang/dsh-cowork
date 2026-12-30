# Tools index

Index tools used by checks, gates, evidence or CI by role and caller. Exclude tests and unused tools. `index-coverage` verifies paths.

## Conventions and gates

| File | Responsibility | Called by |
|---|---|---|
| [check-invariants.mjs](check-invariants.mjs) | Convention and project-gate runner. | `npm run check:repo-rules`, `npm run check:rules-self-test`; [clean-check.mjs](../scripts/lanes/clean-check.mjs) |
| [doc-gate-engine.mjs](doc-gate-engine.mjs) | Configured document checks, budgets. | [check-invariants.mjs](check-invariants.mjs), gate/evidence scripts |
| [standing-links.mjs](standing-links.mjs) | Standing-document frozen-plan links and vocabulary. | [check-invariants.mjs](check-invariants.mjs) |
| [restatement-check.mjs](restatement-check.mjs) | Restatement: one rule per home. | [check-invariants.mjs](check-invariants.mjs) |
| [ki-evidence.mjs](ki-evidence.mjs) | Closed issues require committed evidence. | [check-invariants.mjs](check-invariants.mjs) |
| [note-errors.mjs](note-errors.mjs) | Decision-record lifecycle and tree rules; [note-path-exceptions.json](note-path-exceptions.json) pins paths. | [check-invariants.mjs](check-invariants.mjs) |
| [archived-notes.mjs](archived-notes.mjs) | Archive verifier and manifest sealer. | [check-invariants.mjs](check-invariants.mjs); `node tools/archived-notes.mjs --write` |
| [orchestration-lint.mjs](orchestration-lint.mjs) | Orchestration asset and profile lint. | [check-invariants.mjs](check-invariants.mjs) |
| [closeout-verify.mjs](closeout-verify.mjs) | Closeout metric reproducibility. | [check-invariants.mjs](check-invariants.mjs), [closeout-record.mjs](../scripts/dev/closeout-record.mjs) |
| [check-ui-style.mjs](check-ui-style.mjs) | UI style modules and baseline. | [check-invariants.mjs](check-invariants.mjs); [ui-style-baseline.json](ui-style-baseline.json) |
| [index-coverage.mjs](index-coverage.mjs) | Architecture map, indexes and skill catalog. | [check-invariants.mjs](check-invariants.mjs) |
| [e2e-coverage.mjs](e2e-coverage.mjs) | Versioned E2E catalog checker. | [check-invariants.mjs](check-invariants.mjs) |
| [check-evidence-marker.mjs](check-evidence-marker.mjs) | Closeout evidence-marker check. | `tests/guards/marker-check.test.mjs` |
| [m12-migration-drill.mjs](m12-migration-drill.mjs) | v1-to-v2 migration and rollback drill. | `node tools/m12-migration-drill.mjs`; its guard test |
| [path-lease/paths.mjs](path-lease/paths.mjs) | Path helpers. | CLI |
| [path-lease/store.mjs](path-lease/store.mjs) | SQLite lease schema, transactions. | `tests/guards/path-lease-store.test.mjs`; path-lease CLI |
| [path-lease/lease.mjs](path-lease/lease.mjs) | Lease operations, conflicts, checks. | `tests/guards/path-lease-lease.test.mjs`; CLI |
| [path-lease/cli.mjs](path-lease/cli.mjs) | Lease CLI. | `tests/guards/path-lease-cli.test.mjs` |

## Invariant contract and verification

| File | Responsibility | Called by |
|---|---|---|
| [verify-invariants.mjs](verify-invariants.mjs) | Verification-contract check, self-test. | `npm run check:repo-rules`, `npm run check:rules-self-test`; [clean-check.mjs](../scripts/lanes/clean-check.mjs) |
| [invariant-catalog.mjs](invariant-catalog.mjs) | Invariant, status and record contracts. | [verify-invariants.mjs](verify-invariants.mjs) |
| [invariant-checks.mjs](invariant-checks.mjs) | Evidence, check, reproduction rules. | [invariant-catalog.mjs](invariant-catalog.mjs) |
| [invariant-journeys.mjs](invariant-journeys.mjs) | Environment, user-journey, source-coverage rules. | [invariant-catalog.mjs](invariant-catalog.mjs) |
| [invariant-evidence.mjs](invariant-evidence.mjs) | Release-evidence contract. | [check-invariants.mjs](check-invariants.mjs), evidence scripts, [release-gate.mjs](release-gate.mjs) |
| [invariant-delta.mjs](invariant-delta.mjs) | Affected-invariant comparison against base. | `npm run check:invariant-delta` |
| [invariant-rules.mjs](invariant-rules.mjs) | Catalog format, rule types. | invariant modules, [recon-guard.mjs](recon-guard.mjs), [release-gate.mjs](release-gate.mjs), gate scripts |
| [invariant-catalog-selftest.mjs](invariant-catalog-selftest.mjs) | Contract fixtures, negative controls. | [verify-invariants.mjs](verify-invariants.mjs) |
| [recon-guard.mjs](recon-guard.mjs) | Recon-finding disposition contract. | [verify-invariants.mjs](verify-invariants.mjs) |
| [release-gate.mjs](release-gate.mjs) | Evidence severity and blocking coverage. | [verify-invariants.mjs](verify-invariants.mjs), [scripts/evidence/release-gate.mjs](../scripts/evidence/release-gate.mjs) |
| [gates/self-test.mjs](gates/self-test.mjs) | Gate-graph validator counterexamples. | [verify-invariants.mjs](verify-invariants.mjs) |

## Code health

| File | Responsibility | Called by |
|---|---|---|
| [code-health/cli.mjs](code-health/cli.mjs) | Audit and verdict. | `npm run check:code-health`; gate `check-code-health` |
| [code-health/fallow-audit.mjs](code-health/fallow-audit.mjs) | `dev:fallow-audit` wrapper. | `npm run dev:fallow-audit`; code-health CLI |
| [code-health/fallow-gate.mjs](code-health/fallow-gate.mjs) | Saved Fallow complexity gate. | code-health CLI; `ci.yml` unit |
| [code-health/fallow-health.mjs](code-health/fallow-health.mjs) | Health logs and summaries. | `npm run dev:fallow-health`; `ci.yml` unit |
| [code-health/fallow-report.mjs](code-health/fallow-report.mjs) | Report-only half. | `npm run dev:fallow-report` |
| [code-health/fallow-script-support.mjs](code-health/fallow-script-support.mjs) | Shared fallow-script plumbing. | fallow scripts |

## Plan

| File | Responsibility | Called by |
|---|---|---|
|[plan/cli-handoff.mjs](plan/cli-handoff.mjs),[plan/handoff-evidence.mjs](plan/handoff-evidence.mjs),[plan/handoff.mjs](plan/handoff.mjs)|Handoff|`dev:plan`|
| [plan/check.mjs](plan/check.mjs), [plan/check-hot-files.mjs](plan/check-hot-files.mjs), [plan/check-integration.mjs](plan/check-integration.mjs), [plan/check-sync.mjs](plan/check-sync.mjs), [plan/check-snapshot-diff.mjs](plan/check-snapshot-diff.mjs), [plan/check-snapshot-pr.mjs](plan/check-snapshot-pr.mjs), [plan/check-sync-git.mjs](plan/check-sync-git.mjs), [plan/check-refs.mjs](plan/check-refs.mjs), [plan/check-naming.mjs](plan/check-naming.mjs), [plan/commands.mjs](plan/commands.mjs), [plan/cli.mjs](plan/cli.mjs), [plan/cli-write.mjs](plan/cli-write.mjs), [plan/cli-gate.mjs](plan/cli-gate.mjs), [plan/snapshot-args.mjs](plan/snapshot-args.mjs), [plan/snapshot.mjs](plan/snapshot.mjs), [plan/decode.mjs](plan/decode.mjs), [plan/scope.mjs](plan/scope.mjs), [plan/paths.mjs](plan/paths.mjs), [plan/format.mjs](plan/format.mjs), [plan/board.mjs](plan/board.mjs), [plan/events.mjs](plan/events.mjs),[plan/store-schema.mjs](plan/store-schema.mjs),[plan/store.mjs](plan/store.mjs), [plan/lease.mjs](plan/lease.mjs), [plan/write.mjs](plan/write.mjs), [plan/workflow.mjs](plan/workflow.mjs), [plan/gate.mjs](plan/gate.mjs),[plan/merge-binding.mjs](plan/merge-binding.mjs),[plan/merge-remote.mjs](plan/merge-remote.mjs),[plan/merge.mjs](plan/merge.mjs), [plan/ready.mjs](plan/ready.mjs), [plan/loader.mjs](plan/loader.mjs) | `validate`, `show`, `index`, SQLite, `check:plan-check`. | `dev:plan`; `check:plan-check`; `tests/guards/plan-*.test.mjs` |
|[plan/pipeline.mjs](plan/pipeline.mjs),[plan/policy.mjs](plan/policy.mjs),[plan/pipelines/impl-review.json](plan/pipelines/impl-review.json),[plan/pipelines/impl-parallel.json](plan/pipelines/impl-parallel.json)|Pipeline templates, policy|[plan-pipeline.test.mjs](../tests/guards/plan-pipeline.test.mjs)|
| [itsaplan/mapping.json](itsaplan/mapping.json), [itsaplan/mapping.mjs](itsaplan/mapping.mjs), [itsaplan/plan-task.mjs](itsaplan/plan-task.mjs), [itsaplan/task.mjs](itsaplan/task.mjs), [itsaplan/approval.mjs](itsaplan/approval.mjs), [itsaplan/client.mjs](itsaplan/client.mjs), [itsaplan/export.mjs](itsaplan/export.mjs), [itsaplan/finish.mjs](itsaplan/finish.mjs), [itsaplan/sync.mjs](itsaplan/sync.mjs), [itsaplan/sync-rules.mjs](itsaplan/sync-rules.mjs), [itsaplan/sync-targets.mjs](itsaplan/sync-targets.mjs), [itsaplan/sync-validation.mjs](itsaplan/sync-validation.mjs), [itsaplan/sync-store.mjs](itsaplan/sync-store.mjs), [itsaplan/sync-apply.mjs](itsaplan/sync-apply.mjs), [itsaplan/sync-field.mjs](itsaplan/sync-field.mjs), [itsaplan/inbox.mjs](itsaplan/inbox.mjs), [itsaplan/inbox-state.mjs](itsaplan/inbox-state.mjs), [itsaplan/doctor.mjs](itsaplan/doctor.mjs) | ItsaPlan. | `dev:plan` |

## Gate graph, ledgers, and baselines

| File | Responsibility | Called by |
|---|---|---|
| [gates/cli.mjs](gates/cli.mjs) | Gates entry. | CLI |
| [gates/graph.mjs](gates/graph.mjs) | Gate declarations, host roles, resource caps. | gate, CI, and evidence scripts |
| [gates/selection.mjs](gates/selection.mjs) | Gate scope selection. | scheduler, CLI, guards |
| [gates/run-loop.mjs](gates/run-loop.mjs) | Scheduler state and completion. | scheduler, guards |
| [gates/lock.mjs](gates/lock.mjs) | Machine-wide heavy lock. | run-loop, guards |
| [gates/modes.mjs](gates/modes.mjs) | Bases, modes, graph and fail-fast. | gate, CI, and evidence scripts |
| [gates/graph-validation.mjs](gates/graph-validation.mjs) | Gate-graph declaration validation. | [scheduler.mjs](gates/scheduler.mjs) |
| [gates/ledger.mjs](gates/ledger.mjs) | Run ledgers, result reuse. | [scheduler.mjs](gates/scheduler.mjs), [finalize.mjs](gates/finalize.mjs), [cli.mjs](gates/cli.mjs) |
| [gates/finalize.mjs](gates/finalize.mjs) | Verdicts, ledgers and summaries. | [scheduler.mjs](gates/scheduler.mjs) |
| [gates/summary.mjs](gates/summary.mjs) | Runner GITHUB_STEP_SUMMARY assembly. | [finalize.mjs](gates/finalize.mjs), guards |
| [gates/scheduler.mjs](gates/scheduler.mjs) | Scheduling, ledgers and verdicts. | [cli.mjs](gates/cli.mjs), [self-test.mjs](gates/self-test.mjs) |
| [gates/process.mjs](gates/process.mjs) | Locks, process groups, spawn, timeouts. | [scheduler.mjs](gates/scheduler.mjs) |
| [gates/host-floor.mjs](gates/host-floor.mjs) | Floor-host reuse and lane copy. | [scheduler.mjs](gates/scheduler.mjs) |
| [gates/record-lanes.mjs](gates/record-lanes.mjs) | Derives record-mode lanes. | [scheduler.mjs](gates/scheduler.mjs) |
| [gates/rerun.mjs](gates/rerun.mjs) | Counted heavy reruns. | [cli.mjs](gates/cli.mjs) |
| [mutation-baseline.json](mutation-baseline.json) | Mutation floors, equivalents and exceptions. | mutation tools, [check-invariants.mjs](check-invariants.mjs), [graph.mjs](gates/graph.mjs) |
| [mutation-inputs.json](mutation-inputs.json) | Mutation input scope declarations. | mutation cache/project scripts |
| [fallow-dupes-baseline.json](fallow-dupes-baseline.json) | Fallow duplicate baseline. | [fallow-audit.mjs](code-health/fallow-audit.mjs), `ci.yml` code-health job |
| [fallow-health-baseline.json](fallow-health-baseline.json) | Fallow health baseline. | `npm run dev:fallow-health`, [graph.mjs](gates/graph.mjs) |
| [export-baseline.json](export-baseline.json) | Reviewed test-only export allow-list. | [check-invariants.mjs](check-invariants.mjs) |
| [ui-style-baseline.json](ui-style-baseline.json) | Reviewed UI-style baseline. | [check-ui-style.mjs](check-ui-style.mjs) |
| [coverage-map.json](coverage-map.json) | Exclusive source test ownership. | coverage scripts, [coverage-gaps.mjs](coverage-gaps.mjs) |
| [coverage-debt.json](coverage-debt.json) | Reviewed uncovered-line exception list. | [coverage-check.mjs](../scripts/lib/coverage-check.mjs), [test-coverage.mjs](../scripts/lanes/test-coverage.mjs) |
| [coverage-browser-floors.json](coverage-browser-floors.json) | Reviewed per-file browser coverage floors. | [coverage-check.mjs](../scripts/lib/coverage-check.mjs), [coverage-floors.mjs](coverage-floors.mjs), [coverage-gaps.mjs](coverage-gaps.mjs) |
| [coverage-browser-floor-debt.json](coverage-browser-floor-debt.json) | Browser coverage floor debt list. | [coverage-floors.mjs](coverage-floors.mjs) |
| [coverage-gaps.mjs](coverage-gaps.mjs) | Coverage contract and changed-file gaps. | `npm run coverage:gaps`; gates, check-invariants |
| [coverage-floors.mjs](coverage-floors.mjs) | Browser floors and merge-base differences. | [check-invariants.mjs](check-invariants.mjs) |
| [workflow.json](workflow.json) | Surface checks, budgets and evidence. | [check-invariants.mjs](check-invariants.mjs), [doc-gate-engine.mjs](doc-gate-engine.mjs) |
| [kinds.json](kinds.json) | Markdown file kind assignments. | [doc-gate-engine.mjs](doc-gate-engine.mjs) |
| [publish.json](publish.json) | Markdown visibility. | [doc-gate-engine.mjs](doc-gate-engine.mjs), [check-invariants.mjs](check-invariants.mjs) |
|[plan/render.mjs](plan/render.mjs), [plan/cli-render.mjs](plan/cli-render.mjs)|Static DAG| `dev:plan` |
|[plan/worktree.mjs](plan/worktree.mjs)|Worktrees|[plan-worktree.test.mjs](../tests/guards/plan-worktree.test.mjs)|
|[plan/managed-evidence.mjs](plan/managed-evidence.mjs), [plan/managed-evidence-input.mjs](plan/managed-evidence-input.mjs)|Evidence|[plan-managed-evidence.test.mjs](../tests/guards/plan-managed-evidence.test.mjs)|
