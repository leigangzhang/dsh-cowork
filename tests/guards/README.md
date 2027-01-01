# Guard tests index

List each guard once. `index-coverage` checks entries and paths. Run `node --test <file>`.

| Guard | What it proves |
|---|---|
| [architecture.test.mjs](architecture.test.mjs) | Layered relative imports resolve. |
| [base-recheck.test.mjs](base-recheck.test.mjs) | Main updates refresh recheck on open non-drafts. |
| [budget-lane.test.mjs](budget-lane.test.mjs) | Percentiles, failure summaries. |
| [build-lock-concurrency.test.mjs](build-lock-concurrency.test.mjs) | Concurrent builds, cancellation, publication failures, generations. |
| [build-record.test.mjs](build-record.test.mjs) | Reject tampering, links, invalid receipts. |
| [browser-cleanup.test.mjs](browser-cleanup.test.mjs) | Panel failures/signals close browser and host groups. |
| [browser-panel-startup.test.mjs](browser-panel-startup.test.mjs) | Startup diagnostics exclude page data. |
| [change-scope.test.mjs](change-scope.test.mjs) | Path states, unknown-base rejection. |
| [checks-rules.test.mjs](checks-rules.test.mjs) | Check rules, violation ratchets. |
| [ci-workflow.test.mjs](ci-workflow.test.mjs) | Jobs, triggers, permissions, graph, action pins. |
| [client-bundle-size.test.mjs](client-bundle-size.test.mjs) | First screen under 4 MiB. Oversize fails. |
| [client-chunk-loader.test.mjs](client-chunk-loader.test.mjs) | Chunk registration, materialization, reload, mismatch rejection. |
| [classify-change.test.mjs](classify-change.test.mjs) | Narrow docs-only/core-only paths. |
| [clean-check.test.mjs](clean-check.test.mjs) | Tracked files only, no runtime data. |
| [closeout-verify.test.mjs](closeout-verify.test.mjs) | Reproducible HEAD-bound records. |
| [code-health-gate.test.mjs](code-health-gate.test.mjs) | Report-only. |
| [coverage-floors.test.mjs](coverage-floors.test.mjs) | Browser floor/debt schema. |
| [coverage-gaps.test.mjs](coverage-gaps.test.mjs) | Complete browser floors pass. Gaps fail. |
| [coverage-istanbul.test.mjs](coverage-istanbul.test.mjs) | LCOV to Istanbul statements/function ranges. |
| [coverage-policy.test.mjs](coverage-policy.test.mjs) | Declared discovery and ownership paths. |
| [dev-gate.test.mjs](dev-gate.test.mjs) | Dev routes and superAgent default off. |
| [e2e-coverage.test.mjs](e2e-coverage.test.mjs) | Complete matrix and live catalog. |
| [evidence-compose.test.mjs](evidence-compose.test.mjs) | Lane evidence rejects failures. |
| [evidence-gate.test.mjs](evidence-gate.test.mjs) | Committed evidence matches catalog structure. |
| [fallow-gate.test.mjs](fallow-gate.test.mjs) | Clean ranges pass. New findings fail. |
| [gate-artifact.test.mjs](gate-artifact.test.mjs) | Head, diff hash, porcelain, scope binding. |
| [gate-signals.test.mjs](gate-signals.test.mjs) | Signals, cleanup, forced exit, fallback terminate owned groups. |
| [gate-timeout.test.mjs](gate-timeout.test.mjs) | Hangs, interrupts, lock waits terminate groups and unlock. |
| [gates-cli.test.mjs](gates-cli.test.mjs) | Parsing, invalid invocations. |
| [gates-graph.test.mjs](gates-graph.test.mjs) | Graph validation, legal fields. |
| [gates-record.test.mjs](gates-record.test.mjs) | Input, artifact, toolchain reuse keys. |
| [gates-rerun.test.mjs](gates-rerun.test.mjs) | Counted heavy reruns, later approval. |
| [gates-reuse.test.mjs](gates-reuse.test.mjs) | Record reuses passes at current/ancestor head. |
| [gates-runner.test.mjs](gates-runner.test.mjs) | Declaration order, ledger. |
| [heavy-gate.test.mjs](heavy-gate.test.mjs) | Clean matching artifact, blocking exits. |
| [heavy-lock.test.mjs](heavy-lock.test.mjs) | Parsing, holder liveness. |
| [heavy-lock-hardening.test.mjs](heavy-lock-hardening.test.mjs) | Atomic claims, paths, records. |
| [heavy-lock-release.test.mjs](heavy-lock-release.test.mjs) | Release paths, holder ownership. |
| [heavy-nightly.test.mjs](heavy-nightly.test.mjs) | One nightly issue on main. |
| [heavy-nightly-script.test.mjs](heavy-nightly-script.test.mjs) | Invalid variables/verdicts fail. |
| [heavy-runner-action-cache.test.mjs](heavy-runner-action-cache.test.mjs) | Action archive scan and check modes hold. |
| [heavy-steps.test.mjs](heavy-steps.test.mjs) | Heavy helpers branch correctly and fail on missing inputs. |
| [heavy-workflow.test.mjs](heavy-workflow.test.mjs) | Same-repo heavy reuses unit coverage by identity. |
| [hooks-install.test.mjs](hooks-install.test.mjs) | Hooks are executable and install idempotently. |
| [host-matrix.test.mjs](host-matrix.test.mjs) | Prerelease ordering for host matrices and floors. |
| [host-smoke.test.mjs](host-smoke.test.mjs) | Host-smoke parses printed URLs and cookies only. |
| [index-coverage.test.mjs](index-coverage.test.mjs) | Architecture and index gates reject negative controls. |
| [input-inventory.test.mjs](input-inventory.test.mjs) | Git inputs exclude artifacts and flag missing paths. |
| [invariant-delta.test.mjs](invariant-delta.test.mjs) | Unchanged failures report only, changed journeys flag invariants. |
| [job-summary.test.mjs](job-summary.test.mjs) | Job-summary format, truncation, skip, renderers. |
| [summary-snapshots.test.mjs](summary-snapshots.test.mjs) | Golden summary/issue snapshots. |
| [invariants.test.mjs](invariants.test.mjs) | Repository verification contract and synthetic fixture are green. |
| [ki-evidence.test.mjs](ki-evidence.test.mjs) | Closed known issues cite evidence. |
| [lane-environment.test.mjs](lane-environment.test.mjs) | Lane env isolation. |
| [lane-result.test.mjs](lane-result.test.mjs) | Run ids come from gate run or fresh safe id; results land under lanes. |
| [live-assertions.test.mjs](live-assertions.test.mjs) | Live route and capability assertions follow declared rules. |
| [live-budget.test.mjs](live-budget.test.mjs) | Live budget proxy counts requests/tokens, stops on limits, names balance failures. |
| [live-preflight.test.mjs](live-preflight.test.mjs) | Live requires provider key and declared model identity. |
| [live-workflow.test.mjs](live-workflow.test.mjs) | Live events and secrets require trust. |
| [m12-migration-drill.test.mjs](m12-migration-drill.test.mjs) | v1-to-v2 drill prints and saves machine-readable evidence. |
| [marker-check.test.mjs](marker-check.test.mjs) | Evidence markers must match HEAD, list valid screenshots. |
| [mutation-baseline.test.mjs](mutation-baseline.test.mjs) | Mutation baseline publishing advances orphan branch. |
| [mutation-cache.test.mjs](mutation-cache.test.mjs) | Mutation cache paths, keys, result format stable. |
| [mutation-nightly-workflow.test.mjs](mutation-nightly-workflow.test.mjs) | Manual/scheduled mutation nightly pins machines. |
| [mutation-nightly-merge-log.test.mjs](mutation-nightly-merge-log.test.mjs) | Merge log capture and truncation. |
| [mutation-nightly-script.test.mjs](mutation-nightly-script.test.mjs) | Mutation-nightly staging, shards, merge, publish, issues. |
| [mutation.test.mjs](mutation.test.mjs) | Mutation operators and mutant collection follow decision record. |
| [negative-controls.test.mjs](negative-controls.test.mjs) | Shards partition every negative control. |
| [nightly-common.test.mjs](nightly-common.test.mjs) | Shared nightly helpers fail on bad inputs. |
| [nightly-issue.test.mjs](nightly-issue.test.mjs) | Nightly issue template and lifecycle. |
| [orchestration-lint.test.mjs](orchestration-lint.test.mjs) | Stage template and profile lint reject drifted assets. |
| [path-lease-paths.test.mjs](path-lease-paths.test.mjs) | Lease paths, overlap, and symlinks. |
| [path-lease-store.test.mjs](path-lease-store.test.mjs) | SQLite schema, migration, and transaction checks. |
| [path-lease-lease.test.mjs](path-lease-lease.test.mjs) | Lease lifecycle, conflicts. |
| [path-lease-cli.test.mjs](path-lease-cli.test.mjs) | CLI contract, output. |
| [runner-paths.test.mjs](runner-paths.test.mjs) | Override precedence, validation. |
| [runner-routing.test.mjs](runner-routing.test.mjs) | Exclusive heavy/mutation labels match machines. |
| [pack-path-independence.test.mjs](pack-path-independence.test.mjs) | Checkout-independent packing. |
| [packaging.test.mjs](packaging.test.mjs) | Identity, entry points, platforms. |
| [plan-check.test.mjs](plan-check.test.mjs) | Direction, snapshots, shell safety, shallow trees, pre-push bases. |
| [plan-check-task.test.mjs](plan-check-task.test.mjs) | Task 11–16: target, snapshot diff, Finish, scope, approval. |
| [plan-check-refs.test.mjs](plan-check-refs.test.mjs) | Task 17–21: acceptance, skill references, dimension, naming, UTF-8. |
| [plan-check-integration.test.mjs](plan-check-integration.test.mjs) | Integration 22–25, sync 26–27, merge hints. |
| [plan-check-hot-files.test.mjs](plan-check-hot-files.test.mjs) | Hot-file rules 28–29, warnings. |
| [plan-check-snapshot.test.mjs](plan-check-snapshot.test.mjs) | Snapshot 30–33, warnings, branch wiring. |
| [plan-itsaplan.test.mjs](plan-itsaplan.test.mjs), [plan-itsaplan-export.test.mjs](plan-itsaplan-export.test.mjs), [plan-finish.test.mjs](plan-finish.test.mjs), [plan-sync.test.mjs](plan-sync.test.mjs), [plan-sync-rules.test.mjs](plan-sync-rules.test.mjs), [plan-sync-apply.test.mjs](plan-sync-apply.test.mjs), [plan-sync-process.test.mjs](plan-sync-process.test.mjs), [plan-sync-model.test.mjs](plan-sync-model.test.mjs), [plan-inbox.test.mjs](plan-inbox.test.mjs), [plan-doctor.test.mjs](plan-doctor.test.mjs) | ItsaPlan Finish, sync, inbox. |
| [plan-lease.test.mjs](plan-lease.test.mjs) | Lifecycle, fencing, snapshots. |
|[plan-handoff.test.mjs](plan-handoff.test.mjs),[plan-handoff-cli.test.mjs](plan-handoff-cli.test.mjs)|Handoff|
| [plan-merge.test.mjs](plan-merge.test.mjs) | Gates, merge, reopen. |
| [plan-merge-intent.test.mjs](plan-merge-intent.test.mjs) | Intents, abandon, idempotency. |
| [plan-snapshot-cli.test.mjs](plan-snapshot-cli.test.mjs) | Snapshot schema, checksum, board. |
| [plan-store.test.mjs](plan-store.test.mjs) | SQLite schema, migrations, events, backup. |
| [plan-store-write.test.mjs](plan-store-write.test.mjs) | Validation, types, rollback, parity. |
| [plan-workflow.test.mjs](plan-workflow.test.mjs) | Dispatch, done, review, submissions. |
|[plan-pipeline.test.mjs](plan-pipeline.test.mjs)|Templates, policy permissions, retries, circuit breakers, gates, lease expiry.|
|[plan-worktree.test.mjs](plan-worktree.test.mjs)|Worktrees|
|[plan-managed-evidence.test.mjs](plan-managed-evidence.test.mjs)|Evidence|
| [process-tree.test.mjs](process-tree.test.mjs) | Process-tree ownership, identity, enumeration, warning, refresh rules. |
| [worktree-prepare.test.mjs](worktree-prepare.test.mjs) | Dependency checks, extra screenshot preservation, unsafe target, occupied port and residual process rejection. |
| [public-surface.test.mjs](public-surface.test.mjs) | Stable tools, routes, presets, exports. |
| [recon-guard.test.mjs](recon-guard.test.mjs) | Recon findings have one home; only parsed table rows count. |
| [release-gate.test.mjs](release-gate.test.mjs) | Self-tests cover rules, report blockers. |
| [release-workflow.test.mjs](release-workflow.test.mjs) | Publishing requires successful release-head Heavy Nightly. |
| [require-jobs.test.mjs](require-jobs.test.mjs) | Successes, scoped skips, required-heavy skip diagnostics. |
| [restatement.test.mjs](restatement.test.mjs) | Copied rules fail. Pointers pass. |
| [review-gate.test.mjs](review-gate.test.mjs) | Head, base, binary diff binding. |
| [session-cost.test.mjs](session-cost.test.mjs) | Session-cost output keeps only ids and numbers; marks missing files. |
| [source-budget.test.mjs](source-budget.test.mjs) | Read-size ceilings. |
| [standing-links.test.mjs](standing-links.test.mjs) | Standing rules link only the plan index. |
| [tool-schema-budget.test.mjs](tool-schema-budget.test.mjs) | Extra tool rejected. |
| [test-git-init.test.mjs](test-git-init.test.mjs) | Test repositories initialize explicit main, not machine git config. |
| [transcripts.test.mjs](transcripts.test.mjs) | Transcript snapshots structurally valid, decision-bound. |
| [typecheck-policy.test.mjs](typecheck-policy.test.mjs) | Both TypeScript configs keep noUnused flags. |
| [ui-style.test.mjs](ui-style.test.mjs) | Module scope, raw-color rejection. |
| [ui-system-boundary.test.mjs](ui-system-boundary.test.mjs) | UI rules stay host-neutral except product-facts reference. |
| [verdict-marker.test.mjs](verdict-marker.test.mjs) | v2 review and merge-base identity. |
| [workflow.test.mjs](workflow.test.mjs) | Workflow manifest shape, surface evidence, PR-description ownership hold. |
| [visual-lane.mjs](visual-lane.mjs) | Visual wiring helper for lane test and conventions self-test. |
| [visual-lane.test.mjs](visual-lane.test.mjs) | Pinned wiring and tolerance. |
| [plan-render.test.mjs](plan-render.test.mjs), [plan-render-cli.test.mjs](plan-render-cli.test.mjs) | Static DAG layout, escaping, read-only SQLite and CLI output. |
