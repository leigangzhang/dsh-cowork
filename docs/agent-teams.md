# Executing work: modes, dispatch, and delivery

Read this before deciding who executes a change, creating a team, or accepting a task. It owns the three run modes, their shared rules, the AgentTeam DAG, review and delivery, and the context cap. Team profiles own the roster, models, tool policies, and protocols; a user instruction overrides this file, and the exception is recorded in the task. GitHub mechanics stay in [github-workflow.md](./github-workflow.md).

## Who runs the work

| | Single session | Dispatcher + execution sessions | AgentTeam |
|---|---|---|---|
| Fits when | one PR, a few hours, you are present for approvals | several stages over half a day or more, you are not always present | two or more independent write or review lines with no shared mutable state |
| Who executes | one session | one fresh session per stage; the dispatcher never writes code | the captain designs the DAG, members execute, an independent reviewer decides |
| Context cap | 300k: hand off and continue fresh | 300k: the stage hands over; the next stage starts fresh | 300k: rotate the member; 400k: no push, PR, or review dispatch |
| Waiting | one event at a time | events wake the dispatcher | plugin scheduling |
| Authorization | ask inline, one action per approval | the stage template pre-authorizes; the rest goes to you | profile tool policies; a boundary crossing is refused |
| Do not use | work likely to exceed one context window | a single stage | parallelism below two, a task smaller than one session, shared mutable state |

The cap is 300,000 tokens of context to hand over and 400,000 to stop, for the captain too. Parallel work is permission, not an obligation: coupled ownership, or a second writer waiting on the first, runs serially.

## Rules that hold in every mode

- **Completion is the gate aggregate.** The aggregate is `npm run gates -- pr --base <verified-base>`; [pre-push-checks](../.agents/skills/pre-push-checks/SKILL.md) selects it or a narrower lane, and a narrower run is not a green claim for the whole change.
- **One delivery order.** Branch → local checks and evidence → PR → independent review → fixes → one evidence recording → delta confirmation on the final HEAD → the user's merge. A later commit invalidates the earlier evidence and the review it supported.
- **A handoff is the next session's input.** It carries what is done and not done, the evidence location, open questions, the HEAD, the changed paths, the commands with exit codes, and the open findings; a reader continues without the transcript.
- **Stop or wait on an event, not a clock.** Stop at the context cap, after a second identical failure, or before an action the user has not authorized; report what ran and what did not. A wait over two minutes ends the turn: one background `gh run watch <id> --exit-status`, a message handoff, or a terminal task state; `sleep` and status polls cost a model step each.
- **Numbers come from their source.** Closeout counts, durations, and tokens come from the task ledger and `npm run session:cost -- --team <name>`; an executing session never self-reports its cost.
- **Parallel branches need disjoint ownership.** Inside one wave of the current [plan](./plan/README.md), one worktree per writer, the merge order written down before the work starts, and the last merger records the evidence.

## Single session

Use one session for one PR that ends within a few hours with you present for approvals: read the owning documents, take one `agent/<topic>` branch, work, run the gate aggregate, open the PR, request one independent review (a reviewer subagent counts), and address the findings. At 300k the session writes the handoff and continues fresh; at 400k it stops.

## Dispatcher and execution sessions

The dispatcher owns the plan, the user conversation, the authorization, and which stage runs next. It does not write code and does not read full transcripts; a stage report is a bounded summary.

Each stage runs in a fresh execution session that receives the goal, inputs, pre-authorized actions, completion check, and report format; pre-authorization belongs to the stage template, and anything outside it is put to the user first. Dispatch one stage, wait for its terminal state or a blocker message, verify the report against the repository or command output, then pass the handoff, never the previous context, to the next stage. Questions and answers share numbers (`Q1`, `A1`). A stage ends at the cap by writing its handoff, not by summarizing less.

## AgentTeam

A team is for two or more independent lines; three red lines reject it: parallelism below two, a member's work smaller than one full session, and tasks sharing mutable state.

### Choose the profile

Profiles supply role descriptions, models, reasoning effort, tool policies, and a short captain/member protocol. Choose by the shape of the work:

| Work shape | Profile |
|---|---|
| Parallel read-only audit or research | `audit-parallel` |
| Implementation, independent verification, a verdict | `impl-review` |
| Two or three implementations with disjoint write scopes | `impl-review-parallel`, `impl-review-triangle` |
| Layered refactor, non-overlapping write scopes | `refactor-parallel` |
| Competing explanations for one failure | `debug-hypotheses` |
| A second pair of eyes on the captain's change | `pair-review` |
| One write scope per script, dedicated acceptance | `refactor-fanout` |
| One-off task, fixed executor/judge split | `ad-hoc` |

