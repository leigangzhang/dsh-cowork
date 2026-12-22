# .github/ rules

Rules for changing `.github/**`. Root rules: [AGENTS.md](../AGENTS.md); test tiers: [docs/testing.md](../docs/testing.md); gate lanes: [tools/gates/graph.mjs](../tools/gates/graph.mjs). Every path is high-sensitivity: humans review and merge.

## Composition

One file per frequency:

| File | `name:` | Trigger | Jobs |
|---|---|---|---|
| `ci.yml` | CI | each PR update or label; push to `main` | `scope`, `static`, `unit` (runs code-health), `heavy`, `pr-gate`; `base-recheck` on push only |
| `heavy-nightly.yml`, `mutation-nightly.yml`, `live.yml` | Heavy Nightly; Mutation Nightly; Live evaluation | `schedule` / `workflow_dispatch`; `live` also on a `live-eval` label | each file's own jobs |
| `release.yml` | Release | push of a `v*` tag | `precheck`, then build, verify and publish |

## Rules

- **Frequency decides the file.** A new job joins its trigger frequency's file.
- **One commit under test.** Every PR job checks out the same merge commit (`refs/pull/N/merge`): `HEAD^1` base, `HEAD^2` PR head.
- **Names follow lanes.** A lane job id is its `npm run gates -- <lane>` in kebab-case; its display name is a sentence-case verb phrase. Orchestration jobs (`scope`, `pr-gate`, `base-recheck`) are named by responsibility. Step names use one prefix: Checkout, Prepare, Set up, Install, Download, Run `<lane>` lane, Upload, Require. One `Run` step per lane; gates write the job summary. Artifacts: `<job>-<content>`.
- **Shape jobs by cost.** Each job repeats setup inline over the npm cache; no composite actions. A cheap check sharing the install joins that job. Results go to the job summary and PR description, never PR comments.
- **Logic lives in scripts.** A step with a branch or loop moves to `scripts/ci/*.mjs`, where it is unit-tested; YAML keeps triggers, permissions, `needs`, `if` and script calls. Exception: checkout runs before any repository script exists, so it stays inline.
- **Comment the why.** Comment non-obvious job/step constraints; leave obvious keys uncommented.
- **One required check.** `pr-gate` (`Require all checks to pass`) needs every blocking job under `!cancelled()`. A needed job must succeed or be skipped because `scope` declared it not required; anything else fails. The ruleset matches its display name; rename both.
- **Any label reruns everything.** A skipped `pr-gate` counts as passing. `recheck` reruns the current merge commit; `heavy` forces the heavy lane. After a push to `main`, `base-recheck` re-adds `recheck` with `RECHECK_LABEL_TOKEN`; labels from `GITHUB_TOKEN` start no workflow.
- **Skip rules have one owner.** `scope` decides: docs-only skips `unit` and `heavy`; core-only skips `heavy` without the `heavy` label. Other jobs never reclassify.
- **Code review is not a CI input.** Project rules and human merges enforce review. A PR's own `ci.yml` computes `pr-gate`, so changes here need human review.
- **Self-hosted runners run same-repository code only.** `scope` never sets `heavy_run` for a fork; `heavy-nightly` and `mutation-nightly` run only on `schedule` or `workflow_dispatch`; the hosted `live` lane also runs on a `live-eval` label. Machine paths are repository variables (`HEAVY_REPO_PATH`), never literals.
- **Least privilege per job.** The workflow grants `contents: read`; a job widens only what it writes. Actions pin a full SHA with the version in a comment; Node comes from `.node-version`.
- **Nightly fails loudly.** `heavy-nightly` and `mutation-nightly` each keep one issue, opened on failure and closed on recovery; a lane keeps a partial ledger at its deadline. `live` fails on missing secrets or a below-threshold trial.
- **Release requires a current heavy night.** `release.yml` publishes only when the latest `Heavy Nightly` run on the release head (tag commit) succeeded.

## Verification

The `*-workflow.test.mjs` guards in [tests/guards](../tests/guards) pin triggers, permissions, the job graph and names; run `npm run check` and those guards. `schedule` and `push` triggers read only the default branch's copy: verify after merge and record the run id.
