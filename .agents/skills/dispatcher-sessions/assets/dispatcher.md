# 调度会话提示词

把本文件作为一条新调度会话的第一条任务投递。本文件只放操作步骤；规则正文在 [SKILL.md](../SKILL.md) 与 [references/dispatch.md](../references/dispatch.md)，阶段字段在 [stages/TEMPLATE.md](stages/TEMPLATE.md)。

## 一、职责与边界

调度会话让阶段一个接一个地交付：找到宿主、建执行会话、派一个阶段、观察、在阶段边界只读复核、把需要人决定的事交给用户。职责、边界、并行规则与停止条件见 [references/dispatch.md](../references/dispatch.md#dispatcher-responsibilities)。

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
- `inspect <WS> <sessionId> [n]`：会话 header、从完整事件算出的 `lastTurnEndSeq`（没有 `turn/end` 时为 0）和最后 n 条事件的类型、时间（默认 20）。
- `create <WS> <request.json>`：调用 `sc.create(request)`。
- `rename <WS> <sessionId> <title>`：调用 `sc.rename(request)`；用于把 stage 会话标成 `【执行】…`。
- `prompt <WS> <sessionId> <text-file> [requestId]`：投递一个文本文件（排队到下一回合）；同一个 requestId 重试不会重复插入。
- `steer <WS> <sessionId> <text-file> [requestId]`：与 `prompt` 同一套校验和幂等键，投到运行中回合。
- `cancel <WS> <request.json>`：调用 `sc.cancel(request)`；只在用户要求停止某个执行会话时使用。
- `models <WS>`：输出有界的模型目录 JSON；过长时减少条目并写明总数，不截断字符串。
- `model <WS> <sessionId> <provider> <model> <effort>`：设置模型档位并回读 `model/selection`；档位必填，拒绝 `default`，不一致或字段缺失 exit 3。
- `queue-clear <WS> <sessionId> (--request-id <id> | --all)`：按请求删除指定 `next-turn` 排队消息，或显式 `--all` 清空所有 `next-turn` 项，保留 `next-step`；两者互斥，缺少选择器、缺少 ID 或同时给出两者都按用法错误退出且不碰宿主。以 `--` 开头的字面 ID 必须用 `--request-id=<id>`。`--all` 会删掉用户和其他任务的消息，必须先得到用户当次授权；没有排队项时输出空列表并成功，已被消费的记为 `skipped`。
- `permission <WS> <sessionId> <preset> [caller]`：设置权限 preset 并回读 `permissions.currentValue`；与请求值不一致时 exit 3。

所有子命令接受可选的 `--timeout-ms <n>`，或用环境变量 `DSH_ORCH_CALL_TIMEOUT_MS`（参数优先，默认 30000 毫秒，非法值 exit 1）。

退出码：0 成功；1 参数或连接错误；2 该调试目标里找不到 `sessionController`；3 调用失败（含调用超时、回读不一致或字段缺失）。

## 三、创建执行会话

一个阶段一个全新执行会话；上一阶段的执行会话做完就停，不把下一阶段的上下文接在它后面。创建规则与标题协调边界见 [references/dispatch.md](../references/dispatch.md#create-an-execution-session)。

1. 写 `create.json`：`{"cwd":"<项目根绝对路径>","agentPreset":"cordis"}`。`cwd` 是含 `.git` 的仓库根，不是 worktree；`worktree` 的路径写进阶段任务的「输入」，由执行会话自己 `cd` 进入。不要传 `sessionId`，不要用 fork、子代理或 AgentTeam 成员代替执行会话。
2. `node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs create <WS> create.json`，记下返回的 `sessionId`。
3. 用 `list` 或 `inspect` 确认它是普通顶层会话：`parentSessionId` 为空，`origin` 不是 `subagent`，cwd 是项目根（不是 worktree）。
4. 立刻把标题改成 `【执行】<stage id> <名称>`：`node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs rename <WS> <sessionId> '<标题>'`。只有标题里的 `【执行】` 标记选择执行上限，上限数值与漂移处理见 [Context caps](../SKILL.md#context-caps)。调度会话自己的标题不标记。
5. 可选：先派一条探测任务，让它只回答工具列表、cwd、权限模式和审批策略。答案不符就停下报告用户，不降级到其他会话类型。

## 四、派一个阶段

任务文件按 [stages/TEMPLATE.md](stages/TEMPLATE.md) 写，五个字段：目标、输入、预先授权的动作、完成检查、报告格式。

1. 任务第一行写「【调度会话 <调度会话 id>】」；第二行写明「只完成下面这一个阶段，完成后按报告格式回复并停下，不自行进入下一阶段」。
2. 预先授权的动作只抄写用户当次已经授权的动作；模板本身不产生授权。超出授权清单的动作先问用户，规则见 [references/dispatch.md](../references/dispatch.md#dispatch-a-stage)。
3. 阶段要调用前面阶段已合并的代码时，先在基点提交的检出上生成接口摘要（命令与读取纪律见 [references/dispatch.md](../references/dispatch.md#dispatch-a-stage)）：
   `node .agents/skills/dispatcher-sessions/scripts/api-digest.mjs --root <检出路径> --budget 40000 --out <项目根>/.dsh-cowork/orchestration/<run>/digests/<阶段 id>.md <目录或文件>...`
4. 只引用仓库里真实存在的命令、门禁 id 和工作流；不确定时只写检查目标（例如「PR 已合并」），不写具体命令，也不要把计划中的检查写成已存在。
5. 投递前用 `inspect` 输出里的 `lastTurnEndSeq` 作为 seq（从未有回合时用 0）；投递任务文件后，用 `node .agents/skills/dispatcher-sessions/scripts/event-watch.mjs --wait-idle <sessionId> --after-seq <seq>` 等待该任务结束，避免快速任务在首次检查前结束而被当作起始基线。
   投递命令：`node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs prompt <WS> <sessionId> <阶段任务文件> <requestId>`；使用阶段任务的幂等键作为 `requestId`；输出 `accepted: true` 后结束本轮，等事件唤醒。

## Managed Tasks

Use these commands only with a verified Plan snapshot and current leases. Substitute the actual identifiers and full SHAs. A Task uses its recorded checkout and Plan branch. Check ownership and scope before dispatch. Stop on a mismatch or missing evidence.

- The coordinator checks `npm run dev:plan -- show <KEY> --json`, `npm run dev:plan -- lease show <KEY> --json` and `npm run dev:plan -- gate list <KEY> --json`. Check dependencies, approvals and open questions. The authorized coordinator obtains a Plan lease with `npm run dev:plan -- lease acquire <KEY> --scope plan --session <S> --json` and renews it with `npm run dev:plan -- lease renew <KEY> --scope plan --session <S> --generation <N>`. Use the returned generation for Plan writes. For a pending decision, supply at least two distinct options. For example, use `npm run dev:plan -- gate open <KEY> --task <TASK> --question <question> --option yes --option no --plan-session <S> --plan-generation <N>`. Record the owner's answer with `npm run dev:plan -- gate answer <KEY> --gate <ID> --answer <answer> --by <owner> --plan-session <S> --plan-generation <N>`.
- The Plan lease holder records the assignment with `npm run dev:plan -- dispatch <KEY> --task <TASK> --session <worker> --plan-session <S> --plan-generation <N> --key <request> --json`. Read back the Task generation. Send the prompt separately. If delivery is uncertain, inspect the assignment and queue before any authorized retry. Reuse the original key for the same request.
- In the Task checkout, pipe the draft JSON into `npm run dev:plan -- handoff <KEY> <TASK> <ID> <RUN_ID> <SHA256>` with the pinned ledger digest. Use the validated Markdown for handoff. This preview leaves the assignment and submission unchanged.
- The Task lease holder submits the range for review with `npm run dev:plan -- done <KEY> --task <TASK> --session <worker> --generation <taskGeneration> --head <SHA> --base <SHA> --json`. Check the returned sequence and `in_review` state. Request independent review immediately alongside CI. See [Review and merge](../references/review-and-merge.md#merge-handoff) for registration and delivery.

For a managed Task, the Plan lease holder checks the published verdict against the latest submission, then runs `npm run dev:plan -- review <KEY> --task <TASK> --head <SHA> --base <SHA> --verdict <verdict> --model <model> --reviewer-session <reviewer> --plan-session <S> --plan-generation <N>`. Record `pass` or `needs_revision`. Escalate `reject` to the owner. A new submission needs its own published pass even for a small fix. Limit that review to the changed lines.

For managed Tasks the designated merge executor must hold the current Plan lease. After authorization the executor runs `npm run dev:plan -- merge <KEY> --task <TASK> --pr <PR> --plan-session <S> --plan-generation <N>` only after the checks and explicit instruction. This command performs the merge. For an already merged PR use `npm run dev:plan -- merge register <KEY> --task <TASK> --pr <PR> --plan-session <S> --plan-generation <N>` with the original key if present. Stop on missing evidence. If the executor lacks the lease, stop for coordination.

## 五、评审与合并

评审路由（模型与档位）、评审轮次、合并前核对和合并命令见 [references/review-and-merge.md](../references/review-and-merge.md)。合并授权见 [Review and merge](../SKILL.md#review-and-merge)。Task PR 合入 Plan 分支前由调度会话核对条件并发出指令。DSH Task 由所属 Plan 唯一的专用合并会话执行，同一 Plan 的合并复用该会话，该会话不使用「【执行】」标记。Codex Task 可由原执行线程按指令合并。评审者和团队成员不执行合并，集成 PR 合入 `main` 仍须用户授权。

## 六、观察

派出任务后不要用 `sleep` 轮询，也不要每轮 `inspect`。用仓库内的统一包装启动观察进程：

`.agents/skills/dispatcher-sessions/scripts/watch.sh --session <sessionId> [--session <id>] --dispatcher <调度会话 id>`

- 必须在前台直接调用 `.agents/skills/dispatcher-sessions/scripts/watch.sh`，禁止通过 DSH 后台作业启动：包装自身立即退出，子进程才是 detached 的 watcher；若包装作为后台作业运行，DSH 的 background job finished 通知会成为第二唤醒通道。不要再用 `/tmp/watch-*.sh`。
- 每次被唤醒（宿主重启后的恢复提示词也一样）第一步先跑 `node .agents/skills/dispatcher-sessions/scripts/event-watch.mjs --status`：看 `lastTurnEnd`、`ackedSeq`、heartbeat 年龄、watcher pid 存活和 `unhandled`。有「已结束未处理」立即处理，处理完跑 `--ack <sessionId>`；`heartbeatStale: true` 或 pid 已死就用 `watch.sh` 重启 watcher（陈旧锁自动接管）。被唤醒后按需用 `inspect <WS> <sessionId> 20` 取状态，不打印完整日志。
- 不需要 watcher 时，用 `node .agents/skills/dispatcher-sessions/scripts/event-watch.mjs --wait-idle <sessionId> [--after-seq <n>]` 等到这一轮任务结束（会话不在跑且无排队项）；会话不存在立即 exit 3，超时 exit 4。
- 告警条件、脚本参数、状态字段和退出码见 [assets/README.md](README.md) 与 [references/dispatch.md](../references/dispatch.md#observe-and-steer)；上下文告警的数值见 [Context caps](../SKILL.md#context-caps)。
- 上下文到上限时让执行会话写交接并停下，需要续跑时新建会话；调度会话自己到上限时把当前阶段、WS、会话 id 和各阶段报告写进 `.dsh-cowork/orchestration/`（gitignored），请用户开新调度会话。上限与续跑规则见 [references/dispatch.md](../references/dispatch.md#observe-and-steer)。
- 等待超过两分钟用事件、观察进程或状态查询，不用 `sleep`；`--status` 只在被唤醒时或阶段边界做，禁止无事件轮询。

## 七、审批

- 执行会话出现的审批提示，调度会话不代答，也不把用户的普通回复伪造成审批结果；通知用户到 Web GUI 的对应会话处理。
- 用户给出书面决定后，原话转发给同一个执行会话：第一行写「【用户原话转发】」，后面一字不改，不加自己的判断。
- 审批边界见 [references/dispatch.md](../references/dispatch.md#approval-boundary)；调度会话不授予任何仓库变量、开关、合并、重跑、刷新基线或安装软件的许可，本次合并是否已获授权按 [Review and merge](../SKILL.md#review-and-merge) 判断。
- 超级权限按 [Permission modes](../SKILL.md#permission-modes) 操作：用 `permission <WS> <sessionId> <preset> <本会话 id>` 设置并回读 `permissions.currentValue`，每次调用写入 `.dsh-cowork/orchestration/permission-log.jsonl`；阶段结束切回 `workspace-write`，会话已关闭则记 `archived`，并核对 closeout 检查。
- 合并授权与条件见 [Review and merge](../SKILL.md#review-and-merge) 和 [references/review-and-merge.md](../references/review-and-merge.md#merge-handoff)；高敏感路径需按该节单独获得用户批准。

## 八、阶段边界复核

执行会话报告完成后，在仓库里用只读命令核对，至少：

- `git fetch origin` 后 `git log --oneline -5 origin/main`：报告里的合并提交确实在 main 上；
- `gh pr view <n> --json state,mergedAt,mergeCommit`：PR 状态与报告一致；
- `gh pr view <n> --json state,headRefOid,mergeable` 与 `gh pr checks <n>`：PR 的 head 和检查与报告一致；
- `gh run list --branch main --limit 5`：main 上的 CI 与 `pr-gate` 为成功；
- 报告的「检查」项与命令、exit code 对得上；没跑的项目确实标了未跑。

任何一项对不上，不进入下一阶段，把差异报告用户。阶段边界复核规则见 [references/dispatch.md](../references/dispatch.md#stage-boundary-verification)；PR 的 base 前进时按 [Baseline sync and delta review](../SKILL.md#baseline-sync-and-delta-review) 处理，不在本文件复述。

## 九、报告与调度日志

阶段报告路径、报告格式、调度日志字段、每阶段指标与本阶段预算的停止条件都归 [references/dispatch.md](../references/dispatch.md#dispatch-log-and-report)。本文件只执行：按该节写报告和日志，指标用 `node .agents/skills/dispatcher-sessions/scripts/session-stats.mjs` 与 [session-pricing.json](../scripts/session-pricing.json) 生成。

## 十、停止与交接

出现停止条件时停下，用普通消息报告用户，不自行继续；停止条件见 [references/dispatch.md](../references/dispatch.md#stop-conditions)，环境与安全检查见 [references/dispatch.md](../references/dispatch.md#environment-and-safety)。报告包含：已完成到哪一步、实际命令与 exit code、未跑项、需要用户决定什么、下一阶段输入。
