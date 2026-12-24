# Tools index

Files in `tools/` that are called, imported, or read as configuration by `npm run check:repo-rules`, the gate graph, the invariant contract, evidence scripts, or CI. A new tool is registered here with its purpose and caller; a library used only by tests counts as called, while test files and files with no caller are not registered. `index-coverage` verifies that referenced tools appear here and that every path written here exists.

## Conventions and gates

| File | Responsibility | Called by |
|---|---|---|
| [check-invariants.mjs](check-invariants.mjs) | Executable conventions runner: declared document checks plus project-specific gates. | `npm run check:repo-rules`, `npm run check:rules-self-test`; run by [clean-check.mjs](../scripts/evidence/clean-check.mjs) |
| [doc-gate-engine.mjs](doc-gate-engine.mjs) | Config-driven document-check engine for declared workflow checks and budgets. | imported by [check-invariants.mjs](check-invariants.mjs) and gate/evidence scripts |
| [standing-links.mjs](standing-links.mjs) | Standing-document gate for frozen-plan links and plan-era status words. | imported by [check-invariants.mjs](check-invariants.mjs) |
| [restatement-check.mjs](restatement-check.mjs) | Restatement gate: one rule, one home. | imported by [check-invariants.mjs](check-invariants.mjs) |
| [ki-evidence.mjs](ki-evidence.mjs) | Gate requiring closed known issues to cite committed evidence. | imported by [check-invariants.mjs](check-invariants.mjs) |
| [note-errors.mjs](note-errors.mjs) | Decision-record lifecycle rules for `.agents/notes/`. | imported by [check-invariants.mjs](check-invariants.mjs) |
| [orchestration-lint.mjs](orchestration-lint.mjs) | Orchestration-asset protocol lint. | imported by [check-invariants.mjs](check-invariants.mjs) |
| [closeout-verify.mjs](closeout-verify.mjs) | Gate checking that stage closeout numbers reproduce from their sources. | imported by [check-invariants.mjs](check-invariants.mjs) and [closeout-record.mjs](../scripts/dev/closeout-record.mjs) |
| [check-ui-style.mjs](check-ui-style.mjs) | UI style guard over active style modules and the baseline. | imported by [check-invariants.mjs](check-invariants.mjs); reads [ui-style-baseline.json](ui-style-baseline.json) |
| [index-coverage.mjs](index-coverage.mjs) | Architecture map and index coverage gates. | imported by [check-invariants.mjs](check-invariants.mjs) |
| [e2e-coverage.mjs](e2e-coverage.mjs) | Versioned E2E catalog checker. | imported by [check-invariants.mjs](check-invariants.mjs) |
| [check-evidence-marker.mjs](check-evidence-marker.mjs) | Local evidence-marker check for closeout records. | imported by `tests/guards/marker-check.test.mjs` |
| [m12-migration-drill.mjs](m12-migration-drill.mjs) | Migration drill CLI proving v1 to v2 migration and rollback on a throwaway repository. | `node tools/m12-migration-drill.mjs`; `tests/guards/m12-migration-drill.test.mjs` |

## Invariant contract and verification

| File | Responsibility | Called by |
|---|---|---|
| [verify-invariants.mjs](verify-invariants.mjs) | Executable verification-contract check and its self-test entry. | `npm run check:repo-rules`, `npm run check:rules-self-test`; run by [clean-check.mjs](../scripts/evidence/clean-check.mjs) |
| [invariant-catalog.mjs](invariant-catalog.mjs) | Invariant, status, and record rules plus the verification-contract entry. | imported by [verify-invariants.mjs](verify-invariants.mjs) |
| [invariant-checks.mjs](invariant-checks.mjs) | Evidence, check, and reproduction rules for the contract. | imported by [invariant-catalog.mjs](invariant-catalog.mjs) |
| [invariant-journeys.mjs](invariant-journeys.mjs) | Environment, user-journey, and source-coverage rules. | imported by [invariant-catalog.mjs](invariant-catalog.mjs) |
| [invariant-evidence.mjs](invariant-evidence.mjs) | Release-evidence contract. | imported by [check-invariants.mjs](check-invariants.mjs), evidence scripts, and [release-gate.mjs](release-gate.mjs) |
| [invariant-rules.mjs](invariant-rules.mjs) | Catalog format and shared verification rule types. | imported by [invariant-catalog.mjs](invariant-catalog.mjs), [invariant-checks.mjs](invariant-checks.mjs), [invariant-journeys.mjs](invariant-journeys.mjs), [invariant-evidence.mjs](invariant-evidence.mjs), [recon-guard.mjs](recon-guard.mjs), [release-gate.mjs](release-gate.mjs), and gate scripts |
| [invariant-catalog-selftest.mjs](invariant-catalog-selftest.mjs) | Synthetic contract fixtures and negative controls. | imported by [verify-invariants.mjs](verify-invariants.mjs) |
| [recon-guard.mjs](recon-guard.mjs) | Recon-finding disposition contract. | imported by [verify-invariants.mjs](verify-invariants.mjs) |
| [release-gate.mjs](release-gate.mjs) | Release gate: severity rules and blocking-lane coverage over recorded evidence. | imported by [verify-invariants.mjs](verify-invariants.mjs) and [scripts/evidence/release-gate.mjs](../scripts/evidence/release-gate.mjs) |
| [gates/self-test.mjs](gates/self-test.mjs) | Synthetic counterexamples for the gate-graph validator. | imported by [verify-invariants.mjs](verify-invariants.mjs) |

