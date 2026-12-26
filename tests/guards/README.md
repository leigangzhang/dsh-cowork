# Guard tests index

Each guard proves it rejects an invalid fixture and accepts the live tree. New guards add one row here; `index-coverage` checks every guard is listed and every path exists. Run a guard with `node --test` and its file.

| Guard | What it proves |
|---|---|
| [architecture.test.mjs](architecture.test.mjs) | Source imports resolve and layer/import directions hold. |
| [base-recheck.test.mjs](base-recheck.test.mjs) | Open PRs recheck after main advances. |
| [budget-lane.test.mjs](budget-lane.test.mjs) | Budget-lane percentiles and failing summaries. |
| [browser-cleanup.test.mjs](browser-cleanup.test.mjs) | Browser-panel failures and signals close browser/host groups. |
| [change-scope.test.mjs](change-scope.test.mjs) | Change-scope separates path states; unknown bases fail closed. |
| [checks-rules.test.mjs](checks-rules.test.mjs) | Check-system rules and pending-violation ratchets. |
| [ci-workflow.test.mjs](ci-workflow.test.mjs) | CI jobs, triggers, permissions, graph, pinned actions, removed workflows. |
| [client-bundle-size.test.mjs](client-bundle-size.test.mjs) | First-screen bundle stays under 4 MiB; oversized fixtures rejected. |
| [client-chunk-loader.test.mjs](client-chunk-loader.test.mjs) | Built chunks register/materialize/reload; mismatched registration rejected. |
| [classify-change.test.mjs](classify-change.test.mjs) | Docs-only/core-only classification stays narrow. |
| [clean-check.test.mjs](clean-check.test.mjs) | Clean copy lists tracked files; conventions run without runtime data. |
| [closeout-verify.test.mjs](closeout-verify.test.mjs) | Closeout records reproduce from sources and bind head. |
| [code-health-gate.test.mjs](code-health-gate.test.mjs) | Gate graph schedules code-health as report-only. |
| [coverage-floors.test.mjs](coverage-floors.test.mjs) | Browser floor entries and debt records satisfy their schema. |
| [coverage-gaps.test.mjs](coverage-gaps.test.mjs) | Browser coverage floors accept complete sets and reject gaps. |
| [coverage-istanbul.test.mjs](coverage-istanbul.test.mjs) | LCOV converts to Istanbul statements and function ranges. |
| [coverage-policy.test.mjs](coverage-policy.test.mjs) | Test-file discovery and coverage ownership stay on the declared paths. |
| [dev-gate.test.mjs](dev-gate.test.mjs) | Config defaults keep dev routes and superAgent off. |
| [e2e-coverage.test.mjs](e2e-coverage.test.mjs) | The E2E matrix and live catalog stay complete. |
| [evidence-compose.test.mjs](evidence-compose.test.mjs) | Release evidence composes from lane results and refuses failed lanes. |
| [evidence-gate.test.mjs](evidence-gate.test.mjs) | Committed release evidence matches the catalog structure. |
| [fallow-gate.test.mjs](fallow-gate.test.mjs) | The fallow gate accepts clean ranges and blocks introduced findings. |
| [gate-artifact.test.mjs](gate-artifact.test.mjs) | Gate artifacts bind head, diff hash, porcelain, and scope groups. |
| [gate-timeout.test.mjs](gate-timeout.test.mjs) | Hung, interrupted, and lock-waiting gates terminate with their groups and release the lock. |
| [gates-cli.test.mjs](gates-cli.test.mjs) | The gates CLI parses options and rejects malformed invocations. |
| [gates-graph.test.mjs](gates-graph.test.mjs) | The gate graph validates and every gate declares legal fields. |
| [gates-record.test.mjs](gates-record.test.mjs) | Reuse keys cover inputs, artifacts, and toolchain versions. |
| [gates-rerun.test.mjs](gates-rerun.test.mjs) | Heavy reruns are counted and later reruns need approval. |
| [gates-reuse.test.mjs](gates-reuse.test.mjs) | Record mode reuses passing channels at the same or ancestor head. |
| [gates-runner.test.mjs](gates-runner.test.mjs) | Gates run in declaration order and write the documented ledger. |
| [heavy-gate.test.mjs](heavy-gate.test.mjs) | Heavy decisions require a clean matching artifact and blocking exits. |
| [heavy-lock.test.mjs](heavy-lock.test.mjs) | Heavy-lock parsing and holder liveness hold. |
| [heavy-nightly.test.mjs](heavy-nightly.test.mjs) | Nightly runs on main and reports one issue. |
| [heavy-nightly-script.test.mjs](heavy-nightly-script.test.mjs) | Nightly variables and verdict fail on bad inputs. |
| [heavy-runner-action-cache.test.mjs](heavy-runner-action-cache.test.mjs) | Action archive scan and check modes hold. |
| [heavy-steps.test.mjs](heavy-steps.test.mjs) | Heavy helpers branch correctly and fail on missing inputs. |
| [heavy-workflow.test.mjs](heavy-workflow.test.mjs) | CI heavy runs same-repo only and reuses unit coverage by identity. |
| [hooks-install.test.mjs](hooks-install.test.mjs) | Hooks are executable and install idempotently. |
| [host-matrix.test.mjs](host-matrix.test.mjs) | Host matrix and floor parsing follow prerelease order. |
| [host-smoke.test.mjs](host-smoke.test.mjs) | Host-smoke URL and cookie parsing accept only the printed values. |
| [index-coverage.test.mjs](index-coverage.test.mjs) | Architecture and index coverage gates fail on negative controls. |
| [input-inventory.test.mjs](input-inventory.test.mjs) | Inputs come from git; artifacts excluded; missing inputs fail with path. |
| [invariant-delta.test.mjs](invariant-delta.test.mjs) | Unchanged reds stay report-only and changed journeys mark affected invariants. |
| [job-summary.test.mjs](job-summary.test.mjs) | Job-summary format, truncation, skip, renderers. |
| [summary-snapshots.test.mjs](summary-snapshots.test.mjs) | Golden summary/issue snapshots. |
| [invariants.test.mjs](invariants.test.mjs) | The repository verification contract and its synthetic fixture are green. |
| [ki-evidence.test.mjs](ki-evidence.test.mjs) | Closed known issues cite evidence. |
| [lane-environment.test.mjs](lane-environment.test.mjs) | Lane env isolation guard. |
| [lane-result.test.mjs](lane-result.test.mjs) | Run ids come from the gate run or a fresh safe id; results land under lanes. |
| [live-assertions.test.mjs](live-assertions.test.mjs) | Live route and capability assertions follow their declared rules. |
| [live-budget.test.mjs](live-budget.test.mjs) | Live budget proxy counts requests/tokens, stops on limits, names balance failures. |
| [live-preflight.test.mjs](live-preflight.test.mjs) | The live lane fails without a provider key or declared model identity. |
| [live-workflow.test.mjs](live-workflow.test.mjs) | The live workflow runs only on trusted events and requires its secrets. |
| [m12-migration-drill.test.mjs](m12-migration-drill.test.mjs) | The v1-to-v2 migration drill prints and writes machine-readable evidence. |
| [marker-check.test.mjs](marker-check.test.mjs) | Evidence markers must match HEAD and list valid screenshots. |
| [mutation-baseline.test.mjs](mutation-baseline.test.mjs) | Mutation baseline publishing advances its orphan branch. |
| [mutation-cache.test.mjs](mutation-cache.test.mjs) | Mutation cache paths, keys, and result format stay stable. |
| [mutation-nightly-workflow.test.mjs](mutation-nightly-workflow.test.mjs) | The mutation nightly is manual/scheduled and pins its machines. |
| [mutation-nightly-script.test.mjs](mutation-nightly-script.test.mjs) | Mutation-nightly staging, shards, merge, publish, and issues. |
| [mutation.test.mjs](mutation.test.mjs) | Mutation operators and mutant collection follow the decision record. |
| [negative-controls.test.mjs](negative-controls.test.mjs) | Negative-control shards parse and partition the control set completely. |
| [nightly-common.test.mjs](nightly-common.test.mjs) | Shared nightly helpers fail on bad inputs. |
| [nightly-issue.test.mjs](nightly-issue.test.mjs) | Nightly issue template and lifecycle. |
| [orchestration-lint.test.mjs](orchestration-lint.test.mjs) | The stage template and profile lint reject drifted assets. |
| [pack-path-independence.test.mjs](pack-path-independence.test.mjs) | Packed files ignore checkout path. |
| [packaging.test.mjs](packaging.test.mjs) | Package identity, entry points, and declared platforms stay valid. |
|[plan-check.test.mjs](plan-check.test.mjs)| Direction/snapshots/shell-safety/shallow-trees/pre-push-bases. |
|[plan-check-task.test.mjs](plan-check-task.test.mjs)| Rules-11-16. |
|[plan-check-refs.test.mjs](plan-check-refs.test.mjs)| Rules-17-21. |
| [plan-check-integration.test.mjs](plan-check-integration.test.mjs) | Rules-22-27. |
| [plan-lease.test.mjs](plan-lease.test.mjs) | Lease/lifecycle/fencing/snapshots. |
| [plan-merge.test.mjs](plan-merge.test.mjs) | Gate/merge/reopen. |
| [plan-merge-intent.test.mjs](plan-merge-intent.test.mjs) | Intents/abandon/idempotency. |
| [plan-snapshot-cli.test.mjs](plan-snapshot-cli.test.mjs) | Snapshot/schema/checksum/board. |
| [plan-store.test.mjs](plan-store.test.mjs) | SQLite/schema/migrations/events/backup. |
| [plan-store-write.test.mjs](plan-store-write.test.mjs) | Write/validation/types/rollback/parity. |
| [plan-workflow.test.mjs](plan-workflow.test.mjs) | Dispatch/done/review/submissions/reviews. |
| [public-surface.test.mjs](public-surface.test.mjs) | The public tool, route, preset, and export surface keeps its size and ownership. |
| [recon-guard.test.mjs](recon-guard.test.mjs) | Every recon finding has one home and only parsed table rows count. |
| [release-gate.test.mjs](release-gate.test.mjs) | The release gate self-test covers every rule and reports blocking evidence. |
| [release-workflow.test.mjs](release-workflow.test.mjs) | Release requires successful Heavy Nightly on the release head before publishing. |
| [require-jobs.test.mjs](require-jobs.test.mjs) | pr-gate accepts only successes and scope-declared skips and names a required heavy skip. |
| [restatement.test.mjs](restatement.test.mjs) | Copied rules are red and pointers to their home are green. |
| [review-gate.test.mjs](review-gate.test.mjs) | Review verdicts bind the reviewed head, base, and binary diff. |
| [session-cost.test.mjs](session-cost.test.mjs) | Session-cost output keeps only ids and numbers and marks missing files. |
| [source-budget.test.mjs](source-budget.test.mjs) | Source files stay under the read-size ceilings. |
| [standing-links.test.mjs](standing-links.test.mjs) | Standing documents link only the plan index and state current behavior. |
| [tool-schema-budget.test.mjs](tool-schema-budget.test.mjs) | The tool-schema budget accepts the surface and rejects one more tool. |
| [test-git-init.test.mjs](test-git-init.test.mjs) | Test repositories initialize explicit main rather than machine git config. |
| [transcripts.test.mjs](transcripts.test.mjs) | Transcript snapshots are structurally valid and decision-bound. |
| [typecheck-policy.test.mjs](typecheck-policy.test.mjs) | Both TypeScript configs keep the noUnused flags. |
| [ui-style.test.mjs](ui-style.test.mjs) | Style-module scope and raw-color rules reject violations. |
| [ui-system-boundary.test.mjs](ui-system-boundary.test.mjs) | UI rules stay host-neutral except the product-facts reference. |
| [verdict-marker.test.mjs](verdict-marker.test.mjs) | The v2 review marker parses back to the reviewed identity and merge base. |
| [workflow.test.mjs](workflow.test.mjs) | The workflow manifest shape, surface evidence, and PR-description ownership hold. |
| [visual-lane.mjs](visual-lane.mjs) | The shared visual-lane wiring helper used by its test and the conventions self-test. |
| [visual-lane.test.mjs](visual-lane.test.mjs) | The visual lane wiring and tolerance stay pinned. |
