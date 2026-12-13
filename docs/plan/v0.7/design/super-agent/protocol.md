# 协议 2.0.0（Super-Agent 线格式）

代码是权威：[src/protocol/](../../../../../src/protocol/)。本页说明结构与取舍，不重复字段注释；某个字段的含义看它所在的源文件。

## 1. 来源与边界

- 协议来自 lab 的冻结标签 `freeze/v0.7`（提交 `ad1531a`），lab 路径 `src/protocol/*.ts`；迁回决定见 [V0.7 计划](../../PLAN.md) §4.1、§4.2 与 §7 L3。
- 迁入时只允许三类差异：路径前缀（本仓库 NodeNext 约定把 `./x.ts` 写成 `./x.js`）、JSDoc、只被测试使用的导出私有化。冻结后形状不动，`PROTOCOL_VERSION` 保持 `2.0.0`；本步没有需要私有化的导出。
- 协议只有类型和常量，不依赖 Node、DOM 或宿主包。因此它是**契约叶子**：[架构守卫](../../../../../tests/guards/architecture.test.mjs) 按目录 `src/protocol/` 登记，`PURE_LEAVES` 同步放行，domain 可以导入协议而不产生方向边；`contractProblems` 同时拒绝相对边离开契约集合与任何裸导入（Node 内置、宿主包、业务层）。
- 每发现一条新规则都要有会被拒绝的合成反例。本步的反例是「协议模块导入 `node:fs` 或 `src/store/schema.ts`」；`npm test` / `npm run test:coverage` 会执行它。
- **旅程归属是 J-HOST，不是 J-PANEL。** 协议是本仓库与面板共用的宿主侧线格式：宿主适配器（L7/L10）、工具与面板路由都从它读写，浏览器只是其中一个消费者；J-PANEL 的 `paths` 只覆盖 `src/client/**` 的渲染与刷新。`src/protocol/**` 因此追加到 J-HOST。

### 已知取舍

- **两处同名常量。** 协议的 `INBOX_KINDS`、`REVIEW_VERDICTS` 与现有 `src/store/schema.ts` 的同名导出含义不同（旧 store 词表 vs V0.7 线格式）。冻结形状不许改名，两者暂时并存；L14 退役旧模型时收敛到一处。
- **类型边互相引用。** `events.ts` 引用 `panel.ts` 的 `InboxItem`，`panel.ts` 引用 `events.ts` 的 `DomainEvent`。两条都是 `import type`，编译后擦除，不产生运行时绑定环。架构守卫的环检查因此按「运行时边」执行，并用值导入的合成坏图证明它仍会报红。
- **常量的覆盖。** `PROTOCOL_VERSION`、状态表和默认值都在运行时代码里，由 [协议契约测试](../../../../../tests/protocol/protocol.test.mjs) 加载并锁定；纯类型文件按类型剥离的既有规则处理，不需要覆盖率报告。

## 2. 文件

| 文件 | 内容 |
|---|---|
| [model.ts](../../../../../src/protocol/model.ts) | Plan、Feature、Task（含 TaskContract）、Assignment、Message、Timer、Policy、RunParams、主题画像 |
| [task-state.ts](../../../../../src/protocol/task-state.ts) | 任务状态转换表、活跃与终态、转换原因 |
| [plan-state.ts](../../../../../src/protocol/plan-state.ts) | 计划状态转换表 |
| [patch.ts](../../../../../src/protocol/patch.ts) | PlanDraft、PlanPatch 与七种补丁操作、PlanIssue、补丁提案 |
| [tools.ts](../../../../../src/protocol/tools.ts) | 五个新工具的参数、结果与调用者门禁 |
| [events.ts](../../../../../src/protocol/events.ts) | 事件目录、DomainEvent 信封、看门狗信号 |
| [panel.ts](../../../../../src/protocol/panel.ts) | 收件箱条目、面板快照、HTTP 路由、SSE、`PROTOCOL_VERSION` |
| [defaults.ts](../../../../../src/protocol/defaults.ts) | 运行参数与预算的项目默认值 |
| [observe.ts](../../../../../src/protocol/observe.ts) | 运行态、计划时间线、项目记忆、通知、只读文档 |
| [document.ts](../../../../../src/protocol/document.ts) | 文档、文字锚点、批注串、建议、文档事件 |
| [studio.ts](../../../../../src/protocol/studio.ts) | 工作室条目、资料、文档阶段、活动流类别 |
| [index.ts](../../../../../src/protocol/index.ts) | 唯一入口；前后端都从这里导入 |

前后端只从 `index.ts` 导入。`events.ts`、`document.ts`、`studio.ts` 的事件载荷各自拥有自己的类型，再并入 `EventPayloads`。

## 3. 数据模型取舍

