---
name: code-review
description: Use when reviewing a dsh-cowork change, preparing a PR, selecting pre-push evidence, or judging whether review findings are fixed
---

# Code review for dsh-cowork

Review against the owning requirements and evidence, not against memory of the rules. One substantiated blocker is more useful than a list of style nits.

## When to use

Use before approving or rejecting a change, before opening or updating a PR, before pushing a branch whose evidence is incomplete, and when deciding whether a review finding is fixed or declined. For AgentTeams work, this procedure supplies the reviewer's method; [docs/agent-teams.md](../../../docs/agent-teams.md) still owns the DAG, verdict, worktree, and delivery rules.

## How

1. **Freeze the review range.** Run `git status --short --branch`, verify the live base ref from the PR or parent branch, and fetch it. Run `npm run change-scope -- --base <verified-base>`; use the committed, staged, unstaged, and untracked groups together. Re-run after a retarget, merge, or base update, and rerun only checks invalidated by that change.
2. **Read the requirements before the diff.** Map changed paths through [tools/workflow.json](../../../tools/workflow.json) and read the owning sections of [docs/PLAN-V0.2.md](../../../docs/PLAN-V0.2.md), [docs/testing.md](../../../docs/testing.md), and the relevant guide or decision record. Open the implementation and enough callers to understand the data flow. For a `src/client/**` change, the owning requirements are the code and `docs/design/<feature>/`, not PLAN-V0.2's interface paragraphs: PLAN-V0.2 owns scope and milestones and is history for UI, so it is never the source of an acceptance claim.
3. **Review in priority order.** Check correctness, lifecycle and concurrency, failure and cleanup, security boundaries, persisted/wire compatibility, model-visible prompts and tool schemas, bounds, packaging, tests, and documentation. Judge simplifications by removed maintenance cost and preserved behavior, not by line count.
4. **Verify the evidence.** A test must fail for the regression it claims to pin and assert external state, not the implementation's self-report. Check negative controls, resource ownership, teardown, source/lib synchronization, and the real entry path where the change touches packaging or plugin loading. Coverage discovery belongs to `npm run check` and `npm run coverage:gaps -- --base <verified-base>`; review judges whether a named scenario would fail for the bug it claims to cover, which boundary it mocks, and which lanes did not run. Do not repeat an issue that a green owning gate already proves.
   - **UI evidence is part of the evidence set.** A range that renders differently must carry a real `npm run test:browser` result (command, exit code, scenario count) and a review of the affected runtime states. Select the smallest impact-based scope in [review.md](../../../docs/ui/review.md); a local copy change does not owe a fixed screenshot matrix, while shared controls and page layout changes require their affected consumers and states. A missing required check or an uninspected required scene is a finding; unit tests or a green `check` are not visual evidence. A design-render PNG passed as as-is or before evidence is a finding. The UI method lives in [client-ui-ux](../client-ui-ux/SKILL.md).
5. **Report findings.** Each finding names a relative `path:line`, the affected behavior, the evidence, and the required fix. Separate blockers from suggestions; use a change-level comment for cross-cutting architecture or scope. Verify each claim before replying to a review thread.
6. **Keep review independent.** The implementer must not be the final reviewer of their own change. Review/requirements tasks pass only with `verdict=pass`; `needs_revision` and `reject` carry findings. Batch low-risk findings into one repair, and restart the owning gate if a repair changes behavior.
7. **Post the verdict at the reviewed head.** Only after `pr-gate` is green, submit a review comment with `gh pr review <n> --comment --body-file <file>`. Compute the reviewed identity from the live refs: `base=$(git merge-base origin/main HEAD)`, `diffSha=$(git -c diff.algorithm=myers diff --binary --no-ext-diff --no-textconv "$base"..HEAD | shasum -a 256 | awk '{print $1}')`. The body must contain `<!-- review-verdict:v2 head=<40-char head> base=<40-char base> diffSha=<64-char sha256> verdict=pass reviewer=agentteam model=<model> -->`; use `reviewer=human` for a human verdict. Do not use `--approve`: a single-account repository cannot approve its own PR, and the derived gate is the enforcing check. A base advance does not require re-review when the head and reviewed paths are unchanged; conflict resolution or a new head does. If the derived gate reports reviewed-path overlap, merge current main into the PR branch and review the new head; recheck alone cannot clear that gate.

### Invariant checklist

Run this in the priority pass for any behavior change. Product promises live in [tests/acceptance/invariants.json](../../../tests/acceptance/invariants.json); the framework rules are in [the invariant-first verification record](../../../.agents/notes/proposed/testing/2026-11-30-invariant-first-verification.md).

- **Which invariants does this change affect?** Look for ids in the proposal's `## 涉及的不变量`, the PR description, and the acceptance criteria. An id the catalog does not declare is a finding: `npm run check` rejects unknown ids in proposal records everywhere and, in CI, in the pull-request title and body; a local run reads proposals only, so a green local check does not clear the PR text.
- **Do their checks run in the `default` environment?** Each check names its `env`; a promise proved only in a deviating environment is not proved for a first-time user, so a `default`-environment check must remain for every promise the change touches.
- **Is a test still guarding a design this change overturns?** When that design caused the bug, rewriting or deleting the old test is part of the change, not a follow-up. Name the test that still asserts the old policy.

