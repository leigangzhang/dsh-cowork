# 编排资产

这里放的是给 Agent 用的编排资产，按仓库规则管版本、做预算和检查。它取代院外的 `dsh-config/`：调度提示词、阶段模板和 AgentTeams profile 的唯一源文件都在这里，旧的 `.bak` 由 git 历史取代。

| 文件 | 职责 |
|---|---|
| `dispatcher.md` | 调度会话的可执行步骤：找到宿主 inspector、建执行会话、派一个阶段、观察、阶段边界复核、审批转交和停止条件；规则正文在 [SKILL.md](../SKILL.md)。 |
| `stages/TEMPLATE.md` | 阶段任务模板：目标、输入、预先授权的动作、完成检查、报告格式，以及「仓库内改动与 PR 在前，仓库外写入在后」的固定顺序。 |
| `profiles/agent-teams.patch.yml` | AgentTeams profile 的源条目，由 `.agents/skills/dispatcher-sessions/scripts/apply-profile.mjs` 安装到 DSH profile。 |

## 安装 profile

默认目标是与开发一致的 web profile；desktop 只在显式参数时写。

```sh
node .agents/skills/dispatcher-sessions/scripts/apply-profile.mjs --check          # 只比较，不写
node .agents/skills/dispatcher-sessions/scripts/apply-profile.mjs                  # 安装到 web
node .agents/skills/dispatcher-sessions/scripts/apply-profile.mjs --profile desktop
node .agents/skills/dispatcher-sessions/scripts/apply-profile.mjs --profile all
```

- `--check` 做语义比较：DSH 会重写并重排 profile 补丁，文本不同不代表值不同。
- 写入前备份为 `<path>.bak-sync-<时间戳>`；只替换 agent-teams 条目自身区间，其他顶层条目不动。
- `--profile-file <path>` 指向一份副本，用于测试和演练，不会碰真实 profile。
- 安装后重启宿主（或按该 profile 的 `patchReload` 策略加载），让新条目生效。

## 调度执行会话

操作步骤在 `dispatcher.md`；规则正文在 [SKILL.md](../SKILL.md) 与 [references/dispatch.md](../references/dispatch.md)；阶段任务从 `stages/TEMPLATE.md` 复制。一次运行填好的阶段任务文件属于该次运行的过程记录，不放在这里。

`.agents/skills/dispatcher-sessions/scripts/` 下的六个脚本：