- **Plan 的版本只随内容变。** `rev` 在每次补丁或 policy 变化时 +1；状态变化走 `PLAN_TRANSITIONS`，不改 `rev`。`policiesRev` 单独计数，因为任务契约记录的是投递时的规则版本，看门狗据此补发。
- **Feature 是串行与写集合的单位。** 一个 Feature 绑定一个主题，Feature 内任务串行以复用上下文；`ownedScope` 是主题的写集合，合并许可据此检查。未绑定的 Feature 由路由器决定去向。
- **Task 的契约完整随投递走。** 路由器每次投递都带完整 `TaskContract`，任务契约里的 `policiesRev` 在入库时由插件填写。`inScope` 为空表示只读任务，不占路径锁。`gate` 是人工门：`risk = high` 的任务必须 `passed` 才能调度。
- **Assignment 一次派发一条。** 轮换时换 `sessionId`；未释放的 assignment 同时占并发槽位与路径锁。token 按 assignment 的起止读数差记，而不是累计会话用量。
- **Message 只传引用。** 正文有上限，上下游 6 + 5 种；`dedupeKey` 只保留最新一条。`verbatimUserQuote` 用于原话转发，插件不改写。
- **Timer 分成「唤醒 master」与「插件内 tick」。** 看门狗 tick 不唤醒模型；计划定时与摘要才走宿主 schedule。

## 4. 任务状态机

主路径九个状态与异常处置四个状态见 [task-state.ts](../../../../../src/protocol/task-state.ts)。在 lab 架构文稿之外补了三条，这是协议的一部分：

1. `blocked` / `suspect` 可以直接回 `running`（同一会话回了话、继续干），不必重新调度；
2. `reported` 可以直接 `done`（只读任务或 `reviewPolicy = none` 的验收）；
3. `ready` 可以回 `pending`（依赖被重新打开）。

表外的转换一律拒绝。

## 5. 工具与调用者门禁

五个工具与调用者角色、最大 `delegationDepth` 的对应表在 [tools.ts](../../../../../src/protocol/tools.ts) 的 `TOOL_ACCESS`。选择的理由：

- 同类动作合并为一个工具的 `action`，减少模型可见的工具数量；`cowork_plan` 只回 id、版本和摘要，不回计划全文。
- 子代理（`delegationDepth ≥ 1`）只能调用 `cowork_plan_submit`。这条同时堵「子代理经 `cowork_project_init takeOver` 抢走 master」的漏洞；本仓库现有工具入口在 V0.7 L8 按同一个调用者身份加门禁。
- `cowork_document` 单独成工具，不借 `cowork_task_report`：上报说任务状态，驱动状态机与看门狗；建议说文档内容，常在任务完成后或没有任务的文档上发生。

## 6. 事件

一个事实一个归宿：每次变化都是只追加的事件，快照是投影。信封含项目内单调的 `seq`（由事件日志分配）、时间、项目 id、类型、actor 与载荷。落盘位置与写入语义由存储层在 V0.7 L6 实现。

事件按来源分组：计划与任务、指派、消息与定时器、评审结论、插话分类与撤回、决策记录、文档与批注、工作室资料、运行观测（`session.observed`、`host.suspended`）、通知已读。新增事件类型、改载荷形状都是协议变更。

`review.recorded` 与它引起的 `task.status_changed` 在同一次 append 里，排在前面；文档、建议、决策、插话的事件同理，折叠时按 seq 顺序。`host.suspended` 由对账在唤醒宽限 tick 写入，运营观测按活跃时间扣除这段。

## 7. 面板接口与 SSE

宿主适配器实现 [panel.ts](../../../../../src/protocol/panel.ts) 的路由（V0.7 L7/L10）；面板只读投影，只经这些路由改状态。每个请求带宿主给的 `sessionId`，插件据此找项目。

实时刷新走一条 SSE：`hello`（带协议版本与 seq）→ `event`（领域事件原样）/ `runtime`（运行态变化）/ `resync`（要求重拉快照）/ `heartbeat`。断线重连先拉快照，再从快照的 `seq` 之后续传。

## 8. 版本

`PROTOCOL_VERSION` 在 [panel.ts](../../../../../src/protocol/panel.ts)。2026-12-06 冻结为 1.0.0；之后按语义化版本：

- 新增字段、事件、接口或枚举值（不改已有含义）升次版本；
- 只改注释或文档升修订号；
- 改名、删字段、改枚举含义或事件载荷形状升主版本，并且先问用户。

关键版本：1.0.0 冻结；1.1.0 转为画布；1.2.0 规划器出整份计划与批准模式；1.3.0 插话分类与撤回；1.4.0 决策记录；1.5.0 会话巡检与项目级运行参数默认；1.6.0 运行参数补全；1.7.0–1.9.0 运行观测、通知与只读文档、工作室导出与素材库；1.10.0 收件箱权限审批；1.11.0 评审结果事件；1.12.0 批注附件；2.0.0 改名（工单 T-0067）：只读文档让出 `Document*`（改为 `GeneratedDoc*`），work item 改名为 document 并同步工具、事件、路由与文件名。

原型有 P0–P8 九个阶段；版本号与阶段不是同一根轴，阶段只用来解释某条注释里的历史顺序。
