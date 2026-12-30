# Orchestration assets

These versioned agent assets replace the external `dsh-config/` copies. Keep the dispatcher prompt, stage template and AgentTeams profile here. Git history replaces old `.bak` files. Repository budgets and checks apply.

| File | Purpose |
|---|---|
| `dispatcher.md` | Host discovery, execution sessions, dispatch, observation, stage verification, approvals and stops. See [SKILL.md](../SKILL.md). |
| `stages/TEMPLATE.md` | Five stage fields and the required order of repository work before external writes. |
| `profiles/agent-teams.patch.yml` | AgentTeams source entry for `.agents/skills/dispatcher-sessions/scripts/apply-profile.mjs`. |

## Fixed markers

Keep these literals when translating instructions.

- `【执行】` selects execution limits and guards in the title. `【调度会话 <dispatcher session id>】` identifies the sender on the first line of a Task. `【用户原话转发】` identifies an unedited owner decision.
- `【队长】` identifies the captain section. `【成员】` separates member instructions for protocol length and cap checks.
- The stage checker matches five headings in order. `目标` identifies the goal, `输入` the inputs, `预先授权的动作` the authorized scope, `完成检查` the completion checks and `报告格式` the report format.
- `转贴自 <会话 id>` records the source of a reposted review. `人工决策` identifies the protected rows in the known issues file.

## Install the profile

The default target is the development web profile. Select desktop explicitly. The owner must authorize installation and reinstall the updated source for changes to take effect.

```sh
node .agents/skills/dispatcher-sessions/scripts/apply-profile.mjs --check          # Compare only
node .agents/skills/dispatcher-sessions/scripts/apply-profile.mjs                  # Install for web
node .agents/skills/dispatcher-sessions/scripts/apply-profile.mjs --profile desktop
node .agents/skills/dispatcher-sessions/scripts/apply-profile.mjs --profile all
```

- `--check` compares values because DSH rewrites and reorders patches.
- Back up to `<path>.bak-sync-<timestamp>` before writing. Replace only the agent-teams entry and preserve other top-level entries.
- Use `--profile-file <path>` with a copy for tests and rehearsals.
- Restart the host after installation or follow its `patchReload` policy.

## Dispatch execution sessions

Use `dispatcher.md` for steps, [SKILL.md](../SKILL.md) and [dispatch](../references/dispatch.md) for rules and `stages/TEMPLATE.md` for the task. Keep filled tasks in run records.

Six scripts in `.agents/skills/dispatcher-sessions/scripts/`

