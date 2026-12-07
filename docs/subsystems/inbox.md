# Inbox subsystem

收件箱解决“谁需要知道什么”，由三套账本组成：发给人或 master 的**用户请求**、只给 master 的**收件箱**、按事件一对一投递的**主题通知**。三者的状态都不回滚业务状态；投递失败只留在账本里等待重放。

## 用户请求 `requests/<requestId>.json`

四类请求由主题发起（[src/panel/inbox-contract.ts](../../src/panel/inbox-contract.ts)、[src/domains/requests/](../../src/domains/requests/)）：

| kind | 发起工具 | 用户可做的动作 |
|---|---|---|
| `user-review` | `cowork_user_review_request` | `pass` / `return` |
| `authorization` | `cowork_authorization_request` | `allow` / `deny` |
| `question` | `cowork_request_question` | `submit` / `skip` |
| `plan` | `cowork_request_plan` | `approve` / `revise` |

记录带左右两侧消息、状态（`pending` 与各终态）、投递错误与解算动作。pending 只有一条解算路径：`/api/cowork.inbox.resolve`。主题归档时仍 pending 的请求写 `void`，不伪造通过或拒绝。

## master 收件箱 `inbox.json`

只收 master 必须决定的事件，种类固定为 `merge-needed`、`blocked`、`review-reject`、`cross-topic-conflict`（[src/store/schema.ts](../../src/store/schema.ts)）。规则在 [src/store/inbox.ts](../../src/store/inbox.ts)：

- 最多保留 50 条；一次投递最多合并 5 条摘要，每条最多 200 字符，超长不静默截断。
- `deliveredAt` 只在整批投递成功后写入；投递失败保留待重放，语义是至少一次，不是恰好一次。
- 收件箱只装“需要决定”的事；进度与普通报告走主题通知或主题页，不制造 master 队列。

## 主题通知 `notices.json`

一次业务事件（分配、上报、提案、授权、归档）按目标生成 1:1 通知：master 与主题各一条，归档事件只给 master（[src/domains/notices/notices.ts](../../src/domains/notices/notices.ts)）：

- `noticeId` 就是源 `activity.jsonl` 事件的 `eventId`；重放同一事件不会产生第二行。
- 账本按键 `(noticeId, target)` 记投递状态：`pending`、`delivered`、`failed`、`void`；最多 200 行，最多 5 次尝试，退避 1s / 5s / 30s / 30s。
- 当前宿主没有 notice 通道，`NoopTopicNoticePort` 报告 `supported: false`，账本保持 `pending`，从不声称送达；宿主提供通道时只替换这个端口。
- 投递失败不改变主题状态；错误只记录在账本行上。

## 接线

- 面板：`/api/cowork.inbox` 读收件箱，`/api/cowork.inbox.resolve` 解算请求，`/api/cowork.inbox.open` 打开请求引用的仓库内文件（[src/panel/inbox-api.ts](../../src/panel/inbox-api.ts)）。
- 工具：`cowork_notices` 只对 master 开放；四类请求工具由主题调用。
- 前端：右侧栏收件箱、主题页请求卡与通知卡（[src/client/inbox-model.ts](../../src/client/inbox-model.ts)）。
- 设计：主题收件箱与请求卡的当前规格见 [plan/v0.2/design/inbox/topic-inbox.md](../plan/v0.2/design/inbox/topic-inbox.md)。

## 失败边界

- 同一请求的并发解算只允许一个成功；第二个看到终态后返回稳定错误，不重复写活动行。
- 投递失败、标记失败、宿主无通道是三种不同事实，分别记在账本或请求记录上，不能合并成“已完成”。
- 收件箱与通知账本都有上限；淘汰最旧行不改变请求记录本身。
