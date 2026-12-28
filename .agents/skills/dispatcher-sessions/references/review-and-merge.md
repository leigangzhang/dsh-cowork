# Review and merge

Rules for independent review, review rounds, reviewer routing, and the merge handoff. Shared delivery rules and merge authorization live in [SKILL.md](../SKILL.md); caps, permissions, baseline sync, and host budget also live there. Review method belongs to [code-review](../../code-review/SKILL.md).

## Independent review

- The implementer never reviews its own change and never gives the final verdict. A reviewer subagent counts as independent when it has a fresh context and works read-only.
- The review session publishes its own verdict. A read-only reviewer that cannot post has the dispatcher repost it, and the repost body names the source: `转贴自 <会话 id>`.
- Use the reviewer's commit id and marker head as the record, not the turn status. `review-verdict:v2` is currently a local record; no workflow gate reads it. Apply the re-review rules below.
- Review the current PR head and its merge-commit evidence; a read-only reviewer that cannot run a check declares a static review instead of claiming someone else's run.

## Review rounds and fixes

- Findings use P0–P3. P0/P1 block and their fixes require re-review. Name the previous reviewed head first and review `previousHead..head` for blockers and new problems.
- Skip re-review after P2/P3-only fixes or behavior-preserving function splits for complexity or line limits. The dispatcher checks that diff and comments on the PR before merge. If CI requires a current-head marker, commission a brief review of that diff only.
- Batch fixes. Rerun owning checks for behavior changes and `npm run check:repo-rules` for docs or comments. Allow at most two repair rounds and hand off to the owner if blockers remain. If both rounds fail on the same class of problem, fix the design before any further repair.
- Diagnose gate failures without bypassing checks or repeating identical evidence. Amend an unsatisfiable contract with a recorded reason.

## Review routing

- Use Codex `gpt-6.2-sol` / `medium` for all Codex reviews, including high-sensitivity PRs. Pass the model and effort explicitly on every call.
- If Codex is unavailable, use `deepseek-v4-pro` / `low` off peak or `deepseek-flash` / `max` Monday–Friday UTC 01:00–04:00 and 06:00–10:00.
- On quota exhaustion, record the reported recovery time or estimate it as exhaustion time plus five hours. Check before each review dispatch. Once due, try Codex directly. If quota is still exhausted, fall back and update the recovery time.
- On a safety-classifier block, fall back directly to `deepseek-v4-pro` / `low` without rewording or retrying.
- Keep running reviews on their selected route. Record the actual model in `--model`.

## Merge handoff

Apply [merge authorization](../SKILL.md#review-and-merge). The dispatcher verifies on the current head:

- `pr-gate` success and `gh pr view <n> --json mergeable` reporting `MERGEABLE`.
- Independent `pass` on the current head, subject to the re-review rule above. A conflict-free sync PR needs green CI and no review. For a sync PR with conflicts, review only the resolutions.
- No unresolved P0/P1; each other finding has a recorded destination.
- No unapproved relaxation of a check, threshold, or baseline.

After those checks, the dispatcher instructs the merge executor to run `gh pr merge <n> --merge --match-head-commit <sha>`. For DSH Tasks, reuse the Plan’s single dedicated merge session outside `【执行】`. The DSH guard hard-denies merges from `【执行】` sessions ([policy](../../../../src/domains/context/execution-policy.ts#L593), [guard](../../../../src/platform/execution-guard.ts#L230)). For Codex Tasks, the executor thread may run the command on the dispatcher’s instruction. The DSH guard does not apply to Codex threads. Recheck on head changes. Never use `--auto` or admin. Record the merge commit in the dispatch log and verify it on the target, including `base-recheck` for `main`. Roll back through an authorized revert PR. Branch deletion, force push, and history rewrites are outside merge authorization.

Hand off to the owner for check deletions or relaxations, budget changes outside the [standing timeout approval](dispatch.md#approval-boundary), changes to 人工决策 rows in `docs/KNOWN_ISSUES.md`, or a verdict neither published by the reviewer nor attributed with `转贴自 <会话 id>`. High-sensitivity approvals still apply. The AgentTeam captain follows the same conditions and hands off to the dispatcher or owner if the execution guard refuses the merge.

## Failure and reporting

Report failed and unrun checks with commands, exit codes, and reasons. Follow the [retry limit](../../../../AGENTS.md#closing-the-gate), [failure triage](../../failure-triage/SKILL.md), and [report format](dispatch.md#dispatch-log-and-report).
