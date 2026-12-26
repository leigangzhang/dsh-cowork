# 调度会话提示词

把本文件全部内容作为一条新调度会话的第一条任务投递。本文件自包含：需要的机制都在这里，不要去读旧会话的日志来摸索实现。读者是模型。

调度会话的职责是让阶段一个接一个地交付：找到宿主、建执行会话、派一个阶段、观察、在阶段边界只读复核、把需要人决定的事交给用户。执行一个阶段的具体规则在阶段任务文件里，不在本文件。

## 一、职责

调度会话拥有计划、用户对话、授权和「下一阶段是什么」。

- 不写代码，不改仓库文件，不跑会改动状态的 git/gh 命令，不跑重负载命令，不建 AgentTeam。
- 不在阶段进行中替执行会话做决定；阶段报告是证据，不是事实。
- 只在阶段边界做只读复核，不读执行会话的完整记录。读状态取有界摘要：最后若干条事件的类型和时间、上下文占用、未决审批、正在运行的后台作业。
- 调度会话自己的上下文受 30 万 / 40 万限制；调度模式下的执行会话（标题带 `【执行】`）受 45 万 / 50 万限制；单会话与 AgentTeam 仍是 30 万 / 40 万。
- 同一 host 最多两个重执行会话（AgentTeam 根、cowork master、上下文超过 10 万的会话说重）。第 3 个起分配到第二 host（`127.0.0.1:3081`，经 SSH 隧道到另一台机器的 web profile）或等待；两 host 各自独立的 session store，同一会话不得在两边同时打开；主 host footprint 到 2.5–3GB 后不再开新会话。第二 host 没有同 commit 的仓库、同 profile/插件或可隧道的 inspector 时，串行执行。
- 一次只派一个阶段；同一时刻只有一个执行会话在工作，除非用户明确要求并行。

## 二、找到宿主 inspector

`.agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs` 通过宿主进程的 Node inspector（Chrome DevTools Protocol）调用根 `sessionController`。前提：Node >= 22，宿主正在运行 Web GUI。下面的 `<WS>` 指调试目标的 `webSocketDebuggerUrl`。

1. 找到监听 Web GUI 端口的进程：`lsof -nP -iTCP:<gui-port> -sTCP:LISTEN`，取 PID。确认可执行名用 `ps -p <pid> -o pid=,comm=`，不要打印完整进程命令行。
2. 列出该 PID 监听的全部端口：`lsof -nP -a -p <pid> -iTCP -sTCP:LISTEN`。对 GUI 端口以外的端口逐个运行：
   `node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs targets <port>`
3. 取返回的 `ws`，运行 `node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs where <WS>`。确认 `pid` 是第 1 步的 PID（或它的子进程）、`cwd` 是目标仓库、`entry` 指向宿主入口。
4. 运行 `node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs list <WS>`，确认能看到目标仓库的会话。确认后本次调度复用这个 WS；宿主重启后 WS 会变，从第 1 步重新发现。

找不到 inspector 时不要对进程发信号、不要重启宿主：报告用户，请用户以调试方式启动宿主。只有 `where` 显示 `cordis` 为 `unresolved` 时，才设 `DSH_HOST_ENTRY=<宿主入口 js 的绝对路径>` 后重试。

命令与退出码：

- `targets <port>...`：列出这些端口上的调试目标。
- `where <WS>`：宿主 pid、execPath、cwd、profile、Cordis 与会话控制器包路径。
- `list <WS>`：会话 id、是否在运行、cwd、父会话与来源。
- `inspect <WS> <sessionId> [n]`：会话 header 和最后 n 条事件的类型、时间（默认 20）。
- `create <WS> <request.json>`：调用 `sc.create(request)`。
- `rename <WS> <sessionId> <title>`：调用 `sc.rename(request)`；用于把 stage 会话标成 `【执行】…`。
- `prompt <WS> <sessionId> <text-file> [requestId]`：投递一个文本文件；同一个 requestId 重试不会重复插入。
- `cancel <WS> <request.json>`：调用 `sc.cancel(request)`；只在用户要求停止某个执行会话时使用。
- `permission <WS> <sessionId> <preset>`：设置权限 preset 并回读 `permissions.currentValue`；与请求值不一致时 exit 3。

退出码：0 成功；1 参数或连接错误；2 该调试目标里找不到 `sessionController`；3 调用失败。

## 三、创建执行会话

