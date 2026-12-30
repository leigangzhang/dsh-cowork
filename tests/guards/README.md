# Guard tests index

List each guard once. `index-coverage` checks entries and paths. Run `node --test <file>`.

| Guard | What it proves |
|---|---|
| [architecture.test.mjs](architecture.test.mjs) | Relative imports resolve and respect layers. |
| [base-recheck.test.mjs](base-recheck.test.mjs) | Main advances refresh recheck on open non-draft PRs. |
| [budget-lane.test.mjs](budget-lane.test.mjs) | Budget percentiles and failure summaries. |
| [build-lock-concurrency.test.mjs](build-lock-concurrency.test.mjs) | Concurrent builds, cancellation, failed publication and generation changes. |
| [build-record.test.mjs](build-record.test.mjs) | Build records reject tampered outputs, links and invalid receipts. |
| [browser-cleanup.test.mjs](browser-cleanup.test.mjs) | Browser-panel failures and signals close browser and host groups. |
| [browser-panel-startup.test.mjs](browser-panel-startup.test.mjs) | Panel startup diagnostics omit page data. |
| [change-scope.test.mjs](change-scope.test.mjs) | Scope separates path states and rejects unknown bases. |
| [checks-rules.test.mjs](checks-rules.test.mjs) | Check-system rules and pending-violation ratchets. |
| [ci-workflow.test.mjs](ci-workflow.test.mjs) | CI workflow jobs, triggers, permissions, graph, pinned actions. |
| [client-bundle-size.test.mjs](client-bundle-size.test.mjs) | First-screen bundle stays under 4 MiB; oversized fixtures fail. |
| [client-chunk-loader.test.mjs](client-chunk-loader.test.mjs) | Built client chunks register, materialize, and reload; mismatches fail. |
| [classify-change.test.mjs](classify-change.test.mjs) | Docs-only and core-only path classification stays narrow. |
| [clean-check.test.mjs](clean-check.test.mjs) | Clean copy checks tracked files without runtime data. |
| [closeout-verify.test.mjs](closeout-verify.test.mjs) | Closeout records reproduce and bind HEAD. |
| [code-health-gate.test.mjs](code-health-gate.test.mjs) | Code-health is report-only. |
| [coverage-floors.test.mjs](coverage-floors.test.mjs) | Browser floor entries and debt records satisfy schema. |
| [coverage-gaps.test.mjs](coverage-gaps.test.mjs) | Browser coverage floors accept complete sets and reject gaps. |
| [coverage-istanbul.test.mjs](coverage-istanbul.test.mjs) | LCOV converts to Istanbul statements and function ranges. |
| [coverage-policy.test.mjs](coverage-policy.test.mjs) | Test discovery and coverage ownership stay on declared paths. |
| [dev-gate.test.mjs](dev-gate.test.mjs) | Config defaults keep dev routes and superAgent off. |
| [e2e-coverage.test.mjs](e2e-coverage.test.mjs) | E2E matrix and live catalog stay complete. |
| [evidence-compose.test.mjs](evidence-compose.test.mjs) | Release evidence composes from lanes and refuses failures. |
| [evidence-gate.test.mjs](evidence-gate.test.mjs) | Committed release evidence matches the catalog structure. |
| [fallow-gate.test.mjs](fallow-gate.test.mjs) | The fallow gate accepts clean ranges and blocks introduced findings. |
| [gate-artifact.test.mjs](gate-artifact.test.mjs) | Gate artifacts bind head, diff hash, porcelain, and scope groups. |
| [gate-signals.test.mjs](gate-signals.test.mjs) | Signals, cleanup, forced exit and fallback terminate owned groups. |
| [gate-timeout.test.mjs](gate-timeout.test.mjs) | Hung, interrupted or lock-waiting gates terminate groups and unlock. |
| [gates-cli.test.mjs](gates-cli.test.mjs) | CLI parsing and invalid invocations. |
| [gates-graph.test.mjs](gates-graph.test.mjs) | Graph validation and legal gate fields. |
| [gates-record.test.mjs](gates-record.test.mjs) | Reuse keys cover inputs, artifacts, and toolchain versions. |
| [gates-rerun.test.mjs](gates-rerun.test.mjs) | Heavy reruns are counted and later reruns need approval. |
| [gates-reuse.test.mjs](gates-reuse.test.mjs) | Record mode reuses passing channels at the same or ancestor head. |
| [gates-runner.test.mjs](gates-runner.test.mjs) | Declaration order and ledger output. |
| [heavy-gate.test.mjs](heavy-gate.test.mjs) | Heavy decisions require a clean matching artifact and blocking exits. |
| [heavy-lock.test.mjs](heavy-lock.test.mjs) | Heavy-lock parsing and holder liveness hold. |
| [heavy-lock-hardening.test.mjs](heavy-lock-hardening.test.mjs) | Atomic claims, paths, records hold. |
| [heavy-lock-release.test.mjs](heavy-lock-release.test.mjs) | Release paths, holder ownership hold. |
| [heavy-nightly.test.mjs](heavy-nightly.test.mjs) | Main nightly reports one issue. |
| [heavy-nightly-script.test.mjs](heavy-nightly-script.test.mjs) | Nightly variables and verdict fail on bad inputs. |
| [heavy-runner-action-cache.test.mjs](heavy-runner-action-cache.test.mjs) | Action archive scan and check modes hold. |
| [heavy-steps.test.mjs](heavy-steps.test.mjs) | Heavy helpers branch correctly and fail on missing inputs. |
| [heavy-workflow.test.mjs](heavy-workflow.test.mjs) | Same-repo heavy reuses unit coverage by identity. |
| [hooks-install.test.mjs](hooks-install.test.mjs) | Hooks are executable and install idempotently. |
| [host-matrix.test.mjs](host-matrix.test.mjs) | Host matrix and floor parsing follow prerelease order. |
| [host-smoke.test.mjs](host-smoke.test.mjs) | Host-smoke URL and cookie parsing accept only the printed values. |
| [index-coverage.test.mjs](index-coverage.test.mjs) | Architecture and index coverage gates fail on negative controls. |
| [input-inventory.test.mjs](input-inventory.test.mjs) | Inputs come from git; artifacts excluded; missing inputs fail with path. |
| [invariant-delta.test.mjs](invariant-delta.test.mjs) | Unchanged reds stay report-only; changed journeys mark affected invariants. |
| [job-summary.test.mjs](job-summary.test.mjs) | Job-summary format, truncation, skip, renderers. |
| [summary-snapshots.test.mjs](summary-snapshots.test.mjs) | Golden summary and issue snapshots. |
| [invariants.test.mjs](invariants.test.mjs) | The repository verification contract and its synthetic fixture are green. |
| [ki-evidence.test.mjs](ki-evidence.test.mjs) | Closed known issues cite evidence. |
| [lane-environment.test.mjs](lane-environment.test.mjs) | Lane env isolation guard. |
| [lane-result.test.mjs](lane-result.test.mjs) | Safe run IDs and result paths. |
| [live-assertions.test.mjs](live-assertions.test.mjs) | Live route and capability assertions follow their declared rules. |
| [live-budget.test.mjs](live-budget.test.mjs) | Live budget counts requests/tokens, stops on limits, names balance failures. |
| [live-preflight.test.mjs](live-preflight.test.mjs) | Live lane fails without a provider key or model identity. |
| [live-workflow.test.mjs](live-workflow.test.mjs) | The live workflow runs only on trusted events and requires its secrets. |
| [m12-migration-drill.test.mjs](m12-migration-drill.test.mjs) | The v1-to-v2 migration drill prints and writes machine-readable evidence. |
| [marker-check.test.mjs](marker-check.test.mjs) | Evidence markers must match HEAD and list valid screenshots. |
| [mutation-baseline.test.mjs](mutation-baseline.test.mjs) | Mutation baseline publishing advances its orphan branch. |
| [mutation-cache.test.mjs](mutation-cache.test.mjs) | Mutation cache paths, keys, and result format stay stable. |
| [mutation-nightly-workflow.test.mjs](mutation-nightly-workflow.test.mjs) | The mutation nightly is manual/scheduled and pins its machines. |
| [mutation-nightly-merge-log.test.mjs](mutation-nightly-merge-log.test.mjs) | Merge log capture and truncation. |
| [mutation-nightly-script.test.mjs](mutation-nightly-script.test.mjs) | Mutation-nightly staging, shards, merge, publish, issues. |
| [mutation.test.mjs](mutation.test.mjs) | Mutation operators and mutant collection follow the decision record. |
| [negative-controls.test.mjs](negative-controls.test.mjs) | Negative-control shards parse and partition the control set completely. |
| [nightly-common.test.mjs](nightly-common.test.mjs) | Shared nightly helpers reject bad inputs. |
| [nightly-issue.test.mjs](nightly-issue.test.mjs) | Nightly issue template and lifecycle. |
| [orchestration-lint.test.mjs](orchestration-lint.test.mjs) | The stage template and profile lint reject drifted assets. |
| [path-lease-paths.test.mjs](path-lease-paths.test.mjs) | Lease paths, overlap, and symlinks. |
| [path-lease-store.test.mjs](path-lease-store.test.mjs) | SQLite schema, migration, and transaction checks. |
| [path-lease-lease.test.mjs](path-lease-lease.test.mjs) | Lease lifecycle, conflicts. |
| [path-lease-cli.test.mjs](path-lease-cli.test.mjs) | CLI contract, output. |
| [pack-path-independence.test.mjs](pack-path-independence.test.mjs) | Packed files do not depend on their checkout path. |
| [packaging.test.mjs](packaging.test.mjs) | Package identity, entry points, and declared platforms stay valid. |
| [process-tree.test.mjs](process-tree.test.mjs) | Process-tree ownership, identity, enumeration, warning, refresh rules. |
| [public-surface.test.mjs](public-surface.test.mjs) | Public tools, routes, presets and exports retain size and ownership. |
| [recon-guard.test.mjs](recon-guard.test.mjs) | Unique recon findings in parsed rows only. |
| [release-gate.test.mjs](release-gate.test.mjs) | Release self-tests cover all rules and report blockers. |
| [release-workflow.test.mjs](release-workflow.test.mjs) | Release requires Heavy Nightly success on the release head before publishing. |
| [require-jobs.test.mjs](require-jobs.test.mjs) | pr-gate accepts successes or scope-declared skips, naming required heavy skips. |
| [restatement.test.mjs](restatement.test.mjs) | Copied rules are red and pointers to their home are green. |
| [review-gate.test.mjs](review-gate.test.mjs) | Review verdicts bind the reviewed head, base, and binary diff. |
| [runner-paths.test.mjs](runner-paths.test.mjs) | Runner path override precedence and validation. |
| [runner-routing.test.mjs](runner-routing.test.mjs) | Heavy and mutation labels are exclusive and match target machines. |
| [session-cost.test.mjs](session-cost.test.mjs) | Session-cost output keeps only ids and numbers and marks missing files. |
| [source-budget.test.mjs](source-budget.test.mjs) | Source files stay under read-size ceilings. |
| [standing-links.test.mjs](standing-links.test.mjs) | Standing documents link only the plan index and state current behavior. |
| [tool-schema-budget.test.mjs](tool-schema-budget.test.mjs) | The tool-schema budget accepts the surface and rejects one more tool. |
| [test-git-init.test.mjs](test-git-init.test.mjs) | Test repositories initialize explicit main rather than machine git config. |
| [transcripts.test.mjs](transcripts.test.mjs) | Transcript snapshots are structurally valid and decision-bound. |
| [typecheck-policy.test.mjs](typecheck-policy.test.mjs) | Both TypeScript configs keep the noUnused flags. |
| [ui-style.test.mjs](ui-style.test.mjs) | Style-module scope and raw-color rules reject violations. |
| [ui-system-boundary.test.mjs](ui-system-boundary.test.mjs) | UI rules stay host-neutral except the product-facts reference. |
| [verdict-marker.test.mjs](verdict-marker.test.mjs) | The v2 review marker parses to the reviewed identity and merge base. |
| [workflow.test.mjs](workflow.test.mjs) | The workflow manifest shape, surface evidence, and PR-description ownership hold. |
| [worktree-prepare.test.mjs](worktree-prepare.test.mjs) | Worktree preparation verifies dependencies, preserves extra screenshots, and rejects unsafe targets, occupied ports, and residual processes. |
| [visual-lane.mjs](visual-lane.mjs) | The shared visual-lane wiring helper. |
| [visual-lane.test.mjs](visual-lane.test.mjs) | The visual lane wiring and tolerance stay pinned. |