## Gate graph, ledgers, and baselines

| File | Responsibility | Called by |
|---|---|---|
| [gates/cli.mjs](gates/cli.mjs) | `npm run gates` entry: parse, run, report. | `npm run gates`, `npm run evidence:record`; imports [scheduler.mjs](gates/scheduler.mjs) |
| [gates/graph.mjs](gates/graph.mjs) | Gate declarations, host roles, lanes, resource caps. | imported by gate, CI, and evidence scripts |
| [gates/modes.mjs](gates/modes.mjs) | Base sets, composed modes, runnable graph, fail-fast default. | imported by gate, CI, and evidence scripts |
| [gates/graph-validation.mjs](gates/graph-validation.mjs) | Gate-graph declaration validation. | imported by [scheduler.mjs](gates/scheduler.mjs) |
| [gates/ledger.mjs](gates/ledger.mjs) | Run ledgers, result reuse, summaries. | imported by [scheduler.mjs](gates/scheduler.mjs) and [cli.mjs](gates/cli.mjs) |
| [gates/scheduler.mjs](gates/scheduler.mjs) | Schedules a mode, records its ledger, reports the verdict. | imported by [cli.mjs](gates/cli.mjs) and [self-test.mjs](gates/self-test.mjs) |
| [gates/runner.mjs](gates/runner.mjs) | Compatibility re-exports for historical imports and links. | docs/plan links |
| [gates/process.mjs](gates/process.mjs) | Lock, process groups, spawning, capture, timeouts, termination. | imported by [scheduler.mjs](gates/scheduler.mjs) |
| [gates/host-floor.mjs](gates/host-floor.mjs) | Same-version floor-host reuse and lane copy. | imported by [scheduler.mjs](gates/scheduler.mjs) |
| [gates/record-lanes.mjs](gates/record-lanes.mjs) | Derives record-mode lanes scripts do not write. | imported by [scheduler.mjs](gates/scheduler.mjs) |
| [gates/rerun.mjs](gates/rerun.mjs) | Counted entry point for rerunning a heavy run. | imported by [cli.mjs](gates/cli.mjs) |
| [mutation-baseline.json](mutation-baseline.json) | Mutation per-file score floors and equivalent registrations. | read by mutation engine/baseline, [check-invariants.mjs](check-invariants.mjs), and [graph.mjs](gates/graph.mjs) |
| [mutation-inputs.json](mutation-inputs.json) | Mutation input scope declarations. | read by mutation cache/project scripts |
| [fallow-dupes-baseline.json](fallow-dupes-baseline.json) | Fallow duplicate baseline. | read by [fallow-audit.mjs](../scripts/ci/fallow-audit.mjs) and `ci.yml` code-health job |
| [fallow-health-baseline.json](fallow-health-baseline.json) | Fallow health baseline. | read by `npm run dev:fallow-health` and [graph.mjs](gates/graph.mjs) |
| [export-baseline.json](export-baseline.json) | Reviewed test-only export allow-list. | read by [check-invariants.mjs](check-invariants.mjs) |
| [ui-style-baseline.json](ui-style-baseline.json) | Reviewed UI-style baseline. | read by [check-ui-style.mjs](check-ui-style.mjs) |
| [coverage-map.json](coverage-map.json) | Source file to exclusive test-owner map. | read by coverage scripts and [coverage-gaps.mjs](coverage-gaps.mjs) |
| [coverage-debt.json](coverage-debt.json) | Reviewed uncovered-line exception list. | read by [coverage-check.mjs](../scripts/evidence/coverage-check.mjs) and [test-coverage.mjs](../scripts/evidence/test-coverage.mjs) |
| [coverage-browser-floors.json](coverage-browser-floors.json) | Reviewed per-file browser coverage floors. | read by [coverage-check.mjs](../scripts/evidence/coverage-check.mjs), [coverage-floors.mjs](coverage-floors.mjs), and [coverage-gaps.mjs](coverage-gaps.mjs) |
| [coverage-browser-floor-debt.json](coverage-browser-floor-debt.json) | Browser coverage floor debt list. | read by [coverage-floors.mjs](coverage-floors.mjs) |
| [coverage-gaps.mjs](coverage-gaps.mjs) | Coverage contract and changed-file gap report. | `npm run coverage:gaps`; imported by [check-invariants.mjs](check-invariants.mjs) and coverage/gate scripts |
| [coverage-floors.mjs](coverage-floors.mjs) | Browser coverage floor ratchet, debt list, and merge-base diff. | imported by [check-invariants.mjs](check-invariants.mjs) |
| [workflow.json](workflow.json) | Surfaces, checks, budgets, and evidence switches. | read by [check-invariants.mjs](check-invariants.mjs) and [doc-gate-engine.mjs](doc-gate-engine.mjs) |
| [kinds.json](kinds.json) | Markdown file kind assignments. | read by [doc-gate-engine.mjs](doc-gate-engine.mjs) |
| [publish.json](publish.json) | Public/internal classification of every Markdown file. | read by [doc-gate-engine.mjs](doc-gate-engine.mjs) and [check-invariants.mjs](check-invariants.mjs) |
