---
name: pre-push-checks
description: Use before pushing, opening or updating a PR, or claiming checks pass on a dsh-cowork branch, to select the smallest gate aggregate that covers the outgoing change
---

# Pre-push checks

Select evidence from the outgoing diff, not from habit. The full suite is not a universal local baseline; it is an explicit exception for broad or cross-cutting changes.

## When to use

Use this skill immediately before a commit that will be pushed, before marking a draft PR ready, and after a rebase or base update rewrites the reviewed range. Use the `code-review` skill when the task is to judge correctness rather than to choose and run evidence.

## How

1. **Order the work by the delivery protocol.** Static group → affected lanes → PR → independent review → fixes → one recording → delta confirmation is the only order, and the waiting and secret-hygiene rules ride with it: [docs/github-workflow.md](../../../docs/github-workflow.md#40-唯一交付顺序v04). This skill only chooses the lanes and the evidence. Parallel branches are allowed only inside a [PLAN-V0.4 §6.2](../../../docs/plan/v0.4/PLAN.md#62-波次与合并顺序) wave, with independent worktrees and the merge order from that section; the last merger records, and no new handoff file is written (PLAN-V0.4 §4.4).
2. **Freeze the outgoing range.** Run `git status --short --branch`, verify the live PR base or parent branch, and fetch it. Run `npm run change-scope -- --base <verified-base>`; account for committed, staged, unstaged, and untracked paths. After a base merge, rerun the scope and only the checks the combined diff invalidates; do not rewrite the branch merely to refresh CI.
3. **Name the invariant impact.** Map the changed paths to the affected invariant ids and journeys in [tests/acceptance/invariants.json](../../../tests/acceptance/invariants.json), or state that the change does not alter a product promise. Derive the required lanes from their `reach` and the owning surface. A release claim runs `npm run verify:release` against current evidence; a catalog change also runs `npm run invariant-delta -- --base <verified-base>`. Name every required lane that did not run instead of omitting it.
4. **Select the owning aggregate.** Map the paths through [tools/workflow.json](../../../tools/workflow.json): a `gates:<mode>` marker means run that aggregate, and a `gates:<mode>/<gate>` marker means the named gate inside it. The graph in [tools/gates/graph.mjs](../../../tools/gates/graph.mjs) owns the command list, so this skill never copies one. Use focused `node --test tests/<owning>.test.mjs` for a narrow test change, then the aggregate when the change crosses a behavior or coverage surface.
5. **Bound the evidence.** Delivery or merge on a source change runs `npm run gates -- pr --base <verified-base>` (it needs `dsh` and Chromium for the host channels); a narrow change may run the affected `gates:<mode>/<gate>` subset instead. Docs-only changes run `npm run check`. During the reduced-load window PLAN-V0.4 §6.4 replaces `pr` with the light set and names the paused lanes in `Not run`. `pre-merge` owns testing the current main's temporary merge result, not a branch rewrite.
6. **Keep the local lib current.** `lib/` is gitignored build output. After changing `src/`, rebuild before packaging or host smoke; a stale local `lib/` is not detected by source hashes. Do not treat a hand-written `lib` edit as equivalent to a build.
7. **Run the full local rehearsal only when it is justified.** Use it when the user explicitly asks, when diagnosing a CI failure, or when the change spans packaging, workflow, and runtime surfaces so widely that no narrower set is credible; then `npm run gates -- record` is the full rehearsal.
8. **Record evidence once, at the end.** Run `npm run evidence:record` only after the review and its fixes settle, on the clean final HEAD, and commit the evidence. Re-recording before the HEAD changes produces no new evidence; a later recording only covers a new HEAD and states why it was needed.
9. **Push safely.** Stage only the files owned by this change; scan the staged diff with `gitleaks protect --staged --redact --no-banner`. Keep secrets in `.env` and the environment, never in a command argument; stop using an output that may contain one and report it instead of repeating it. Do not use `--force`, `--force-with-lease`, or hook bypasses. After pushing, verify `git rev-parse HEAD` equals `git rev-parse origin/<branch>`.

## Verification

- `npm run change-scope -- --base <verified-base>` covers every outgoing path.
- The static group ran before the affected lanes and before the PR; evidence was recorded once on the final HEAD, and any second recording names the HEAD change it covers.
- The affected invariants and journeys were named, or the change states that no product promise moves; every gate their `reach` requires either ran inside its aggregate or is listed as not run, and a release claim includes `npm run verify:release`.
- The selected commands ran once after the latest edit and their exit codes are recorded.
- Every wait longer than the [§4.0 threshold](../../../docs/github-workflow.md#40-唯一交付顺序v04) used one background watch or a message handoff; no sleep polling ran.
- No full process command line was printed, and no secret reached a command argument or a kept output.
- `lib/` was rebuilt after the last `src/` edit when packaging or host smoke is claimed.
- `git status --short` contains only intended changes; staged files have no secrets.
- The final report names every check that did not run and why.

## Anti-patterns

- Running the full suite before every push “just in case.”
- Running an affected lane before the static group, or recording evidence before the review and its fixes settle.
- Claiming a release from stale evidence or without `npm run verify:release`.
- Repeating a passing check because a commit or push follows.
- Polling a wait longer than the §4.0 wait threshold with `sleep` or repeated status checks instead of one background watch or a message handoff.
- Printing a full process command line or passing a secret as a command argument.
- Starting a parallel branch outside a PLAN-V0.4 §6 wave, or recording evidence before the previous step merged.
- Pushing while a red check is still explained only by the self-report.
- Editing `lib/` directly or claiming a host-smoke result without rebuilding after the last source edit.
- Using force, force-with-lease, or `--no-verify` to bypass a push problem.
- Treating a green local check as proof that the remote/CI matrix is green.