| 脚本 | 用途 |
|---|---|
| [`dsh-orch.mjs`](../scripts/dsh-orch.mjs) | 通过宿主 Node inspector 调用 `sessionController`：`targets`、`where`、`list`、`inspect`、`create`、`rename`、`prompt`、`steer`、`cancel`、`models`、`model`、`queue-clear`、`permission`。`rename` 把 stage 会话标题写成 `【执行】<stage id> …`；`model` 必须给出档位（拒绝 `default`），设置后从事件日志独立回读 `model/selection`，不一致或字段缺失 exit 3；`models` 输出有界合法 JSON，只减少条目并写明总数，不截断字符串；`queue-clear` 必须显式给 `--request-id <id>` 或 `--all`（互斥，省略即用法错误不碰宿主），以 `--` 开头的字面 ID 用 `--request-id=<id>`，`--all` 只清 `next-turn`，保留 `next-step`，须用户当次授权，已消费的记为 `skipped`；`permission` 设置并回读会话权限 preset。所有子命令接受 `--timeout-ms <n>` 或环境变量 `DSH_ORCH_CALL_TIMEOUT_MS`（参数优先，默认 30000，非法值 exit 1）。 |
| [`apply-profile.mjs`](../scripts/apply-profile.mjs) | 比较或安装 `profiles/agent-teams.patch.yml`。 |
| [`api-digest.mjs`](../scripts/api-digest.mjs) | 把源文件的导出列成带行号的接口摘要（签名不含函数体，长类型截断并给出 `sed` 行区间）。调度会话派单前在基点提交上生成，写进阶段任务的「输入」，代替执行会话整文件读取上游层；`--budget <字符数>` 超预算时 exit 3。 |
| [`event-watch.mjs`](../scripts/event-watch.mjs) | 有界观察 stage 执行会话：持久状态去重（`lastTurnEndSeq`/`contextLevel`/`ackedSeq`）、pid 锁、每轮心跳与 inspector 重新发现；只在未 ack 的 `turn/end`、审批挂起、20 分钟无新事件、上下文到达 [上限](../SKILL.md#context-caps)（`context-450k`/`context-500k`）或 watcher 超时/非 0 退出时经 `sc.prompt` 唤醒调度。`--status` 输出有界状态（含已结束未处理），`--ack <sessionId>` 写 ack；`--once --dry-run` 只检查不写状态；`--wait-idle <sessionId> [--after-seq <n>]` 等到新的 `turn/end`（seq 大于 n，未给 n 时取启动基线）、会话不在跑且没有排队项才 exit 0，会话不存在立即 exit 3，超时 exit 4。宿主目前没有会话事件订阅，所以是轮询实现；宿主提供订阅后重估。 |
| [`watch.sh`](../scripts/watch.sh) | detached 启动 `event-watch.mjs` 并重定向输出，避免 DSH 后台作业结束通知成为第二唤醒通道；包装本身必须在前台直接调用，禁止作为 DSH 后台作业启动；`WATCH_STATE_DIR`/`WATCH_LOG` 可覆盖状态目录与日志，命令回显 watcher pid 与日志路径。 |
| [`session-stats.mjs`](../scripts/session-stats.mjs) | 只读 `~/.dsh/sessions/` 的会话记录，输出每个会话的步数、第 20 步上下文、峰值上下文、缓存命中/未命中/输出 token 和按 [session-pricing.json](../scripts/session-pricing.json) 计算的费用；支持多个会话 id 与合计，数据供调度日志引用。 |

## event-watch 状态、`--status` 与 `--ack`

启动统一用仓库内包装（detached，告警只经 `sc.prompt`，不产生 DSH 后台作业结束通知）：

```sh
.agents/skills/dispatcher-sessions/scripts/watch.sh --session <id> [--session <id>] --dispatcher <id> \
  [--port 3080] [--ws <WS>] [--state-dir <dir>] [--poll-ms 30000] [--max-poll-ms 300000] \
  [--stall-minutes 20] [--timeout-minutes 240] [--projcache-dir <dir>] \
  [--once] [--dry-run]
```

`--state-dir` 或 `DSH_WATCH_STATE_DIR` 覆盖状态目录，默认 `.dsh-cowork/orchestration/watch-state/`。每个被跟踪会话一个 `<sessionId>.json`（字段：`version`、`sessionId`、`dispatcherId`、`watcher{pid,startedAt,heartbeatAt,heartbeatAtMs,lastPollAt,lastPollAtMs,pollMs,ws,lastPollOk}`、`lastSeq`、`lastEventAt`、`lastTurnEndSeq`、`lastTurnEnd`、`ackedSeq`、`contextLevel`、`alertedApprovals`、`stalled`、`pendingApprovals`、`lastAlert`、`lastError`、`exit`、`corruptRecovery`、`updatedAt`）和一个 `<sessionId>.lock` pid 锁；写入用临时文件 + 原子 rename，读改写由 `<sessionId>.mutex` 串行化，损坏状态先备份为 `<sessionId>.json.corrupt-<ms>`。pid 锁和 mutex 也是先写临时文件再原子发布；mutex 带 `{pid,nonce,startedAt}` 归属令牌，释放前读回并只删自己的令牌；持有者 pid 已死可立即接管，否则超过 stale 阈值才接管。状态目录权限为 `0700`，状态/锁/mutex/日志文件为 `0600`（`watch.sh` 设 `umask 077`）；其中含 sessionId、dispatcherId、inspector WS 地址、审批 toolName 等本地元数据，按本地敏感数据保护，不提交、不外传。

```sh
node .agents/skills/dispatcher-sessions/scripts/event-watch.mjs --status [--state-dir <dir>]
node .agents/skills/dispatcher-sessions/scripts/event-watch.mjs --ack <sessionId> [--state-dir <dir>]
node .agents/skills/dispatcher-sessions/scripts/event-watch.mjs --wait-idle <sessionId> [--after-seq <n>] [--poll-ms <ms>] [--timeout-minutes <n>]
```

- `--status`：输出有界 JSON（默认最多 50 个会话，`truncated` 标注截断）；每个会话给出 `lastTurnEnd`、`lastTurnEndSeq`、`ackedSeq`、`heartbeatAt`、`heartbeatAgeMs`、`watcherPid`、`watcherAlive`、`heartbeatStale`、`contextLevel`、`pendingApprovals`、`lastAlert`、`lastError`、`exit` 与 `unhandled`（未 ack 的 `turn-end`、未确认的 `watch-exit`、`state-corrupt`/`state-error` 或未确认的 `lastAlert`）。`heartbeatStale = heartbeatAgeMs > 3 × watcher.pollMs`。
- `--ack <sessionId>`：把 `ackedSeq` 推进到 `max(ackedSeq, lastTurnEndSeq)`，并清 `exit.acknowledged`、`lastAlert.acknowledged` 与 `corruptRecovery`；状态缺失或损坏时 exit 3。
- `--wait-idle <sessionId>`：只读等待，不写状态、不加锁、不经过 watcher；看到 `turn/end`（给定 `--after-seq <n>` 时要求其 seq 大于 n，否则要求大于启动时观察到的基线，避免把上一轮结束或尚未开始的任务当作空闲）、会话 `running=false` 且排队项为空才 exit 0；从未有过回合继续等，会话不存在立即 exit 3，瞬时连接错误沿用 10×20s 有界重试，默认 90 分钟后超时 exit 4。不能与 watch、`--status`、`--ack` 组合。
- 退出码：0 正常（或 `--once` 跑完一轮）、2 参数、3 连接/调用失败（连续 10 次失败、间隔 20s 后写状态并尝试通知）、`--wait-idle` 会话不存在或重试耗尽、或未捕获运行时异常（同样写 exit 状态并尽力通知）、4 观察超时（写状态并尝试通知；`--wait-idle` 不写状态）、5 同一会话已有存活 watcher（打印旧 pid）。

## 选择 profile 与插件限制

profile 的工作形态选择、自动审批规则、工具策略与插件限制都在 [references/agent-team.md](../references/agent-team.md#choose-the-profile) 与 [Plugin limits](../references/agent-team.md#plugin-limits)；本文件只保留资产职责、安装步骤和脚本索引。`docs/agent-teams.md` 只保留六节指针锚点，规则正文在 [SKILL.md](../SKILL.md)。
