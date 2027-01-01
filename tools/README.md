# Tools index

List tools used by checks, gates, evidence scripts or CI with purpose and caller. Exclude tests and unused files. `index-coverage` verifies entries and paths.

## Conventions and gates

| File | Responsibility | Called by |
|---|---|---|
| [check-invariants.mjs](check-invariants.mjs) | Executable conventions and project-gate runner. | `npm run check:repo-rules`, `npm run check:rules-self-test`; [clean-check.mjs](../scripts/lanes/clean-check.mjs) |
| [doc-gate-engine.mjs](doc-gate-engine.mjs) | Declared document checks and budgets. | [check-invariants.mjs](check-invariants.mjs), gate/evidence scripts |
| [standing-links.mjs](standing-links.mjs) | Standing-document gate for frozen-plan links and plan-era words. | [check-invariants.mjs](check-invariants.mjs) |
| [restatement-check.mjs](restatement-check.mjs) | Restatement gate: one rule, one home. | [check-invariants.mjs](check-invariants.mjs) |
| [ki-evidence.mjs](ki-evidence.mjs) | Closed known issues must cite committed evidence. | [check-invariants.mjs](check-invariants.mjs) |
| [note-errors.mjs](note-errors.mjs) | Decision-record lifecycle and tree rules; [note-path-exceptions.json](note-path-exceptions.json) pins paths. | [check-invariants.mjs](check-invariants.mjs) |
| [archived-notes.mjs](archived-notes.mjs) | Archive verifier and manifest sealer. | [check-invariants.mjs](check-invariants.mjs); `node tools/archived-notes.mjs --write` |
| [orchestration-lint.mjs](orchestration-lint.mjs) | Orchestration asset and profile lint. | [check-invariants.mjs](check-invariants.mjs) |
| [closeout-verify.mjs](closeout-verify.mjs) | Reproduces closeout numbers. | [check-invariants.mjs](check-invariants.mjs), [closeout-record.mjs](../scripts/dev/closeout-record.mjs) |
| [check-ui-style.mjs](check-ui-style.mjs) | Module and baseline style guard. | [check-invariants.mjs](check-invariants.mjs); [ui-style-baseline.json](ui-style-baseline.json) |
| [index-coverage.mjs](index-coverage.mjs) | Architecture map, index coverage, skill catalog. | [check-invariants.mjs](check-invariants.mjs) |
| [e2e-coverage.mjs](e2e-coverage.mjs) | Versioned E2E catalog checker. | [check-invariants.mjs](check-invariants.mjs) |
| [check-evidence-marker.mjs](check-evidence-marker.mjs) | Evidence-marker check for closeout records. | `tests/guards/marker-check.test.mjs` |
| [m12-migration-drill.mjs](m12-migration-drill.mjs) | v1-to-v2 migration and rollback drill. | `node tools/m12-migration-drill.mjs`; its guard test |
| [path-lease/paths.mjs](path-lease/paths.mjs) | Path helpers. | CLI |
| [path-lease/store.mjs](path-lease/store.mjs) | SQLite lease schema and transactions. | `tests/guards/path-lease-store.test.mjs`; path-lease CLI |
| [path-lease/lease.mjs](path-lease/lease.mjs) | Lease operations, conflicts, checks. | `tests/guards/path-lease-lease.test.mjs`; CLI |
| [path-lease/cli.mjs](path-lease/cli.mjs) | Lease CLI. | `tests/guards/path-lease-cli.test.mjs` |

## Invariant contract and verification

