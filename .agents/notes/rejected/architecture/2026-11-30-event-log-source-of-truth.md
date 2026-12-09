# Rejected: 以只追加事件日志作为项目状态的唯一事实来源

Status: rejected
Date: 2026-11-30
Class: architecture

## Problem

项目状态分散在 `.dsh-cowork/` 下的多个可变文件里：`index.json`（主题、工作项）、`reviews/*.json`、收件箱、通知账本、artifact 记录等。每个 store 各自负责校验与原子写入（[src/store/](../../../../src/store/)）。这带来三个后果：

- **活动记录不是事实来源。** `activity.jsonl` 由 `appendActivity` 维护，上限 500 条 / 512 KiB，超限时会重写（见 [src/store/activity.ts](../../../../src/store/activity.ts) 的模块注释）。所以「什么时候发生了什么」只能回看最近一段，活动页也只能是占位。
- **投递缺少幂等键。** 收件箱和评审结论的投递是「先 prompt，再写已投递标记」。两步之间崩溃会导致重复投递（KI-23），或者无法重放（KI-17）。
- **迁移要改写文件。** v1→v2 迁移改写了 `index.json` 并留下备份（[store v2 迁移](../../implemented/architecture/2026-11-07-store-v2-migration-plan.md)），兼容字段至今仍留在磁盘上（KI-18），而且迁移报告只保存在内存里（KI-19）。

## Proposal

1. **新增 `.dsh-cowork/events/` 目录。** 事件按段文件写入（`<seq>.jsonl`），每段有大小上限，满了就开新段，已写的段从不改写。
   - 每条事件包含：`eventId`（UUID）、`seq`（单调递增）、`time`、`type`、`topicId`、`payload`、`schemaVersion`。
   - 写入沿用 [src/store/atomic-json.ts](../../../../src/store/atomic-json.ts) 的项目锁，并在 fsync 之后才返回。
2. **事件类型词表只有一个归宿**：放在 `src/store/schema.ts`，与现有 `ACTIVITY_TYPES` 合并。每个类型都声明 payload 的校验函数。
3. **视图是从事件计算出来的。** 新增 `src/store/projections/`，把事件折叠成当前的 `ProjectIndexV2`、收件箱和活动时间线。
   - 视图可以缓存到磁盘，但缓存总能从事件重建，并且记录它算到的 `seq`。
4. **投递幂等。** 投递以「事件 id + 目标会话」作为幂等键：投递前写 `delivery-attempted`，成功后写 `delivered`；重放时跳过已有 `delivered` 的条目。这样 KI-17、KI-23 变成「最多重复一次，并且可以检测」。
5. **分阶段切换，每个阶段都可以单独发版：**
   - **双写**：现有 store 照常写，同时追加事件。另加一个一致性测试，对比「从事件计算出的视图」和「现有文件」。
   - **活动页**：面板的活动 tab 改从事件读取，用来验证事件形状对不对。
   - **读切换**：`/api/cowork.overview` 等读路径改为读视图。
   - **写切换与 v3 迁移**：写路径只写事件。迁移把 v2 磁盘状态转成一组 `imported` 事件，旧文件保留为只读备份，并把迁移报告写成事件（关闭 KI-19）。
6. **artifact、批注、附件不在本次范围内**，继续由 [artifact-store.ts](../../../../src/store/artifact-store.ts) 管理。只有它们影响闭环状态的那部分（例如工作项状态变化）才写事件。

## Alternatives considered

**扩展现有 `activity.jsonl`，取消上限。** 它的事件是给人看的摘要（`summary` 字符串加 `details`），不足以重建状态；而且它是在状态写入之后旁路追加的，和状态之间没有原子性。把它升级成事实来源，等于重新设计格式，还要背着旧格式的兼容负担。

**改用 SQLite。** 能提供事务和查询，但会引入原生依赖。插件以 tarball 安装到宿主，原生模块的跨平台分发会成为新的失败面；而且 `.dsh-cowork/` 也就不再能用文本工具直接查看和 diff。

**保留多文件 store，只补投递幂等键。** 能单独修 KI-17、KI-23，但活动页、迁移和状态恢复仍然各自为政。R1 矩阵中的恢复类分支仍需要逐个打补丁。

## Acceptance criteria

- [A1] 事件段文件只追加：写满上限后开新段，任何代码路径都不会改写已关闭的段；有测试在关闭的段上尝试写入并断言失败 — `source`
- [A2] 双写阶段的一致性测试：对 R1 矩阵中的每个分支，从事件计算出的 `ProjectIndexV2` 与 `index.json` 深度相等 — `tests`
- [A3] 投递幂等：模拟「prompt 成功、`delivered` 事件写入前崩溃」，重放后同一事件对同一会话最多投递两次，且第二次会被记录为重复 — `tests`
- [A4] v3 迁移演练：在 v2 夹具上运行迁移，视图与迁移前的 `index.json` 等价，旧文件保留，迁移报告可以从事件读出 — `drill`
- [A5] 活动 tab 从事件读取，keyless E2E 断言 `topic-panel` 场景后时间线里有对应事件 — `e2e`
- [A6] [不变量目录](../../implemented/testing/2026-12-01-verification-contract.md)中的 `INV-STATE-1` 与 `INV-FLOW-3` 的 L5 部分由 `violated`（或 `unverified`）转为 `holds`，并且它们在 `default` 环境中的检查全部通过 — `tests`

## Risks

- **磁盘增长。** 事件日志不会自动截断，需要有压缩（快照 + 截断旧段）方案。本提案只规定快照格式，不实现截断；当 `.dsh-cowork/events/` 超过 50 MB 时重新评估。
- **双写期间两份状态可能不一致。** 一致性测试只覆盖矩阵里的分支，没覆盖的路径可能漂移。所以双写阶段要尽量短，读切换前先跑 R1 的完整矩阵。
- **迁移不可逆。** v3 迁移后，降级到旧版本插件只能读到迁移前的备份。发版说明需要写清楚这一点。

## Delivery stages

1. 事件格式、段文件写入、类型词表合并。
2. 双写和一致性测试。
3. 活动 tab 改读事件。
4. 读路径切换到视图。
5. 写路径只写事件，加上 v3 迁移与演练。

## Why rejected

并入 V0.7 L6（事件日志与存储适配器）。本提案的三项要求转给 L6：投递幂等键（事件 id + 目标会话）、外部直接改写的检测、把迁移报告写成事件；事件段文件、类型词表与视图投影由 L6 的 `EventLog` 与存储适配器实现。

裁决依据 V0.6 §1 第二问：V0.7 L14 之后保留的是 L6 的新事件日志，不是本提案假设的旧 store 加旁路事件日志；在旧 store 上先做双写会在 L14 被整体删除，投入换不回保留的代码。要让本提案重新成立，需要证明 L6 的 `EventLog` 无法承接幂等投递或外部改写检测。
