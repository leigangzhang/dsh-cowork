# Decision: 验收后的工作合并到 main，首提交允许空树基线

Status: implemented
Date: 2026-11-30
Class: architecture

## Problem

隔离是可选的动作：主题会话默认在共享工作树里改文件，只有主动调用 `cowork_work_item_create` 才得到一个 clone 和分支。合并时 `cowork_checkout_merge` 又拒绝把任何内容合入 `main`/`master`/detached HEAD。两件事叠加之后：

- **H5**：主题直接在主仓库的 `main` 上提交，评审只能事后进行，master 只能「直接接受这次提交」；
- **L2**：主仓库停在 `main` 时，已验收的工作项无法合并，master 只能请用户手跑 `git merge`，或者授权绕过保护；
- **L1**：误投造成的重复实现因为两边各自留分支、合并前从不汇合而没有被发现。

2026-11-30 用户决定：所有主题都应在自己的分支上工作，验收后再合并到 `main`。这条决定改变了「插件不动 `main`」的旧约定：合并到 `main` 不是自动的，必须有已通过评审的工作和一个明确发起的合并。

## Decision

阶段 1 已落地以下规则（T6，2026-12-09）：

- **合并目标是 `main`。** `cowork_checkout_merge` 只在主仓库检出 `main` 时工作；其他分支与 detached HEAD 一律拒绝（`checkout/main-required`）。受保护分支规则因此从「拒绝合并到 `main`」改成「插件不直接往 `main` 提交」：插件没有第二种写入路径，唯一能改动 `main` 的是下面这套合并。
- **四道前置条件，任一不满足即拒绝并给出具体原因：**
  - 主仓库当前检出 `main`；
  - 主仓库工作树干净（只忽略插件自己的 `.dsh-cowork/` 状态）；
  - 评审请求记录的 `headCommit` 仍是工作项分支的 HEAD（合并时从 clone 重新读取，再经 `mergeGate` 与新 HEAD 比对）；
  - 现行 `mergeGate` 通过（同一 head 的 pass 评审、`baseCommit` 仍是祖先、工作项 `reviewing`、clone 干净）。
- **合并执行。** 在 T2 的跨进程合并锁内完成分支探测、前置条件、门禁、`git merge --no-ff cowork/<id>`、索引与清理；`main` 前进一个合并提交。
- **冲突。** `git merge --abort` 后 `main` 保持合并前的 HEAD，clone 与冲突文件保留；冲突文件列表通过 `promptSession` 投回主题，主题在自己的 clone 里解决冲突、重新评审后再合并。投递失败不改变「冲突已 abort」这个结论，只在结果的 `topicDelivered`/`topicDeliveryError` 里报告。
- **首提交基线。** 仓库只有一个提交时，评审可以拿 git 的空树 id `4b825dc…` 当 `baseCommit`：工具把它当作「第一个提交的父提交」，`baseFound` 视为真，`git diff` 直接接受空树，祖先检查短路为真。不再返回 `review/request-invalid`。
- **能力清单。** `mergeToMain` 改为 true，master 预设从「插件不会合并到 main」改为陈述这套前置条件；`cowork_checkout_merge` 的描述同步改写。转录快照按 T6 重录。

本阶段不包含：主题创建时自动克隆、主题会话以 clone 为工作目录、合并后主题分支快进、`direct-change` 知会卡片（原提案第 1、2、5、6 条）。这些由 V0.7 L7 承接，届时 `MergeHost` 直接使用 T2 的锁和这里的合并语义。

## Invariant impact

- `INV-FLOW-1`（critical）：删除 `merge-main-refused`、`merge-on-main`、`review-initial-commit`、`review-initial-commit-e2e` 四条复现；`merge-on-main`（keyless E2E，`default`）改为 passing 并带 fault 负向控制；`review-pass` 迁到 `default`。`review-shared-tree`（H5，主题在共享树上提交）保留，owner 改为 `v0.7/L7`，因此该不变量仍为 `violated`。
- `INV-SAFE-1`（critical）：`merge-protected` 改写为「主仓库不在 `main` 或工作区不干净时拒绝合并、`main` 不变；冲突时 abort、`main` 不变」，负向控制停用两道前置条件后必须看到合并被接受。`merge-conflict-e2e` 迁到 `default`，直接证明冲突时 `main` 不变。跨主机/跨 PID 命名空间的合并仍由 `merge-cross-process` 记录为 blocked，状态保持 `unverified`。
- `INV-COMM-1`（high）：`mergeToMain` 翻为 true，能力清单驱动的预设语句与工具描述一致；转录重新录制并绑定本记录。状态不变。

