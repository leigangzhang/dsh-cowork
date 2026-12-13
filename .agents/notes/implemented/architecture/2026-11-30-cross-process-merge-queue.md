# Decision: 同一仓库的合并由跨进程文件锁串行

Status: implemented
Date: 2026-11-30
Class: architecture

## Problem

`cowork_checkout_merge` 的顺序原先只由 [src/tools/isolation.ts](../../../../src/tools/isolation.ts) 的模块级 Promise 链 `serializeMerge` 保证。它只在同一个 DSH 进程内有效（KI-26），而同一仓库可能被多个进程同时合并：

- 用户同时打开两个 DSH profile 或两个窗口；
- 宿主重启时，旧进程还没有退出；
- 同一主机上的另一个自动化进程直接对同一仓库发起合并。

这些合并原先会交错执行 `git merge`，可能重复合并、错过冲突窗口，或者让主仓库停在合并中途。仓库已有的跨进程写锁是 [atomic-json.ts](../../../../src/store/atomic-json.ts) 的 `withProjectLock`；它保护 store 写入，等待上限 5 秒，不适合包住耗时的 git 操作。

合并前置条件（分支探测、受保护分支检查）原先在进入 `serializeMerge` 之前执行。即使在单进程内，检查与合并之间也有一个可以插入其他操作的窗口。

## Decision

**合并流程在专用锁内执行（V0.6 T2，PR #162，2026-12-09）。** [src/tools/isolation.ts](../../../../src/tools/isolation.ts) 的 `withMergeLock` 包住从分支探测到清理的整段合并：分支探测、合并目标检查、主仓库工作树检查、`mergeGate`、`git merge --no-ff`、索引状态写入与 clone/分支清理。锁文件是 `<repo>/.dsh-cowork/merge.lock`；锁原语把持锁者写成同级 `merge.lock.lock` 里的 `<pid>\n`。它与 store 写锁 `.dsh-cowork/.write.lock` 分开，获取顺序固定为「合并锁 → store 写锁」：合并期间每次 store 写入都在合并锁内取写锁，没有任何路径反过来。冲突后向主题投递冲突文件的通知在释放合并锁之后执行。

**锁内的前置条件属于 T6 的合并规则。** 锁内依次检查主仓库检出 `main`、工作树干净，然后 `mergeGate` 与从 clone 重新读取的 `headCommit` 比对；规则细节与错误码见 [T6 的记录](2026-11-30-topic-branch-merge-to-main.md)。锁只保证这些检查与合并之间不会插入另一个合并。

**等待上限与超时。** `Config.merge.lockWaitMs`（[src/app/config.ts](../../../../src/app/config.ts) 的 `MergeConfig`，schema 最小值为 1，默认 `DEFAULT_MERGE_LOCK_WAIT_MS` = 120000 ms，定义在 [src/domains/isolation/checkout.ts](../../../../src/domains/isolation/checkout.ts)）由 `apply` 传给 `CheckoutToolDeps.mergeLockWaitMs`；测试或嵌入方不传时工具退回同一个默认值。等待超时返回 `checkout/merge-busy`，details 是 `repoPath`、`lockPath`（即 `merge.lock.lock`）、`holderPid` 与 `waitMs`；记录缺失或不完整时 `holderPid` 为 null。错误消息带持锁进程的 pid（有的话）和重试提示。

**接管规则。** 锁原语是 `@deepseek-ai/dsh-atomic-write` 的 `withFileLock`。等待方只在记录里的 pid 在本机不存在（`ESRCH`）时删除记录并立即重试；活着的 pid、属于其他用户的 pid（`EPERM`）和不完整记录都继续等待到超时。记录只有一个 pid，没有主机名或开始时间；pid 只在本机、本 PID 命名空间有效，仓库必须在本地磁盘。记录指向一个存活但已经不再合并的进程时，锁保持到人工删除 `merge.lock.lock`。

**进程内串行已删除。** `serializeMerge` 与模块级 `mergeQueue` 从 `src/tools/isolation.ts` 删除，[tools/export-baseline.json](../../../../tools/export-baseline.json) 移除对应条目；`cowork_checkout_merge` 的并发保护只剩这把跨进程锁。

## Invariant impact

不新增、删除或改写任何不变量，也不改任何检查的 `state`。`INV-SAFE-1`（critical）下新增 unit 检查 `merge-cross-process-lock`，状态 `passing`，带 `mutation` 负向控制；它证明两个真实进程的互斥、等待、超时、接管与锁内前置条件。该不变量仍是 `unverified`：`merge-cross-process`（keyless-e2e）保持 `blocked`，跨主机与跨 PID 命名空间归 [V0.7 L7](../../../../docs/plan/v0.7/PLAN.md) 的 `MergeHost` 承接。

## Alternatives considered

**复用 store 写锁 `.write.lock`。** 一次合并可能持续数秒到数十秒，而 `withProjectLock` 的等待上限是 5 秒；合并期间所有 store 写入（收件箱、活动、面板操作）都会因为锁被占用而失败。

