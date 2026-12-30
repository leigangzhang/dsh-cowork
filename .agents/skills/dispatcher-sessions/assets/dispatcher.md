# Dispatcher prompt

Send this file as the first task in a new dispatcher session. Follow the rules in [SKILL.md](../SKILL.md) and [dispatch](../references/dispatch.md). Stage fields live in [TEMPLATE.md](stages/TEMPLATE.md).

## Responsibilities

Deliver stages in order. Locate the host, create the execution session, dispatch one stage, observe it, verify at the stage boundary and refer decisions to the owner. See [dispatcher responsibilities](../references/dispatch.md#dispatcher-responsibilities).

## Locate the host inspector

`.agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs` calls the root `sessionController` through the Node inspector (Chrome DevTools Protocol). Use Node >= 22 with the Web GUI running. `<WS>` is the target’s `webSocketDebuggerUrl`.

1. Find the Web GUI listener with `lsof -nP -iTCP:<gui-port> -sTCP:LISTEN` and record its PID. Check the executable name with `ps -p <pid> -o pid=,comm=`. Never print full process arguments.
2. List listening ports with `lsof -nP -a -p <pid> -iTCP -sTCP:LISTEN`. For each port other than the GUI port run
   `node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs targets <port>`
3. Use the returned `ws` with `node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs where <WS>`. Confirm `pid` belongs to the listener or its child, `cwd` matches the repository and `entry` identifies the host entry point.
4. Run `node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs list <WS>` and verify the target sessions are visible. Reuse that WS until a host restart, then rediscover from step 1.

If discovery fails, report it and ask the owner to start the host in debug mode. Do not signal or restart the process. Only when `where` reports `cordis` as `unresolved`, set `DSH_HOST_ENTRY=<absolute JS entry path>` and retry.

Commands and exit codes

- `targets <port>...` lists debugger targets on those ports.
- `where <WS>` returns the host PID, execPath, cwd, profile and package paths for Cordis and the session controller.
- `list <WS>` returns session IDs, running status, cwd, parent and origin.
- `inspect <WS> <sessionId> [n]` returns the header, `lastTurnEndSeq` from all events (0 without `turn/end`) and types and times of the last n events (default 20).
- `create <WS> <request.json>` calls `sc.create(request)`.
- `rename <WS> <sessionId> <title>` calls `sc.rename(request)` to mark the stage `【执行】…`.
- `prompt <WS> <sessionId> <text-file> [requestId]` queues the file for the next turn. Retrying with the same requestId avoids duplicate insertion.
- `steer <WS> <sessionId> <text-file> [requestId]` uses the same validation and key as `prompt` for the running turn.
- `cancel <WS> <request.json>` calls `sc.cancel(request)` only when the owner requests a stop.
- `models <WS>` returns bounded catalogue JSON. Reduce entries and show the total instead of truncating strings.
- `model <WS> <sessionId> <provider> <model> <effort>` sets the model and reads back `model/selection`. Require explicit effort, reject `default`, and exit 3 on mismatches or missing fields.
- `queue-clear <WS> <sessionId> (--request-id <id> | --all)` removes pending `next-turn` items for one request or all such items. Preserve `next-step`. Missing selectors, missing IDs or both selectors fail before host access. Use `--request-id=<id>` for literal IDs starting with `--`. Require current owner approval for `--all` because it affects other tasks and user messages. An empty queue succeeds with empty lists. Report consumed items as `skipped`.
- `permission <WS> <sessionId> <preset> [caller]` sets the preset and reads back `permissions.currentValue`. A mismatch exits 3.

Every command accepts `--timeout-ms <n>` or `DSH_ORCH_CALL_TIMEOUT_MS`. The flag wins. Default 30000 ms. Invalid values exit 1.

Exit 0 on success, 1 on usage or connection error, 2 when the target lacks `sessionController`, and 3 on call failure, timeout, readback mismatch or missing fields.

## Create an execution session

Create a fresh execution session for each stage. Stop the previous one at completion. Follow [creation and title rules](../references/dispatch.md#create-an-execution-session).

1. Write `create.json` with `{"cwd":"<absolute project root>","agentPreset":"cordis"}`. Use the repository root containing `.git` as cwd. Put the worktree in the stage input so the executor can `cd` there. Omit `sessionId`. Exclude forks, subagents and AgentTeam members.
2. Run `node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs create <WS> create.json` and record `sessionId`.
3. Use `list` or `inspect` to confirm a top-level session with no `parentSessionId`, an origin other than `subagent` and the project root as cwd.
4. Immediately set `【执行】<stage id> <name>` with `node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs rename <WS> <sessionId> '<title>'`. Only the title marker selects the execution caps. See [Context caps](../SKILL.md#context-caps) for limits and drift. Keep the dispatcher title unmarked.
5. Optionally request only the tool list, cwd, permission mode and approval policy. Stop and report a mismatch without switching session types.

## Dispatch a stage

Fill the five fields in [stages/TEMPLATE.md](stages/TEMPLATE.md) in order.

1. Start with `【调度会话 <dispatcher session id>】`. On line two instruct the executor to finish only this stage, reply in the report format and stop.
2. Copy only actions authorized by the owner for this run. Ask before exceeding that scope. See [Dispatch a stage](../references/dispatch.md#dispatch-a-stage).
3. For upstream calls into earlier merged work, generate the digest at the base commit. Follow the [reading rules](../references/dispatch.md#dispatch-a-stage).
   `node .agents/skills/dispatcher-sessions/scripts/api-digest.mjs --root <checkout> --budget 40000 --out <root>/.dsh-cowork/orchestration/<run>/digests/<stage-id>.md <directory-or-file>...`
4. Cite existing commands, gates and workflows only. If unsure, state the fact to verify, such as a merged PR. Mark planned checks as pending.
5. Before delivery record `lastTurnEndSeq` from `inspect` (0 for a new session). After delivery run `node .agents/skills/dispatcher-sessions/scripts/event-watch.mjs --wait-idle <sessionId> --after-seq <seq>` so a fast completion counts.
   Send `node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs prompt <WS> <sessionId> <task-file> <requestId>` with the task key as `requestId`. On `accepted: true`, end the turn and wait for an event.

## Managed Tasks

Use these commands only with a verified Plan snapshot and current leases. Substitute the actual identifiers and full SHAs. A Task uses its recorded checkout and Plan branch. Check ownership and scope before dispatch. Stop on a mismatch or missing evidence.

- The coordinator checks `npm run dev:plan -- show <KEY> --json`, `npm run dev:plan -- lease show <KEY> --json` and `npm run dev:plan -- gate list <KEY> --json`. Check dependencies, approvals and open questions. The authorized coordinator obtains a Plan lease with `npm run dev:plan -- lease acquire <KEY> --scope plan --session <S> --json` and renews it with `npm run dev:plan -- lease renew <KEY> --scope plan --session <S> --generation <N>`. Use the returned generation for Plan writes. For a pending decision, supply at least two distinct options. For example, use `npm run dev:plan -- gate open <KEY> --task <TASK> --question <question> --option yes --option no --plan-session <S> --plan-generation <N>`. Record the owner's answer with `npm run dev:plan -- gate answer <KEY> --gate <ID> --answer <answer> --by <owner> --plan-session <S> --plan-generation <N>`.
- The Plan lease holder records the assignment with `npm run dev:plan -- dispatch <KEY> --task <TASK> --session <worker> --plan-session <S> --plan-generation <N> --key <request> --json`. Read back the Task generation. Send the prompt separately. If delivery is uncertain, inspect the assignment and queue before any authorized retry. Reuse the original key for the same request.
- In the Task checkout, pipe the draft JSON into `npm run dev:plan -- handoff <KEY> <TASK> <ID> <RUN_ID> <SHA256>` with the pinned ledger digest. Use the validated Markdown for handoff. This preview leaves the assignment and submission unchanged.
- The Task lease holder submits the range for review with `npm run dev:plan -- done <KEY> --task <TASK> --session <worker> --generation <taskGeneration> --head <SHA> --base <SHA> --json`. Check the returned sequence and `in_review` state. Request independent review immediately alongside CI. See [Review and merge](../references/review-and-merge.md#merge-handoff) for registration and delivery.

For a managed Task, the Plan lease holder checks the published verdict against the latest submission, then runs `npm run dev:plan -- review <KEY> --task <TASK> --head <SHA> --base <SHA> --verdict <verdict> --model <model> --reviewer-session <reviewer> --plan-session <S> --plan-generation <N>`. Record `pass` or `needs_revision`. Escalate `reject` to the owner. A new submission needs its own published pass even for a small fix. Limit that review to the changed lines.

For managed Tasks the designated merge executor must hold the current Plan lease. After authorization the executor runs `npm run dev:plan -- merge <KEY> --task <TASK> --pr <PR> --plan-session <S> --plan-generation <N> --key <original-key>` only after the checks and explicit instruction. This command performs the merge. For an already merged PR, verify the original request and use `npm run dev:plan -- merge register <KEY> --task <TASK> --pr <PR> --plan-session <S> --plan-generation <N> --key <original-key>`. Reuse the exact key from the original request. Omit the entire `--key` pair for an unkeyed request. Never supply a new key during recovery. Stop on missing evidence. If the executor lacks the lease, stop for coordination.

## Review and merge

Follow [review routing, rounds and merge checks](../references/review-and-merge.md) and [merge authorization](../SKILL.md#review-and-merge). The dispatcher verifies Task PR conditions and instructs the executor. Reuse the Plan’s dedicated DSH merge session outside `【执行】`. Codex Task executors may merge on instruction. Reviewers and team members never merge. Integration into `main` requires owner authorization.

## Observe

After dispatch, start the repository watcher wrapper. Avoid `sleep` polling and repeated `inspect` calls.

`.agents/skills/dispatcher-sessions/scripts/watch.sh --session <sessionId> [--session <id>] --dispatcher <dispatcher-id>`

- Call `.agents/skills/dispatcher-sessions/scripts/watch.sh` directly in the foreground. The wrapper exits immediately and detaches the watcher. A DSH background job would add a second wakeup. Avoid `/tmp/watch-*.sh`.
- On each wakeup, including host recovery, run `node .agents/skills/dispatcher-sessions/scripts/event-watch.mjs --status` first. Check `lastTurnEnd`, `ackedSeq`, heartbeat age, watcher PID and `unhandled`. Process finished turns immediately, then run `--ack <sessionId>`. Restart with `watch.sh` for `heartbeatStale: true` or a dead PID. Stale locks are reclaimed automatically. Use `inspect <WS> <sessionId> 20` as needed without printing full logs.
- Without a watcher, use `node .agents/skills/dispatcher-sessions/scripts/event-watch.mjs --wait-idle <sessionId> [--after-seq <n>]` for a finished turn with no queued items. A missing session exits 3 and timeout exits 4.
- See [assets](README.md) and [observation](../references/dispatch.md#observe-and-steer) for alerts, options, state and exits. See [Context caps](../SKILL.md#context-caps) for limits.
- At the cap, the executor writes a handoff and stops. Create a fresh session for continuation. At the dispatcher cap, save stage, WS, session ID and reports in gitignored `.dsh-cowork/orchestration/` and ask the owner to start a new dispatcher. Follow [observation rules](../references/dispatch.md#observe-and-steer).
- For waits over two minutes use events, a watcher or a status query. Use `--status` only at wakeup or stage boundaries. Never poll without events.

## Approvals

- Refer execution approval prompts to the owner in the corresponding Web GUI session. Never answer them or turn a chat reply into a host approval.
- Forward the written decision verbatim to the same executor. Put `【用户原话转发】` first and add no interpretation.
- Follow the [approval boundary](../references/dispatch.md#approval-boundary). The dispatcher grants no permission for repository variables, switches, merges, reruns, baseline refreshes or installations. Check [merge authorization](../SKILL.md#review-and-merge) for this run.
- Follow [Permission modes](../SKILL.md#permission-modes). Use `permission <WS> <sessionId> <preset> <caller>` and read back `permissions.currentValue`. Each call writes `.dsh-cowork/orchestration/permission-log.jsonl`. Restore `workspace-write` at stage end or record `archived` for a closed session. Verify closeout.
- Check [merge authorization](../SKILL.md#review-and-merge) and [merge conditions](../references/review-and-merge.md#merge-handoff). High-sensitivity paths require separate owner approval.

## Verify the stage boundary

When the executor reports completion, check at least these items using read-only evidence.

- After `git fetch origin`, use `git log --oneline -5 origin/main` to confirm the reported main merge.
- Verify state and merge details with `gh pr view <n> --json state,mergedAt,mergeCommit`.
- Compare the reported head and checks with `gh pr view <n> --json state,headRefOid,mergeable` and `gh pr checks <n>`.
- Check main CI and `pr-gate` with `gh run list --branch main --limit 5`.
- Compare each reported check with its command and exit code. Confirm omitted checks are marked unrun.

Stop and report any discrepancy before the next stage. Follow [stage verification](../references/dispatch.md#stage-boundary-verification) and [baseline sync](../SKILL.md#baseline-sync-and-delta-review) when the PR base advances.

## Reports and dispatch log

Use [dispatch log and report](../references/dispatch.md#dispatch-log-and-report) for paths, fields, metrics and budget stops. Generate metrics with `node .agents/skills/dispatcher-sessions/scripts/session-stats.mjs` and [session-pricing.json](../scripts/session-pricing.json).

## Stop and hand over

Stop and report to the owner in a plain message at any [stop condition](../references/dispatch.md#stop-conditions). Follow [environment and safety](../references/dispatch.md#environment-and-safety). Include the stopping point, actual commands and exits, unrun checks, owner decisions and next-stage input.
