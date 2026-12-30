---
name: dispatcher-sessions
description: Use when choosing or following a run mode for a change in this repository (single session, dispatcher with execution sessions, or AgentTeam), when dispatching, observing, steering, or approving stages in fresh DSH sessions, when deciding whether a merge is authorized, or when reviewing a stage report before the next stage or a merge.
---

# Dispatcher sessions

This skill is the single home for the three run modes and the rules they share. It owns the mode choice, the shared rules, the context caps, permission modes, baseline sync, the host budget, and merge authorization. Operational details for each mode live in [references/dispatch.md](references/dispatch.md), [references/review-and-merge.md](references/review-and-merge.md), and [references/agent-team.md](references/agent-team.md); the executable dispatcher prompt is [assets/dispatcher.md](assets/dispatcher.md), and the stage fields live in [assets/stages/TEMPLATE.md](assets/stages/TEMPLATE.md).

Write skill files in English. Use Chinese for user messages, stage reports, closeout reports, dispatch logs and board comments. Preserve the [fixed markers](assets/README.md#fixed-markers).

## Choose the mode

| | Single session | Dispatcher + execution sessions | AgentTeam |
|---|---|---|---|
| Fits when | one PR, a few hours, you are present for approvals | several stages over half a day or more, you are not always present | two or more independent write or review lines with no shared mutable state |
| Who executes | one session | one fresh session per stage; the dispatcher never writes code | the captain designs the DAG, members execute, an independent reviewer decides |
| Context cap | [default pair](#context-caps) | [dispatcher default; marked stage execution pair](#context-caps) | [default pair](#context-caps) |
| Waiting | one event at a time | events wake the dispatcher | plugin scheduling |
| Authorization | ask inline, one action per approval | the stage task carries actions already authorized by the owner; the dispatcher decides inside that scope and sends only exceptions to the owner | profile tool policies; a boundary crossing is refused |
| Do not use | work likely to exceed one context window | a single stage | parallelism below two, a task smaller than one session, shared mutable state |

Schedule Tasks by the dependencies and file paths in [Parallel waves](references/dispatch.md#parallel-waves). Single-session steps are in [references/dispatch.md](references/dispatch.md#single-session); team setup and delivery are in [references/agent-team.md](references/agent-team.md).

## Rules that hold in every mode

- **Completion is the gate aggregate.** The aggregate is `npm run gates -- pr --base <verified-base>`; [pre-push-checks](../pre-push-checks/SKILL.md) selects it or a narrower lane, and a narrower run is not a green claim for the whole change.
- **One delivery order.** Branch → local checks → push and open PR → independent review alongside CI → fixes → final evidence and merge. Apply the head and re-review conditions in [Review and merge](#review-and-merge).
- **A handoff is the next session's input.** It carries what is done and not done, the evidence location, open questions, the HEAD, the changed paths, the commands with exit codes, and the open findings; a reader continues without the transcript.
- **Stop or wait on an event, not a clock.** Stop at the context cap in [Context caps](#context-caps), after a repeated identical failure under the root hard rule, or before an action the owner has not authorized; report what ran and what did not. A wait over two minutes ends the turn: `cowork_wait` (GitHub run, PR checks, session event), one background `gh run watch <id>`, a handoff, or a terminal task state. The guard refuses `sleep`, polling loops, and direct `gh run rerun`; reruns go through `npm run gates -- heavy:rerun <runId>`, counted, with one-time approval on a later rerun.
- **Numbers come from their source.** An AgentTeam ledger uses `npm run dev:session-cost -- --team <name>` as [references/agent-team.md](references/agent-team.md#rotate-on-context) describes; a dispatcher stage uses `session-stats.mjs` with `session-pricing.json` as [references/dispatch.md](references/dispatch.md#dispatch-log-and-report) describes. An executing session never self-reports its cost.
- **Authorization comes from the owner's current authorization, and only from it.** A template, protocol, or stage field only carries actions the owner authorized for this run; it never creates authorization. One approval answers only the action it named and never authorizes a retry, a wider scope, or a merge.
- **One worktree per parallel writer.** [Parallel waves](references/dispatch.md#parallel-waves) owns Task scheduling.
- **A base advance is rechecked, not re-reviewed.** See [Baseline sync and delta review](#baseline-sync-and-delta-review).

## Context caps

The default cap pair is `300k/400k`: 300k tokens to hand over and 400k to stop — for a single session, the dispatcher itself, the AgentTeam captain, and every member. A dispatcher-mode execution session marks `【执行】` in its title and runs 450k/500k. Only that title marker selects the second pair; a missing, unmarked, or malformed title keeps the default. The stage id next to the marker is separate and only feeds the runtime line.

The marker is a coordination boundary, not an authorization boundary: only the dispatcher renames a stage session. A session renaming itself to `【执行】…` is out of scope; detect it by comparing the current title with the title the dispatcher recorded for that stage, roll back by renaming to `<stage id> …`, treat the session as the default pair, and record the drift in the dispatch log.

The orchestration check keeps `event-watch.mjs`'s `CONTEXT_WARN`/`CONTEXT_STOP` and the AgentTeams profile's default cap pair consistent with this section. The product hook's table in `src/app/config.ts` owns the numbers the hook reads; it is a separate product contract, not a second owner for these dispatch caps, and no check binds the two.

## Permission modes

Every mode defaults to `workspace-write` with approval `ask`. Super mode is `danger-full-access` with approval `never`: `danger-full-access` removes the file sandbox and `never` removes host approval prompts, so only the plugin's execution-point refusals and the task text constrain the session. That is two text-level constraints, not a boundary: the mode never widens what the task authorized.

- Single session: the owner types `/permission danger-full-access`; record the reason, the exact scope, and how to switch back.
- Dispatcher: `node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs permission <WS> <sessionId> danger-full-access <dispatcher session id>`, then read `permissions.currentValue` back and require the requested preset; a mismatch fails the call with exit 3. The host sequence is create with the project-root `cwd` → `permissionPresets.apply` → projection readback → `prompt`, so the stage's first tool call already runs under the mode.
- AgentTeam: do not use the preset. The captain and members run under `workspace-write`; `danger-full-access` inheritance to delegated children and the PC15 member refusal are expected but unverified until a real member session records them (C6). Never set each member separately.

Delegation is not a preset: when the owner initiates super mode, the owner's authorization and merge execution may be delegated to the dispatcher or the AgentTeam captain. That delegation grants no `danger-full-access` preset; the AgentTeam preset restriction above stands until member inheritance is verified. If the execution guard refuses the captain's merge, hand it to the dispatcher or the owner; never bypass the refusal.

Rules: the task must name the out-of-scope paths and commands, the stage it covers, and its end condition. Super mode does not cover deleting a shared directory or `rm -rf`, credentials, or broadening a command to unblock a session — the execution guard refuses those at the tool call, and the refusal names the dispatcher as the alternative. Merging follows [Review and merge](#review-and-merge). At the stage end, switch back with `permission <WS> <sessionId> workspace-write <caller>`; when the session is closed instead, record it with `permission <WS> <sessionId> archived <caller>`, which writes only the log line. Every call appends one line to `.dsh-cowork/orchestration/permission-log.jsonl` (time, session id, title, previous value, new value, stage id, caller), and the closeout check fails when a session the run lists still ends at `danger-full-access`.

## Baseline sync and delta review

- A base advance is not a re-review. When the PR's target branch moves (`main`, or a Task PR's Plan branch), compare the reviewed paths with the target branch's new hunks: no shared path and no conflict → recheck the unchanged head (rerun the affected checks and let `pr-gate` re-evaluate the unchanged head; after a push to `main`, `base-recheck` re-adds `recheck`; after a Plan branch advance, manually re-add `recheck` to open Task PRs) and keep the existing verdict; the reviewed diff did not change.
- A shared path or a conflict → merge the target branch into the PR branch (`git merge origin/main` or `git merge origin/<plan-branch>`, never rebase), resolve on the branch, rerun the checks the merge invalidates, and request a delta review at the new head. The request's first line names the previous full-review head; its scope is the conflict resolution plus every new target-branch hunk touching a reviewed path — not a full re-review. The reviewer stays independent. A separate sync PR (`sync/<KEY>-<date>`) follows the [sync PR rule](references/review-and-merge.md#merge-handoff): skip review if conflict-free and review only conflict resolutions if there are conflicts.
- The head created by merging the target branch needs its own gate artifact and verdict; the previous verdict is void. Base freshness alone never needs a review.
- Before dispatching the sync, read the original execution session's `contextPressure.pressureTokens`. If the session is idle or at a turn boundary and the reading is below its stop line ([Context caps](#context-caps)), send the sync to that same session — same stage, same session — with the task's first line stating it is a same-session continuation, and write the pressure reading in the dispatch log. Create a new session only when it is at or above the stop line, unavailable, or the sync would leave its original scope. A sync already under way is never interrupted and redone: finishing is cheaper than repeating (C4).
- Record: old head, target branch head, overlapping files, conflict resolution, new head, pressure reading, the decision, delta scope, marker head, and the gate result.

## Host budget

- The second host listens on `127.0.0.1:3081` over an SSH tunnel to the second machine's web profile (one example: a launcher with an 8GB heap, a LaunchAgent, and an owner-provided token helper; the helper's name is machine-side and not part of this repository). It qualifies only with a clone at the same commit, the same profile and plugins, owner credentials, and a tunnelable inspector.
- The hosts keep independent session stores; never open the same session on both. Record the host, WS, workspace path, and token for each stage.
- Open no new sessions on a host once its memory footprint reaches 2.5–3GB.
- Each machine has one heavy runner and runs one heavy job at a time across local work and CI, arbitrated by `/tmp/dsh-cowork-heavy.lock`; never delete another run's lock or kill a process you did not start — wait, or do non-heavy work and check the lock first. Lock mechanics and process cleanup belong to [heavy-run.md](../../../docs/heavy-run.md).

## Review and merge

- Default is a manual merge by the owner. Only two cases allow a session to merge:
  - the owner names merge permission in the current authorization for this run, within the scope named;
  - the owner starts super mode, which delegates authorization and merge execution to the dispatcher or the AgentTeam captain.
- For a Task PR into its Plan branch, the dispatcher checks the merge conditions and instructs the merge executor. Each Plan reuses one dedicated DSH merge session outside `【执行】` for all its DSH Task merges. A Codex Task’s executor thread may merge on that instruction. Reviewers and team members never merge. An integration PR into `main` requires the owner’s authorization.
- A session merge requires the current-head conditions and respect the hand-to-owner PR categories in [references/review-and-merge.md](references/review-and-merge.md#merge-handoff). A previous run's permission, a stage not forbidding a merge, or a green gate is not authorization.
- High-sensitivity paths need the owner's separate approval: `tools/**`, guards, E2E, workflows (`.github/**`), the testing policy, skills, concurrency or storage, security, and merge rules. The current authorization must explicitly include that PR, and the super-mode delegation above does not include it.
- Independent review, verdict publication, review rounds, reviewer routing, and the merge and rollback steps live in [references/review-and-merge.md](references/review-and-merge.md). The implementer never reviews its own change. The reference defines when a new verdict is needed. A base advance follows [Baseline sync and delta review](#baseline-sync-and-delta-review).

## Dispatch and AgentTeam

Dispatch, observation, approval-boundary, report, stop, and environment rules live in [references/dispatch.md](references/dispatch.md); the commands live in [assets/dispatcher.md](assets/dispatcher.md). AgentTeam profile choice, DAG, isolation, rotation, evidence, delivery, and plugin limits live in [references/agent-team.md](references/agent-team.md).

## When it fails

- Diagnose a repeated identical failure with [failure-triage](../failure-triage/SKILL.md); the root hard rule owns the retry limit.
- A red gate is reported red: name the failing check and what was tried; never disable it, weaken it, or claim green. If the contract cannot be met honestly, amend it and record why.
- Missing authorization stops the work and produces a question with options; an approval answers only the question asked, not a retry, a wider scope, or a merge.

## References

- [references/dispatch.md](references/dispatch.md): Single session, dispatcher rules, parallel waves, approval boundary, reading order, dispatch log/report, stop conditions, environment and safety.
- [references/review-and-merge.md](references/review-and-merge.md): independent review, review rounds, reviewer routing, merge handoff, failure reporting.
- [references/agent-team.md](references/agent-team.md): AgentTeam fit, profile, DAG, scan, isolation, rotation, evidence, delivery, plugin limits.
- [assets/dispatcher.md](assets/dispatcher.md): executable dispatcher prompt; [assets/stages/TEMPLATE.md](assets/stages/TEMPLATE.md): stage fields; [assets/README.md](assets/README.md): asset and script index.

## Verification

- `node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs targets/where/list` reaches the host and lists the session.
- `node .agents/skills/dispatcher-sessions/scripts/event-watch.mjs --once --dry-run` stays silent on a normal session.
- `npm run check:repo-rules` passes before a stage report is accepted as complete.
- `gh pr view <n> --json state,headRefOid,mergeable`, `gh pr checks <n>`, and the gate status agree with the report. Check the review evidence against [Merge handoff](references/review-and-merge.md#merge-handoff).
- After a merge, `git log --oneline -5 origin/main` contains the merge commit and the `base-recheck` job has run on the new main.
- No wait used `sleep` polling, no secret was printed, and no approval was reused for a different action.

## Anti-patterns

- Creating a session with `cwd` at a worktree and then escalating every git call to danger-full-access.
- Approving a broad `rm -rf` or a shared-directory cleanup because the session is blocked; narrow it first.
- Reusing one approval for a retry, a wider scope, or a merge.
- Merging on inferred permission or before the [merge conditions](references/review-and-merge.md#merge-handoff) are met.
- Reading full session transcripts or polling with `sleep` from the dispatcher.
- Accepting a stage report's numbers without rechecking them against the repository or command output.
- Letting the dispatcher edit the product code or the PR's implementation.
