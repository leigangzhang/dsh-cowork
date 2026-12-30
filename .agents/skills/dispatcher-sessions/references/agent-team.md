# AgentTeam

Rules for running a change as an AgentTeam. The mode choice is in [SKILL.md](../SKILL.md#choose-the-mode); shared rules, caps, baseline sync, host budget, and merge authorization are in [SKILL.md](../SKILL.md). Profile installation and the asset index are in [assets/README.md](../assets/README.md).

## When an AgentTeam fits

Three red lines reject a team: parallelism below two, a member task smaller than one session, and shared mutable state. A team fits when two or more independent write or review lines have no shared mutable state, as the mode table in [SKILL.md](../SKILL.md#choose-the-mode) states. Parallel work is permission, not an obligation: coupled ownership, or a second writer waiting on the first, runs serially.

## Choose the profile

Profiles supply roles, models, effort, tool policies, and a short protocol. Choose by work shape:

| Work shape | Profile |
|---|---|
| implementation + independent verification + verdict | `impl-review` |
| two or three implementations with disjoint write scopes | `impl-review-parallel`, `impl-review-triangle` |
| layered refactor with disjoint write scopes | `refactor-parallel` |
| a second pair of eyes on the captain's change | `pair-review` |
| one-off task with fixed execution/verdict split | `ad-hoc` |

Read-only audits, competing failure hypotheses, and multi-script fan-out use `ad-hoc` or a dispatcher session instead.

Use `approval: "automatic"` only when the owner explicitly asks to start immediately, and state the roster and DAG in the reply; it conflicts with a plan that waits for Web approval. `automatic` does not authorize a merge, release, or deployment. Profiles are installed with [apply-profile.mjs](../assets/README.md#install-the-profile); never install one as part of a check.

## Build the DAG

Use the smallest DAG that proves the change. A quality task states its objective and acceptance criteria; `implementation` and `repair` also state `inScope` (explicit paths, never globs) and `verify`.

- `impact-scan` (`work`) starts first; `requirements` (`requirements`) is optional and follows it.
- Implementations follow the scan. Parallel ones have disjoint `inScope`, an explicit `worktreePath`, and a verified base commit.
- `integration-ready` (`work`) depends on every implementation and repair before the merge: merge the worktrees, build, inject once, reach health, write the readiness marker and artifact identity, then message the verifier. `fast-contract` (`work`) runs beside it.
- `verification` depends on `integration-ready`, and on `fast-contract` when that task exists; `review` depends on verification and sets `reviewedTaskId` to the latest implementation, with the implementer never the final reviewer.
- One batched `repair` collects every finding and required documentation update; its subject names the batch.
- `final integration` depends on every required review; `delivery` depends on it: push, open the PR, and record the final HEAD, artifact SHA-256, `git status`, and the PR URL. The merge follows [Review and merge](../SKILL.md#review-and-merge).

Give every required contributor a task or message; use a profile's roster and tasks as supplied. Never create a freeze-candidate task: the implementer keeps its first repair batch.

## Scan before dispatch

Search the tests, guards, and configuration that reference each changed symbol; check the file budget; put every test that must change into `inScope`. Parallel writes start only after the base passes verification. `changedPaths` stays inside `inScope`; an out-of-scope path is an explicit exception the reviewer checks.

## Isolate parallel writes

Create a worktree before dispatch, put its path in the task, and require all work committed there. The captain checks with `worktree_status`, merges serially, and resolves conflicts; members do not merge. Without isolation, run serially instead of treating the prompt as a boundary.

Heavy channels serialize on the machine lock ([heavy-run.md](../../../../docs/heavy-run.md)); a temporary worktree must not write shared git identity, so it sets `user.name` and `user.email` per command and checks each new commit's author.

## Rotate on context

- Rotate at the default handoff line in [Context caps](../SKILL.md#context-caps): remove the member and add a numbered fresh one (e.g. `implementer-e3-2`), keeping it only while the next task reads the same files and stays below the cap. At the stop line, stop and hand over; the captain has the same caps.
- After each task the captain runs `npm run dev:session-cost -- --team <name>`; `avgContextTokens` and `contextPressureTokens` decide, not a task count. This command is the AgentTeam ledger; dispatcher stage metrics use `session-stats.mjs` in [references/dispatch.md](dispatch.md#dispatch-log-and-report).
- A reassigned task carries its checkpoint in `handoffProgress`; a fresh member starts from that, the task output, the PR, and the open findings, never the old context.
- Role, model, effort, and tool policy come from the profile; task detail lives only in the description.

## Evidence and review

- The first verification records the gate artifact (`npm run dev:gate-artifact -- --base <verified-base>`: HEAD, binary-diff SHA-256, porcelain, the four scope groups). Reuse it while that identity is unchanged; reconcile the scope groups against every task's `inScope` union.
- A member report is evidence, not fact: the captain rechecks critical claims against the artifact or command output.
- `review` and `requirements` complete only with `verdict=pass`; `needs_revision` and `reject` fail with findings naming a relative path, a line, and the required fix.
- Batch findings into one repair. A behavior change restarts `integration-ready` and verification. Run `npm run check:repo-rules` for docs or comments. Follow the [re-review rules](review-and-merge.md#review-rounds-and-fixes) when deciding whether to send the repair for review.
- After pushing and opening the PR, dispatch independent review immediately, alongside CI. A new head needs a new verdict by default. Apply the [small-fix exceptions](review-and-merge.md#review-rounds-and-fixes) and [merge conditions](review-and-merge.md#merge-handoff), including green CI and the sync PR rule. When a gate fails, diagnose the contract or code; amend an unsatisfiable contract without bypassing checks or repeating identical evidence.
- Read-only is a tool policy, not a prompt sentence: `readonly` has no shell, `verify-only` runs commands but must not edit, commit, or push, and neither is assigned a write task. The execution guard refuses a delegated session without visible `write`/`edit` when it writes, commits, or pushes, failing open without `tools.schemas`; the captain checks the route. `verify-only` is not a sandbox: `bash -c` is outside the shell scanner.
- UI evidence: a rendered change needs `npm run test:browser` at the verified head; [client-ui-review](../../client-ui-review/SKILL.md) owns the impact scope and finding format. A visual checker answers numbered yes/no questions with screenshots, and the reviewer folds the answers into its verdict.
- Panel evidence: check host health and the overview endpoint first, reuse one session, cap a check at ten browser calls, and never edit live `.dsh-cowork` data.

## Delivery and closeout

`delivery` records integration-ready times, marker wait, E2E attempts, gate runs, injections, artifact identity, and failure causes; the task ledger and `dev:session-cost` are the source, and evidence is never fabricated or coverage lowered to hit a target. Leftovers are fixed in scope or recorded in [KNOWN_ISSUES](../../../../docs/KNOWN_ISSUES.md) with owner and exit condition. Do not commit per-step handoff, result, or decision files to the repository, and leave nothing unrelated in the PR body; run reports are gitignored records as [dispatch.md](dispatch.md#dispatch-log-and-report) defines.

Closeout records are generated, not typed: `npm run dev:closeout-record` writes `.dsh-cowork/closeout/<stage>.json` from the gate ledgers and `dev:session-cost`, and `node tools/closeout-verify.mjs --record <path> --head <sha>` fails on an edited count or token. CI reports records `not-applicable`.

## Plugin limits

- `.agent-teams/` state files store messages and task output in plaintext: never put secrets or personal data there.
- Inline `plan` has five fields per task; a quality contract needs `create_task`, and quality-gate profiles need `taskPlanning: captain`.
- At most 16 profiles and 32 seed tasks; the captain sees 240 characters of protocol and a member 400, so a rule that must survive truncation belongs in the tool contract or this reference.
- Overlap detection covers only `implementation` and `repair`; concurrent writes to the same file have no other protection.
