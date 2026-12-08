# Executing work: modes, dispatch, and delivery

Read this before deciding who executes a change, creating a team, or taking a task. It owns the three run modes, their shared rules, the AgentTeam DAG, review and delivery, and the context cap. Team profiles own the roster, models, tool policies, and protocols; a user instruction overrides this file, and the exception is recorded in the task. GitHub mechanics stay in [github-workflow.md](./github-workflow.md).

## Who runs the work

| | Single session | Dispatcher + execution sessions | AgentTeam |
|---|---|---|---|
| Fits when | one PR, a few hours, you are present for approvals | several stages over half a day or more, you are not always present | two or more independent write or review lines with no shared mutable state |
| Who executes | one session | one fresh session per stage; the dispatcher never writes code | the captain designs the DAG, members execute, an independent reviewer decides |
| Context cap | 300k: hand off and continue fresh | 300k: the stage hands over; the next stage starts fresh | 300k: rotate the member; 400k: no push, PR, or review dispatch |
| Waiting | one event at a time | events wake the dispatcher | plugin scheduling |
| Authorization | ask inline, one action per approval | the stage template pre-authorizes routine actions; the dispatcher decides inside it and sends only exceptions to you | profile tool policies; a boundary crossing is refused |
| Do not use | work likely to exceed one context window | a single stage | parallelism below two, a task smaller than one session, shared mutable state |

The cap is 300,000 tokens of context to hand over and 400,000 to stop, for the captain too. Parallel work is permission, not an obligation: coupled ownership, or a second writer waiting on the first, runs serially.

## Rules that hold in every mode

- **Completion is the gate aggregate.** The aggregate is `npm run gates -- pr --base <verified-base>`; [pre-push-checks](../.agents/skills/pre-push-checks/SKILL.md) selects it or a narrower lane, and a narrower run is not a green claim for the whole change.
- **One delivery order.** Branch → local checks and evidence → PR → independent review → fixes → one evidence recording → delta confirmation on the final HEAD → the user's merge. A later commit invalidates the earlier evidence and the review it supported.
- **A handoff is the next session's input.** It carries what is done and not done, the evidence location, open questions, the HEAD, the changed paths, the commands with exit codes, and the open findings; a reader continues without the transcript.
- **Stop or wait on an event, not a clock.** Stop at the context cap, after a second identical failure, or before an action the user has not authorized; report what ran and what did not. A wait over two minutes ends the turn: `cowork_wait` (GitHub run, PR checks, session event), one background `gh run watch <id>`, a handoff, or a terminal task state. The guard refuses `sleep`, polling loops, and direct `gh run rerun`; reruns go through `npm run gates -- heavy:rerun <runId>`, counted, with one-time approval on the second.
- **Numbers come from their source.** Closeout counts, durations, and tokens come from the task ledger and `npm run session:cost -- --team <name>`; an executing session never self-reports its cost.
- **Parallel branches need disjoint ownership.** Inside one wave of the current [plan](./plan/README.md), one worktree per writer, the merge order written down before the work starts, and the last merger records the evidence.

## Single session

Use one session for one PR that ends within a few hours with you present for approvals: read the owning documents, take one `agent/<topic>` branch, work, run the gate aggregate, open the PR, request one independent review (a reviewer subagent counts), and address the findings. At 300k it writes the handoff; at 400k it stops. The plugin injects the stage id, usage and both lines into each step's context and refuses `git push`, `gh pr create`, and review dispatch at the stop line ([context](subsystems/context.md)).

## Dispatcher and execution sessions

The dispatcher owns the plan, the user conversation, the authorization, and which stage runs next. It does not write code and does not read transcripts; it verifies a stage report against the repository or command output at the stage boundary only.

Each stage runs in a fresh top-level session created from the project root; the stage task names the worktree. Load [dispatcher-sessions](../.agents/skills/dispatcher-sessions/SKILL.md) before dispatching: it owns creation, observation, the approval boundary, and the merge handoff. The five stage fields and their order come from [.agents/orchestration/stages/TEMPLATE.md](../.agents/orchestration/stages/TEMPLATE.md); the prompt and every script flag are in [.agents/orchestration/dispatcher.md](../.agents/orchestration/dispatcher.md).

## AgentTeam

Three red lines reject a team: parallelism below two, a member's work smaller than one session, and tasks sharing mutable state.

### Choose the profile

Profiles supply roles, models, effort, tool policies, and a short protocol. Choose by the shape of the work:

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

Create it with `approval: "automatic"` only under the user's standing request to start immediately, and state the roster and DAG in the reply; a slash directive that stages the plan for Web approval contradicts it. Automatic approval does not authorize merging, publishing, or deployment.

### Build the DAG

Use the smallest DAG that proves the change. A quality task states its objective and acceptance criteria; `implementation` and `repair` also state `inScope` (explicit paths, never globs) and `verify`.

- `impact-scan` (`work`) starts first; `requirements` (`requirements`) is optional and follows it.
- Implementations follow the scan. Parallel ones have disjoint `inScope`, an explicit `worktreePath`, and a verified base commit.
- `integration-ready` (`work`) depends on every implementation and pre-merge repair: merge the worktrees, build, inject once, reach health, write the readiness marker and artifact identity, then message the verifier. `fast-contract` (`work`) runs beside it.
- `verification` depends on `integration-ready`, and on `fast-contract` when that task exists; `review` depends on verification and sets `reviewedTaskId` to the latest implementation, with the implementer never the final reviewer.
- One batched `repair` collects every finding and required documentation update; its subject names the batch.
- `final integration` depends on every required review; `delivery` depends on it: push, open the PR, and record the final HEAD, artifact SHA-256, `git status`, and the PR URL. The merge stays the user's manual decision ([AGENTS.md](../AGENTS.md)).

