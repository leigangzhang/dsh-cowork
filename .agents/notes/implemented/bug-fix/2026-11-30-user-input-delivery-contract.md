# Decision: 讨论串回复的批注 id 归一到根线程

Status: implemented
Date: 2026-11-30
Class: bug-fix

## Problem

用户通过 cowork 发出的输入有好几类：master 转给主题的需求、工作项上的批注和讨论串回复、收件箱里对提问的回答、对计划的确认或退回、授权决定、验收退回意见。它们各自有投递路径，但没有统一的「是否得到回应」的定义，也没有统一的失败处理。

最直接的后果是 H1/L4（[侦察记录](../../../../docs/plan/v0.3/handoff/REDESIGN_R1_HOMEPAGE_RECON.md)）：

- 用户在已有讨论串里回复后，派发器（[src/platform/artifact-dispatch.ts](../../../../src/platform/artifact-dispatch.ts)）把这条**回复**的 id 放进派发批次。
- 回复工具（[src/tools/artifact.ts](../../../../src/tools/artifact.ts)）却只接受讨论串**根批注**的 id。
- 两条规则互相排斥，所以模型无论怎么调用都会失败。
- 派发最终以 `artifact/reply-missing` 结束。面板上的「重试」只是重新排队，必然再次失败。

用户的消息就这样被吞掉，只在主题摘要里留下一段错误文字。派发器和回复工具各自都有单元测试，接缝处却没有；对应的不变量是 `INV-COMM-2`：用户发出的每条消息，要么得到回应，要么明确失败并且可以重试。

## Decision

**批注的标识规则按根线程统一。**

- 派发批次在 `commentIds`（触发派发的具体批注或回复）之外，在内存中记录 `threadIds`（这些批注所属讨论串的根 id）。`commentIds` 仍写入派发日志；`threadIds` 只存在于派发器内存，`persist` 时经 `toDispatchRecord` 收窄为 `DispatchRecordV1`，派发日志格式与面板 API 都不变。
- 派发提示打印每条触发批注的 `commentId`。这些 id 都属于批次内的线程，因此现在都是可回复的 id，不需要改派发提示的格式。
- `cowork_artifact_reply` 接受的 `commentIds` 可以是讨论串根 id，也可以是讨论串内任意一条批注或回复的 id；回复工具把它们归一到根 id、去重，再校验根 id 是否属于当前批次的 `threadIds`。批次以外的真实线程仍返回 `artifact/anchor-invalid`；不属于该工作项的 id 返回 `artifact/not-found`。
- 一个批次对同一线程只写一条回复，即使模型同时传了触发 id 和根 id。
- 重启恢复：留在日志里的 `queued` 行没有 `threadIds`，恢复时从已持久化的评论事件重新推导；`sent/thinking/working` 行恢复后变 `stale`，不会被回复，因此不需要线程 id。

**其余三条不在本步。** 统一的投递生命周期（`queued → delivered → answered` / `failed` 带 `code` 与 `retryable`）、失败在面板上的可见与重试、各类输入的超时期限，由 V0.7 L5 承接；批注类失败的面板展示与系统回复属于 V0.7 L10。本记录只拥有第 1 条。

## Invariant impact

`INV-COMM-2` 由 `violated` 转为 `holds`。seam 检查 `artifact-reply-in-thread` 由 `missing` 恢复为 `passing`，证据是 `tests/acceptance/seams/artifact-reply.test.mjs` 的两条用例；其负向控制是 `kind: mutation`：把回复 id 到根 id 的归一去掉后，两条证据都变红。`artifact-reply-in-thread` 的复现删除，因为缺陷本身不再复现。

同一不变量的 live 检查 `artifact-reply-live` 未改动：它证明的是「批次以 replied 或可重试的失败结束」，与 id 归一无关。

## Alternatives considered

**只修 H1。** 这是本步实际做的选择：讨论串回复的 id 归一与 seam 检查落地。其他几类输入同样没有「已回应」的定义，也没有超时，但那需要新的状态字段与面板可见性，单独一步做才能把风险关在投递层；它们被明确交给 V0.7 L5、L10，而不是遗忘。

**放宽回复工具：不校验批次，任何 id 都接受。** 否决：会让过期或无关的回复写进已经结束的批次，破坏「迟到的回复不能复活已结束的批次」这一现有保证。

**由插件在模型失败时代写回复内容。** 否决：插件不知道该回复什么；把失败如实告诉用户，比伪造一条回复更诚实。

**把 `threadIds` 与 `commentIds` 一起写进派发日志。** 否决：存储格式与面板 API 的契约会因此变宽，而线程根完全可以从评论事件重建；只在内存保存，日志与 API 保持原样。

## Consequences

- 讨论串内的回复不再吞消息：模型拿到的批注 id 一定能用于回复，回复落在同一个根线程。
- 派发日志（`dispatch.jsonl`）、`DispatchRecordV1` 的解析器、面板的 dispatch summary 都不变；升级不需要迁移。
- 重启后重排的 `queued` 批次照样可以回复，因为线程根从评论事件重建。
- 仍然存在的行为不变式：一个批次只能回复它覆盖的线程；已结束的批次不能被迟到回复复活；没有 in-flight 批次时回复返回 `artifact/dispatch-not-found`。
- 未做：统一投递生命周期、超时与失败可见（提案的 A2–A5：状态与 `retryable`、面板失败展示与重试、超时、keyless E2E `artifact-chain` 的讨论串步骤）。这些是 `INV-COMM-2` 的后续要求，记在 V0.7 L5、L10；在它们落地之前，`INV-COMM-2` 的 holds 只覆盖讨论串回复这一条路径。

## Testing

- [A1] 用户在已有讨论串中回复，派发后模型用线程内任意 id（触发回复 id 或根 id）调用回复工具都成功，回复落在同一个讨论串；批次以外的线程仍被拒绝；跨工作项的 id 返回 `artifact/not-found` — `tests`：`tests/acceptance/seams/artifact-reply.test.mjs`
- [A2] 派发批次在内存记录线程根，`threadIds` 不进入派发日志也不进入 `enqueue`/`retry` 的返回记录；恢复时从评论事件重建 — `source`：`tests/platform/artifact-dispatch.test.mjs`
- [A3] 回复工具把线程内 id 归一到根、去重后只写一条回复；批次外线程与未知 id 的两种拒绝码不变 — `source`：`tests/tools/artifact.test.mjs`
- [A4] 负向控制：去掉归一后，seam 检查的两条证据都变红 — `tests`：`tests/acceptance/negative/artifact-reply-in-thread.test.mjs`