| Script | Purpose |
|---|---|
| [`dsh-orch.mjs`](../scripts/dsh-orch.mjs) | Calls `sessionController` through the Node inspector. Commands include `targets`, `where`, `list`, `inspect`, `create`, `rename`, `prompt`, `steer`, `cancel`, `models`, `model`, `queue-clear` and `permission`. Use `rename` for `【执行】<stage id> …`. `model` requires explicit effort, rejects `default` and checks `model/selection` (exit 3 on missing fields or mismatch). `models` limits entries and shows the total without truncating strings. `queue-clear` requires exactly one of `--request-id <id>` or `--all` before host access. Use `--request-id=<id>` for IDs starting with `--`. With current approval, `--all` clears only `next-turn`, preserves `next-step` and reports consumed items as `skipped`. `permission` sets and verifies the preset. All commands accept `--timeout-ms <n>` or `DSH_ORCH_CALL_TIMEOUT_MS` with flag precedence, default 30000 and exit 1 for invalid values. |
| [`apply-profile.mjs`](../scripts/apply-profile.mjs) | Compare or install `profiles/agent-teams.patch.yml`. |
| [`api-digest.mjs`](../scripts/api-digest.mjs) | List exports with line numbers and signatures without bodies. Long types include `sed` ranges. Generate at base before dispatch and give the digest in the input instead of requiring whole-layer reads. `--budget <characters>` exits 3 on overflow. |
| [`event-watch.mjs`](../scripts/event-watch.mjs) | Observe execution sessions with persistent deduplication (`lastTurnEndSeq`, `contextLevel`, `ackedSeq`), PID locking, heartbeats and inspector rediscovery. Wake via `sc.prompt` only on unacknowledged `turn/end`, pending approval, 20 minutes of silence, [context alerts](../SKILL.md#context-caps) (`context-450k`/`context-500k`), timeout or nonzero exit. `--status` shows bounded state and unfinished handling. `--ack <sessionId>` records acknowledgment. `--once --dry-run` checks without writing state. `--wait-idle <sessionId> [--after-seq <n>]` requires a newer turn end, an idle session and an empty queue. Missing session exits 3, timeout exits 4. The host lacks event subscriptions so this uses polling. Reassess when subscriptions arrive. |
| [`watch.sh`](../scripts/watch.sh) | Detach `event-watch.mjs` with redirected output. Run the wrapper in the foreground to avoid a second DSH background completion notice. `WATCH_STATE_DIR` and `WATCH_LOG` override paths. Prints watcher PID and log path. |
| [`session-stats.mjs`](../scripts/session-stats.mjs) | Read session records under `~/.dsh/sessions/` for steps, step-20 and peak context, cache hits, misses, output tokens and costs using [session-pricing.json](../scripts/session-pricing.json). Supports multiple sessions and totals for the dispatch log. |

## Watcher state, `--status` and `--ack`

Use the repository wrapper for detached observation. Alerts go through `sc.prompt` without a DSH job completion notice.

```sh
.agents/skills/dispatcher-sessions/scripts/watch.sh --session <id> [--session <id>] --dispatcher <id> \
  [--port 3080] [--ws <WS>] [--state-dir <dir>] [--poll-ms 30000] [--max-poll-ms 300000] \
  [--stall-minutes 20] [--timeout-minutes 240] [--projcache-dir <dir>] \
  [--once] [--dry-run]
```

`--state-dir` or `DSH_WATCH_STATE_DIR` overrides `.dsh-cowork/orchestration/watch-state/`. Each session has `<sessionId>.json` with `version`, `sessionId`, `dispatcherId`, `watcher{pid,startedAt,heartbeatAt,heartbeatAtMs,lastPollAt,lastPollAtMs,pollMs,ws,lastPollOk}`, `lastSeq`, `lastEventAt`, `lastTurnEndSeq`, `lastTurnEnd`, `ackedSeq`, `contextLevel`, `alertedApprovals`, `stalled`, `pendingApprovals`, `lastAlert`, `lastError`, `exit`, `corruptRecovery`, `updatedAt` and a PID lock `<sessionId>.lock`. Write by temporary file and atomic rename. Serialize updates with `<sessionId>.mutex`. Back up corrupt state to `<sessionId>.json.corrupt-<ms>`. Publish locks atomically from temporary files. The mutex uses `{pid,nonce,startedAt}`. Read back ownership before releasing only your own token. Reclaim immediately for a dead PID or after the stale threshold. Use `0700` directories and `0600` state, lock, mutex and log files (`watch.sh` sets `umask 077`). Keep session IDs, inspector WS and approval tool names private and local.

```sh
node .agents/skills/dispatcher-sessions/scripts/event-watch.mjs --status [--state-dir <dir>]
node .agents/skills/dispatcher-sessions/scripts/event-watch.mjs --ack <sessionId> [--state-dir <dir>]
node .agents/skills/dispatcher-sessions/scripts/event-watch.mjs --wait-idle <sessionId> [--after-seq <n>] [--poll-ms <ms>] [--timeout-minutes <n>]
```

- `--status` returns bounded JSON (50 sessions by default, `truncated` indicates omissions). Each session reports `lastTurnEnd`, `lastTurnEndSeq`, `ackedSeq`, `heartbeatAt`, `heartbeatAgeMs`, `watcherPid`, `watcherAlive`, `heartbeatStale`, `contextLevel`, `pendingApprovals`, `lastAlert`, `lastError`, `exit` and `unhandled` (unacknowledged `turn-end`, `watch-exit`, `state-corrupt`/`state-error` or `lastAlert`). `heartbeatStale = heartbeatAgeMs > 3 × watcher.pollMs`.
- `--ack <sessionId>` advances `ackedSeq` to `max(ackedSeq, lastTurnEndSeq)`, acknowledges `exit` and `lastAlert`, and clears `corruptRecovery`. Missing or corrupt state exits 3.
- `--wait-idle <sessionId>` reads without writes, locks or watcher. Exit 0 only after a `turn/end` newer than `--after-seq <n>` or the startup baseline, with `running=false` and an empty queue. Wait for the first turn when none exists. Missing sessions exit 3. Retry transient connections up to 10 times at 20s intervals. Default timeout 90 minutes exits 4. Keep separate from watch, `--status` and `--ack`.
- Exits are 0 for success or a completed `--once` poll, 2 for usage, 3 for connection or call failure after 10 consecutive failures spaced 20s apart, missing session or exhausted retries in `--wait-idle`, or uncaught errors. Record exit state and attempt notification on watcher failures. Exit 4 on timeout with watcher state and notification, except `--wait-idle` writes nothing. Exit 5 for an existing live watcher with its PID.

## Profiles and plugin limits

See [profile selection](../references/agent-team.md#choose-the-profile) and [plugin limits](../references/agent-team.md#plugin-limits) for work shapes, approvals and tool policies. `docs/agent-teams.md` keeps six pointer headings. [SKILL.md](../SKILL.md) owns the rules.
