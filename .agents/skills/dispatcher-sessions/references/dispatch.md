# Dispatch

Rules for Single session and dispatcher-mode execution. The shared rules, context caps, permission modes, baseline sync, host budget, and merge authorization live in [SKILL.md](../SKILL.md); the commands are in [assets/dispatcher.md](../assets/dispatcher.md); stage fields are in [assets/stages/TEMPLATE.md](../assets/stages/TEMPLATE.md).

## Single session

Use one session for one PR that fits within one context window and ends within a few hours with the owner present for approvals: read the owning documents, take one `agent/<topic>` branch, work, run the gate aggregate, open the PR, request one independent review (a reviewer subagent counts), then address findings. Follow the [context caps](../SKILL.md#context-caps) for handoff and stop; each step's context carries the stage id, usage, and both lines, and the guard refuses `git push`, `gh pr create`, and review dispatch at the stop line ([context](../../../../docs/subsystems/context.md)).

## Dispatcher responsibilities

The dispatcher owns planning, approvals, owner communication and scheduling. It writes no code, changes no repository files, runs no state-changing git/gh commands or heavy commands, and creates no AgentTeam, except where [Review and merge](../SKILL.md#review-and-merge) authorizes it to run a merge.

- It makes no decisions for an execution session mid-stage. A stage report is evidence, not fact.
- It verifies only at the stage boundary and reads no full transcript. State reads are bounded summaries: event types and times, context usage, pending approvals, and running background jobs.
- It schedules Tasks under [Parallel waves](#parallel-waves).
- Before dispatching, read the target session's context: below its handoff line, keep using it; close to the line, send only small tasks; at or above the stop line, open a fresh session. A fresh session's task body carries the worktree, branch, completed commits, and this task.

## Create an execution session

- Create a normal top-level session with `cwd` set to the project root containing `.git`, never to a worktree, and `agentPreset: "cordis"`. A worktree sets the session's file-sandbox boundary outside the parent `.git`, so every git write needs a danger-full-access approval; the project root keeps git inside the workspace and the stage task names the worktree to `cd` into.
- Verify the new session is top-level (no `parentSessionId`, no `subagent` origin) and its `cwd` is the project root. Do not pass `sessionId`, and do not use a fork, a subagent, or an AgentTeam member as an execution session.
- Use the assigned Task worktree for managed work. For other stages use separate worktrees under `.dsh-cowork/worktrees/<stage>` with `node_modules` linked to the project root. Parallel writers never share a checkout.
- Title the session immediately with `【执行】<stage id> <name>` as [Context caps](../SKILL.md#context-caps) defines; the title marker and drift handling are owned there. The dispatcher's own title stays unmarked.
- Optional probe: send a small task that answers the tool list, cwd, permission mode, and approval policy. If the answer does not match, stop and report to the owner; do not fall back to another session kind.

## Managed Tasks

Follow the [Task commands](../assets/dispatcher.md#managed-tasks) with current leases and a verified snapshot. Use the assigned worktree. Check scope, dependencies and approvals before dispatch. Keep assignment, delivery and submission separate. Stop on missing evidence or conflicting state.

## Dispatch a stage

1. Write the task as a file from [assets/stages/TEMPLATE.md](../assets/stages/TEMPLATE.md), filling the five required fields in order. The first line is `【调度会话 <dispatcher session id>】`; the second line says to complete only this stage, reply in the report format, and stop without starting the next stage.
2. Before delivering, record `lastTurnEndSeq` from `inspect` (0 for a session that never had a turn); after `prompt`, wait with `event-watch.mjs --wait-idle <sessionId> --after-seq <seq>` so a fast task ending before the first poll is not folded into the baseline. Deliver the file with `prompt`; `accepted: true` is the dispatch, not the result. Use the task's idempotency key as the request id so a retry does not enqueue the stage twice. Point to the file without repeating it.
3. List all allowed paths, required registrations, base SHA, stop conditions and report format.
4. Pre-authorized actions are only those in the owner's current authorization; the template only writes them down and never creates authorization. Actions outside the list go back to the owner first.
5. Use existing commands, gate ids and workflows. When unsure, state the check target only.
6. For the input digest, the dispatcher runs `api-digest.mjs` at the base commit when the stage calls code merged by an earlier stage. One session gets one digest; the total digest budget is about 40,000 characters (`--budget 40000` exits 3 with the actual count; narrow the scope or add `--max-lines 6`). Scope it to the directories or files this stage will call; outside parts are named as paths with "search the digest with `rg -n`". A continuation task carries only its continuation digest and handoff, not the base digest again. Target step-20 context of the execution session is about 70,000 tokens or less. The input field names the digest path and the required files and line ranges, never "read the exports as needed" or a whole layer; put the template's seven reading-discipline items at the end of that field verbatim.
7. Batch small changes into one delivery. On push, open the PR if needed and route it for independent review immediately, in parallel with CI. Apply the [review exceptions](review-and-merge.md#review-rounds-and-fixes).
8. Each task names a gitignored progress file. The execution session appends one line per step (`<UTC> <step> <START|OK|FAIL> <note>`) and writes `DONE` or `STOPPED` as the last line; the dispatcher observes that file instead of guessing.

## Parallel waves

- Queue a Task only if it needs another Task’s output (record that dependency as `blocks`) or the changed file paths overlap. Run all other Tasks in parallel within and across Plans.
- List `paths` at file granularity. Before starting work, the dispatcher manually compares the Task’s `paths` with every Inflight Task’s `paths`. Use path leases for that comparison once tooling exists.
- For locks, processes, signals, or concurrent storage, write the design first. Cover states and transitions, concurrency windows, extreme inputs, and a stress-test plan. Have Codex review the design before implementation. After approval, implement, run the planned stress tests, and have Codex check the implementation against the design.
- When a target branch moves, follow [Baseline sync and delta review](../SKILL.md#baseline-sync-and-delta-review).

## Observe and steer

- Observe with `.agents/skills/dispatcher-sessions/scripts/event-watch.mjs`, which wakes the dispatcher only on a new `turn/end`, a pending approval, 20 minutes without an event, or a context alert from the cap pair in [Context caps](../SKILL.md#context-caps) (`context-450k`/`context-500k`). Until the host offers a session event subscription it is a bounded poller; use `inspect` only at a stage boundary, and never `sleep` polling or a full transcript read.
- `event-watch` exits 3 on a transient inspector error (`Promise was collected`, `Runtime.queryObjects timed out`); wrap it in a bounded retry (10 × 20s) and never read that exit as a finished stage. A host restart changes the WS and can leave a session unable to answer `permission`: rediscover the host, open a new session for the same stage, and log the old one `archived`. To wait for one dispatched task without a watcher, use `event-watch.mjs --wait-idle <sessionId> [--after-seq <n>]`; it exits 3 when the session is missing and 4 on timeout.
- A timeout is not a failure: check the session state before deciding; do not resend the stage or open another session to replace it.
- `prompt` writes `mode: 'queue'`: the text runs as a **new turn after the current one ends**, so it cannot stop work already running. `mode: 'steer'` (the `steer` command) injects into the **running turn** and is handled at the next model step; it does not abort a tool call in flight. With several messages, `queue` runs one turn each and may repeat an action; `steer` merges them into the running turn. Use `prompt` for a new stage and routine follow-ups; use `steer` when the session must stop or hand over now, a correction, or "stop now". Delete stale queued items first with `queue-clear <WS> <sessionId> --request-id <id>`, which removes only that request's pending `next-turn` items and reports already consumed ones as `skipped`. Use `--request-id=<id>` for a literal ID starting with `--`. A missing ID fails before contacting the host. `--all` clears only pending `next-turn` items, preserves `next-step`, and needs the user's current authorization because it deletes messages from the user and other tasks; it is mutually exclusive with `--request-id`.
- The watch script, its state fields, `--status`, `--ack`, and exit codes are documented in [assets/README.md](../assets/README.md).

## Approval boundary

- Keep PRs that edit existing files to about 1,500 lines and modules made entirely of new files to about 2,500 lines. Keep statements on separate lines.
- Standing approval covers only one timeout ceiling per small PR on the current Plan branch, raised by at most 25% of its previous value. Measure that the machine slowed and the code did not. Notify the owner after the change. Ask first for other budget changes, including coverage, score floors, and baselines.
- Task PRs omit heavy after RT8 (DSHC-81) merges. README word count, KNOWN_ISSUES byte count, and the 1,200-line test-file limit become warnings after HN9 (DSHC-82) merges.

The dispatcher is the first approver for routine actions; the owner receives only exceptions. This keeps routine work moving without turning every tool call into a human decision.

**Routine approval.** The dispatcher may decide alone only when all of these hold:

- the action is listed in the stage task's pre-authorized actions;
- it is scoped to the stage's own worktree, branch, or PR;
- it is reversible (file edits, commits, push to the agent branch, PR create/edit, review comment, read-only checks, removing the session's own temporary worktree by its exact path);
- it carries no secret or personal data.

The dispatcher must stop and ask the owner when the action is outside that list, or is destructive or irreversible: deleting shared directories or any path outside the session's own worktree, `rm -rf`, force push or history rewrite, changing live profile, switches, queues or other machine configuration, using credentials, or broadening the command to make a failure go away. Quote the exact command and scope, say what is at risk, and offer the narrow alternative.

**Merge authorization.** A merge is not a routine approval. It runs without asking again only when authorized for this run under [Review and merge](../SKILL.md#review-and-merge); any other merge stops and asks the owner. A green gate, stage completion, or another approval is not merge authorization.

Before a routine approval, if a proposed command is broader than the task, ask the execution session to narrow it to exact paths. Never approve a wider command to unblock a session, and never treat the owner's approval of one action as a retry, a wider scope, or a merge.

The host currently has no API for one session to answer another session's approval prompt. "Self-approval" here is a first-pass decision and a message to the execution session, not a UI click; pre-authorization and narrow commands are what remove the prompt. A pending host approval is still the owner's action. A host-level answerer is future work (K6); the dispatcher must not bypass the UI by editing state.

Super mode follows [Permission modes](../SKILL.md#permission-modes); the dispatcher only applies the requested preset, reads it back, switches back or records `archived` at the stage end, and checks `permission-log.jsonl` in closeout.

## Stage boundary verification

- At the stage boundary check the report against the repository: `git log`/`git status`, the PR state and head, `gh pr checks`, the gate status, and the review marker head. A stage report is evidence, not fact; the dispatcher independently rechecks at least one item before adopting it.
- A green CI run is not enough to merge; follow the review and merge conditions in [references/review-and-merge.md](review-and-merge.md#merge-handoff).
- Any mismatch stops the next stage and is reported to the owner with the difference.
- When the target branch moves, follow [Baseline sync and delta review](../SKILL.md#baseline-sync-and-delta-review).

## Reading order after a switch

When a fresh dispatcher session takes over, read in this order before dispatching anything new:

1. the current plan and its board;
2. the last few entries of the dispatch log;
3. each in-flight PR's head, review, and CI;
4. the status of every running execution session.

## Dispatch log and report

One human-readable dispatch log per run lives at `.dsh-cowork/orchestration/<run-id>/dispatch-log.md` (gitignored). It records the narrative the permission log cannot:

- header: run id, date, host pid and inspector WS, repository root;
- a stage table: stage id, session id, title, branch, worktree, PR, final head, review marker head, merge commit, status;
- decisions: timestamp, what was decided, why, and who decided it;
- permission switches: time, session, old → new value, caller (the machine-readable copy is `permission-log.jsonl`; the log never replaces it);
- exceptions and approvals: the exact action the owner approved, when, and its scope; a failed check or blocked lane with the reason.

The permission log is the auditable half and the closeout check reads it; the dispatch log is where a reader learns why.

Per-stage metric fields (model and effort, execution-session and total-step counts, step-20 and peak context, cost, first-round review findings, review rounds, and the pre-push local fallow result) are owned here for dispatcher stages. Generate them with `node .agents/skills/dispatcher-sessions/scripts/session-stats.mjs` and the price table in `.agents/skills/dispatcher-sessions/scripts/session-pricing.json`; do not hand-copy them, and do not use `dev:session-cost` (that is the AgentTeam team ledger in [references/agent-team.md](agent-team.md#rotate-on-context)).

Use this field order in Chinese for execution and dispatcher reports. Write only commands actually run and results; write `Not run` and the reason for anything skipped.

```text
Stage: <stage id>
Status: done | blocked | needs-approval
Worktree: <path>
Branch/PR: <branch> · #<n> <url>
Head: <40-character SHA>
Checks: <command> → exit <code>
Review: round <n> · verdict <pass|needs_revision> · marker head <sha>
Artifacts: <one key file per line>
Profile check: <apply-profile --check result or not applicable>
Next stage: <PR state, unfinished work, owner decisions>
Unverified items and risks: <...>
```

`inspect` returns event types and times but no message text, and the dispatcher does not read transcripts. Each stage therefore writes its report to `.dsh-cowork/orchestration/<run>/reports/<stage>.md` (gitignored, never committed) and replies with the stage id, status, PR, head, and that path — not a second copy of the text. "No per-step handoff, result, or decision files" means no such files committed to the repository; reports are run records in the gitignored orchestration directory. An executing session never reports its own cost.

## Stop conditions

Stop and report to the owner with a plain message instead of continuing when any of these occurs:

- the execution session reports `needs-approval` or hits a stop condition in its task file;
- an action outside the pre-authorized list is needed;
- an identical command failure repeats — apply the retry rule owned by the root [AGENTS.md](../../../../AGENTS.md) and [failure-triage](../../failure-triage/SKILL.md);
- a session reaches its stop line in [Context caps](../SKILL.md#context-caps), or the dispatcher reaches its stop line with no successor;
- review reaches the repair-round limit in [references/review-and-merge.md](review-and-merge.md#review-rounds-and-fixes), or CI still fails after the rerun allowed by the root retry rule;
- the host inspector cannot be found, the `create` probe fails, or `event-watch.mjs` cannot connect.

The final report states where the run stopped, the commands actually run with exit codes, checks that did not run, what the owner must decide, and the next stage's input.

## Environment and safety

- Run repository checks with an empty `HOME` so they never read an installed local profile; do not read DSH profiles or install profiles as part of a check.
- Push from the worktree, not from the main checkout.
- Lock and process cleanup follow [Host budget](../SKILL.md#host-budget) and [heavy-run.md](../../../../docs/heavy-run.md): do not delete another run's lock, and do not kill a process you did not start.
- A repeated identical failure stops for triage under the root [AGENTS.md](../../../../AGENTS.md) retry rule and [failure-triage](../../failure-triage/SKILL.md); an intermittent CI job rerun follows the same root rule.
- Never print a full process command line; query a PID and an executable name. Never read, echo, or commit secrets or personal data.