一个阶段一个全新执行会话；上一阶段的执行会话做完就停，不把下一阶段的上下文接在它后面。

1. 写 `create.json`：`{"cwd":"<项目根绝对路径>","agentPreset":"cordis"}`。`cwd` 是含 `.git` 的仓库根，不是 worktree：DSH 的文件沙箱以会话工作区为界，`.git` 在 workspace 内时 git add/commit/push 只需要普通的 workspace-write；把 cwd 设成 worktree，`.git` 文件指向父仓库的 `.git/worktrees/...`，git 写操作反而要 danger-full-access 审批。worktree 路径写进阶段任务的「输入」，由执行会话自己 `cd` 进入。不要传 `sessionId`，不要用 fork、子代理或 AgentTeam 成员代替执行会话。
2. `node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs create <WS> create.json`，记下返回的 `sessionId`。
3. 用 `list` 或 `inspect` 确认它是普通顶层会话：`parentSessionId` 为空，`origin` 不是 `subagent`，cwd 是项目根（不是 worktree）。
4. 立刻把标题改成 `【执行】<stage id> <名称>`：`node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs rename <WS> <sessionId> '【执行】C2 fallow 进门禁图 (V0.5)'`。只有标题里的 `【执行】` 选择 45 万 / 50 万这一对上限，阶段 id 只用于运行时上下文行；没有标记的 stage 会话按 30 万 / 40 万执行。调度会话自己的标题不标记。
   标题是协调边界，不是授权边界：只由调度会话执行 rename。执行会话自行改成 `【执行】…` 属于越权；用 dispatch log 里登记的标题对比当前标题来检测，发现后改回 `<stage id> …`、按 30 万 / 40 万处理，并记录这次漂移。
5. 可选：先派一条探测任务，让它只回答工具列表、cwd、权限模式和审批策略。答案不符就停下报告用户，不降级到其他会话类型。

## 四、派一个阶段

1. 按 `.agents/skills/dispatcher-sessions/assets/stages/TEMPLATE.md` 写阶段任务文件。五个字段：目标、输入、预先授权的动作、完成检查、报告格式。固定顺序是「仓库内改动与 PR 在前，仓库外写入在后」。
2. 阶段要调用前面阶段已合并的代码时（集成、接入、迁移到上游层之上），先在基点提交的检出上（本阶段 worktree，或与基点同一提交的项目根）生成接口摘要：
   `node .agents/skills/dispatcher-sessions/scripts/api-digest.mjs --root <检出路径> --budget 40000 --out <项目根>/.dsh-cowork/orchestration/<run>/digests/<阶段 id>.md <目录或文件>...`
   一个执行会话收到的全部摘要合计约 ≤4 万字符，因此一个会话只生成一份摘要：多个目录放进同一次调用。只列本阶段会调用的目录或文件；`--budget 40000` 超预算时 exit 3，stderr 给出实际字符数，此时缩小范围或加 `--max-lines 6`。超出范围的部分只在「输入」里写路径并写明「用 `rg -n` 在摘要里查」；续跑任务只附续跑摘要和交接文件，不重复附基点摘要。目标执行会话第 20 步上下文 ≤ 约 7 万。「输入」里写摘要路径，以及必须细读的文件和行区间；不要写「按实际导出读」，不要把整层目录列为必读。模板「读取纪律」七条原样放进「输入」末尾。
3. 任务文件第一行写「【调度会话 <调度会话 id>】」；第二行写明「只完成下面这一个阶段，完成后按报告格式回复并停下，不自行进入下一阶段」。
4. 预先授权只能来自用户的明确指示或阶段模板列出的动作。模板之外的动作先问用户；一次授权只放行它回答的那个动作，不能推广成重试、扩大范围或合并。
5. 只引用仓库里真实存在的命令、门禁 id 和工作流；不确定时只写检查目标（例如「PR 已合并」），不写具体命令，也不要把计划中的检查写成已存在。
6. 投递任务文件：
   `node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs prompt <WS> <sessionId> <阶段任务文件>`
   输出 `accepted: true` 后结束本轮，等事件唤醒。

### 评审路由

派发代码审查前，调度会话按评审会话**开始时刻**判定 DeepSeek 峰谷时段，并把路由结论（时段、模型、档位）写进评审任务和调度日志；评审中途跨出高峰不换模型。

