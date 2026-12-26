---
name: code-review
description: Use when reviewing a dsh-cowork change, preparing a PR, selecting pre-push evidence, or judging whether review findings are fixed
---

# Code review for dsh-cowork

Review against the owning requirements and evidence, not against memory of the rules. One substantiated blocker is more useful than a list of style nits.

## When to use

Use before approving or rejecting a change, before opening or updating a PR, before pushing a branch whose evidence is incomplete, and when deciding whether a review finding is fixed or declined. For AgentTeams work, this procedure supplies the reviewer's method; [docs/agent-teams.md](../../../docs/agent-teams.md) still owns the DAG, verdict, worktree, and delivery rules.

## How

1. **Freeze the review range.** Run `git status --short --branch`, verify the live base ref from the PR or parent branch, and fetch it. Run `npm run dev:change-scope -- --base <verified-base>`; use the committed, staged, unstaged, and untracked groups together. Re-run after a retarget, merge, or base update, and rerun only checks invalidated by that change. A review subagent receives only the diff range (`git diff <base>..<head> --stat` plus the files to read closely), the stage digest path, and the owning requirement section; it queries with `rg` instead of exploring whole layers, follows the same reading discipline, and targets a peak context of about 200k. The full brief is the「评审说明」in [stages/TEMPLATE.md](../dispatcher-sessions/assets/stages/TEMPLATE.md).
2. **Read the requirements before the diff.** Start from the [root AGENTS.md](../../../AGENTS.md) entry that names the current version's scope and acceptance criteria, and read those requirements before the diff; a closed version is history. Map changed paths through [tools/workflow.json](../../../tools/workflow.json); read [docs/testing.md](../../../docs/testing.md), the relevant guide or decision record, and the current requirement sections they own. Open the implementation and enough callers to understand the data flow. A review subagent keeps the scope from step 1. For a `src/client/**` change, the rendered code is as-is and the current feature design record (when present) owns design intent; a frozen plan's interface paragraphs are history and never the source of an acceptance claim.
3. **Review in priority order.** Check correctness, lifecycle and concurrency, failure and cleanup, security boundaries, persisted/wire compatibility, model-visible prompts and tool schemas, bounds, packaging, tests, and documentation. Judge simplifications by removed maintenance cost and preserved behavior, not by line count.
4. **Verify the evidence.** A test must fail for the regression it claims to pin and assert external state, not the implementation's self-report. Check negative controls, resource ownership, teardown, source/lib synchronization, and the real entry path where the change touches packaging or plugin loading. Coverage discovery belongs to `npm run check:repo-rules` and `npm run coverage:gaps -- --base <verified-base>`; review judges whether a named scenario would fail for the bug it claims to cover, which boundary it mocks, and which lanes did not run. Do not repeat an issue that a green owning gate already proves.
   - **UI evidence is part of the evidence set.** A range that renders differently must carry a real `npm run test:browser` result (command, exit code, scenario count) and a review of the affected runtime states. Select the smallest impact-based scope in [review.md](../client-ui-review/references/review.md); a local copy change does not owe a fixed screenshot matrix, while shared controls and page layout changes require their affected consumers and states. A missing required check or an uninspected required scene is a finding; unit tests or a green `check` are not visual evidence. A design-render PNG passed as as-is or before evidence is a finding. The UI method lives in [client-ui-review](../client-ui-review/SKILL.md).
