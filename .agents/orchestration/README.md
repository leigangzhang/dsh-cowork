# 编排资产

这里放的是给 Agent 用的编排资产，按仓库规则管版本、做预算和检查。它取代院外的 `dsh-config/`：调度提示词、阶段模板和 AgentTeams profile 的唯一源文件都在这里，旧的 `.bak` 由 git 历史取代。

| 文件 | 职责 |
|---|---|
| `dispatcher.md` | 调度会话的完整提示词：找到宿主 inspector、建执行会话、派一个阶段、观察、阶段边界复核、审批转交和停止条件。 |
| `stages/TEMPLATE.md` | 阶段任务模板：目标、输入、预先授权的动作、完成检查、报告格式，以及「仓库内改动与 PR 在前，仓库外写入在后」的固定顺序。 |
| `profiles/agent-teams.patch.yml` | AgentTeams profile 的源条目，由 `scripts/orchestration/apply-profile.mjs` 安装到 DSH profile。 |

## 安装 profile

默认目标是与开发一致的 web profile；desktop 只在显式参数时写。

```sh
node scripts/orchestration/apply-profile.mjs --check          # 只比较，不写
node scripts/orchestration/apply-profile.mjs                  # 安装到 web
node scripts/orchestration/apply-profile.mjs --profile desktop
node scripts/orchestration/apply-profile.mjs --profile all
```

- `--check` 做语义比较：DSH 会重写并重排 profile 补丁，文本不同不代表值不同。
- 写入前备份为 `<path>.bak-sync-<时间戳>`；只替换 agent-teams 条目自身区间，其他顶层条目不动。
- `--profile-file <path>` 指向一份副本，用于测试和演练，不会碰真实 profile。
- 安装后重启宿主（或按该 profile 的 `patchReload` 策略加载），让新条目生效。

## 调度执行会话

调度流程、命令和停止条件在 `dispatcher.md`；阶段任务从 `stages/TEMPLATE.md` 复制。一次运行填好的阶段任务文件属于该次运行的过程记录，不放在这里。

`scripts/orchestration/` 下的三个脚本：

| 脚本 | 用途 |
|---|---|
| `dsh-orch.mjs` | 通过宿主 Node inspector 调用 `sessionController`：`targets`、`where`、`list`、`inspect`、`create`、`prompt`、`cancel`。 |
| `apply-profile.mjs` | 比较或安装 `profiles/agent-teams.patch.yml`。 |
| `event-watch.mjs` | 有界观察执行会话，只在 `turn/end`、审批挂起、20 分钟无新事件、上下文到 30 万/40 万时给调度会话发一条有界摘要。宿主目前没有会话事件订阅，所以是轮询实现；宿主提供订阅后重估。 |
