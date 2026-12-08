---
name: dispatcher-sessions
description: Use when a dispatcher session creates, tracks, approves, or merges work in fresh DSH execution sessions, or when a stage report must be verified before the next stage or a merge.
---

# Dispatcher sessions

A dispatcher runs one stage after another in fresh top-level DSH sessions. It owns the plan, the user conversation, the authorization, and which stage runs next; it never writes code and never reads a full transcript. The mode contract, caps, and shared rules are in [docs/agent-teams.md](../../../docs/agent-teams.md#dispatcher-and-execution-sessions); the executable prompt is [.agents/orchestration/dispatcher.md](../../orchestration/dispatcher.md); the stage fields live in [.agents/orchestration/stages/TEMPLATE.md](../../orchestration/stages/TEMPLATE.md).

## When to use

- Work spans several stages or longer than one context window, and the user is not present for every step.
- A stage report must be checked against the repository before the next stage or a merge.
- Do not use it for one PR that fits a single session, or for independent write or review lines that an AgentTeam should own.

## How

### Create one session per stage

- Create a normal top-level session with `cwd` set to the project root containing `.git`, never to a worktree, and `agentPreset: "cordis"`. A worktree sets the session's file-sandbox boundary outside the parent `.git`, so every git write needs a danger-full-access approval; the project root keeps git inside the workspace and the stage task names the worktree to `cd` into.
- Put the branch, base commit, worktree path, required reading, pre-authorized actions, completion check, and report format in the stage task. Fill the template; do not restate the root `AGENTS.md` rules.
- Verify the new session is top-level (no `parentSessionId`, no `subagent` origin) and its `cwd` is the project root. One stage per session; at 300k the stage writes a handoff, at 400k it stops.

### Dispatch and track

- Deliver the stage with `prompt`; `accepted: true` is the dispatch, not the result.
- Observe with `scripts/orchestration/event-watch.mjs`, which wakes the dispatcher only on a new `turn/end`, a pending approval, 20 minutes without an event, or context at 300k/400k. Until the host offers a session event subscription it is a bounded poller; use `inspect` only at a stage boundary, and never `sleep` polling or a full transcript read.
- At the stage boundary check the report against the repository: `git log`/`git status`, the PR state and head, `gh pr checks`, the gate status, and the review marker head. A stage report is evidence, not fact.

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

### Merge handoff

- Merge only on an explicit user instruction, and treat a high-sensitivity path (tools, guards, e2e, workflows, testing policy, skills) as needing its own approval. A stage's completion is not merge authorization.
- Review the current head with an independent reviewer. A new commit needs a new verdict; a base advance alone does not change the reviewed diff, but a head created by merging main into the branch does.
- When the base advanced, merge main into the branch (never rebase), rerun the checks the merge invalidates, get a delta review at the new head, and wait for `gate-artifact`. Merge with `gh pr merge --merge` (no auto, no admin), then confirm the main commit and `Policy Base`.
- Roll back by reverting the merge commit through a PR; never reset or rewrite pushed history.

### Report

Use the stage report format: stage, status, branch and PR, head, commands with exit codes, review round and marker head, artifacts, profile check, next-stage input, and unverified items. Name every check that did not run. The dispatcher computes cost with `npm run session:cost`; an executing session never reports its own cost.

## Verification

- `node scripts/orchestration/dsh-orch.mjs targets/where/list` reaches the host and lists the session.
- `node scripts/orchestration/event-watch.mjs --once --dry-run` stays silent on a normal session.
- `npm run check` passes before a stage report is accepted as complete.
- `gh pr view <n> --json state,headRefOid,mergeable`, `gh pr checks <n>`, and the gate status agree with the report; a review marker's head equals the current head.
- After a merge, `git log --oneline -5 origin/main` contains the merge commit and `Policy Base` is green on the new main.
- No wait used `sleep` polling, no secret was printed, and no approval was reused for a different action.

## Anti-patterns

- Creating a session with `cwd` at a worktree and then escalating every git call to danger-full-access.
- Approving a broad `rm -rf` or a shared-directory cleanup because the session is blocked; narrow it first.
- Reusing one approval for a retry, a wider scope, or a merge.
- Merging on inferred permission, or merging without a review at the current head.
- Reading full session transcripts or polling with `sleep` from the dispatcher.
- Accepting a stage report's numbers without rechecking them against the repository or command output.
- Letting the dispatcher edit the product code or the PR's implementation.
