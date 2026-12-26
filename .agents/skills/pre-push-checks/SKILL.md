---
name: pre-push-checks
description: Use before pushing, opening or updating a PR, or claiming checks pass on a dsh-cowork branch, to select the smallest gate aggregate that covers the outgoing change
---

# Pre-push checks

Select evidence from the outgoing diff, not from habit. The full suite is not a universal local baseline; it is an explicit exception for broad or cross-cutting changes.

## When to use

Use this skill immediately before a commit that will be pushed, before marking a draft PR ready, and after a rebase or base update rewrites the reviewed range. Use the `code-review` skill when the task is to judge correctness rather than to choose and run evidence.

## How

1. **Order the work by the delivery protocol.** The order, its stop conditions, the waiting rule, and the parallel preconditions are owned by [dispatcher-sessions](../dispatcher-sessions/SKILL.md#rules-that-hold-in-every-mode); this skill only chooses the lanes and the evidence.
2. **Freeze the outgoing range.** Run `git status --short --branch`, verify the live PR base or parent branch, and fetch it. Run `npm run dev:change-scope -- --base <verified-base>`; account for committed, staged, unstaged, and untracked paths. After a base merge, rerun the scope and only the checks the combined diff invalidates; do not rewrite the branch merely to refresh CI.
3. **Name the invariant impact.** Map the changed paths to the affected invariant ids and journeys in [tests/acceptance/invariants.json](../../../tests/acceptance/invariants.json), or state that the change does not alter a product promise. Derive the required lanes from their `reach` and the owning surface. A release claim runs `npm run release:verify` against current evidence; a catalog change also runs `npm run check:invariant-delta -- --base <verified-base>`. Name every required lane that did not run instead of omitting it.
4. **Select the owning aggregate.** Map the paths through [tools/workflow.json](../../../tools/workflow.json): a `gates:<mode>` marker means run that aggregate, and a `gates:<mode>/<gate>` marker means the named gate inside it. The graph in [tools/gates/graph.mjs](../../../tools/gates/graph.mjs) owns the command list, so this skill never copies one. Use focused `node --test tests/<owning>.test.mjs` for a narrow test change, then the aggregate when the change crosses a behavior or coverage surface.
5. **Bound the evidence.** Delivery or merge on a source change runs `npm run gates -- pr --base <verified-base>` (it needs `dsh` and Chromium for the host channels); a narrow change may run the affected `gates:<mode>/<gate>` subset instead. Docs-only changes run `npm run check:repo-rules`. CI tests the PR merge commit (`refs/pull/N/merge`), and `base-recheck` re-adds `recheck` after `main` advances, so do not rewrite the branch.
6. **Keep the local lib current.** `lib/` is gitignored build output. After changing `src/`, rebuild before packaging or host smoke; a stale local `lib/` is not detected by source hashes. Do not treat a hand-written `lib` edit as equivalent to a build.
7. **Run the full local rehearsal only when it is justified.** Use it when the user explicitly asks, when diagnosing a CI failure, or when the change spans packaging, workflow, and runtime surfaces so widely that no narrower set is credible; then `npm run gates -- record` is the full rehearsal.
8. **Record evidence once, at the end.** Run `npm run evidence:record` only after the review and its fixes settle, on the clean final HEAD, and commit the evidence. Re-recording before the HEAD changes produces no new evidence; a later recording only covers a new HEAD and states why it was needed.
9. **Push safely.** Stage only the files owned by this change; scan the staged diff with `gitleaks protect --staged --redact --no-banner`. Keep secrets in `.env` and the environment, never in a command argument; stop using an output that may contain one and report it instead of repeating it. Do not use `--force`, `--force-with-lease`, or hook bypasses. After pushing, verify `git rev-parse HEAD` equals `git rev-parse origin/<branch>`.

### Focused coverage is diagnostic only

Test selection and coverage selection are two separate choices: `--test tests/<layer>/<module>/x.test.mjs` chooses which tests run, while `--test-coverage-include='src/<layer>/<module>/x.ts'` chooses which source files the report measures. A test that imports `src/**` needs `import '../../support/ts-hook.mjs'` before its dynamic imports. To inspect one changed module while iterating on Node 22.22.1:

```sh
node --experimental-test-coverage \
  --test-coverage-include='src/<layer>/<module>/x.ts' \
  --test tests/<layer>/<module>/x.test.mjs
```

This command is for diagnosis only. The owner map in [tools/coverage-map.json](../../../tools/coverage-map.json) and the 100% per-file line requirement are decided by the complete `npm run test:unit` through [scripts/lanes/test-coverage.mjs](../../../scripts/lanes/test-coverage.mjs); a focused run never replaces the required gate evidence. Do not use `--test-coverage-exclude`, lower `--test-coverage-lines`, or narrow the include to hide an uncovered affected file. Guard against an empty selection on Node 22.22.1: a quoted glob that matches no test file (`node --test 'none-*.test.mjs'`) exits 0 with `# tests 0`, `--test-name-pattern` with no match exits 0, and a `--test-coverage-include` that matches no file exits 0 with an empty 100% table; confirm the selected test count and that the coverage table names the intended source file.

### Prove an environment-specific failure

If a required local check fails before an ordinary push, stop and fix it or report the blocker; do not push and hope CI differs. When the failure looks environment-specific, record the exact command, failing test, and platform-specific mismatch, confirm the relevant non-platform evidence, and prefer fixing cross-platform nondeterminism when the check is required. Use [failure-triage](../failure-triage/SKILL.md) for the classification and smallest-topology reproduction rather than repeating its classes here. Bypass a local hook only when the user explicitly asks or agrees, and report exactly what failed and why CI is expected to differ.

### Diagnose a PR with no CI checks

When `gh pr checks` reports no checks and the Actions runs endpoint `/actions/runs?head_sha=<sha>` has `total_count: 0`, read mergeability before suspecting a dropped event or infrastructure:

```sh
gh pr view <number> --json mergeable,mergeStateStatus
```

GitHub creates no `pull_request` workflow runs while the PR is `CONFLICTING` or `DIRTY`; resolving the conflict is the only fix. Confirm the conflicting paths with `git merge-tree --write-tree HEAD origin/<base>` when the branch cannot be merged locally yet. Empty commits (`--allow-empty`), draft/ready toggles, and revert-and-restore pushes leave `total_count` at zero and add history without creating a run.

## Verification

- `npm run dev:change-scope -- --base <verified-base>` covers every outgoing path.
- The local checks ran before the affected lanes and before the PR; evidence was recorded once on the final HEAD, and any second recording names the HEAD change it covers.
- The affected invariants and journeys were named, or the change states that no product promise moves; every gate their `reach` requires either ran inside its aggregate or is listed as not run, and a release claim includes `npm run release:verify`.
- The selected commands ran once after the latest edit and their exit codes are recorded.
- Any focused coverage run is reported as diagnostic, with the source file and owning tests named, and the complete `npm run test:unit` result is still the gate evidence.
- An environment-specific failure names the exact command, failing test, platform mismatch, and non-platform evidence, or is reported as an unresolved blocker before pushing.
- Missing PR checks were diagnosed from mergeability and the Actions runs count before attributing them to infrastructure.
- Every wait longer than the [wait threshold](../dispatcher-sessions/SKILL.md#rules-that-hold-in-every-mode) used one background watch or a message handoff; no sleep polling ran.
- No full process command line was printed, and no secret reached a command argument or a kept output.
- `lib/` was rebuilt after the last `src/` edit when packaging or host smoke is claimed.
- `git status --short` contains only intended changes; staged files have no secrets.
- The final report names every check that did not run and why.

## Anti-patterns

- Running the full suite before every push “just in case.”
- Running an affected lane before the local checks, or recording evidence before the review and its fixes settle.
- Claiming a release from stale evidence or without `npm run release:verify`.
- Repeating a passing check because a commit or push follows.
- Polling a wait longer than the [wait threshold](../dispatcher-sessions/SKILL.md#rules-that-hold-in-every-mode) with `sleep` or repeated status checks instead of one background watch or a message handoff.
- Printing a full process command line or passing a secret as a command argument.
- Starting a parallel branch outside a wave of the current plan, or recording evidence before the previous step merged.
- Pushing while a red check is still explained only by the self-report.
- Editing `lib/` directly or claiming a test-host-smoke result without rebuilding after the last source edit.
- Using force, force-with-lease, or `--no-verify` to bypass a push problem.
- Treating a green local check as proof that the remote/CI matrix is green.
- Treating a focused coverage command as the owner-map or 100% per-file gate, or hiding an uncovered file with an exclude or lowered threshold.
- Pushing past an environment-specific failure without the requested command, mismatch, and non-platform evidence, or bypassing a hook without explicit user agreement.
- Pushing empty commits, toggling draft state, or revert-and-restore cycles to force CI on a conflicting PR.