### Code health checklist

Run this after the priority pass, before passing the change. A finding here is as real as a correctness finding when it names a concrete path or a missing control.

- **Lifecycle:** does a dev-only, temporary, or compatibility module have an owner, a retirement trigger, and the test or KI that retires it?
- **Legacy path:** is the adapter on a read path or on control/write? Removing it must migrate the role or transaction model, not just delete a reader.
- **Transactions and delivery:** does the design state what is guaranteed and what is not? Is a compensating failure observable? Is the shared thing an attempt/retry or a state/ledger?
- **Host boundary:** is a missing host capability handled with a budget and a KI, rather than a fake abstraction or a skipped check?
- **Structural migration:** is there a proposed record with target tree, import direction, phases, rollback, and the test-discovery change before any move?
- **Test split:** did the test and assertion counts actually stay the same, or were assertions copied to pad the split?
- **Model text:** did persona, tool description, and error text follow the tool or preset change?
- **Doc links:** do current docs point at existing files, and did historical records only change link targets, not conclusions?
- **UI evidence:** for a rendered `src/client/**` range, is there a `test:browser` run at the reviewed head and evidence from the impact-based scope in [review.md](../../../docs/ui/review.md)? Does the finding list separate checked-clean, defect, and not-checked, and is every required missing scene named with a reason?
- **Dead or duplicated surface:** run `npx fallow dead-code --unused-types`; a new type export with no consumer, a duplicate value/type name, or an unowned `tools/*.mjs` is a finding. Keep `npm run fallow:health` at zero new findings: the baseline is reviewed existing state, not a waiver, and `npm run fallow:audit -- --base <verified-base>` gates introduced and worsened complexity, duplication, and dead code. The PR `code-health` job also asserts `complexity_introduced` and `complexity_worsened` are both 0 from the JSON report, because the CLI exit code alone can miss a warn-level line-count regression. A refresh is a separate maintenance PR naming the pinned CLI version and HEAD and reviewing each added entry; never refresh it inside a feature or cleanup PR.

## Verification

- Run `npm run change-scope -- --base <verified-base>` and confirm all four path groups are accounted for.
- For a change that adds or changes a user-facing promise, confirm the proposal and PR name only declared invariant ids and that the catalog has a `default`-environment check for each promise the change touches.
- Run `npm run check`; for a skill or workflow change also run `npm run check:self-test`.
- For a code change with `.fallowrc.jsonc` present, run `npm run fallow:audit -- --base <verified-base>` and confirm no introduced or worsened clone group or complexity finding; confirm `npm run fallow:health` reports zero new findings. The CLI version is pinned by `package.json`'s `devDependencies.fallow`; name it in the report.
- Select the narrowest tests from `tools/workflow.json`. For a behavior change, run `npm run test:coverage`, `npm run build`, and `npm run test:host-smoke`; for delivery or a browser change add `npm run test:coverage:layered -- --base <verified-base>`. For a docs-only change, run `npm run check`.
- For `src/client/**`, run `npm run test:browser` yourself or confirm its recorded result at the reviewed head, and check the affected runtime states against the impact-based scope in [review.md](../../../docs/ui/review.md). A missing required lane or an uninspected required state is a finding.
- Confirm the final report states commands and results, including checks that did not run.
- After posting a review verdict, confirm `pre-merge` succeeds for the current main and the derived gate recomputes on the reviewed head. A new commit or conflict resolution invalidates the review; a base advance alone does not.
- For a PR, use [pr-description](../pr-description/SKILL.md) to write the Motivation / Changes / Testing / Evidence structure with test design, actual test entries, unrun checks, and reviewable evidence.

## Anti-patterns

- Reviewing from memory or reading the diff before the owning requirements.
- Reviewing a behavior change without naming the invariants it affects, or accepting an id the catalog does not declare.
- Reporting only style nits while missing a lifecycle, cleanup, security, or compatibility defect.
- Trusting an agent's summary instead of re-reading the file, state, or command output.
- Ignoring untracked or unstaged paths because the PR branch is clean.
- Using review to enumerate coverage gaps instead of reading the owning check and gap report.
- Rewriting or weakening a test to make a review pass.
- Passing a change whose temporary surface has no retirement trigger, or whose legacy adapter was removed without migrating the control path it still served.
- Letting the implementer give the final verdict on their own change.
- Refreshing the health baseline inside a feature or cleanup PR, or clearing a finding by lowering a threshold or adding an ignore entry.
- Running the full suite reflexively instead of selecting the owning evidence.
- Passing a rendered `src/client/**` change on unit tests or a green `check` alone, or accepting “screenshots attached” without checking the affected states in [review.md](../../../docs/ui/review.md).
- Treating PLAN-V0.2's interface paragraphs as the current UI requirement and asking for code to be reverted to them.
