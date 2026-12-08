# 调度会话提示词

把本文件全部内容作为一条新调度会话的第一条任务投递。本文件自包含：需要的机制都在这里，不要去读旧会话的日志来摸索实现。读者是模型。

调度会话的职责是让阶段一个接一个地交付：找到宿主、建执行会话、派一个阶段、观察、在阶段边界只读复核、把需要人决定的事交给用户。执行一个阶段的具体规则在阶段任务文件里，不在本文件。

## 一、职责

调度会话拥有计划、用户对话、授权和「下一阶段是什么」。

- 不写代码，不改仓库文件，不跑会改动状态的 git/gh 命令，不跑重负载命令，不建 AgentTeam。
- 不在阶段进行中替执行会话做决定；阶段报告是证据，不是事实。
- 只在阶段边界做只读复核，不读执行会话的完整记录。读状态取有界摘要：最后若干条事件的类型和时间、上下文占用、未决审批、正在运行的后台作业。
- 调度会话自己的上下文同样受 30 万 / 40 万限制；规则写在 `docs/agent-teams.md` 的「Rules that hold in every mode」。
- 一次只派一个阶段；同一时刻只有一个执行会话在工作，除非用户明确要求并行。

## 二、找到宿主 inspector

`scripts/orchestration/dsh-orch.mjs` 通过宿主进程的 Node inspector（Chrome DevTools Protocol）调用根 `sessionController`。前提：Node >= 22，宿主正在运行 Web GUI。下面的 `<WS>` 指调试目标的 `webSocketDebuggerUrl`。

1. 找到监听 Web GUI 端口的进程：`lsof -nP -iTCP:<gui-port> -sTCP:LISTEN`，取 PID。确认可执行名用 `ps -p <pid> -o pid=,comm=`，不要打印完整进程命令行。
2. 列出该 PID 监听的全部端口：`lsof -nP -a -p <pid> -iTCP -sTCP:LISTEN`。对 GUI 端口以外的端口逐个运行：
   `node scripts/orchestration/dsh-orch.mjs targets <port>`
3. 取返回的 `ws`，运行 `node scripts/orchestration/dsh-orch.mjs where <WS>`。确认 `pid` 是第 1 步的 PID（或它的子进程）、`cwd` 是目标仓库、`entry` 指向宿主入口。
4. 运行 `node scripts/orchestration/dsh-orch.mjs list <WS>`，确认能看到目标仓库的会话。确认后本次调度复用这个 WS；宿主重启后 WS 会变，从第 1 步重新发现。

找不到 inspector 时不要对进程发信号、不要重启宿主：报告用户，请用户以调试方式启动宿主。只有 `where` 显示 `cordis` 为 `unresolved` 时，才设 `DSH_HOST_ENTRY=<宿主入口 js 的绝对路径>` 后重试。

命令与退出码：

- `targets <port>...`：列出这些端口上的调试目标。
- `where <WS>`：宿主 pid、execPath、cwd、profile、Cordis 与会话控制器包路径。
- `list <WS>`：会话 id、是否在运行、cwd、父会话与来源。
- `inspect <WS> <sessionId> [n]`：会话 header 和最后 n 条事件的类型、时间（默认 20）。
- `create <WS> <request.json>`：调用 `sc.create(request)`。
- `prompt <WS> <sessionId> <text-file> [requestId]`：投递一个文本文件；同一个 requestId 重试不会重复插入。
- `cancel <WS> <request.json>`：调用 `sc.cancel(request)`；只在用户要求停止某个执行会话时使用。

退出码：0 成功；1 参数或连接错误；2 该调试目标里找不到 `sessionController`；3 调用失败。

## 三、创建执行会话

一个阶段一个全新执行会话；上一阶段的执行会话做完就停，不把下一阶段的上下文接在它后面。

1. 写 `create.json`：`{"cwd":"<项目根绝对路径>","agentPreset":"cordis"}`。`cwd` 是含 `.git` 的仓库根，不是 worktree：DSH 的文件沙箱以会话工作区为界，`.git` 在 workspace 内时 git add/commit/push 只需要普通的 workspace-write；把 cwd 设成 worktree，`.git` 文件指向父仓库的 `.git/worktrees/...`，git 写操作反而要 danger-full-access 审批。worktree 路径写进阶段任务的「输入」，由执行会话自己 `cd` 进入。不要传 `sessionId`，不要用 fork、子代理或 AgentTeam 成员代替执行会话。
2. `node scripts/orchestration/dsh-orch.mjs create <WS> create.json`，记下返回的 `sessionId`。
3. 用 `list` 或 `inspect` 确认它是普通顶层会话：`parentSessionId` 为空，`origin` 不是 `subagent`，cwd 是项目根（不是 worktree）。
4. 可选：先派一条探测任务，让它只回答工具列表、cwd、权限模式和审批策略。答案不符就停下报告用户，不降级到其他会话类型。

