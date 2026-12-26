---
name: dispatcher-sessions
description: Use when a dispatcher session creates, tracks, approves, or merges work in fresh DSH execution sessions, or when a stage report must be verified before the next stage or a merge.
---

# Dispatcher sessions

A dispatcher runs one stage after another in fresh top-level DSH sessions. It owns the plan, the user conversation, the authorization, and which stage runs next; it never writes code and never reads a full transcript. The mode contract, caps, and shared rules are in [docs/agent-teams.md](../../../docs/agent-teams.md#dispatcher-and-execution-sessions); the executable prompt is [.agents/skills/dispatcher-sessions/assets/dispatcher.md](assets/dispatcher.md), which owns the summary budget, model/effort rules, and the per-stage metrics in [§八「调度日志」](assets/dispatcher.md#调度日志); the stage fields live in [.agents/skills/dispatcher-sessions/assets/stages/TEMPLATE.md](assets/stages/TEMPLATE.md).

## When to use

- Work spans several stages or longer than one context window, and the user is not present for every step.
- A stage report must be checked against the repository before the next stage or a merge.
- Do not use it for one PR that fits a single session, or for independent write or review lines that an AgentTeam should own.

## How

### Create one session per stage

- Create a normal top-level session with `cwd` set to the project root containing `.git`, never to a worktree, and `agentPreset: "cordis"`. A worktree sets the session's file-sandbox boundary outside the parent `.git`, so every git write needs a danger-full-access approval; the project root keeps git inside the workspace and the stage task names the worktree to `cd` into.
- Put the branch, base commit, worktree path, required reading, pre-authorized actions, completion check, and report format in the stage task. Fill the template; do not restate the root `AGENTS.md` rules.
- Verify the new session is top-level (no `parentSessionId`, no `subagent` origin) and its `cwd` is the project root. Title it immediately with `node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs rename <WS> <sessionId> '【执行】<stage id> <name>'`: only the `【执行】` title marker selects the second cap pair; the stage id is separate and only feeds the runtime line. One stage per session; at 450k the stage writes a handoff, at 500k it stops. The dispatcher's own session keeps 300k/400k.
- The marker is a coordination boundary, not an authorization boundary: only the dispatcher renames a stage session. A session renaming itself to `【执行】…` is out of scope; detect it by comparing the current title with the title the dispatcher recorded for that stage, roll back by renaming to `<stage id> …` and treating the session as 300k/400k, and record the drift in the dispatch log.

### Dispatch and track

- Deliver the stage with `prompt`; `accepted: true` is the dispatch, not the result.
- Observe with `.agents/skills/dispatcher-sessions/scripts/event-watch.mjs`, which wakes the dispatcher only on a new `turn/end`, a pending approval, 20 minutes without an event, or context at 450k/500k (`context-450k`/`context-500k`). Until the host offers a session event subscription it is a bounded poller; use `inspect` only at a stage boundary, and never `sleep` polling or a full transcript read.
- `event-watch` exits 3 on a transient inspector error (`Promise was collected`, `Runtime.queryObjects timed out`); wrap it in a bounded retry (10 × 20s) and never read that exit as a finished stage. A host restart changes the WS and can leave a session unable to answer `permission`: rediscover the host, open a new session for the same stage, and log the old one `archived`.
- Give each stage its own worktree under `.dsh-cowork/worktrees/<stage>` with `node_modules` symlinked to the project root, so parallel stages never share a checkout.
- At the stage boundary check the report against the repository: `git log`/`git status`, the PR state and head, `gh pr checks`, the gate status, and the review marker head. A stage report is evidence, not fact.

### Parallel waves

When one wave runs stages in parallel, keep review and merge serial in the plan's merge order:

- Each later stage stops when its PR is open and `pr-gate` is green — **before code review**, not after. It waits for the earlier PRs to merge, so a review never lands on a head that a conflict resolution or a base sync will replace.
- Review and merge one PR at a time in the documented order. A verdict binds one head; resolving conflicts or syncing the branch after a merge creates a new head and needs its own verdict.
- A later round on the same PR is an **incremental** review: name the previous reviewed head on the first line and scope the review to `previousHead..head`.
- A base advance without a conflict is not a re-review; see [Baseline sync and delta review](#baseline-sync-and-delta-review). Only reviewed-path overlap needs `git merge origin/main` and a delta review at the new head.

### Message delivery: queue or steer

`prompt` writes `mode: 'queue'`: the text runs as a **new turn after the current one ends**, so it cannot stop work already running. `mode: 'steer'` injects into the **running turn** and is handled at the next model step; it does not abort a tool call in flight.

| | `queue` | `steer` |
|---|---|---|
| Arrives | next turn | next model step of the current turn |
| Stops current work | no | changes the next step |
| Several messages | one turn each, may repeat an action | merged into the running turn |
| Use for | a new stage, routine follow-ups | stop-and-hand-over at 450k/500k, correction, "stop now" |

Dispatch stage work with `queue`; use `steer` when the session must stop or hand over now, and delete stale queued items first (`updateQueue {action: remove}` on each `next-turn` item) so they cannot start a fresh turn after the stop.

### Approval boundary

The dispatcher is the first approver; the owner receives only exceptions. This is the rule that keeps routine work moving without turning every tool call into a human decision.

The dispatcher may decide alone only when all of these hold:

- the action is listed in the stage task's pre-authorized actions;
- it is scoped to the stage's own worktree, branch, or PR;
- it is reversible (file edits, commits, push to the agent branch, PR create/edit, review comment, read-only checks, removing the session's own temporary worktree by its exact path);
- it carries no secret or personal data, and it is not a merge.

The dispatcher must stop and ask the owner when the action is outside that list, or is destructive or irreversible: deleting shared directories or any path outside the session's own worktree, `rm -rf`, force push or history rewrite, merging, changing live profile, switches, queues or other machine configuration, using credentials, or broadening the command to make a failure go away. Quote the exact command and scope, say what is at risk, and offer the narrow alternative.

Before either decision, if a proposed command is broader than the task, ask the execution session to narrow it to exact paths. Never approve a wider command to unblock a session, and never treat the owner's approval of one action as a retry, a wider scope, or a merge.

The host currently has no API for one session to answer another session's approval prompt. "Self-approval" here is a first-pass decision and a message to the execution session, not a UI click; pre-authorization and narrow commands are what remove the prompt. A pending host approval is still the owner's action. A host-level answerer is future work (K6); the dispatcher must not bypass the UI by editing state.

### Permission modes

Every mode defaults to `workspace-write` with approval `ask`. Super mode is `danger-full-access` with approval `never`: `danger-full-access` removes the file sandbox and `never` removes host approval prompts, so only the plugin's execution-point refusals and the task text constrain the session. That is two text-level constraints, not a boundary: the mode never widens what the task authorized.

- Single session: the owner types `/permission danger-full-access`; record the reason, the exact scope, and how to switch back.
- Dispatcher: `node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs permission <WS> <sessionId> danger-full-access <dispatcher session id>`, then read `permissions.currentValue` back and require the requested preset; a mismatch fails the call with exit 3. The host sequence is create with the project-root `cwd` → `permissionPresets.apply` → projection readback → `prompt`, so the stage's first tool call already runs under the mode.
- AgentTeam: do not use super mode. The captain and members run under `workspace-write`; `danger-full-access` inheritance to delegated children and the PC15 member refusal are expected but unverified until a real member session records them (C6). Never set each member separately.

Rules: the task must name the out-of-scope paths and commands, the stage it covers, and its end condition. Super mode never covers a merge, deleting a shared directory or `rm -rf`, credentials, or broadening a command to unblock a session — the execution guard refuses those at the tool call, and the refusal names the dispatcher as the alternative. At the stage end, switch back with `permission <WS> <sessionId> workspace-write <caller>`; when the session is closed instead, record it with `permission <WS> <sessionId> archived <caller>`, which writes only the log line. Every call appends one line to `.dsh-cowork/orchestration/permission-log.jsonl` (time, session id, title, previous value, new value, stage id, caller), and the closeout check fails when a session the run lists still ends at `danger-full-access`.

### Baseline sync and delta review

- A base advance is not a re-review. When `main` moves, compare the reviewed paths with `main`'s new hunks: no shared path and no conflict → recheck the unchanged head (rerun the affected checks and let `pr-gate` re-evaluate the unchanged head (after a push to `main`, `base-recheck` re-adds `recheck`)) and keep the existing verdict; the reviewed diff did not change.
- A shared path or a conflict → `git merge origin/main` (never rebase), resolve on the branch, rerun the checks the merge invalidates, and request a delta review at the new head. The request's first line names the previous full-review head; its scope is the conflict resolution plus every new `main` hunk touching a reviewed path — not a full re-review. The reviewer stays independent.
- The head created by merging `main` needs its own gate artifact and verdict; the previous verdict is void. Base freshness alone never needs a review.
- Before dispatching the sync, read the original execution session's `contextPressure.pressureTokens`. If the session is idle or at a turn boundary and the reading is below its stop line (500k), send the sync to that same session — same stage, same session — with the task's first line stating it is a same-session continuation, and write the pressure reading in the dispatch log. Create a new session only when it is at or above the stop line, unavailable, or the sync would leave its original scope. A sync already under way is never interrupted and redone: finishing is cheaper than repeating (C4).
- Record: old head, `main` head, overlapping files, conflict resolution, new head, pressure reading, the decision, delta scope, marker head, and the gate result.

### Host budget

- At most two heavy execution sessions per host. An AgentTeam root session, a cowork master session, and any session above 100k context are heavy; the third heavy stage goes to the second host or waits, and coupled work serializes.
- The second host listens on `127.0.0.1:3081` over an SSH tunnel to the second machine's web profile (one example: a launcher with an 8GB heap, a LaunchAgent, and an owner-provided token helper; the helper's name is machine-side and not part of this repository). It qualifies only with a clone at the same commit, the same profile and plugins, owner credentials, and a tunnelable inspector.
- The hosts keep independent session stores; never open the same session on both. Record the host, WS, workspace path, and token for each stage.
- The main host opens no new session once its footprint reaches 2.5–3GB. With no usable second host, run stages serially instead of overloading one host.
- One heavy command runs at a time across the host and CI, arbitrated by `/tmp/dsh-cowork-heavy.lock`; never delete another run's lock to unblock a stage — wait, or do non-heavy work and check the lock first.

### Merge handoff

- Merge only on an explicit user instruction, and treat a high-sensitivity path (tools, guards, e2e, workflows, testing policy, skills) as needing its own approval. A stage's completion is not merge authorization.
- Review the current head with an independent reviewer. The reviewer model and effort follow the route chosen at review start in [dispatcher.md §四「评审路由」](assets/dispatcher.md#评审路由). A new commit needs a new verdict; a base advance follows the baseline sync rule above. Wait for `pr-gate` (static, unit, and heavy as `scope` requires) on the final head; merging is a manual maintainer action with `gh pr merge --merge` (no auto, no admin), then confirm the main commit and the `base-recheck` run on `main`.
- The verdict is published by the review session. A read-only reviewer that cannot post it has the dispatcher repost it, and the repost body names the source: `转贴自 <会话 id>`; The review marker is a local record, not a CI check; no gate reads it.
- Roll back by reverting the merge commit through a PR; never reset or rewrite pushed history.

### Auto-merge by the dispatcher (调度会话自动合并)

This section is the only exception to the manual-merge rule, and it is narrower than a blank check.

- **Precondition.** The user names auto-merge in the current authorization for this run. "The stage did not forbid it", a previous run's permission, or a green gate is not that authorization; without the sentence, every merge stays manual.
- **Conditions on the current head.** `pr-gate` success (static, unit, and heavy as `scope` requires); an independent review verdict `pass` recorded on the current head, with no open finding; `gh pr view <n> --json mergeable` reports `MERGEABLE`. A new commit resets every condition.
- **Hand it to the owner instead** when the PR raises any budget, threshold, coverage floor, or score floor; deletes or relaxes a check; changes a `docs/KNOWN_ISSUES.md` row marked 人工决策; or its verdict was not published by the review session itself (a repost missing `转贴自 <会话 id>`).
- Merge with `gh pr merge --merge` (never `--auto`, never admin), record the merge commit in the dispatch log, and confirm the new `main` commit. Nothing here authorizes a branch deletion, a force push, or a revert of the merge.

### Dispatch log

One human-readable log per run, at `.dsh-cowork/orchestration/<run-id>/dispatch-log.md` (gitignored). It records the narrative the permission log cannot:

- header: run id, date, host pid and inspector WS, repository root;
- a stage table: stage id, session id, title, branch, worktree, PR, final head, review marker head, merge commit, status;
- decisions: timestamp, what was decided, why, and who decided it;
- permission switches: time, session, old → new value, caller (the machine-readable copy is `permission-log.jsonl`; the log never replaces it);
- exceptions and approvals: the exact action the owner approved, when, and its scope; a failed check or blocked lane with the reason.

The permission log is the auditable half and the closeout check reads it; the dispatch log is where a reader learns why.

Per-stage metric fields (model and effort, execution-session and total-step counts, step-20 and peak context, cost, first-round review findings, review rounds, and the pre-push local fallow result) are owned by [§八「调度日志」](assets/dispatcher.md#调度日志); `.agents/skills/dispatcher-sessions/scripts/session-stats.mjs` generates them from the `.agents/skills/dispatcher-sessions/scripts/session-pricing.json` price table. Do not restate that field list or its thresholds here.

### Report

Use the stage report format: stage, status, branch and PR, head, commands with exit codes, review round and marker head, artifacts, profile check, next-stage input, and unverified items. Name every check that did not run. Cost and session statistics belong to the [调度日志 metrics](assets/dispatcher.md#调度日志): generate them with `.agents/skills/dispatcher-sessions/scripts/session-stats.mjs` and the `.agents/skills/dispatcher-sessions/scripts/session-pricing.json` price table; an executing session never reports its own cost.

`inspect` returns event types and times but no message text, and the dispatcher does not read transcripts. The stage therefore writes its report to `.dsh-cowork/orchestration/<run>/reports/<stage>.md` and replies with the stage id, status, PR, head, and that path — not a second copy of the text.

## Verification

- `node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs targets/where/list` reaches the host and lists the session.
- `node .agents/skills/dispatcher-sessions/scripts/event-watch.mjs --once --dry-run` stays silent on a normal session.
- `npm run check:repo-rules` passes before a stage report is accepted as complete.
- `gh pr view <n> --json state,headRefOid,mergeable`, `gh pr checks <n>`, and the gate status agree with the report; a review marker's head equals the current head.
- After a merge, `git log --oneline -5 origin/main` contains the merge commit and the `base-recheck` job has run on the new main.
- No wait used `sleep` polling, no secret was printed, and no approval was reused for a different action.

## Anti-patterns

- Creating a session with `cwd` at a worktree and then escalating every git call to danger-full-access.
- Approving a broad `rm -rf` or a shared-directory cleanup because the session is blocked; narrow it first.
- Reusing one approval for a retry, a wider scope, or a merge.
- Merging on inferred permission, or merging without a review at the current head.
- Reading full session transcripts or polling with `sleep` from the dispatcher.
- Accepting a stage report's numbers without rechecking them against the repository or command output.
- Letting the dispatcher edit the product code or the PR's implementation.