| File | Responsibility | Called by |
|---|---|---|
| [verify-invariants.mjs](verify-invariants.mjs) | Verification-contract check and self-test. | `npm run check:repo-rules`, `npm run check:rules-self-test`; [clean-check.mjs](../scripts/lanes/clean-check.mjs) |
| [invariant-catalog.mjs](invariant-catalog.mjs) | Invariant, status, record rules and contract entry. | [verify-invariants.mjs](verify-invariants.mjs) |
| [invariant-checks.mjs](invariant-checks.mjs) | Evidence, check, and reproduction rules. | [invariant-catalog.mjs](invariant-catalog.mjs) |
| [invariant-journeys.mjs](invariant-journeys.mjs) | Environment, user-journey, source-coverage rules. | [invariant-catalog.mjs](invariant-catalog.mjs) |
| [invariant-evidence.mjs](invariant-evidence.mjs) | Release-evidence contract. | [check-invariants.mjs](check-invariants.mjs), evidence scripts, [release-gate.mjs](release-gate.mjs) |
| [invariant-delta.mjs](invariant-delta.mjs) | Compares affected invariants against a base commit. | `npm run check:invariant-delta` |
| [invariant-rules.mjs](invariant-rules.mjs) | Catalog format and shared rule types. | invariant modules, [recon-guard.mjs](recon-guard.mjs), [release-gate.mjs](release-gate.mjs), gate scripts |
| [invariant-catalog-selftest.mjs](invariant-catalog-selftest.mjs) | Synthetic contract fixtures and negative controls. | [verify-invariants.mjs](verify-invariants.mjs) |
| [recon-guard.mjs](recon-guard.mjs) | Recon-finding disposition contract. | [verify-invariants.mjs](verify-invariants.mjs) |
| [release-gate.mjs](release-gate.mjs) | Severity and blocking-lane rules over evidence. | [verify-invariants.mjs](verify-invariants.mjs), [scripts/evidence/release-gate.mjs](../scripts/evidence/release-gate.mjs) |
| [gates/self-test.mjs](gates/self-test.mjs) | Counterexamples for the gate-graph validator. | [verify-invariants.mjs](verify-invariants.mjs) |

## Code health

| File | Responsibility | Called by |
|---|---|---|
| [code-health/cli.mjs](code-health/cli.mjs) | `check:code-health` entry: audit and judge reports. | `npm run check:code-health`; gate `check-code-health` |
| [code-health/fallow-audit.mjs](code-health/fallow-audit.mjs) | Local `dev:fallow-audit` wrapper. | `npm run dev:fallow-audit`; code-health CLI |
| [code-health/fallow-gate.mjs](code-health/fallow-gate.mjs) | Gates a saved fallow report on complexity findings. | code-health CLI; `ci.yml` unit |
| [code-health/fallow-health.mjs](code-health/fallow-health.mjs) | Health log and summary report. | `npm run dev:fallow-health`; `ci.yml` unit |
| [code-health/fallow-report.mjs](code-health/fallow-report.mjs) | Report-only half of code-health. | `npm run dev:fallow-report` |
| [code-health/fallow-script-support.mjs](code-health/fallow-script-support.mjs) | Shared plumbing for fallow scripts. | fallow scripts |

## Gate graph, ledgers, and baselines