Give every required contributor a task or message; use a profile's roster and tasks as supplied. Never create a freeze-candidate task: the implementer keeps its first repair batch.

### Scan before dispatch

Search the tests, guards, and configuration that reference each changed symbol; check the file budget; put every test that must change into `inScope`. Parallel writes start only after the base passes verification. `changedPaths` stays inside `inScope`; an out-of-scope path is an explicit exception the reviewer checks.

### Isolate parallel writes

Create a worktree before dispatch, put its path in the task, and require all work committed there. The captain checks with `worktree_status`, merges serially, and resolves conflicts; members do not merge. Without isolation, run serially instead of treating the prompt as a boundary.

### Rotate on context

- At 300k, rotate: remove the member and add a numbered fresh one (e.g. `implementer-e3-2`), keeping it only while the next task reads the same files and stays below the cap. At 400k, stop and hand over; the captain has the same caps.
- After each task the captain runs `npm run session:cost -- --team <name>`; `avgContextTokens` and `contextPressureTokens` decide, not a task count.
- A reassigned task carries its checkpoint in `handoffProgress`; a fresh member starts from that, the task output, the PR, and the open findings, never the old context.
- Role, model, effort, and tool policy come from the profile; task detail lives only in the description.

### Evidence and review

- The first verification records the gate artifact (`npm run gate-artifact -- --base <verified-base>`: HEAD, binary-diff SHA-256, porcelain, the four scope groups). Reuse it while that identity is unchanged; reconcile the scope groups against every task's `inScope` union.
- A member report is evidence, not fact: the captain rechecks critical claims against the artifact or command output.
- `review` and `requirements` complete only with `verdict=pass`; `needs_revision` and `reject` fail with findings naming a relative path, a line, and the required fix.
- Batch findings into one repair. A behavior change restarts `integration-ready`, then verification and review; a comments-or-docs repair runs `npm run check` and a delta review.
- PR open starts review: delivery creates an independent review on the current head; a new commit needs a new verdict. When a gate fails, decide whether the contract or the code is wrong; amend an unsatisfiable contract, never bypass it or rerun identical evidence.
- Read-only is a tool policy, not a prompt sentence: `readonly` has no shell, `verify-only` runs commands but must not edit, commit, or push, and neither is assigned a write task. The execution guard refuses a delegated session without visible `write`/`edit` when it writes, commits, or pushes, failing open without `tools.schemas`; the captain checks the route. `verify-only` is not a sandbox: `bash -c` is outside the shell scanner.
- Heavy channels serialize on the machine lock ([heavy-run.md](./heavy-run.md)); a temporary worktree must not write shared git identity, so it sets `user.name` and `user.email` per command and checks each new commit's author.
- UI evidence: a rendered change needs `npm run test:browser` at the verified head; [client-ui-review](../.agents/skills/client-ui-review/SKILL.md) owns the impact scope and finding format. A visual checker answers numbered yes/no questions with screenshots, and the reviewer folds the answers into its verdict.
- Panel evidence: check host health and the overview endpoint first, reuse one session, cap a check at ten browser calls, and never edit live `.dsh-cowork` data.

### Delivery and closeout

`delivery` records integration-ready times, marker wait, E2E attempts, gate runs, injections, artifact identity, and failure causes; the task ledger and `session:cost` are the source, and evidence is never fabricated or coverage lowered to hit a target. Leftovers are fixed in scope or recorded in [KNOWN_ISSUES](./KNOWN_ISSUES.md) with owner and exit condition. No per-step handoff, result, or decision files, and no leftovers in the PR body.

Closeout records are generated, not typed: `npm run closeout:record -- --stage <id> --run <runId> --session <id>` writes `.dsh-cowork/closeout/<stage>.json` from the gate ledgers and `session:cost`; `node tools/closeout-verify.mjs --record <path> --head <sha>` fails on an edited count or token. The directory is gitignored, so `npm run check` reports records `not-applicable` in CI.

### Tool policies and plugin limits

- `.agent-teams/` state holds messages and task outputs in plain text: never put a secret or personal data there.
- An inline `plan` takes five fields per task; a quality contract needs `create_task`, and a quality-gate profile needs `taskPlanning: captain`.
- At most 16 profiles and 32 seeded tasks; the captain sees 240 characters of a protocol and a member 400, so a rule that must survive truncation belongs in a tool contract or here.
- Overlap detection covers only `implementation` and `repair`; same-file concurrent writes are otherwise unprotected.

## When it fails

- Diagnose a repeated identical failure with [failure-triage](../.agents/skills/failure-triage/SKILL.md); the root hard rule owns the retry limit.
- A red gate is reported red: name the failing check and what was tried; never disable it, weaken it, or claim green. If the contract cannot be met honestly, amend it and record why.
- Missing authorization stops the work and produces a question with options; an approval answers only the question asked, not a retry, a wider scope, or a merge.
