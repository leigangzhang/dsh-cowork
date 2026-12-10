# 项目上下文：master、主题会话与磁盘共享面

本文说明 master、topic 与 reviewer 如何共享项目上下文。只写当前行为与入口，不复制规则：记忆预算与截断见 [PLAN.md](../plan/v0.1/PLAN.md) §5.5，路由判定见 [routing.md](routing.md)。

## 1. 共享面

项目状态只通过仓库内 `.dsh-cowork/` 的磁盘产物共享；对话历史彼此独立，master、topic、reviewer 看不到对方的聊天。

| 文件 | 内容 | 权威定义 |
|---|---|---|
| `index.json` | v2 项目索引：master、主题、工作项、路由目标 | [ProjectIndexV2](../../src/store/schema.ts#L194) |
| `activity.jsonl` | 状态、路由、评审、合并、主题上报、决策提案、待授权、归档与错误的事件流（证据，不是状态源） | [ActivityEvent](../../src/store/schema.ts#L211) |
| `inbox.json` | master 必须决定的事；投递后写 `deliveredAt` | [InboxItem](../../src/store/schema.ts#L232) |
| `requests/<requestId>.json` | 用户请求记录：四类请求、左右消息、状态与投递错误 | [RequestRecordV1](../../src/panel/inbox-contract.ts#L265) |
| `handoffs/` | topic 的 handoff 审计文件 | [buildHandoffRecord](../../src/domains/topic/handoff.ts#L214) |
| `proposals/` | topic 的决策记录文件 | [DecisionProposalV1](../../src/tools/topic.ts#L443) |
| `notices.json` | 主题通知账本：每条通知送到哪个会话、是否送达 | [NoticeLedgerV1](../../src/domains/notices/notices.ts#L95) |
| `reviews/` | 每次评审请求的 pending/verdict 记录 | [ReviewRequestRecord](../../src/domains/review/review-request.ts#L121) |
| `workitems/` | 隔离工作项 clone 与 `cowork/<workItemId>` 分支 | [checkout.ts](../../src/domains/isolation/checkout.ts#L45-L58) |
| `memory/` | `constraints/decisions/facts` 三份项目记忆 | [memory.ts](../../src/domains/memory/memory.ts) |
| `gates/heavy-reruns.json` | 每个 heavy 运行 id 的直接重跑次数 | [rerun.mjs](../../tools/gates/rerun.mjs) |
| `gates/approvals.json` | 一次性审批账本：pending / approved / rejected / consumed | [approvals.ts](../../src/domains/context/approvals.ts) |
| `.write.lock` | 上述写入共用的项目锁 | [store.ts](../../src/store/project-store.ts#L338) |

```mermaid
flowchart TD
  M["master（自己的对话历史）"]
  T["topic（自己的对话历史）"]
  R["reviewer（自己的对话历史）"]
  I["index.json（v2 唯一状态源）"]
  A["activity.jsonl"]
  B["inbox.json"]
  Q["requests/<requestId>.json"]
  N["notices.json"]
  H["handoffs/*.json"]
  P["proposals/*.json"]
  V["reviews/*.json"]
  W["workitems/<id>（clone）"]
  MEM["memory/*.md"]

  M -->|"路由 / 读取有界摘要 / 生命周期读取点"| I
  T -->|"工作项 / 评审请求 / handoff"| I
  R -->|"verdict"| I
  M -->|"消费收件箱"| B
  R -->|"pass（有工作项）或 reject 触发的评审事件"| B
  T -->|"写 handoff 审计"| H
  T -->|"写决策记录"| P
  T -->|"写评审请求"| V
  R -->|"读请求"| V
  T -->|"上报 / handoff / 提案 / 待授权"| N
  M -->|"cowork_notices 读取"| N
  T -->|"创建用户评审 / 提问 / 计划 / 授权请求"| Q
  M -->|"收件箱读 / 解决（面板路由，唤醒 topic）"| Q
  T -->|"提交与修复"| W
  R -->|"读请求范围、复跑验证"| W
  T -->|"记忆读写"| MEM
  M -->|"记忆读写"| MEM
  I --- A
  M -.->|"不共享对话历史"| T
  T -.->|"不共享对话历史"| R
```

## 2. 记忆与 master 状态注入

`cowork:memory` 是 agent 作用域的 system prompt 段落，`order=900`（[memory-prompt.ts](../../src/platform/memory-prompt.ts#L19)）。注册条件是 preset 为 `cowork-master` 或 `cowork-topic`，且会话 cwd 向上能找到 `.dsh-cowork/index.json`；reviewer 不注入（[COWORK_MEMORY_PRESETS](../../src/platform/memory-prompt.ts#L28)、[注册点](../../src/platform/memory-prompt.ts#L93-L145)）。

- 记忆是**拉取式快照**：写入不推送；下一次 prompt assembly 才重新读取。按 agent 的 digest 缓存决定是否重渲染。
- 渲染顺序、整条拼接与截断的实现在 [renderMemoryBlock](../../src/domains/memory/memory.ts#L434)；预算与截断规则以 [PLAN.md](../plan/v0.1/PLAN.md) §5.5 为准。
- 注入块之外的旧条目不会被自动拼入，用 `cowork_memory_search` 检索（[searchMemory](../../src/domains/memory/memory.ts#L477)）。
- 记忆按仓库根渲染；隔离工作项里的 clone 不改变注入来源。

`cowork:status` 是 master 专用的第二个段落（`order=910`，只注册给 `cowork-master`），复用同一套每 agent 注册与 digest 缓存。内容由 [project-status.ts](../../src/platform/project-status.ts) 每轮同步读取：各状态主题数量与标题、待处理收件箱数量、已验收未合并的分支、最近 5 条活动；上限 1500 码点。快照不变时逐字节相同；读取或校验失败时显示 `status unavailable`，并要求 master 不要陈述数量、改用 `cowork_project_status`。topic 与 reviewer 不注入这一段。

## 3. 运行时上下文与上下文上限

每个会话的每一步都会收到一行 `【cowork:runtime-context】`，由 [context-cap.ts](../../src/domains/context/context-cap.ts) 渲染，经 [runtime-context.ts](../../src/platform/runtime-context.ts) 注册到宿主 `systemPrompt.context`。它是 DSH 的 runtime context：宿主把它物化为 user-role 动态快照，文本变化才重新落一条；它不修改静态 system prompt，也不随 prompt 缓存失效而重写。

- 行内字段：会话 id、阶段 id、已用上下文、交接线、停止线，以及当前档位（正常 / 已过交接线 / 已过停止线）。
- 上限有两对，都来自 `config.context`（[config.ts](../../src/app/config.ts)）：默认 `handoffTokens` / `stopTokens`（300,000 / 400,000）用于单会话、调度会话自身和 AgentTeam；调度模式执行会话用 `executionHandoffTokens` / `executionStopTokens`（450,000 / 500,000）。两对都必须为正且 stop > handoff，否则插件启动即失败。
- 选择只看会话标题：标题含 `【执行】` 标记时用 450,000 / 500,000，其余（含无标题、无标记）一律 fail-safe 到 300,000 / 400,000。标记由调度会话在 `rename` 时写入；runtime-context 行与 guard 读同一个 `readSessionContext`（[session-context.ts](../../src/platform/session-context.ts)），显示与拦截不会分叉。
- 阶段 id 来自会话标题，取标题里第一个 `K5`/`S2` 形状的 token（`V0.5` 这类版本形状不算）；标题里没有就写「未设置」。生产来源是调度会话通过 `sessionController.rename` 设置会话标题。
- 已用上下文读宿主 `sessionProjections.snapshot` 的 `contextPressure` 视图：优先 `projectedTokens`（下一次请求的预估），回退 `pressureTokens`；宿主未上报时写「未知」。
- 默认 30 万只提示先写交接、换新会话，动作仍放行；40 万时 [context-cap-guard.ts](../../src/platform/context-cap-guard.ts) 经 `tools.guard` 拒绝 `git push`、`gh pr create` 与 `cowork_review_request`，拒绝文案给出「先写交接、换新会话后重试」。`【执行】` 会话对应 45 万 / 50 万。读不到样本或读取抛错时守卫 fail-open 并记日志。执行点还叠加了 K6 的四类拒绝，见第 7 节。
- 两套边界（299,999 / 300,000 / 399,999 / 400,000 与 449,999 / 450,000 / 499,999 / 500,000）分别由 [context-cap.test.mjs](../../tests/domains/context/context-cap.test.mjs) 与 [context-cap-guard.test.mjs](../../tests/platform/context-cap-guard.test.mjs) 固定；真实宿主上的行内容与样本变化由 e2e 场景 `runtime-context` 证明。

## 4. 上下文的上行与下行

**下行（master / 插件 → topic）**

- 新建主题：`cowork_route` 用 `brief` 作为第一条消息，未给时用 [buildThreadBrief](../../src/platform/tool-model.ts#L220) 生成（携带主题 id、标题、意图、工作区与 handoff 义务，不粘贴完整仓库）；`cowork_topic_create` 只投递显式给出的 brief。
- 复用主题：把用户原话（与可选 brief）直接投给主题会话。
- 评审退回：`needs_revision` / `reject` 时把 findings 投回主题（[buildRevisionMessage](../../src/domains/review/review-request.ts#L1211)、[buildRejectMessage](../../src/domains/review/review-request.ts#L1220)），不唤醒 master。

**下行（topic → reviewer）**

- `cowork_review_request` 新建 reviewer 并投递 [buildReviewBrief](../../src/domains/review/review-request.ts#L1114) 生成的评审说明：`requestId`、范围、路径、分支、改动文件、验证要求、上一轮请求与 findings。reviewer 自己读代码、复跑验证，不依赖主题的自述。

**上行（topic / reviewer → master）**

- `cowork_handoff(done)`：写审计文件，更新主题 `digest`（摘要，≤200 字）与 `lastDeliveryConfirmedAt`，写一条 `topic-reported` 事件和对应通知；**不 prompt master**。
- `cowork_handoff(blocked)`：置 `blocked` 标记并记住阻塞前的状态，写一条 `topic-reported` 事件和对应通知；不写收件箱，不 prompt master。
- `cowork_topic_report` / `cowork_decision_propose` / `cowork_authorization_request`：写活动和通知账本；`authorization_request` 会把主题置为待授权阻塞；都不唤醒 master。同一主题 30 秒内 `kind` 与截断摘要相同的 report 与 handoff 合并为一条 `topic-reported`，后一次调用返回 `noticed: false` 与 `duplicateOf`，不再追加活动或通知。
- 评审 `pass`（有工作项）：写 `merge-needed` 收件箱，master 被唤醒后决定是否合并；`reject`：主题置 blocked，写 `review-reject` 收件箱。
- 收件箱仍是唯一会启动 master 一轮对话的推送：多条待办合并成一批（≤5 条），投递成功写 `deliveredAt`，失败保留并由 `cowork_project_status` 重放（[deliverInbox](../../src/platform/tool-runtime.ts#L178)、[inbox.ts](../../src/store/inbox.ts#L17-L30)）。
- master 不接收完整 handoff、评审请求或 findings 文本；它读 `cowork_project_status` / `cowork_topic_list` 的有界摘要、收件箱、活动尾部，以及 `cowork_notices` 的通知摘要。

完整的决策记录与会话交接流程见 [decision-and-handoff.md](decision-and-handoff.md)。

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户
  participant M as master
  participant T as topic
  participant D as handoffs/ + index.json
  participant R as reviewer
  participant B as inbox.json
  participant N as notices.json

  U->>M: 需求
  M->>T: route 投递 brief 或用户原话
  Note over M,T: 只传任务文本，不共享对话历史
  T->>R: review_request → 评审说明（范围/路径/证据）
  R-->>T: needs_revision → findings
  R-->>M: pass（有工作项）/ reject → 收件箱（不直接投 verdict 文本）
  T->>D: handoff(done 或 blocked)：文件 + digest/block
  T->>N: 上报 / 提案 / handoff / 待授权 → 通知
  B-->>M: 有界摘要（≤5 条/批），deliveredAt
  M->>N: cowork_notices
  Note over M: 通过 project_status / cowork_notices 读取状态与通知
```

## 5. 隔离矩阵

隔离方式与工具面的来源：[presets.ts](../../src/platform/presets.ts#L121-L166) 与 [PLAN-V0.2 §4.5/§5.5](../plan/v0.2/PLAN.md#45-会话与隔离)。

| 会话 | 工作目录与可见代码 | 写权限 | `cowork:memory` | 与其他会话共享 |
|---|---|---|---|---|
| master | 主仓库 | 无 `fs`/`bash`/搜索；通过 cowork 工具、ask-user/todo 与面板行动 | 是 | 索引、收件箱、通知账本、活动尾部、有界主题摘要 |
| topic | 主仓库（默认） | `fs`/`bash`/搜索；创建并提交工作项 | 是 | 索引、记忆、handoff/review 文件；自己的对话 |
| 工作项 | `<repo>/.dsh-cowork/workitems/<id>` 的 clone，分支 `cowork/<id>` | 只写自己的 clone 并提交 | 由所属 topic 的注入覆盖（clone 不是独立会话） | 已提交代码 + 索引 + 记忆；看不到主仓未提交改动与 `.dsh-cowork` |
| reviewer | 主仓库；按请求读取工作项 clone | 无 `fs`；`bash` 与文件搜索可用，实际只读边界见 [KI-15](../KNOWN_ISSUES.md) | 否 | 请求范围、索引、仓库；对话历史独立；verdict 后归档 |

## 6. 三个边界

- **记忆是快照，不是消息**：写入不会通知已存在的会话；下一次 prompt assembly 才生效。
- **工作项 clone 只含已提交内容**：需要主仓未提交改动或本地依赖时，必须在 clone 内自行处理；隔离成本与读边界见 [KI-1](../KNOWN_ISSUES.md)。
- **reviewer 的只读不是沙箱**：工具面无 `fs`，但 `bash` 仍可写；只读性靠 preset 与 protocol，重要评审仍应由人复核（[KI-15](../KNOWN_ISSUES.md)）。

## 7. 执行点拦截：等待、审批与只读成员

K6 把这些规则从提示词移到工具执行点。五类拒绝都在 [execution-guard.ts](../../src/platform/execution-guard.ts) 里，按顺序检查；整条守卫 fail-open，读不到信号或自身抛错时记日志放行。

| 规则 | 拒绝对象 | 契约 |
|---|---|---|
| 重复被拒 | 同一会话里工具名与规范化参数都与上次被拒请求相同 | PC9 |
| 等待 | `sleep` 命令、含 sleep 的轮询循环 | PC6 |
| 直接重跑 | 直接 `gh run rerun` | PC5 |
| 受监督会话 | 标题带 `【执行】` 的会话或委派成员：合并、强制推送、重置已发布 ref、删分支、工作目录外或 `.dsh-cowork` 下的递归删除、凭据路径、`launchctl`/`systemctl`/`crontab`、宿主 inspector、`dsh-orch`、审批账本 | S2 |
| 只读成员 | 委派会话没有 `write`/`edit` 时写文件、`git commit`、`git push` | PC15 |

**受监督会话。** 标题标记来自宿主 `title` projection，成员事实来自公开 header（`origin: 'subagent'` 或 `delegationDepth > 0`）；普通会话与调度会话不受影响。拒绝文案以 `【cowork:execution-policy】` 开头，给出原因并把「交给调度会话或用户」写成替代动作。规则是命令文本匹配，不是沙箱：`bash -c`、运行时拼接、引号内程序都在其边界之外，可被刻意绕过的残余风险登记为 KI-97。`cowork_approval_decide` 另外拒绝自批（`approval/self-decision`）与受监督会话调用（`approval/caller-not-allowed`）；`gates heavy:rerun` 也拒绝由请求者自己批准的账本行。

`cowork_wait`（[wait.ts](../../src/tools/wait.ts)）是等待的替代：`target` 为 `github-run`、`pr-checks` 或 `session-event`，在工具内按 `execution.wait.intervalMs` 轮询，结果或超时作为普通结果返回；`timeoutMs` 默认 60 秒、上限 15 分钟，单次 `gh` 调用 30 秒、输出 4 MiB。GitHub 目标用 `gh run view --json status,conclusion` 与 `gh pr checks --json bucket,…`；会话目标走插件的 `session/event` 订阅。超时是 `state: "timeout"`，不是工具错误。

**一次性审批。** 宿主 `ctx.approval` 只把请求交给发起会话的 answerer，没有跨会话决定 API。插件因此自建 `.dsh-cowork/gates/approvals.json`：`gates heavy:rerun` 第二次重跑前创建 pending 行，调度会话用 `cowork_approval_list` 读、`cowork_approval_decide` 记 `allow-once` 或 `reject`。`allow-once` 绑定 action（`heavy-rerun:<runId>`），由下一次成功尝试消费为 `consumed`；不同运行 id、不同轮次都不共用。审批账本是单调度会话假设，两个调度并发决定同一行时后写覆盖前写。

**重跑计数。** `npm run gates -- heavy:rerun <runId>` 是唯一入口：第一次直接重跑并计数；第二次无审批返回 `approval-required`（exit 3）且不调用 `gh`；同一条命令重试解析到同一 pending 行。计数与审批文件都在 `gates/` 下，CLI 与插件工具共享字段名。

**已知边界。** shell 扫描器只读命令位置并去掉引号，不解释 `bash -c`、命令替换或运行时拼接；它不是沙箱。只读成员的信号是公开 header 加宿主 `tools.schemas(scope)`；旧宿主没有该方法时只拦有可靠信号的情况。审批账本没有跨进程锁，靠原子替换保证不出现半文档。
