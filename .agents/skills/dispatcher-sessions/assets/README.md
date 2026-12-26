# 编排资产

这里放的是给 Agent 用的编排资产，按仓库规则管版本、做预算和检查。它取代院外的 `dsh-config/`：调度提示词、阶段模板和 AgentTeams profile 的唯一源文件都在这里，旧的 `.bak` 由 git 历史取代。

| 文件 | 职责 |
|---|---|
| `dispatcher.md` | 调度会话的完整提示词：找到宿主 inspector、建执行会话、派一个阶段、观察、阶段边界复核、审批转交和停止条件。 |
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

调度流程、命令和停止条件在 `dispatcher.md`；阶段任务从 `stages/TEMPLATE.md` 复制。一次运行填好的阶段任务文件属于该次运行的过程记录，不放在这里。

`.agents/skills/dispatcher-sessions/scripts/` 下的六个脚本：

| 脚本 | 用途 |
|---|---|
| [`dsh-orch.mjs`](../scripts/dsh-orch.mjs) | 通过宿主 Node inspector 调用 `sessionController`：`targets`、`where`、`list`、`inspect`、`create`、`rename`、`prompt`、`cancel`、`permission`。`rename` 把 stage 会话标题写成 `【执行】<stage id> …`；`permission` 设置并回读会话权限 preset。 |
| [`apply-profile.mjs`](../scripts/apply-profile.mjs) | 比较或安装 `profiles/agent-teams.patch.yml`。 |
| [`api-digest.mjs`](../scripts/api-digest.mjs) | 把源文件的导出列成带行号的接口摘要（签名不含函数体，长类型截断并给出 `sed` 行区间）。调度会话派单前在基点提交上生成，写进阶段任务的「输入」，代替执行会话整文件读取上游层；`--budget <字符数>` 超预算时 exit 3。 |
| [`event-watch.mjs`](../scripts/event-watch.mjs) | 有界观察 stage 执行会话：持久状态去重（`lastTurnEndSeq`/`contextLevel`/`ackedSeq`）、pid 锁、每轮心跳与 inspector 重新发现；只在未 ack 的 `turn/end`、审批挂起、20 分钟无新事件、上下文到 45 万/50 万（`context-450k`/`context-500k`）或 watcher 超时/非 0 退出时经 `sc.prompt` 唤醒调度。`--status` 输出有界状态（含已结束未处理），`--ack <sessionId>` 写 ack；`--once --dry-run` 只检查不写状态。宿主目前没有会话事件订阅，所以是轮询实现；宿主提供订阅后重估。 |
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
```

- `--status`：输出有界 JSON（默认最多 50 个会话，`truncated` 标注截断）；每个会话给出 `lastTurnEnd`、`lastTurnEndSeq`、`ackedSeq`、`heartbeatAt`、`heartbeatAgeMs`、`watcherPid`、`watcherAlive`、`heartbeatStale`、`contextLevel`、`pendingApprovals`、`lastAlert`、`lastError`、`exit` 与 `unhandled`（未 ack 的 `turn-end`、未确认的 `watch-exit`、`state-corrupt`/`state-error` 或未确认的 `lastAlert`）。`heartbeatStale = heartbeatAgeMs > 3 × watcher.pollMs`。
- `--ack <sessionId>`：把 `ackedSeq` 推进到 `max(ackedSeq, lastTurnEndSeq)`，并清 `exit.acknowledged`、`lastAlert.acknowledged` 与 `corruptRecovery`；状态缺失或损坏时 exit 3。
- 退出码：0 正常（或 `--once` 跑完一轮）、2 参数、3 连接/调用失败（连续 10 次失败、间隔 20s 后写状态并尝试通知）或未捕获运行时异常（同样写 exit 状态并尽力通知）、4 观察超时（写状态并尝试通知）、5 同一会话已有存活 watcher（打印旧 pid）。

## 选择 profile

profile 决定角色、模型、effort、工具策略和 protocol；按工作形态选：

| 工作形态 | profile |
|---|---|
| 并行只读审计或调研 | `audit-parallel` |
| 实现 + 独立验证 + verdict | `impl-review` |
| 两三个写入域不相交的实现 | `impl-review-parallel`、`impl-review-triangle` |
| 分层重构，写入域不重叠 | `refactor-parallel` |
| 同一个失败的竞争解释 | `debug-hypotheses` |
| 给队长的改动配第二双眼睛 | `pair-review` |
| 每个脚本一个写入域，专门验收 | `refactor-fanout` |
| 一次性任务，固定执行/判定分工 | `ad-hoc` |

只有用户明确要求立即启动时才用 `approval: "automatic"` 建队，并在回复里写明 roster 与 DAG；把计划停在 Web 审批的斜杠指令与它冲突。automatic 不授权合并、发布或部署。

## 工具策略与插件限制

- `.agent-teams/` 的状态文件明文保存消息与任务输出：不放密钥和个人数据。
- 内联 `plan` 每个任务五个字段；质量契约需要 `create_task`，质量门禁 profile 需要 `taskPlanning: captain`。
- 最多 16 个 profile、32 个种子任务；队长看到的 protocol 是 240 字，成员 400 字，必须在截断后仍然成立的规则写进工具契约或 `docs/agent-teams.md`。
- 重叠检测只覆盖 `implementation` 与 `repair`；同文件并发写没有其他保护。
