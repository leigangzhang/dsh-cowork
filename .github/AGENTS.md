# .github/ rules

Rules for changing `.github/**`. Root rules: [AGENTS.md](../AGENTS.md); test tiers: [docs/testing.md](../docs/testing.md); gates: [tools/gates/graph.mjs](../tools/gates/graph.mjs). Every path is high-sensitivity: humans review and merge.

## Composition

One file per frequency:

| File | `name:` | Trigger | Jobs |
|---|---|---|---|
| `ci.yml` | CI | each PR update or label targeting `main` or `plan/**`; push to `main` | `scope`, `static`, `unit` (runs code-health), `heavy`, `pr-gate`; `base-recheck` on push only |
| `heavy-nightly.yml`, `mutation-nightly.yml`, `live.yml` | Heavy Nightly; Mutation Nightly; Live evaluation | `schedule` / `workflow_dispatch`; `live` also on a `live-eval` label | own jobs |
| `release.yml` | Release | `v*` tag push; `workflow_dispatch` (`dry_run` default true) | `precheck`, `gates release`, then publish (skipped in dry-run) |

live 已暂停（GitHub 手动停用：`gh workflow disable live.yml`）；触发条件保留不动，重新启用前先完成重新设计。

## Rules

- **Check-system rules live in [docs/checks.md](../docs/checks.md).**
- **Frequency decides the file.** A new job joins its frequency's file.
- **Shape jobs by cost.** Repeat setup inline over the npm cache; no composite actions. A cheap check sharing the install joins its job. Results go to job summary/PR description, not PR comments.
- **One required check.** `pr-gate` (`Require all checks to pass`) needs every blocking job under `!cancelled()`. A needed job must succeed or be skipped only when `scope` declared it not required; anything else fails. Rename ruleset and display name together.
- **Any label reruns everything.** A skipped `pr-gate` passes. `recheck` reruns the merge commit; `heavy` forces the heavy mode. On push to `main`, `base-recheck` re-adds `recheck` with `RECHECK_LABEL_TOKEN`; labels from `GITHUB_TOKEN` start no workflow.
- **Skip rules have one owner.** `scope` decides: docs-only skips `unit`/`heavy`; core-only skips `heavy` unless labeled `heavy`. Other jobs never reclassify.
- **Code review is not a CI input.** Human merges enforce review; PR `ci.yml` computes `pr-gate`, so changes here need human review.
- **Self-hosted runners run same-repository code only.** `scope` never sets `heavy_run` for a fork; `heavy-nightly`/`mutation-nightly` run only on `schedule` or `workflow_dispatch`; hosted `live` takes a `live-eval` label. Machine paths are repository variables (`HEAVY_REPO_PATH`), not literals.
- **Nightly fails loudly.** `heavy-nightly`/`mutation-nightly` each keep one issue, opened on failure, closed on recovery; a gate keeps a partial ledger at deadline. `live` fails on missing secrets or a below-threshold trial.
- **Release requires a current heavy night.** `release.yml` publishes only when the latest `Heavy Nightly` run on the release head (tag commit) succeeded.

## Writing workflow YAML

**Encoding.**
- Pin actions to a full commit SHA with the version in a trailing comment.
- Set Node via `node-version-file: .node-version`, never hard-coded.
- Start permissions at `contents: read`; jobs add only needed scopes.
- Prefer `if:` `==` on explicit values; writers always emit explicit values, and commented `!=` is the exception.
- Keep `runner` context in step `env`, never job-level `env`.
- Check out the PR merge commit via `MERGE_REF` (`HEAD^1` base, `HEAD^2` PR head) so all PR jobs test one commit.
- YAML keeps triggers, `permissions`, `needs`, `if`, and script calls; branch/loop logic belongs in `scripts/ci/*.mjs` with unit tests. Only the inline pre-checkout bootstrap is exempt.
- Secrets go only to jobs that need them.

**Comments.**
- File header: purpose, triggers, variables/secrets.
- Above each job: responsibility and tradeoff.
- Above non-obvious steps: 1–3 lines of why, never restating commands.

**Naming.**
- Mode job id: its kebab-case name; display name: sentence-case verb phrase (`Run static checks`). Orchestration jobs (`scope`, `pr-gate`, `base-recheck`) named by responsibility.
- Step prefix: Checkout, Prepare, Set up, Install, Download, Run `<mode>` mode, Upload, Require; one `Run` step per mode; gates write job summary.
- Artifacts: `<job>-<content>`.

**Logging.** (Applies to the `ci.yml`, `heavy-nightly.yml`, and `mutation-nightly.yml` jobs.)
- Buffer each check's output and print it as one contiguous block after it finishes; parallel checks must never write directly to the terminal. In Actions wrap each block in `::group::<gate>` / `::endgroup::`; a failed gate repeats its footer outside the group so the failure summary stays visible.
- Decision steps print their inputs (base/head and the env facts that drive the decision), every decision with its reason, and only the count plus the first few items of long lists; the full list goes to `$GITHUB_STEP_SUMMARY`.
- CI logs do not print progress lines; only a local TTY refreshes in place. Long reports such as fallow health print the decision line, score, and baseline comparison to the log and put the full Markdown report in `$GITHUB_STEP_SUMMARY`; on failure every finding prints in full.
- Suppress only a named harmless warning, with the reason documented in the owning script; never silence warnings globally (`NODE_NO_WARNINGS`).
- Failure and degradation paths should emit `::warning::` / `::error::` annotations; current examples are the test-unit reuse fallback (`::warning::`) and `pr-gate` required-job failures (`::error::`).

**Job summaries.** (Applies to the `ci.yml`, `heavy-nightly.yml`, and `mutation-nightly.yml` jobs.)
- Every job appends one shared-format summary to `$GITHUB_STEP_SUMMARY`: `## <job display name>`, a `✅ passed` / `❌ failed` / `⚠️ degraded` verdict line with its reason, Inputs, a Results table, folded long content, and Artifacts; never include tokens or credentials.
- Render only through [job-summary.mjs](../scripts/lib/job-summary.mjs); it skips silently when the variable is unset and truncates the file at 1 MiB with a note. Full format and per-job contents live in [docs/development.md](../docs/development.md#job-summaries).

## Verification

The `*-workflow.test.mjs` guards in [tests/guards](../tests/guards) pin triggers, permissions, the job graph and names; run `npm run check:repo-rules` and those guards. `schedule` and `push` triggers read only the default branch's copy: verify after merge and record the run id.
