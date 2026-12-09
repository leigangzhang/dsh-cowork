# Proposal: 每个主题在独立分支上工作，用户验收后合并到 main

Status: proposed
Date: 2026-11-30
Class: architecture

## Problem

目前隔离是可选的：主题会话的工作目录就是主仓库，只有在主题自己调用 `cowork_work_item_create` 时，才会得到一个 clone 和 `cowork/<id>` 分支（[src/domains/isolation/checkout.ts](../../../../src/domains/isolation/checkout.ts)）。合并时，`cowork_checkout_merge` 把受保护分支（`main`、`master`、detached HEAD）列为拒绝目标（[src/tools/isolation.ts](../../../../src/tools/isolation.ts)）。

真实使用中，这两条规则合在一起，使闭环的最后一环无法完成：

- **H5**：个人主页项目的主题直接在主仓库的 `main` 上提交。评审只能事后进行，master 只好「直接接受这次提交」。
- **L2**：测试仓库中，主仓库停在 `main`，已经验收通过的工作项无法合并。master 只能请用户自己执行 `git merge`，或者授权绕过保护；后续的工作只能以未合并的分支为基线叠加。
- **L1**：误投造成的重复实现，因为两边都在各自的分支上，没有在合并前被发现。

2026-11-30 用户决定：所有主题会话都必须在独立分支上工作，然后再合并到 `main`。这改变了 PLAN-V0.2 中「插件不改动 `main`」的约定：合并到 `main` 仍然不是自动的，必须经过用户验收，并由用户或 master 明确发起。

## Proposal

1. **每个主题一个分支和一个 clone。**
   - 主题创建时（`cowork_route` 新建或 `cowork_topic_create`），插件从主仓库当前 `main` 的 HEAD 做 `git clone --local`，放到 `.dsh-cowork/topics/<topicId>`，分支名为 `cowork/topic-<topicId 前 8 位>`。
   - 主题会话以这个 clone 作为工作目录创建。复用现有的 `IsolationTarget`，新增 topic 类型，与旧的 thread 类型并列。R0 P1 已确认宿主接受 `.dsh-cowork/` 子目录作为会话工作区；每个 clone 会作为独立 workspace 出现在侧栏，归档主题时必须显式删除它（宿主归档会话不会清理空 workspace）。
   - 主仓库不是 git 仓库时（测试中遇到过），`cowork_project_init` 先初始化仓库，并做一个空的初始提交，确保有可以克隆的 `main`。
2. **工作项从主题分支派生。** `cowork_work_item_create` 的默认基线改为主题分支，而不是 `main`。工作项完成后，由插件合并回主题分支，不直接进入 `main`。工作项因此成为主题内部的并行单元，可以不经用户验收合并回主题分支；用户验收的对象是主题分支。
3. **验收以主题分支为单位。** 主题提交待验收请求时：
   - 范围是 `merge-base(main, 主题分支)..主题分支 HEAD`；
   - 插件校验 clone 的工作区是干净的，并且提交都在主题分支上。
   
   门禁规则由 [R4 提案](../../rejected/architecture/2026-11-30-tiered-review-isolated-reviewer.md) 规定：只承认用户的 `pass`。
4. **合并到 main。**
   - **触发**：用户验收通过后，用户在收件箱卡片上点「合并到 main」，或者 master 调用 `cowork_checkout_merge`。
   - **执行**：在主仓库执行 `git merge --no-ff cowork/topic-…`，合并后 `main` 指向新的合并提交。
   - **前置条件**（任何一条不满足都拒绝，并给出具体原因）：
     - 主仓库当前检出的是 `main`；
     - 主仓库工作区干净；
     - 请求记录的 `headCommit` 仍是主题分支的 HEAD。
   - **冲突**：`git merge --abort`，保持 `main` 不变；把冲突文件列表投回主题。主题在自己的分支上合入最新的 `main`、解决冲突后，重新提交验收。
   - **合并串行**：合并在 [R5](2026-11-30-cross-process-merge-queue.md) 的合并锁内进行。
   - **受保护分支规则改变**：受保护分支规则改为「只拒绝在 `main` 上直接提交」，不再拒绝合并。
