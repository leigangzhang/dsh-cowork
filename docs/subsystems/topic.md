# Topic subsystem

主题（topic）是被路由到的一个独立工作单元，也是一个原生 DSH 会话。一个主题有自己的会话历史、一个 `cowork-topic` 预设、零到多个工作项，并向插件提交自己的评审请求。master 只做路由与例外决定，reviewer 只回答一次评审请求。

## 数据结构

索引里的唯一记录是 [TopicRecordV2](../../src/store/schema.ts)：

- `topicId`、`title`、`scope`、`ownedPaths`、`aliases`、`digest`、`cwd`：身份与边界；`digest` 用于判断路由目标是否还是同一个主题。
- `status`：`active` / `idle` / `resolved`。`awaitingReview`、`blocked` 是标志，不是状态。
- `blockedReason`：`authorization` / `handoff` / `conflict`；`blockedFromStatus` 记录解除阻塞后恢复的状态。
- `authorization`：一条待处理的授权请求（`requestId`、`summary`、`requestedAt`），非空即 `blockedReason === 'authorization'`。
- `latestReviewRequestId`、`reviewStatus`、`reviewerSessionId`：最新一次评审的指针与状态。
- `masterFocusTopicId`、`lastRouteTopicId` 存在项目索引上，记录面板焦点与上一次路由结果。

## 生命周期

纯函数在 [src/domains/topic/topic.ts](../../src/domains/topic/topic.ts)，时钟与会话由调用方注入：

- `active` 在无标志且静默超过 `idleAfterMs`（默认 24 小时）后变 `idle`；恰好到阈值不算。`idle` 在收到新活动或出现标志时回到 `active`。
- 阻塞记录原状态；解除时恢复。带待授权请求、待评审或阻塞标志的主题不会变 `idle`。
- `resolved` 只能由用户归档动作进入，不会自动发生；只能由用户重新打开。主题页的 archive/reopen 与工具走同一条路径。
- 归档时仍 pending 的用户请求写 `void`，不伪造完成或失败。

## 接线

- **创建与复用**：`cowork_route` 选目标后通过 `sessionController.create` 建主题会话（[src/tools/route.ts](../../src/tools/route.ts)、[src/app/apply.ts](../../src/app/apply.ts)）。
- **工具**：`cowork_topic_create`、`cowork_topic_list`、`cowork_handoff`、`cowork_topic_resolve`、`cowork_topic_report`、`cowork_decision_propose`、`cowork_authorization_request`。0.1.0 的 `thread_create` / `thread_list` 是别名，不是新概念。
- **面板路由**：`/api/cowork.overview`、`/api/cowork.topic`、`/api/cowork.topic.resolve`、`/api/cowork.topic.reopen`、`/api/cowork.route.move`；`resolve`、`reopen`、`route.move` 只接受 master 会话（[src/panel/api.ts](../../src/panel/api.ts)）。
- **交接**：`cowork_handoff` 写 `.dsh-cowork/handoffs/` 的审计文件，状态只有 `blocked` 与 `done`，并进活动流；进度上报走 `cowork_topic_report`，不写交接文件（[src/domains/topic/handoff.ts](../../src/domains/topic/handoff.ts)）。
- **通知**：主题事件写活动流并生成 1:1 通知；送达账本见 [inbox.md](inbox.md)。

## 失败边界

- 找不到或已归档的主题返回稳定的 `topic/not-found` 类错误；报告与提案在主题状态被并发改动时失败，而不是覆盖新状态。
- 阻塞原因只有三种；新增原因必须同时改 schema、工具校验与面板展示。
- 主题状态以 `index.json` 为唯一事实源；`activity.jsonl` 只作证据，不能从中重建状态。
- 设计意图与页面规格见 [plan/v0.2/design/topic/topic-page.md](../plan/v0.2/design/topic/topic-page.md)；测试入口 `tests/domains/topic/`、`tests/tools/topic*.test.mjs`。