5. **Report findings.** Each finding names a relative `path:line`, the affected behavior, the evidence, and the required fix. Separate blockers from suggestions; use a change-level comment for cross-cutting architecture or scope. Verify each claim before replying to a review thread.
6. **Keep review independent.** The implementer must not be the final reviewer of their own change. Review/requirements tasks pass only with `verdict=pass`; `needs_revision` and `reject` carry findings. Batch low-risk findings into one repair, and restart the owning gate if a repair changes behavior.
7. **Post the verdict at the reviewed head.** The review session publishes its own verdict. A read-only reviewer whose session cannot post has the dispatcher repost it, and that body names the source: `转贴自 <会话 id>`. CI does not consume review verdicts: merging is a manual maintainer action after `pr-gate` (static, unit, and heavy as `scope` requires) is green and the current head has been reviewed. Submit a review comment with `gh pr review <n> --comment --body-file <file>`. Generate the local review marker instead of computing the reviewed identity by hand: from a clean worktree, run `npm run dev:review-marker -- --base <verified-base> --verdict <pass|needs_revision|reject> --model <model>` (npm prints its own run header first; the marker is the single line starting with `<!-- review-verdict:v2`; add `--reviewer human` for a human verdict). The command refuses staged, unstaged, or untracked changes, and it prints exactly one `<!-- review-verdict:v2 head=… base=… diffSha=… verdict=… reviewer=… model=… -->` line carrying the merge base of `--base` and `HEAD` plus the SHA-256 of the binary diff. Paste that line verbatim as the first line of the review body; do not edit or recompute its fields. The marker is a local record of the reviewed identity, not a CI check; no workflow gate reads it. Do not use `--approve`: a single-account repository cannot approve its own PR. A base advance does not require re-review when the head and reviewed paths are unchanged; conflict resolution or a new head does. When a base advance changes reviewed paths, merge current main into the PR branch and review the new head.