5. **合并之后主题继续存在。** 合并成功后，插件在主题 clone 中把 `main` 的新 HEAD 合入（快进）主题分支，主题可以在同一个分支上继续下一项工作。主题归档时，删除它的 clone 和它的 workspace 登记，保留分支，直到用户手动清理。
6. **禁止主题直接改主仓库。**
   - topic 预设写明：所有改动都在自己的 clone 中进行，不得写入主仓库路径。
   - 插件在主题每次交接时检查主仓库 `main` 的 HEAD 和工作区；发现主题会话期间有非合并产生的提交或改动时，写一张 `direct-change` 知会卡片给用户。
   - 用户本人在主仓库的改动不受限制。
7. **迁移。** 已有的主题在下一次被投递时补建 clone 和分支（以当时的 `main` 为基线）。旧的 thread clone 和工作项保持只读兼容，一个版本后移除。

## Alternatives considered

**每个主题用 git worktree，而不是 clone。** worktree 的 git 元数据和会话工作目录之间的关系没有验证过（M6 探针 7、KI-27）；在 `workspace-write` 策略下，worktree 需要写主仓库的 `.git`（KI-5）。`clone --local` 已验证：R0 P4 实测本仓库中位 207 ms、clone 80.3 MB（对象库硬链接，增量主要是约 21 MB 的 checkout），`github_homepage` 中位 62 ms、1.9 MB。

**主题在主仓库中切换分支工作。** 多个主题共用一个工作区，切换分支会互相打断，并发时会写坏对方的改动。

**保持隔离可选，只放开「合并到 main」。** 主题仍然可能直接在 `main` 上提交（H5），验收会继续变成事后检查。这不符合用户「所有主题必须在独立分支上工作」的决定。

**合并到一个集成分支，而不是 `main`。** 多出一个需要用户自己再合并的分支，L2 的问题只是后移了一步。

## Acceptance criteria

- [A1] 新建主题时，插件创建 `.dsh-cowork/topics/<topicId>` clone 和 `cowork/topic-…` 分支，主题会话的工作目录就是这个 clone；主题归档时删除 clone 和它的 workspace 登记；主仓库不是 git 仓库时，`cowork_project_init` 先初始化 — `tests`
- [A2] 工作项默认从主题分支派生，完成后合并回主题分支，`main` 不变 — `tests`
- [A3] 用户 `pass` 后合并到 `main` 成功，`main` 出现 `--no-ff` 合并提交；主仓库工作区不干净、当前不在 `main`，或者 `headCommit` 已变化时，合并被拒绝并给出对应的错误码 — `tests`
- [A4] 合并冲突时 `main` 保持不变，主仓库不处于合并中途，冲突文件被投回主题 — `tests`
- [A5] 主题会话期间主仓库 `main` 出现非合并提交时，收件箱出现 `direct-change` 知会卡片 — `tests`
- [A6] keyless E2E：`review-merge` 场景改为「主题在自己的分支上提交 → 用户验收通过 → 合并到 `main`」，并断言主题之后继续在同一分支上工作 — `e2e`
- [A7] [不变量目录](../../implemented/testing/2026-12-01-verification-contract.md)中的 `INV-FLOW-1` 转为 `holds`；`INV-SAFE-1` 在插件开始改动 `main` 之后仍保持 `holds`；两者在 `default` 环境中的检查全部通过 — `tests`

## Risks

- **每个主题一个 clone 的成本。** clone 只包含已提交的内容，主题需要在 clone 中自己安装依赖（KI-1）；并行主题多时，磁盘占用和依赖安装时间会增长。
- **会话工作目录在 clone 中。** R0 P1 已确认宿主把 clone 目录当作独立工作区显示在侧栏（`~/.dsh/sessions` 中也有旧 thread clone 目录的记录）；归档会话不会删除 workspace，主题归档必须自己调 `workspace/delete`，否则侧栏会持续留下空分组。
- **插件开始改动 `main`。** 这改变了 PLAN-V0.2 的原则，必须保证三个前置条件，以及冲突时 `--abort` 的回滚都由测试覆盖。PLAN-V0.2 的相关段落需要加一句说明，指向本记录。
- **主题分支长期存在**，会与 `main` 逐渐分叉。合并后的快进（第 5 点）可以缓解；主题长时间不合并时，需要提示用户。

## Delivery stages

1. 主题 clone 与分支、会话工作目录（R0 P1 已确认宿主接受该目录作为工作区）；无仓库时自动初始化。
2. 工作项从主题分支派生并合并回主题分支。
3. 以主题分支为单位的验收，以及合并到 `main`（依赖 R4 第 1 阶段和 R5）。
4. 主仓库直接改动的检测与知会卡片；迁移。