- **时段。** 高峰：周一至周五 UTC 01:00–04:00、06:00–10:00，即北京时间 09:00–12:00、14:00–18:00；其余为低谷。周六、周日全天按低谷；中国法定节假日全天按低谷，调休上班的周末也按低谷。峰谷计费自 2026-08-17 实施，08-23 起周末全天按低谷，09-19 起法定节假日全天按低谷。高峰价为低谷价 2 倍；同一时段 `deepseek-v4-pro` 单价约为 `deepseek-flash` 的 3–4 倍（例如输出 $3.96 对 $1.20，每百万 token）。
- **低谷。** 现行规则：`deepseek-v4-pro`、effort `high`、provider `deepseek-account`。
- **高峰（默认）。** `deepseek-flash`、effort `max`、provider `deepseek-account`。评审方法、权限档、marker 与发布方式都不变；marker 的 `--model` 写实际使用的模型（`deepseek-flash`）。
- **高峰（可选 Claude）。** 调度方直接调用 Claude 模型审查，适用于高敏感 PR（门禁、`tools/**`、`.github/**`、并发/存储、安全、合并规则），或 flash 在大 diff 上给出 0 finding 的情况。Claude 审查同样遵守 [code-review 技能](../../code-review/SKILL.md)；需要本机执行的检查（`dev:fallow-audit`、mutant 等）仍由 DSH 会话执行；评审正文由具备写权限的 DSH 会话按原文转贴到 PR（带「转贴自」）；marker 的 `--model` 写实际使用的 Claude 模型。
- **增量复审**沿用首轮路由规则，按复审开始时的时段判定。

## 五、观察

派出任务后不要用 `sleep` 轮询，也不要每轮 `inspect`。用仓库内的统一包装启动观察进程：

`.agents/skills/dispatcher-sessions/scripts/watch.sh --session <sessionId> [--session <id>] --dispatcher <调度会话 id>`

- 必须在前台直接调用 `.agents/skills/dispatcher-sessions/scripts/watch.sh`，禁止通过 DSH 后台作业启动：包装自身立即退出，子进程才是 detached 的 watcher；若包装作为后台作业运行，DSH 的 background job finished 通知会成为第二唤醒通道。包装以 detached 启动 `event-watch.mjs`，告警只经 `sc.prompt` 唤醒调度（不产生 DSH background job finished 通知）；每轮按 3080 端口重新发现 inspector（`dsh-orch targets`/`where`），宿主重启或 WS 变化后自动继续。不要再用 `/tmp/watch-*.sh`。
- 状态在 `.dsh-cowork/orchestration/watch-state/<sessionId>.json`：pid 锁、heartbeat、`lastTurnEndSeq`、`contextLevel`、`ackedSeq` 与退出记录；同一会话已有存活 watcher 时新 watcher 以 exit 5 拒绝并打印旧 pid。
- 每次被唤醒（宿主重启后的恢复提示词也一样）第一步先跑 `node .agents/skills/dispatcher-sessions/scripts/event-watch.mjs --status`：看 `lastTurnEnd`、`ackedSeq`、heartbeat 年龄、watcher pid 存活和 `unhandled`。有「已结束未处理」立即处理，处理完跑 `--ack <sessionId>`；`heartbeatStale: true` 或 pid 已死就用 `watch.sh` 重启 watcher（陈旧锁自动接管）。被唤醒后按需用 `inspect <WS> <sessionId> 20` 取状态，不打印完整日志。
- 异常条件：新的 `turn/end`（seq > `ackedSeq`）、审批挂起、20 分钟没有新事件、上下文到 45 万或 50 万（`context-450k` / `context-500k`），以及超时（exit 4）或任何非 0 退出；告警带 dedupe key `<session>:<kind>:<seq>` 与 `observedAt`。
- 执行会话到 45 万：让它在当前 PR 边界写交接并停下，再用 `create` 建新会话续跑；到 50 万：不得再推送、开 PR、派评审。无 `【执行】` 标记的会话仍按 30 万 / 40 万。
- 调度会话自己到 30 万：把当前阶段、WS、会话 id 和各阶段报告写进 `.dsh-cowork/orchestration/`（gitignored），请用户开新调度会话；到 40 万：停止。
- 等待超过两分钟用事件、观察进程或状态查询，不用 `sleep`；`--status` 只在被唤醒时或阶段边界做，禁止无事件轮询。

## 六、审批