**用 git 自己的 `index.lock` 作为互斥。** 它只保护单条 git 命令，不保护「检查 → 合并 → 写状态」这个序列；锁冲突时 git 直接报错，不会排队等待。

**保持进程内 Promise 链，只在文档中提醒不要并行合并。** 同一主机的两个 profile、两个窗口或重启中的旧进程仍然会交错；文档约束不能替代互斥。

## Consequences

- 两个真实进程合并同一仓库时串行执行：后一个等到前一个写完索引与 git 状态再读状态，不会出现交错的 `git merge` 或重复合并。
- 持锁进程被 `SIGKILL`，或记录指向一个已经退出的 pid 时，下一次合并立即接管。不完整记录不会被误判为过期，只会在等待上限后以 `checkout/merge-busy` 拒绝，`holderPid` 为 null。
- 活着的持锁进程不会因为持锁时间长而被接管。等待方最多等 `merge.lockWaitMs`（默认 120000 ms），所以一次超过这个时间的合法合并会让后来的合并返回 `checkout/merge-busy`，需要重试。
- 合并目标、工作树与 head 的检查都在锁内；在等锁期间切换主仓库分支或弄脏工作树，合并以对应的前置条件错误结束，主仓库不变。
- 限制：pid 只在本机有效，跨主机、跨 PID 命名空间或网络盘共享仓库不在保护范围内；没有主机名和开始时间，无法在锁记录里展示持锁时长；记录指向一个存活但未合并的 pid 时要人工清理 `merge.lock.lock`。KI-26 已改写为这个剩余限制（[KNOWN_ISSUES](../../../../docs/KNOWN_ISSUES.md)）。「合并锁 → store 写锁」的获取顺序没有专门的守卫测试，目前靠 `withMergeLock` 的单一入口与代码评审维持。跨主机共享仓库成为常态，或宿主提供跨主机锁时重新评估。
- 提案第 4 条设想「R3 落地后换成核心层自有的 `fs-port`」没有发生：R3 在 [T1 的去留记录](../process/2026-12-09-redesign-series-disposition.md)里被裁决为 CLI 放弃、核心与端口并入 V0.7 L3/L4，角色工具隔离归 L8。锁原语仍是宿主 `withFileLock`，没有替换的承接步骤。
- 隔离方式不在本决策范围内：`createCheckout` 仍用 `git clone --local`，对象库通过硬链接共享，没有引入 `--shared`、`--reference` 或 worktree。

## Testing

- [A1] 两个真实子进程同时对同一仓库执行合并时串行：一个成功，另一个看到前一个写入的状态并以 `workitem/not-ready` 结束；仓库只有一个合并提交，锁记录最终删除。用例 `tests/domains/isolation/work-item-merge.test.mjs`（two real processes merging one work item at the same time run one at a time），子进程入口 `tests/support/merge-child.mjs`。 — `tests`
- [A2] 持锁进程被 `SIGKILL` 后下一次合并立即接管；记录指向已退出进程时立即接管；记录不完整时等到超时、不接管且 `holderPid` 为 null。用例 `tests/domains/isolation/work-item-merge.test.mjs`（a merge takes over the lock of a process killed while holding it、a lock record left by an exited process is taken over at once、an incomplete lock record is never taken over and is reported without a holder pid）。 — `tests`
- [A3] 等待超过 `merge.lockWaitMs` 返回 `checkout/merge-busy`，details 带 `repoPath`、`lockPath`、`holderPid`、`waitMs`，消息含持锁 pid 与重试提示；锁释放后重试成功。用例 `tests/domains/isolation/work-item-merge.test.mjs`（a merge held off past its wait returns checkout/merge-busy with the holder pid）。 — `tests`
- [A4] 合并前置条件在锁内检查：等锁期间把主仓库切到 `feature`，合并以 `checkout/main-required` 结束，`main` 不变。用例 `tests/domains/isolation/work-item-merge.test.mjs`（the merge-target precondition is checked inside the merge lock）；脏工作树与 head 移动的拒绝由 T6 的用例覆盖。 — `tests`
- [A5] `serializeMerge` 已从源码删除，测试断言模块不再导出它（the in-process serializeMerge queue is gone; merges serialize on the cross-process lock），导出基线 `tools/export-baseline.json` 不再有条目；`tests/support/public-surface.mjs` 仍只列 `cowork_work_item_create` 与 `cowork_checkout_merge`。 — `source`
- [A6] `INV-SAFE-1` 下登记 `merge-cross-process-lock`（unit，`passing`）与 `mutation` 负向控制；该不变量落地前后都是 `unverified`（提案写的「保持 `holds`」没有成立），`merge-cross-process` 保持 `blocked` 并指向 V0.7 L7。目录 `tests/acceptance/invariants.json`，负向控制 `tests/acceptance/negative/merge-cross-process-lock.test.mjs`。 — `tests`