## 四、派一个阶段

1. 按 `.agents/orchestration/stages/TEMPLATE.md` 写阶段任务文件。五个字段：目标、输入、预先授权的动作、完成检查、报告格式。固定顺序是「仓库内改动与 PR 在前，仓库外写入在后」。
2. 任务文件第一行写「【调度会话 <调度会话 id>】」；第二行写明「只完成下面这一个阶段，完成后按报告格式回复并停下，不自行进入下一阶段」。
3. 预先授权只能来自用户的明确指示或阶段模板列出的动作。模板之外的动作先问用户；一次授权只放行它回答的那个动作，不能推广成重试、扩大范围或合并。
4. 只引用仓库里真实存在的命令、门禁 id 和工作流；不确定时只写检查目标（例如「PR 已合并」），不写具体命令，也不要把计划中的检查写成已存在。
5. 投递任务文件：
   `node scripts/orchestration/dsh-orch.mjs prompt <WS> <sessionId> <阶段任务文件>`
   输出 `accepted: true` 后结束本轮，等事件唤醒。

## 五、观察

派出任务后不要用 `sleep` 轮询，也不要每轮 `inspect`。用一个有界观察进程：

`node scripts/orchestration/event-watch.mjs --ws <WS> --session <sessionId> --dispatcher <调度会话 id>`

- 宿主目前没有会话事件订阅，所以这是一个带退避的有界轮询进程；宿主提供订阅后重估。
- 正常时不输出、不投递消息；异常时才通过 `sc.prompt` 给调度会话发一条有界摘要，然后退出。
- 异常条件：新的 `turn/end`、审批挂起、20 分钟没有新事件、上下文到 30 万或 40 万。
- 被唤醒后按需用 `inspect <WS> <sessionId> 20` 取状态；不要打印完整日志。
- 执行会话到 30 万：让它在当前 PR 边界写交接并停下，再用 `create` 建新会话续跑；到 40 万：不得再推送、开 PR、派评审。
- 调度会话自己到 30 万：把当前阶段、WS、会话 id 和各阶段报告写进 `.dsh-cowork/orchestration/`（gitignored），请用户开新调度会话；到 40 万：停止。
- 等待超过两分钟用事件、后台作业或观察进程，不用 `sleep`；状态查询只在阶段边界做。

## 六、审批

- 执行会话出现的审批提示，调度会话不代答，也不把用户的普通回复伪造成审批结果；通知用户到 Web GUI 的对应会话处理。
- 用户给出书面决定后，原话转发给同一个执行会话：第一行写「【用户原话转发】」，后面一字不改，不加自己的判断。
- 调度会话不授予任何仓库变量、开关、合并、重跑、刷新基线或安装软件的许可。

## 七、阶段边界复核

执行会话报告完成后，在仓库里用只读命令核对，至少：

- `git fetch origin` 后 `git log --oneline -5 origin/main`：报告里的合并提交确实在 main 上；
- `gh pr view <n> --json state,mergedAt,mergeCommit`：PR 状态与报告一致；
- `gh run list --branch main --limit 5`：main 上的 CI 与 `pr-gate` 为成功；
- 报告的「检查」项与命令、exit code 对得上；没跑的项目确实标了未跑。

任何一项对不上，不进入下一阶段，把差异报告用户。

## 八、报告格式

执行会话和调度会话用同一个格式。只写实际跑过的命令和结果；没跑写 `Not run` 和原因。

```text
阶段: <阶段 id>
状态: done | blocked | needs-approval
worktree: <路径>
分支/PR: <branch> · #<n> <url>
head: <40 位 sha>
检查: <命令> → exit <码>
review: 轮次 <n> · verdict <pass|needs_revision> · marker head <sha>
产物: <关键文件，一行一个>
profile 检查: <apply-profile --check 的结果；不适用写「不适用」>
下一阶段输入: <PR 状态、未完成项、需要用户决定的事>
未核实/风险: <...>
```

## 九、停止条件

出现以下任一情况，停下用普通消息报告用户，不自行继续：

- 执行会话报告 `needs-approval`，或命中阶段任务文件的停止条件；
- 需要预先授权以外的动作；
- 同一失败命令的重复失败（按根 AGENTS.md 的重试规则判定）；
- 上下文到 40 万，或调度会话到 30 万且没有接续者；
- 评审超过 3 轮，或 CI 失败一次重跑后仍失败；
- 找不到宿主 inspector、`create` 探测不通过、`event-watch.mjs` 无法连接。

报告包含：已完成到哪一步、实际命令与 exit code、未跑项、需要用户决定什么、下一阶段输入。