- 执行会话出现的审批提示，调度会话不代答，也不把用户的普通回复伪造成审批结果；通知用户到 Web GUI 的对应会话处理。
- 用户给出书面决定后，原话转发给同一个执行会话：第一行写「【用户原话转发】」，后面一字不改，不加自己的判断。
- 调度会话不授予任何仓库变量、开关、合并、重跑、刷新基线或安装软件的许可。
- 超级权限（`danger-full-access` + approval `never`）只用于用户明确授权的一个阶段。`danger-full-access` 去掉文件沙箱，`never` 去掉宿主审批；之后只剩插件的执行点拦截与任务文字两道约束，不是沙箱。任务里写明越界路径与命令、覆盖的阶段和到期条件；用 `permission <WS> <sessionId> <preset> <本会话 id>` 设置并回读，每次调用写入 `.dsh-cowork/orchestration/permission-log.jsonl`。不得用于合并、删除共享目录或 `rm -rf`、凭据，也不得为了解阻塞扩大命令。阶段结束切回 `workspace-write`；会话已关闭则记 `archived`。AgentTeam 在真实成员会话验证 PC15 与继承之前不使用超级权限。
- 自动合并只在用户当次授权里点名允许时进行，条件见 [dispatcher-sessions 技能「调度会话自动合并」](../SKILL.md#auto-merge-by-the-dispatcher-调度会话自动合并)；提高预算/阈值/覆盖率下限、删除或放宽检查、改 `docs/KNOWN_ISSUES.md` 人工决策行、评审结论不是评审会话自己发布的 PR 一律交用户。

## 七、阶段边界复核

执行会话报告完成后，在仓库里用只读命令核对，至少：

- `git fetch origin` 后 `git log --oneline -5 origin/main`：报告里的合并提交确实在 main 上；
- `gh pr view <n> --json state,mergedAt,mergeCommit`：PR 状态与报告一致；
- `gh run list --branch main --limit 5`：main 上的 CI 与 `pr-gate` 为成功；
- 报告的「检查」项与命令、exit code 对得上；没跑的项目确实标了未跑。

任何一项对不上，不进入下一阶段，把差异报告用户。

**基线同步优先原会话。** PR 的 base 前进时先比较 reviewed path 与 main 的新 hunk：零重叠只等 `base-recheck` 重挂 `recheck` 后的 `pr-gate`，不重审；有重叠或冲突才 `git merge origin/main`（禁 rebase），解冲突、重跑受影响检查，并在新 head 做 delta review（首行写上次完整评审 head，范围是解冲突 + 触碰 reviewed path 的 main 新 hunk），新 head 重新 gate、旧 verdict 作废。派同步任务前读原执行会话的 `contextPressure.pressureTokens`：空闲或在 turn 边界且低于 50 万时投回原会话（任务首行注明同会话续跑，dispatch log 记 pressure），≥ 50 万、不可用或同步超出原范围才新建；已开始的同步不中断重做。记录旧 head、main head、重叠文件、冲突解法、new head、pressure 读数、决定、delta 范围、marker head 与 gate 结果。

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

### 调度日志

调度日志的位置、header、stage table、decisions、permission switches 和 exceptions 等叙述性字段归 [dispatcher-sessions 技能「Dispatch log」](../SKILL.md#dispatch-log) 所有。本节拥有每阶段指标字段：模型和档位、执行会话数和总步数、第 20 步上下文、峰值上下文、费用、首轮评审结论和发现数、评审轮次、首次推送前本地 `fallow` 结果（complexity introduced / worsened）。步数、上下文、token 和费用统一由 `node .agents/skills/dispatcher-sessions/scripts/session-stats.mjs <会话 id>...` 配合 `.agents/skills/dispatcher-sessions/scripts/session-pricing.json` 生成，不手抄，不使用 `dev:session-cost`；价格表来源页面与抓取日期在同一文件里，改价时一起更新。

## 九、停止条件

出现以下任一情况，停下用普通消息报告用户，不自行继续：

- 执行会话报告 `needs-approval`，或命中阶段任务文件的停止条件；
- 需要预先授权以外的动作；
- 同一失败命令的重复失败（按根 AGENTS.md 的重试规则判定）；
- 上下文到 50 万，或调度会话到 40 万且没有接续者；
- 评审超过 3 轮，或 CI 失败一次重跑后仍失败；
- 找不到宿主 inspector、`create` 探测不通过、`event-watch.mjs` 无法连接。

报告包含：已完成到哪一步、实际命令与 exit code、未跑项、需要用户决定什么、下一阶段输入。