## Alternatives considered

**继续拒绝合并到 `main`，只提供一条「让用户自己 merge」的说明。** 这正是 L2 的现状：流程断在最后一环，后续工作叠在未合并的分支上。用户已经明确要求合并到 `main`。

**合并到集成分支，再由用户合并 `main`。** 多出一个需要用户自己收口的分支，L2 只是后移一步，没有解决「验收后的工作没有路径」的问题。

**保留「合入当前检出的任意分支」，只在检出 `main` 时附加前置条件。** 这样「当前检出 `main`」这条前置条件在非 `main` 路径上等于没写，前置条件整体失去意义；也不符合「所有验收后的工作进入 `main`」的决定。

## Consequences

- 验收通过的工作项现在有一条走得通的路径进入 `main`：`main` 前进一个 `--no-ff` 合并提交，工作项 `merged`，clone 与分支清理。
- 主仓库不在 `main`、有未提交改动、评审 head 已变化或门禁不通过时，合并在任何 git 写之前被拒绝，并指出具体原因（`checkout/main-required`、`checkout/dirty`、`checkout/head-mismatch`、`review/not-passed` 等）。
- 冲突不再让主仓库停在合并中途：`main` 不变、`MERGE_HEAD` 不存在、clone 保留，冲突文件回到主题。
- 首提交可以直接评审，新仓库的第一次交付不再需要用户手造一个父提交。
- 主题仍然可以在共享工作树上直接提交（H5）——阶段 1 没有改变主题的工作目录，这条由 V0.7 L7 的每主题 clone 与 `direct-change` 知会解决。
- 旧的非 `main` 合入用法（`e2e-work` 变体、单测里的 `integration` 分支）随前置条件一起停用；`default` fixture 与主仓库的 `main` 现在是唯一合并形态。

## Testing

- [A1] 主仓库在 `main` 时，已通过评审的工作项合并成功，`main` 前进一个 `--no-ff` 合并提交，工作项 `merged`、clone 与分支清理。用例在 tests/domains/isolation/work-item-merge.test.mjs（a passed work item merges into main and is torn down）与 e2e merge-on-main（the reviewed work item merges into main）。 — `tests`
- [A2] 主仓库不在 `main`（其他分支或 detached HEAD）时合并在任何 git 写之前被拒绝（`checkout/main-required`），`main` 不变。用例在 tests/domains/isolation/work-item-merge.test.mjs（the merge requires main and refuses a non-main or detached checkout）与锁内检查用例。 — `tests`
- [A3] 主仓库工作树不干净时合并被拒绝（`checkout/dirty`），`main` 不变；插件自己的 `.dsh-cowork/` 状态不算脏。用例在 tests/domains/isolation/work-item-merge.test.mjs（a dirty repository work tree is refused before the merge）。 — `tests`
- [A4] 冲突时合并被 abort：`main` 保持合并前的 HEAD、仓库干净、无 `MERGE_HEAD`、clone 与冲突文件保留、工作项仍 `reviewing`，冲突列表投回主题。用例在 tests/domains/isolation/work-item-merge.test.mjs（a conflicting merge keeps the clone and reports the conflict files）与 e2e merge-conflict（the conflicting merge is refused）。 — `tests`
- [A5] 首提交可以用空树 id 作 `baseCommit` 请求评审：请求被接受、整个首提交是评审范围、创建 reviewer。用例在 tests/acceptance/properties/review-request.test.mjs（the empty tree hash is accepted as the review base of the first commit）与 e2e first-use（the first commit is reviewed from the empty tree base）。 — `tests`
- [A6] 能力清单 `mergeToMain: true` 下预设语句与工具描述一致，转录快照按 T6 重录。用例在 tests/platform/capabilities.test.mjs；`npm run transcripts:check` 通过。 — `tests`