**Reviewer route.** The dispatcher picks the reviewer model and reasoning effort at review start by the time-window route in [dispatcher.md §四「评审路由」](../dispatcher-sessions/assets/dispatcher.md#评审路由). Only an explicit request changes the route, and the verdict marker records the model actually used (`--model <model>`).

### Code health checklist

Run this after the priority pass, before passing the change. A finding here is as real as a correctness finding when it names a concrete path or a missing control.

- **Lifecycle:** does a dev-only, temporary, or compatibility module have an owner, a retirement trigger, and the test or KI that retires it?
- **Legacy path:** is the adapter on a read path or on control/write? Removing it must migrate the role or transaction model, not just delete a reader.
- **Transactions and delivery:** does the design state what is guaranteed and what is not? Is a compensating failure observable? Is the shared thing an attempt/retry or a state/ledger?
- **Host boundary:** is a missing host capability handled with a budget and a KI, rather than a fake abstraction or a skipped check?
- **Structural migration:** is there a proposed record with target tree, import direction, phases, rollback, and the test-discovery change before any move?
- **Test split:** did the test and assertion counts actually stay the same, or were assertions copied to pad the split?
- **Model text:** did persona, tool description, and error text follow the tool or preset change?
- **Invariant and release evidence:** does the change name the affected invariant ids and journeys, or state that no product promise moves? Do the lanes their `reach` requires and their negative controls exist, and are unrun lanes named? For a release claim, did `npm run release:verify` pass on current evidence? A critical/high invariant that is not `holds`, a missing blocking lane, or a medium/low row without an owner and exit path is a finding.
- **Test gaps and mutation:** for a change to tests, `tools/mutation-baseline.json`, or a gap exception, apply [test-gaps](../test-gaps/SKILL.md) as the reviewer: apply a sample of the targeted mutants yourself and confirm each new test fails; read every new equivalent entry against its category in [tests/mutation.md](../../../tests/mutation.md) and treat a crash-only, race-only, platform-dependent, or hard-fixture reason as a finding; confirm floors were set by `--floors-from` from a full-scope ledger whose timeouts were rechecked. Record yourself, not the author, in `reviewedBy` only after that reading.
- **Check-system rules:** read [docs/checks.md](../../../docs/checks.md) for the change; flag a PR that mixes behavior, structure, and naming (one dimension per PR), a gate id change without re-recorded `release.json`, an edit to a frozen version record that changes conclusions rather than only link targets, or a new check rule whose guard is not in the same PR.
- **Doc links:** do current docs point at existing files, and did historical records only change link targets, not conclusions?
- **UI evidence:** for a rendered `src/client/**` range, is there a `test:browser` run at the reviewed head and evidence from the impact-based scope in [review.md](../client-ui-review/references/review.md)? Does the finding list separate checked-clean, defect, and not-checked, and is every required missing scene named with a reason?
- **New complexity findings are zero:** run `npm run --silent dev:fallow-audit -- --base <verified-base> --format json` and read `attribution.complexity_introduced` and `attribution.complexity_worsened`; both must be `0`. The CLI exit code is a coarse aggregate: a finding in a test file is demoted to warn and does not gate the exit code even though it stays in the counters, so cite the two counters, not the exit code. Locally `npm run gates -- quick|pr --base <verified-base>` runs the same `fallow-gate.mjs` judgement as the blocking `code-health` lane: with measured coverage a non-zero counter fails the gate; without coverage it warns and names `npm run test:unit`, so a non-zero counter is still a finding here.
- **Dead or duplicated surface:** run `npx fallow dead-code --unused-types`; a new type export with no consumer, a duplicate value/type name, or an unowned `tools/*.mjs` is a finding. Keep `npm run dev:fallow-health` at zero new findings: the baseline is reviewed existing state, not a waiver, and `npm run dev:fallow-audit -- --base <verified-base>` also reports introduced and worsened duplication and dead code. A refresh is a separate maintenance PR naming the pinned CLI version and HEAD and reviewing each added entry; never refresh it inside a feature or cleanup PR.

## Verification

- Run `npm run dev:change-scope -- --base <verified-base>` and confirm all four path groups are accounted for.
- Run `npm run check:repo-rules`; for a skill or workflow change also run `npm run check:rules-self-test`.
- For a code change with `.fallowrc.jsonc` present, run `npm run dev:fallow-audit -- --base <verified-base>` and confirm no introduced or worsened clone group or complexity finding; confirm `npm run dev:fallow-health` reports zero new findings. The CLI version is pinned by `package.json`'s `devDependencies.fallow`; name it in the report.
- Select the narrowest tests from `tools/workflow.json`. For a behavior change, run `npm run test:unit`, `npm run build`, and `npm run test:host-smoke`; for delivery or a browser change add `npm run coverage:layered -- --base <verified-base>`. For a docs-only change, run `npm run check:repo-rules`.
- For `src/client/**`, run `npm run test:browser` yourself or confirm its recorded result at the reviewed head, and check the affected runtime states against the impact-based scope in [review.md](../client-ui-review/references/review.md). A missing required lane or an uninspected required state is a finding.
- Confirm the change names affected invariants/journeys, the lanes that ran and did not, and the `release:verify` result when a release is claimed.
- Confirm the final report states commands and results, including checks that did not run.
- After posting a review verdict, confirm `pr-gate` succeeds on the reviewed head's current merge commit; after a `main` push, `base-recheck` re-adds `recheck` to rerun it. A new commit or conflict resolution invalidates the review; a base advance alone does not.
- For a PR, use [pr-description](../pr-description/SKILL.md) to write the Motivation / Changes / Testing / Evidence structure with test design, actual test entries, unrun checks, and reviewable evidence.

## Anti-patterns

- Reviewing from memory or reading the diff before the owning requirements.
- Reporting only style nits while missing a lifecycle, cleanup, security, or compatibility defect.
- Trusting an agent's summary instead of re-reading the file, state, or command output.
- Ignoring untracked or unstaged paths because the PR branch is clean.
- Using review to enumerate coverage gaps instead of reading the owning check and gap report.
- Rewriting or weakening a test to make a review pass.
- Passing a change whose temporary surface has no retirement trigger, or whose legacy adapter was removed without migrating the control path it still served.
- Letting the implementer give the final verdict on their own change.
- Refreshing the health baseline inside a feature or cleanup PR, or clearing a finding by lowering a threshold or adding an ignore entry.
- Running the full suite reflexively instead of selecting the owning evidence.
- Passing a rendered `src/client/**` change on unit tests or a green `check` alone, or accepting “screenshots attached” without checking the affected states in [review.md](../client-ui-review/references/review.md).
- Passing a release claim whose evidence is stale, whose blocking lane is missing, or whose critical/high invariant is explained only by prose.
- Treating a frozen plan's interface paragraphs as the current UI requirement and asking for code to be reverted to them.
