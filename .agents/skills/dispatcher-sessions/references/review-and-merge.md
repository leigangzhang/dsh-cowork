# Review and merge

See [SKILL.md](../SKILL.md) for delivery and authorization and [code-review](../../code-review/SKILL.md) for review method.

## Independent review

- Reuse the same independent read-only Codex review session across review batches and rounds. Check its identity and role before each dispatch. Exclude anyone who implemented or repaired the Task. A reviewer subagent still requires fresh context and read-only access.
- Give each new Task a full review. Bind the Task, base, head, diff SHA-256, reviewer identity and open findings to the current submission. Never carry a prior verdict into another Task or changed submission. If the reviewer participated in implementation or its role is unclear, stop and request an independent reviewer.
- The review session publishes its own verdict. A read-only reviewer that cannot post has the dispatcher repost it, and the repost body names the source: `转贴自 <会话 id>`.
- Check the review commit and marker head. Managed merges require the published marker and recorded pass.
- Review the current PR head and its merge-commit evidence; a read-only reviewer that cannot run a check declares a static review instead of claiming someone else's run.

## Review rounds and fixes

- Findings use P0–P3. P0/P1 block and their fixes require re-review. Name the previous reviewed head first and review `previousHead..head` for blockers and new problems.
- For unmanaged PRs, skip re-review after P2/P3-only fixes or behavior-preserving function splits for complexity or line limits. The dispatcher checks that diff and comments on the PR before merge. If CI requires a current-head marker, request a brief review of that diff.
- Batch fixes. Rerun owning checks for behavior changes and `npm run check:repo-rules` for docs or comments. Allow at most two repair rounds and hand off to the owner if blockers remain. If both rounds fail on the same class of problem, fix the design before any further repair.
- Diagnose gate failures without bypassing checks or repeating identical evidence. Amend an unsatisfiable contract with a recorded reason.

## Review routing

- Use Codex `gpt-6.2-sol` / `medium` for all Codex reviews, including high-sensitivity PRs. Pass the model and effort explicitly on every call.
- If Codex is unavailable, use `deepseek-v4-pro` / `low` off peak or `deepseek-flash` / `max` Monday–Friday UTC 01:00–04:00 and 06:00–10:00.
- On quota exhaustion, record the reported recovery time or estimate it as exhaustion time plus five hours. Check before each review dispatch. Once due, try Codex directly. If quota is still exhausted, fall back and update the recovery time.
- On a safety-classifier block, fall back directly to `deepseek-v4-pro` / `low` without rewording or retrying.
- Keep running reviews on their selected route. Record the actual model in `--model`.

## Merge handoff

Managed submissions need a published pass at the current head, including small fixes. Review only the changed lines for those fixes. See [Task commands](../assets/dispatcher.md#managed-tasks).

Apply [merge authorization](../SKILL.md#review-and-merge). The dispatcher verifies on the current head:

- `pr-gate` success and `gh pr view <n> --json mergeable,mergeStateStatus` reporting `MERGEABLE` and `CLEAN` for a managed merge.
- Independent `pass` on the current head, subject to the re-review rule above. A conflict-free sync PR needs green CI and no review. For a sync PR with conflicts, review only the resolutions.
- No unresolved P0/P1; each other finding has a recorded destination.
- No unapproved relaxation of a check, threshold, or baseline.

Use the [Task commands](../assets/dispatcher.md#managed-tasks) for managed merges and registration. For other PRs the dispatcher instructs the merge executor to run `gh pr merge <n> --merge --match-head-commit <sha>`. Reuse the Plan’s dedicated DSH merge session. DSH blocks merges from `【执行】` ([policy](../../../../src/domains/context/execution-policy.ts#L593), [guard](../../../../src/platform/execution-guard.ts#L230)). Codex executors may merge on instruction. Recheck on head changes. Never use `--auto` or admin. Record the merge commit in the dispatch log and verify it on the target, including `base-recheck` for `main`. Roll back through an authorized revert PR. Branch deletion, force push, and history rewrites are outside merge authorization.

Hand off to the owner for check deletions or relaxations, budget changes outside the [standing timeout approval](dispatch.md#approval-boundary), changes to `人工决策` rows in `docs/KNOWN_ISSUES.md`, or a verdict neither published by the reviewer nor attributed with `转贴自 <会话 id>`. High-sensitivity approvals still apply. The AgentTeam captain follows the same conditions and hands off to the dispatcher or owner if the execution guard refuses the merge.

## Failure and reporting

Report failed and unrun checks with commands, exit codes, and reasons. Follow the [retry limit](../../../../AGENTS.md#closing-the-gate), [failure triage](../../failure-triage/SKILL.md), and [report format](dispatch.md#dispatch-log-and-report).
