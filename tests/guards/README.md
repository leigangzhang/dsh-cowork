# Guard tests index

Guards reject invalid fixtures and accept the live tree. List each once. `index-coverage` checks entries and paths. Run `node --test <file>`.

| Guard | What it proves |
|---|---|
| [architecture.test.mjs](architecture.test.mjs) | Source relative imports resolve and the layer/import directions hold. |
| [base-recheck.test.mjs](base-recheck.test.mjs) | Main advances refresh recheck labels on all open non-draft PRs. |
| [budget-lane.test.mjs](budget-lane.test.mjs) | Budget-lane percentiles and failing summaries follow their contract. |
| [browser-cleanup.test.mjs](browser-cleanup.test.mjs) | Browser-panel failures and signals close browser and host groups. |
| [change-scope.test.mjs](change-scope.test.mjs) | Change-scope separates path states; unknown bases fail closed. |
| [checks-rules.test.mjs](checks-rules.test.mjs) | Check-system rules and pending-violation ratchets. |
| [ci-workflow.test.mjs](ci-workflow.test.mjs) | CI jobs, triggers, permissions, graph, pinned actions, removed workflows. |
| [client-bundle-size.test.mjs](client-bundle-size.test.mjs) | First-screen bundle stays under 4 MiB; oversized fixtures rejected. |
| [client-chunk-loader.test.mjs](client-chunk-loader.test.mjs) | Built chunks register, materialize, reload; mismatched registration rejected. |
| [classify-change.test.mjs](classify-change.test.mjs) | Docs-only and core-only classification stays narrow. |
| [clean-check.test.mjs](clean-check.test.mjs) | Clean copy lists tracked files; conventions avoid runtime data. |
| [closeout-verify.test.mjs](closeout-verify.test.mjs) | Closeout records reproduce from sources; bind head. |
| [code-health-gate.test.mjs](code-health-gate.test.mjs) | Gate graph schedules report-only code-health. |
| [coverage-floors.test.mjs](coverage-floors.test.mjs) | Browser floor entries and debt records satisfy schema. |
| [coverage-gaps.test.mjs](coverage-gaps.test.mjs) | Browser coverage floors accept complete sets, reject gaps. |
| [coverage-istanbul.test.mjs](coverage-istanbul.test.mjs) | LCOV converts to Istanbul statements, function ranges. |
| [coverage-policy.test.mjs](coverage-policy.test.mjs) | Test-file discovery and coverage ownership stay on declared paths. |
| [dev-gate.test.mjs](dev-gate.test.mjs) | Config defaults keep dev routes and superAgent off. |
| [e2e-coverage.test.mjs](e2e-coverage.test.mjs) | E2E matrix and live catalog complete. |
| [evidence-compose.test.mjs](evidence-compose.test.mjs) | Release evidence composes from lane results, refuses failed lanes. |
| [evidence-gate.test.mjs](evidence-gate.test.mjs) | Committed release evidence matches catalog structure. |
| [fallow-gate.test.mjs](fallow-gate.test.mjs) | Fallow gate accepts clean ranges, blocks introduced findings. |
| [gate-artifact.test.mjs](gate-artifact.test.mjs) | Gate artifacts bind head, diff hash, porcelain, scope groups. |
| [gate-timeout.test.mjs](gate-timeout.test.mjs) | Hung, interrupted, and lock-waiting gates terminate with groups, release lock. |
| [gates-cli.test.mjs](gates-cli.test.mjs) | Gates CLI parses options, rejects malformed invocations. |
| [gates-graph.test.mjs](gates-graph.test.mjs) | Gate graph validates; gates declare legal fields. |
| [gates-record.test.mjs](gates-record.test.mjs) | Reuse keys cover inputs, artifacts, toolchain versions. |
| [gates-rerun.test.mjs](gates-rerun.test.mjs) | Heavy reruns counted; later reruns need approval. |
| [gates-reuse.test.mjs](gates-reuse.test.mjs) | Record mode reuses passing channels at same or ancestor head. |
| [gates-runner.test.mjs](gates-runner.test.mjs) | Gates run in declaration order; write documented ledger. |
| [heavy-gate.test.mjs](heavy-gate.test.mjs) | Heavy decisions require clean matching artifact, blocking exits. |
| [heavy-lock.test.mjs](heavy-lock.test.mjs) | Heavy-lock parsing and holder liveness hold. |
| [heavy-nightly.test.mjs](heavy-nightly.test.mjs) | Nightly runs on main; reports one issue. |
| [heavy-nightly-script.test.mjs](heavy-nightly-script.test.mjs) | Nightly variables and verdict fail on bad inputs. |
| [heavy-runner-action-cache.test.mjs](heavy-runner-action-cache.test.mjs) | Action archive scan and check modes hold. |
| [heavy-steps.test.mjs](heavy-steps.test.mjs) | Heavy helpers branch correctly, fail on missing inputs. |
| [heavy-workflow.test.mjs](heavy-workflow.test.mjs) | CI heavy runs same-repo only; reuses unit coverage by identity. |
| [hooks-install.test.mjs](hooks-install.test.mjs) | Hooks are executable and install idempotently. |
| [host-matrix.test.mjs](host-matrix.test.mjs) | Host matrix and floor parsing follow prerelease order. |
| [host-smoke.test.mjs](host-smoke.test.mjs) | Host-smoke URL and cookie parsing accept only printed values. |
| [index-coverage.test.mjs](index-coverage.test.mjs) | Architecture and index coverage gates reject negative controls. |
| [input-inventory.test.mjs](input-inventory.test.mjs) | Inputs come from git; artifacts excluded; missing ones fail with path. |
| [invariant-delta.test.mjs](invariant-delta.test.mjs) | Unchanged reds stay report-only; changed journeys mark affected invariants. |
| [job-summary.test.mjs](job-summary.test.mjs) | Job-summary format, truncation, skip, renderers. |
| [summary-snapshots.test.mjs](summary-snapshots.test.mjs) | Golden summary/issue snapshots. |
| [invariants.test.mjs](invariants.test.mjs) | Repository verification contract and synthetic fixture are green. |
| [ki-evidence.test.mjs](ki-evidence.test.mjs) | Closed known issues cite evidence. |
| [lane-environment.test.mjs](lane-environment.test.mjs) | Lane env isolation. |
| [lane-result.test.mjs](lane-result.test.mjs) | Run ids come from gate run or fresh safe id; results land under lanes. |
| [live-assertions.test.mjs](live-assertions.test.mjs) | Live route and capability assertions follow declared rules. |
| [live-budget.test.mjs](live-budget.test.mjs) | Live budget proxy counts requests/tokens, stops on limits, names balance failures. |
| [live-preflight.test.mjs](live-preflight.test.mjs) | Live requires provider key and declared model identity. |
| [live-workflow.test.mjs](live-workflow.test.mjs) | Live workflow requires trusted events and secrets. |
| [m12-migration-drill.test.mjs](m12-migration-drill.test.mjs) | v1-to-v2 migration drill prints and writes machine-readable evidence. |
| [marker-check.test.mjs](marker-check.test.mjs) | Evidence markers must match HEAD, list valid screenshots. |
| [mutation-baseline.test.mjs](mutation-baseline.test.mjs) | Mutation baseline publishing advances orphan branch. |
| [mutation-cache.test.mjs](mutation-cache.test.mjs) | Mutation cache paths, keys, result format stable. |
| [mutation-nightly-workflow.test.mjs](mutation-nightly-workflow.test.mjs) | Manual/scheduled mutation nightly pins machines. |
| [mutation-nightly-merge-log.test.mjs](mutation-nightly-merge-log.test.mjs) | Merge log capture and truncation. |
| [mutation-nightly-script.test.mjs](mutation-nightly-script.test.mjs) | Mutation-nightly staging, shards, merge, publish, issues. |
| [mutation.test.mjs](mutation.test.mjs) | Mutation operators and mutant collection follow decision record. |
| [negative-controls.test.mjs](negative-controls.test.mjs) | Shards parse and partition all negative controls. |
| [nightly-common.test.mjs](nightly-common.test.mjs) | Shared nightly helpers fail on bad inputs. |
| [nightly-issue.test.mjs](nightly-issue.test.mjs) | Nightly issue template and lifecycle. |
| [orchestration-lint.test.mjs](orchestration-lint.test.mjs) | Stage template and profile lint reject drifted assets. |
| [path-lease-paths.test.mjs](path-lease-paths.test.mjs) | Lease paths, overlap, and symlinks. |
| [path-lease-store.test.mjs](path-lease-store.test.mjs) | SQLite schema, migration, and transaction checks. |
| [path-lease-lease.test.mjs](path-lease-lease.test.mjs) | Lease lifecycle, conflicts. |
| [path-lease-cli.test.mjs](path-lease-cli.test.mjs) | CLI contract, output. |
| [runner-paths.test.mjs](runner-paths.test.mjs) | Runner path override precedence and validation. |
| [runner-routing.test.mjs](runner-routing.test.mjs) | Heavy and mutation labels are exclusive and match target machines. |
| [pack-path-independence.test.mjs](pack-path-independence.test.mjs) | Packed files ignore checkout path. |
| [packaging.test.mjs](packaging.test.mjs) | Package identity, entry points, declared platforms valid. |
| [plan-check.test.mjs](plan-check.test.mjs) | Direction, snapshots, shell safety, shallow trees, pre-push bases. |
| [plan-check-task.test.mjs](plan-check-task.test.mjs) | Task PR rules 11–16: target Task, snapshot diff, Finish, scope, approval. |
| [plan-check-refs.test.mjs](plan-check-refs.test.mjs) | Task PR rules 17–21: acceptance and skill refs, dimension, naming, UTF-8 paths. |
| [plan-check-integration.test.mjs](plan-check-integration.test.mjs) | Plan integration rules 22–25, sync rules 26–27, merge hints. |
| [plan-check-hot-files.test.mjs](plan-check-hot-files.test.mjs) | Hot-file rules 28–29 and warnings. |
| [plan-check-snapshot.test.mjs](plan-check-snapshot.test.mjs) | Snapshot PR rules 30–33, warnings, and snapshot branch wiring. |
| [plan-itsaplan.test.mjs](plan-itsaplan.test.mjs), [plan-itsaplan-export.test.mjs](plan-itsaplan-export.test.mjs), [plan-finish.test.mjs](plan-finish.test.mjs), [plan-sync.test.mjs](plan-sync.test.mjs), [plan-sync-rules.test.mjs](plan-sync-rules.test.mjs), [plan-sync-apply.test.mjs](plan-sync-apply.test.mjs), [plan-sync-process.test.mjs](plan-sync-process.test.mjs), [plan-sync-model.test.mjs](plan-sync-model.test.mjs) | ItsaPlan mapping, parsing, approval, export, Finish, sync. |
| [plan-lease.test.mjs](plan-lease.test.mjs) | Lease lifecycle, fencing, snapshots. |
|[plan-handoff.test.mjs](plan-handoff.test.mjs),[plan-handoff-cli.test.mjs](plan-handoff-cli.test.mjs)|Handoff|
| [plan-merge.test.mjs](plan-merge.test.mjs) | Gates, merge, reopen. |
| [plan-merge-intent.test.mjs](plan-merge-intent.test.mjs) | Intents, abandon, idempotency. |
| [plan-snapshot-cli.test.mjs](plan-snapshot-cli.test.mjs) | Snapshot schema, checksum, board. |
| [plan-store.test.mjs](plan-store.test.mjs) | SQLite schema, migrations, events, backup. |
| [plan-store-write.test.mjs](plan-store-write.test.mjs) | Write validation, types, rollback, parity. |
| [plan-workflow.test.mjs](plan-workflow.test.mjs) | Dispatch, done, review, submissions, reviews. |
|[plan-worktree.test.mjs](plan-worktree.test.mjs)|Worktree recovery|
| [public-surface.test.mjs](public-surface.test.mjs) | Public tool, route, preset, export surface keeps size and ownership. |
| [recon-guard.test.mjs](recon-guard.test.mjs) | Recon findings have one home; only parsed table rows count. |
| [release-gate.test.mjs](release-gate.test.mjs) | Release gate self-test covers every rule, reports blocking evidence. |
| [release-workflow.test.mjs](release-workflow.test.mjs) | Release requires successful Heavy Nightly on release head before publishing. |
| [require-jobs.test.mjs](require-jobs.test.mjs) | pr-gate accepts only successes and scope-declared skips; names required heavy skip. |
| [restatement.test.mjs](restatement.test.mjs) | Copied rules are red; pointers to their home are green. |
| [review-gate.test.mjs](review-gate.test.mjs) | Review verdicts bind reviewed head, base, binary diff. |
| [session-cost.test.mjs](session-cost.test.mjs) | Session-cost output keeps only ids and numbers; marks missing files. |
| [source-budget.test.mjs](source-budget.test.mjs) | Source files stay under read-size ceilings. |
| [standing-links.test.mjs](standing-links.test.mjs) | Standing documents link only the plan index; state current behavior. |
| [tool-schema-budget.test.mjs](tool-schema-budget.test.mjs) | Tool-schema budget accepts the surface, rejects one more tool. |
| [test-git-init.test.mjs](test-git-init.test.mjs) | Test repositories initialize explicit main, not machine git config. |
| [transcripts.test.mjs](transcripts.test.mjs) | Transcript snapshots structurally valid, decision-bound. |
| [typecheck-policy.test.mjs](typecheck-policy.test.mjs) | Both TypeScript configs keep noUnused flags. |
| [ui-style.test.mjs](ui-style.test.mjs) | Style-module scope and raw-color rules reject violations. |
| [ui-system-boundary.test.mjs](ui-system-boundary.test.mjs) | UI rules stay host-neutral except product-facts reference. |
| [verdict-marker.test.mjs](verdict-marker.test.mjs) | v2 marker yields reviewed identity and merge base. |
| [workflow.test.mjs](workflow.test.mjs) | Workflow manifest shape, surface evidence, PR-description ownership hold. |
| [visual-lane.mjs](visual-lane.mjs) | Visual wiring helper for lane test and conventions self-test. |
| [visual-lane.test.mjs](visual-lane.test.mjs) | Visual lane wiring and tolerance pinned. |
| [plan-render.test.mjs](plan-render.test.mjs), [plan-render-cli.test.mjs](plan-render-cli.test.mjs) | Static DAG layout, escaping, read-only SQLite and CLI output. |