Create the team from a natural-language request with `approval: "automatic"` (the user's standing request to start immediately) and state the roster and DAG in the reply; a slash directive that stages the plan for Web approval contradicts it. Automatic team approval does not authorize merging, publishing, or deployment.

### Build the DAG

Use the smallest DAG that proves the change. A quality task states its objective and acceptance criteria; `implementation` and `repair` also state `inScope` (explicit paths, never globs) and `verify`.

- `impact-scan` (`work`) starts first; `requirements` (`requirements`) is optional and follows it.
- Implementations follow the scan. Parallel ones have disjoint `inScope`, an explicit `worktreePath`, and a verified base commit.
- `integration-ready` (`work`) depends on every implementation and pre-merge repair: merge the worktrees, build, inject once, reach health, write the readiness marker and artifact identity, then message the verifier. `fast-contract` (`work`) runs beside it.
- `verification` depends on `integration-ready`, and on `fast-contract` when that task exists; `review` depends on verification and sets `reviewedTaskId` to the latest implementation, with the implementer never the final reviewer.
- One batched `repair` collects every finding and required documentation update; its subject names the batch.
- `final integration` depends on every required review; `delivery` depends on it: push, open the PR, and record the final HEAD, artifact SHA-256, `git status`, and the PR URL. The merge stays the user's manual decision ([AGENTS.md](../AGENTS.md)).

Give every required contributor a task or an explicit message; use a profile's roster and tasks as supplied. Never create a freeze-candidate task; an implementer keeps its first repair batch.

### Scan before dispatch

Search the tests, guards, and configuration that reference each changed symbol; check the file budget; put every existing test that must change into `inScope`, since discovering one after dispatch is a planning defect. Parallel writes start only after the base passes verification. `changedPaths` must fall inside `inScope`; an out-of-scope path is an explicit exception the reviewer checks.

### Isolate parallel writes

A member has no working directory of its own. Create a worktree before dispatch, put its path in the task description, and require all work to be committed there. The captain checks with `worktree_status`, merges serially, and resolves conflicts; members do not merge. Without isolation, run serially instead of treating the prompt as a boundary.

### Rotate on context

- At 300k, rotate: remove the member and add a numbered fresh one such as `implementer-e3-2`, or keep the same member when the next task reads the same files and its context stays below the cap. At 400k, stop and hand over; the captain has the same caps.
- After each task the captain runs `npm run session:cost -- --team <name>`; `avgContextTokens` and `contextPressureTokens` decide, not a task count.
- A reassigned active task carries its checkpoint in `handoffProgress`; a fresh member starts from that, the task output, the PR, and the open findings, never from the old context.
- Role, model, effort, and tool policy come from the profile; task detail lives only in the description.

### Evidence and review

- The first verification records the gate artifact (`npm run gate-artifact -- --base <verified-base>`: HEAD, binary-diff SHA-256, porcelain, the four scope groups). Reuse it while that identity is unchanged; reconcile the scope groups against every task's `inScope` union.
- A member report is evidence, not fact: the captain rechecks critical claims against the artifact or command output.
- `review` and `requirements` complete only with `verdict=pass`; `needs_revision` and `reject` fail with findings naming a relative path, a line, and the required fix.
- Batch findings into one repair. A behavior change restarts `integration-ready`, then verification and review; a comments-or-docs repair runs `npm run check` and a delta review.
- PR open starts review: delivery creates a fresh independent review on the current head, and a new commit needs a new verdict. When a gate fails, decide whether the contract or the code is wrong; amend an unsatisfiable contract, never bypass the gate or rerun identical evidence.
- Read-only is a tool policy, not a prompt sentence: a `readonly` or `verify-only` member runs commands but never edits, commits, or pushes, and is never assigned a write task. The plugin does not enforce that yet, so the captain checks the route.
- Heavy channels serialize on the machine lock ([heavy-run.md](./heavy-run.md)). A temporary worktree must not write shared git identity: set `user.name` and `user.email` per command and check each new commit's author.
- UI evidence: a rendered change needs `npm run test:browser` at the verified head; [client-ui-review](../.agents/skills/client-ui-review/SKILL.md) owns the impact scope and finding format. A visual checker answers numbered yes/no questions with screenshots and evidence, and the reviewer folds the answers into its verdict.
- Panel evidence: check host health and the overview endpoint first, reuse one session, cap a check at ten browser calls, and use the fixture tool rather than editing live `.dsh-cowork` data.

### Delivery and closeout

`delivery` records integration-ready times, marker wait, E2E attempts, gate runs, injections, artifact identity, and failure causes; the task ledger and `session:cost` are the source, and evidence is never fabricated or coverage lowered to hit a target. Leftovers are fixed in scope or recorded in [KNOWN_ISSUES](./KNOWN_ISSUES.md) with owner and exit condition. No per-step handoff, result, or decision files, and no leftovers in the PR description.

### Tool policies and plugin limits

- Members can read `.agent-teams/` state, and messages and task outputs persist there: never put a secret or personal data in either.
- An inline `plan` takes five fields per task (`id`, `subject`, `description`, `assignee`, `dependencies`); a quality contract needs `create_task`, and a profile with quality gates needs `taskPlanning: captain`.
- At most 16 named profiles and 32 seeded tasks. The captain sees the first 240 characters of a protocol, a member up to 400, so a rule that must survive truncation belongs in a tool contract or this file.
- Same-file concurrent writes are unprotected; overlap detection covers only `implementation` and `repair` and rejects at creation, so ordinary `work` tasks get no check.

## When it fails

- After one honest retry of an identical failure, stop and diagnose with [failure-triage](../.agents/skills/failure-triage/SKILL.md); do not run a third time.
- A red gate is reported red: name the failing check and what was tried; never disable it, weaken it, or claim green. If the contract cannot be met honestly, amend it and record why.
- Missing authorization stops the work and produces a question with options; an approval answers only the question asked, not a retry, a wider scope, or a merge.
