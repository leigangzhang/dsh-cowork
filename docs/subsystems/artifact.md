# Artifact subsystem

制品（artifact）是工作项交付物：一个索引记录、一组注册文件、评论线程、批注投递批次、附件与修订历史。读在面板与工具两侧共享同一份磁盘事实；写只有一个 store 写者。

## 数据结构

- [ArtifactRecordV1](../../src/panel/artifact-contract.ts)：`artifactId`、`projectId`、`ownerSessionId`、`title`、`type`、`status`、`files[]`、`primaryPath`、`revision`、`commentCount`、`attachmentCount`、`activeDispatch`、时间戳。
- `type` 决定渲染器，不决定记录形状：`text`、`doc`、`table`、`diagram`、`canvas`、`pdf`、`image`、`html`、`other`。
- `status` 是协作状态：`pending-view`、`pending-confirm`、`needs-feedback`、`in-progress`、`confirmed`。
- `ArtifactFileV1`：仓库相对路径、媒体类型、是否可编辑、字节数与 sha256、`revision`、宿主 `fsVersion`、`missing`。
- 评论是追加日志：`create`/`reply`/`resolve`/`reopen`/`anchor-moved`，作者是 `user` 或 `model`；每个线程带锚点。
- 批注投递批次状态：`queued`、`sent`、`thinking`、`working`、`replied`、`failed`、`blocked`、`stale`；后四种是终态。

## 磁盘布局

[src/store/artifact-store.ts](../../src/store/artifact-store.ts) 是唯一写者：

```text
.dsh-cowork/artifacts/
├─ .write.lock                    独立于项目索引锁
├─ events.jsonl                   项目级事件流（面板 SSE）
└─ <artifactId>/
   ├─ artifact.json               记录（原子替换）
   ├─ comments.jsonl              评论事件（追加）
   ├─ dispatch.jsonl              批注投递批次（追加）
   ├─ attachments.jsonl           已发布附件（追加）
   ├─ revisions/                  每个文件最多 20 个修订
   └─ uploads/                    未发布的附件字节
```

损坏的记录只让自身读失败（`artifact/corrupt`）；JSONL 里损坏的一行被跳过，其余行仍可读。

## 接线

| 面 | 入口 | 行为 |
|---|---|---|
| 工具 | `cowork_artifact_create`、`cowork_artifact_comments`、`cowork_artifact_reply`、`cowork_artifact_attach` | [src/tools/artifact.ts](../../src/tools/artifact.ts) |
| 面板 | `artifact.list/detail/file/comments/comment/comment.resolve/status/edit/presence/upload/attach/attachment/events/dispatch.retry/open/rebind` | [src/panel/artifact-api.ts](../../src/panel/artifact-api.ts)，同源围栏与统一错误信封 |
| 前端 | 右侧栏工作项、主区 View 标签、Markdown 阅读与批注、附件预览 | [src/client/work-item/](../../src/client/work-item/) |
| 设计 | 工作室与活动流、附件管线、阅读与批注 | [plan/v0.2/design/artifact-studio/](../plan/v0.2/design/artifact-studio/)、[plan/v0.2/design/work-item/](../plan/v0.2/design/work-item/) |

## 边界

- 附件每评论最多 5 个、每个 5 MiB、每制品最多 200 个；文件名最多 200 字符。超限返回稳定错误，不截断。
- 保存文本走乐观并发：客户端提交 `revision` 与 `fsVersion`，不匹配返回 `artifact/conflict`；模型写入与浏览器正在编辑的行重叠时被 presence 守卫拒绝。
- 批注投递走宿主会话队列，`requestId` 即投递 id，重启后重试不会重复生成一轮。
- [派发器](../../src/platform/artifact-dispatch.ts)释放时取消待执行的定时器。已开始的写入仍可完成，释放后禁止注册新的投递、退避或超时回调。日志和记录均显示 `sent` 时，事件仍可能在写入。
- 事件流只表示变化，不代替记录；客户端以 `artifact.list`/`artifact.detail` 重新对齐。
- 测试入口：`tests/domains/artifact/`、`tests/panel/artifact-*.test.mjs`、`tests/tools/artifact*.test.mjs`。