| File | Responsibility | Called by |
|---|---|---|
| [gates/cli.mjs](gates/cli.mjs) | Gate CLI. | `npm run gates` |
| [gates/graph.mjs](gates/graph.mjs) | Gate declarations, host roles, resource caps. | gate, CI, and evidence scripts |
| [gates/selection.mjs](gates/selection.mjs) | Affected-scope and gate selection. | scheduler, CLI, guards |
| [gates/run-loop.mjs](gates/run-loop.mjs) | Scheduler loop and completion. | scheduler, guards |
| [gates/lock.mjs](gates/lock.mjs) | Machine-wide heavy lock acquisition. | run-loop, guards |
| [gates/modes.mjs](gates/modes.mjs) | Base sets, composed modes, runnable graph, fail-fast. | gate, CI, and evidence scripts |
| [gates/graph-validation.mjs](gates/graph-validation.mjs) | Gate-graph declaration validation. | [scheduler.mjs](gates/scheduler.mjs) |
| [gates/ledger.mjs](gates/ledger.mjs) | Run ledgers and result reuse. | [scheduler.mjs](gates/scheduler.mjs), [finalize.mjs](gates/finalize.mjs), [cli.mjs](gates/cli.mjs) |
| [gates/finalize.mjs](gates/finalize.mjs) | Run verdict, ledger write, summary sink. | [scheduler.mjs](gates/scheduler.mjs) |
| [gates/summary.mjs](gates/summary.mjs) | Writes GITHUB_STEP_SUMMARY. | [finalize.mjs](gates/finalize.mjs), guards |
| [gates/scheduler.mjs](gates/scheduler.mjs) | Schedules modes, records ledgers and reports verdicts. | [cli.mjs](gates/cli.mjs), [self-test.mjs](gates/self-test.mjs) |
| [gates/process-tree.mjs](gates/process-tree.mjs) | Enumerates owned trees and signals verified descendants. | [process.mjs](gates/process.mjs) |
| [gates/process.mjs](gates/process.mjs) | Lock, process groups, spawn, capture, timeouts, termination. | [scheduler.mjs](gates/scheduler.mjs) |
| [gates/host-floor.mjs](gates/host-floor.mjs) | Same-version floor-host reuse and copy. | [scheduler.mjs](gates/scheduler.mjs) |
| [gates/record-lanes.mjs](gates/record-lanes.mjs) | Derives record-mode lanes without scripts. | [scheduler.mjs](gates/scheduler.mjs) |
| [gates/coverage-bundle.mjs](gates/coverage-bundle.mjs) | Per-run coverage reports and verified inputs. | gates, coverage, code health |
| [gates/rerun.mjs](gates/rerun.mjs) | Counted heavy-run rerun entry point. | [cli.mjs](gates/cli.mjs) |
| [mutation-baseline.json](mutation-baseline.json) | Mutation score floors, equivalent entries, exceptions. | mutation tools, [check-invariants.mjs](check-invariants.mjs), [graph.mjs](gates/graph.mjs) |
| [mutation-inputs.json](mutation-inputs.json) | Mutation input scope declarations. | mutation cache/project scripts |
| [fallow-dupes-baseline.json](fallow-dupes-baseline.json) | Fallow duplicate baseline. | [fallow-audit.mjs](code-health/fallow-audit.mjs), `ci.yml` code-health job |
| [fallow-health-baseline.json](fallow-health-baseline.json) | Fallow health baseline. | `npm run dev:fallow-health`, [graph.mjs](gates/graph.mjs) |
| [export-baseline.json](export-baseline.json) | Reviewed test-only export allow-list. | [check-invariants.mjs](check-invariants.mjs) |
| [ui-style-baseline.json](ui-style-baseline.json) | Reviewed UI-style baseline. | [check-ui-style.mjs](check-ui-style.mjs) |
| [coverage-map.json](coverage-map.json) | Source file to exclusive test-owner map. | coverage scripts, [coverage-gaps.mjs](coverage-gaps.mjs) |
| [coverage-debt.json](coverage-debt.json) | Reviewed uncovered-line exception list. | [coverage-check.mjs](../scripts/lib/coverage-check.mjs), [test-coverage.mjs](../scripts/lanes/test-coverage.mjs) |
| [coverage-browser-floors.json](coverage-browser-floors.json) | Reviewed per-file browser coverage floors. | [coverage-check.mjs](../scripts/lib/coverage-check.mjs), [coverage-floors.mjs](coverage-floors.mjs), [coverage-gaps.mjs](coverage-gaps.mjs) |
| [coverage-browser-floor-debt.json](coverage-browser-floor-debt.json) | Browser coverage floor debt list. | [coverage-floors.mjs](coverage-floors.mjs) |
| [coverage-gaps.mjs](coverage-gaps.mjs) | Coverage contract and changed-file gap report. | `npm run coverage:gaps`; gates, check-invariants |
| [coverage-floors.mjs](coverage-floors.mjs) | Browser coverage floors and merge-base diff. | [check-invariants.mjs](check-invariants.mjs) |
| [workflow.json](workflow.json) | Surfaces, checks, budgets, and evidence switches. | [check-invariants.mjs](check-invariants.mjs), [doc-gate-engine.mjs](doc-gate-engine.mjs) |
| [kinds.json](kinds.json) | Markdown file kind assignments. | [doc-gate-engine.mjs](doc-gate-engine.mjs) |
| [publish.json](publish.json) | Public/internal classification of every Markdown file. | [doc-gate-engine.mjs](doc-gate-engine.mjs), [check-invariants.mjs](check-invariants.mjs) |
