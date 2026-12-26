# Review and merge

Rules for independent review, review rounds, reviewer routing, and the merge handoff. Shared delivery rules and merge authorization live in [SKILL.md](../SKILL.md); caps, permissions, baseline sync, and host budget also live there. Review method belongs to [code-review](../../code-review/SKILL.md).

## Independent review

- The implementer never reviews its own change and never gives the final verdict. A reviewer subagent counts as independent when it has a fresh context and works read-only.
- The review session publishes its own verdict. A read-only reviewer that cannot post has the dispatcher repost it, and the repost body names the source: `转贴自 <会话 id>`.
- Use the reviewer's commit id and marker head as the record, not the turn status. `review-verdict:v2` is a local record, not a CI check; no gate reads it. A new commit needs a new verdict.
- Review the current PR head and its merge-commit evidence; a read-only reviewer that cannot run a check declares a static review instead of claiming someone else's run.

## Review rounds and fixes

- Findings use P0–P3; only P0 and P1 block. An incremental re-review scopes itself to the previous round's blocking items and newly introduced problems; name the previous reviewed head on its first line and review `previousHead..head`.
- Repair at most two rounds. If blockers remain after that, hand the PR to the owner. If both rounds fail on the same class of problem, fix the design before another repair.
- Batch findings into one repair. A behavior change restarts the owning verification and review; a comments-or-docs repair runs `npm run check:repo-rules` and returns to review.
- When a gate fails, decide whether the contract or the code is wrong; amend an unsatisfiable contract and record why, never bypass the gate or rerun identical evidence.

## Review routing

Prefer Codex for review: routine effort is medium, and high-sensitivity paths as listed in [Review and merge](../SKILL.md#review-and-merge) use high. If Codex is unavailable or its quota is exhausted, fall back to DeepSeek under its peak/off-peak route: off-peak `deepseek-v4-pro` at `high`, peak `deepseek-flash` at `max`, and a high-sensitivity PR may use Claude at peak. Peak hours are Monday–Friday UTC 01:00–04:00 and 06:00–10:00; all other hours are off-peak, and weekends, Chinese statutory holidays, and compensatory working weekends are off-peak throughout. Never switch to a costlier model automatically. The route is chosen at review start and does not change mid-review; an incremental review follows the same rule at its start. Record the actual model in the marker's `--model`.

## Merge handoff

A session may merge only under the authorization in [Review and merge](../SKILL.md#review-and-merge). Execution sessions and team members never merge. When a session merge is authorized, require all of these on the current head:

- `pr-gate` success (static, unit, and heavy as `scope` requires);
- an independent review verdict `pass` recorded on the current head; no P0/P1 finding remains unresolved, and every other finding has a recorded destination (an issue or follow-up task);
- `gh pr view <n> --json mergeable` reports `MERGEABLE`;
- compare the base against the change for any relaxed check, threshold, or baseline.

A new commit resets every condition. Wait for `pr-gate` on the final head, then merge with `gh pr merge --merge --match-head-commit <head>` (never `--auto`, never admin).

Hand the PR to the owner instead when it raises any budget, threshold, coverage floor, or score floor; deletes or relaxes a check; changes a `docs/KNOWN_ISSUES.md` row marked 人工决策; or its verdict was not published by the review session itself (a repost missing `转贴自 <会话 id>`). Without a named merge authorization or super-mode delegation, a merge is a manual owner action. A high-sensitivity PR needs the owner's separate approval, as [Review and merge](../SKILL.md#review-and-merge) defines.

The AgentTeam captain follows the same conditions. If the execution guard refuses the captain's merge, the captain hands the PR, head, and checks to the dispatcher or the owner and does not bypass the refusal.

Record the merge commit in the dispatch log and confirm the new `main` commit and the `base-recheck` run on `main`. Roll back by reverting the merge commit through a PR; never reset or rewrite pushed history. Nothing here authorizes branch deletion, a force push, or a revert of the merge.

## Failure and reporting

- A red gate is reported red: name the failing check, its command and exit code, and what was tried; never disable or weaken it, and never claim green.
- Diagnose a repeated identical failure with [failure-triage](../../failure-triage/SKILL.md); the root [AGENTS.md](../../../../AGENTS.md) hard rule owns the retry limit. An intermittent CI job rerun follows the same root rule.
- Report every check that did not run and why. The report path and stage format live in [references/dispatch.md](dispatch.md#dispatch-log-and-report).
