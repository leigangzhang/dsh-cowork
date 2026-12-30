# Guard tests index

Guards reject invalid fixtures and accept the live tree. List each once. `index-coverage` checks entries and paths. Run `node --test <file>`.

| Guard | What it proves |
|---|---|
| [architecture.test.mjs](architecture.test.mjs) | Relative imports resolve and respect layers. |
| [base-recheck.test.mjs](base-recheck.test.mjs) | Main advances relabel all open non-draft PRs for recheck. |
| [budget-lane.test.mjs](budget-lane.test.mjs) | Budget percentiles and failure summaries. |
| [browser-cleanup.test.mjs](browser-cleanup.test.mjs) | Browser-panel failures and signals close browser and host groups. |
| [change-scope.test.mjs](change-scope.test.mjs) | Path states and unknown-base rejection. |
| [checks-rules.test.mjs](checks-rules.test.mjs) | Check-system rules and pending-violation ratchets. |
| [ci-workflow.test.mjs](ci-workflow.test.mjs) | CI jobs, triggers, permissions, graph, pinned actions, removed workflows. |
| [client-bundle-size.test.mjs](client-bundle-size.test.mjs) | First-screen 4 MiB limit rejects oversize fixtures. |
| [client-chunk-loader.test.mjs](client-chunk-loader.test.mjs) | Chunk registration, materialization, reload and mismatch rejection. |
| [classify-change.test.mjs](classify-change.test.mjs) | Docs-only and core-only classification stays narrow. |
| [clean-check.test.mjs](clean-check.test.mjs) | Clean copies list tracked files, excluding runtime data. |
| [closeout-verify.test.mjs](closeout-verify.test.mjs) | Closeout records reproduce from sources; bind head. |
| [code-health-gate.test.mjs](code-health-gate.test.mjs) | Gate graph schedules report-only code-health. |
| [coverage-floors.test.mjs](coverage-floors.test.mjs) | Browser floor and debt schemas. |
| [coverage-gaps.test.mjs](coverage-gaps.test.mjs) | Browser floors accept complete sets, reject gaps. |
| [coverage-istanbul.test.mjs](coverage-istanbul.test.mjs) | LCOV converts to Istanbul statements, function ranges. |
| [coverage-policy.test.mjs](coverage-policy.test.mjs) | Declared test discovery and coverage ownership. |
| [dev-gate.test.mjs](dev-gate.test.mjs) | Dev routes and superAgent default off. |
| [e2e-coverage.test.mjs](e2e-coverage.test.mjs) | E2E matrix and live catalog complete. |
| [evidence-compose.test.mjs](evidence-compose.test.mjs) | Release evidence rejects failed lanes. |
| [evidence-gate.test.mjs](evidence-gate.test.mjs) | Committed release evidence matches catalog structure. |
| [fallow-gate.test.mjs](fallow-gate.test.mjs) | Fallow accepts clean ranges, blocks introductions. |
| [gate-artifact.test.mjs](gate-artifact.test.mjs) | Artifact head, diff hash, porcelain and scope. |
| [gate-timeout.test.mjs](gate-timeout.test.mjs) | Hung, interrupted, lock-waiting gates terminate groups, release locks. |
| [gates-cli.test.mjs](gates-cli.test.mjs) | CLI options, malformed invocation rejection. |
| [gates-graph.test.mjs](gates-graph.test.mjs) | Graph validity, legal gate fields. |
| [gates-record.test.mjs](gates-record.test.mjs) | Reuse keys cover inputs, artifacts, toolchain versions. |
| [gates-rerun.test.mjs](gates-rerun.test.mjs) | Heavy reruns counted; later reruns need approval. |
| [gates-reuse.test.mjs](gates-reuse.test.mjs) | Record reuses passing channels at current or ancestor heads. |
| [gates-runner.test.mjs](gates-runner.test.mjs) | Gate order and ledger output. |
| [heavy-gate.test.mjs](heavy-gate.test.mjs) | Heavy artifact identity and blocking exits. |
| [heavy-lock.test.mjs](heavy-lock.test.mjs) | Heavy-lock parsing, holder liveness. |
| [heavy-nightly.test.mjs](heavy-nightly.test.mjs) | Nightly runs on main; reports one issue. |
| [heavy-nightly-script.test.mjs](heavy-nightly-script.test.mjs) | Nightly variables and verdict reject invalid inputs. |
| [heavy-runner-action-cache.test.mjs](heavy-runner-action-cache.test.mjs) | Action archive scan, check modes. |
| [heavy-steps.test.mjs](heavy-steps.test.mjs) | Heavy helpers reject missing inputs. |
| [heavy-workflow.test.mjs](heavy-workflow.test.mjs) | Same-repository heavy reuses matching unit coverage. |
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
| [runner-paths.test.mjs](runner-paths.test.mjs) | Runner path override precedence and validation. |
| [runner-routing.test.mjs](runner-routing.test.mjs) | Exclusive heavy and mutation labels match machines. |
| [pack-path-independence.test.mjs](pack-path-independence.test.mjs) | Packed files ignore checkout path. |
| [packaging.test.mjs](packaging.test.mjs) | Package identity, entry points, declared platforms valid. |
| [plan-check.test.mjs](plan-check.test.mjs) | Direction, snapshots, shell safety, shallow trees, pre-push bases. |
| [plan-check-task.test.mjs](plan-check-task.test.mjs) | Task rules 11–16: target, snapshot diff, Finish, scope, approval. |
| [plan-check-refs.test.mjs](plan-check-refs.test.mjs) | Task rules 17–21: acceptance, skill references, dimension, naming, UTF-8. |
| [plan-check-integration.test.mjs](plan-check-integration.test.mjs) | Plan integration rules 22–25, sync rules 26–27, merge hints. |
| [plan-check-hot-files.test.mjs](plan-check-hot-files.test.mjs) | Hot-file rules 28–29 and warnings. |
| [plan-check-snapshot.test.mjs](plan-check-snapshot.test.mjs) | Snapshot PR rules 30–33, warnings, and snapshot branch wiring. |
| [plan-itsaplan.test.mjs](plan-itsaplan.test.mjs), [plan-itsaplan-export.test.mjs](plan-itsaplan-export.test.mjs), [plan-finish.test.mjs](plan-finish.test.mjs), [plan-sync.test.mjs](plan-sync.test.mjs), [plan-sync-rules.test.mjs](plan-sync-rules.test.mjs), [plan-sync-apply.test.mjs](plan-sync-apply.test.mjs), [plan-sync-process.test.mjs](plan-sync-process.test.mjs), [plan-sync-model.test.mjs](plan-sync-model.test.mjs), [plan-inbox.test.mjs](plan-inbox.test.mjs), [plan-doctor.test.mjs](plan-doctor.test.mjs) | ItsaPlan Finish, sync, inbox. |
| [plan-lease.test.mjs](plan-lease.test.mjs) | Lease lifecycle, fencing, snapshots. |
|[plan-handoff.test.mjs](plan-handoff.test.mjs),[plan-handoff-cli.test.mjs](plan-handoff-cli.test.mjs)|Handoff|
| [plan-merge.test.mjs](plan-merge.test.mjs) | Gates, merge, reopen. |
| [plan-merge-intent.test.mjs](plan-merge-intent.test.mjs) | Intents, abandon, idempotency. |
| [plan-snapshot-cli.test.mjs](plan-snapshot-cli.test.mjs) | Snapshot schema, checksum, board. |
| [plan-store.test.mjs](plan-store.test.mjs) | SQLite schema, migrations, events, backup. |
| [plan-store-write.test.mjs](plan-store-write.test.mjs) | Write validation, types, rollback, parity. |
| [plan-workflow.test.mjs](plan-workflow.test.mjs) | Dispatch, done, review, submissions, reviews. |
|[plan-pipeline.test.mjs](plan-pipeline.test.mjs)|Templates, policy permissions, retries, circuit breakers, gates, lease expiry.|
|[plan-worktree.test.mjs](plan-worktree.test.mjs)|Worktrees|
|[plan-managed-evidence.test.mjs](plan-managed-evidence.test.mjs)|Evidence|
| [public-surface.test.mjs](public-surface.test.mjs) | Public tool, route, preset, export surface keeps size and ownership. |
| [recon-guard.test.mjs](recon-guard.test.mjs) | Recon findings have one home; only parsed table rows count. |
| [release-gate.test.mjs](release-gate.test.mjs) | Release self-tests cover rules and report blockers. |
| [release-workflow.test.mjs](release-workflow.test.mjs) | Publishing requires successful release-head Heavy Nightly. |
| [require-jobs.test.mjs](require-jobs.test.mjs) | pr-gate accepts successes and scoped skips, identifies required heavy skips. |
| [restatement.test.mjs](restatement.test.mjs) | Copied rules are red; pointers to their home are green. |
| [review-gate.test.mjs](review-gate.test.mjs) | Review verdicts bind reviewed head, base, binary diff. |
| [session-cost.test.mjs](session-cost.test.mjs) | Session-cost output keeps only ids and numbers; marks missing files. |
| [source-budget.test.mjs](source-budget.test.mjs) | Source files stay under read-size ceilings. |
| [standing-links.test.mjs](standing-links.test.mjs) | Current standing rules link the plan index only. |
| [tool-schema-budget.test.mjs](tool-schema-budget.test.mjs) | Tool-schema budget rejects one extra tool. |
| [test-git-init.test.mjs](test-git-init.test.mjs) | Test repositories initialize explicit main, not machine git config. |
| [transcripts.test.mjs](transcripts.test.mjs) | Transcript snapshots structurally valid, decision-bound. |
| [typecheck-policy.test.mjs](typecheck-policy.test.mjs) | Both TypeScript configs keep noUnused flags. |
| [ui-style.test.mjs](ui-style.test.mjs) | Style-module scope and raw-color rules reject violations. |
| [ui-system-boundary.test.mjs](ui-system-boundary.test.mjs) | UI rules stay host-neutral except product-facts reference. |
| [verdict-marker.test.mjs](verdict-marker.test.mjs) | v2 markers identify reviews and merge bases. |
| [workflow.test.mjs](workflow.test.mjs) | Workflow manifest shape, surface evidence, PR-description ownership hold. |
| [visual-lane.mjs](visual-lane.mjs) | Visual wiring helper for lane test and conventions self-test. |
| [visual-lane.test.mjs](visual-lane.test.mjs) | Visual lane wiring and tolerance pinned. |
| [plan-render.test.mjs](plan-render.test.mjs), [plan-render-cli.test.mjs](plan-render-cli.test.mjs) | Static DAG layout, escaping, read-only SQLite and CLI output. |
