# .github/ rules

Rules that hold only when changing `.github/**`. The always-loaded rules are in the root [AGENTS.md](../AGENTS.md); test tiers are in [docs/testing.md](../docs/testing.md) and gate lanes in [tools/gates/graph.mjs](../tools/gates/graph.mjs). Every path here is high-sensitivity: a human reviews and merges it.

## Composition

One workflow file per run frequency:

| File | `name:` | Trigger | Jobs |
|---|---|---|---|
| `ci.yml` | CI | each PR update or label; push to `main` | `scope`, `static`, `unit` (runs code-health), `heavy`, `pr-gate`; `base-recheck` on push only |
| `nightly.yml` | Nightly | one cron per lane; `workflow_dispatch` (`lane`) | `mutation-plan`, `mutation-shards`, `mutation-collect`, `heavy-nightly`, `live` |
| `release.yml` | Release | push of a `v*` tag | `precheck`, then build, verify and publish |

Until the old files retire, touch one only to fix it.

## Rules

- **Frequency decides the file.** A new job joins the file of its trigger frequency.
- **One commit under test.** Every PR job checks out the same merge commit (`refs/pull/N/merge`): `HEAD^1` is the base, `HEAD^2` the PR head.
- **Names follow lanes.** A job id is the `npm run gates -- <lane>` it runs, in kebab-case; its display name is a sentence-case verb phrase such as `Run static checks`. Step names use one prefix set: Checkout, Prepare, Set up, Install, Download, Run `<lane>` lane, Upload, Require. One `Run` step per lane; the gates runner writes each gate to the job summary. Artifacts are named `<job>-<content>`.
- **Shape jobs by cost.** Each job repeats its setup inline over the npm cache; no composite actions. A cheap check that needs the same install and must wait anyway joins that job. Results go to the job summary and the PR description, never to PR comments.
- **Logic lives in scripts.** A step with a branch or a loop moves to `scripts/ci/*.mjs`, where it is unit-tested; YAML keeps triggers, permissions, `needs`, `if` and script calls.
- **One required check.** `pr-gate` (`Require all checks to pass`) needs every blocking job and runs under `!cancelled()`. A needed job must succeed, or be skipped because `scope` declared it not required; anything else fails the gate. The ruleset matches its display name, so rename both together.
- **Any label reruns everything.** A skipped `pr-gate` would count as passing. `recheck` reruns on the current merge commit and `heavy` forces the heavy lane. After a push to `main`, `base-recheck` re-adds `recheck` with the `RECHECK_LABEL_TOKEN` PAT; labels from `GITHUB_TOKEN` start no workflow.
- **Skip rules have one owner.** `scope` decides: docs-only skips `unit` and `heavy`; core-only skips `heavy` without the `heavy` label. Other jobs never reclassify.
- **Code review is not a CI input.** Project rules and human merges enforce review. A PR's own `ci.yml` computes `pr-gate`, so changes here need human review.
- **Self-hosted runners run same-repository code only.** `scope` never sets `heavy_run` for a fork; nightly jobs run only on `schedule` or `workflow_dispatch`. Machine paths come from repository variables (`HEAVY_REPO_PATH`), never literals.
- **Least privilege per job.** The workflow grants `contents: read`; a job widens only what it writes. Actions are pinned to a full SHA with the version in a comment; Node comes from `.node-version`.
- **Nightly fails loudly.** Each lane keeps one issue: opened on failure, closed on recovery. A lane stops at its deadline and keeps a partial ledger. `release.yml` refuses to publish unless every nightly lane last passed.

## Verification

The `*-workflow.test.mjs` guards in [tests/guards](../tests/guards) pin triggers, permissions, the job graph and names; run `npm run check` and those guards. `schedule` and `push` triggers read only the default branch's copy: verify them after merge and record the run id in the PR.
