# Proposal: 合并串行从进程内 Promise 链改为跨进程文件锁

Status: proposed
Date: 2026-11-30
Class: architecture

## Problem

`cowork_checkout_merge` 的顺序由 [src/tools/isolation.ts](../../../../src/tools/isolation.ts) 中的 `serializeMerge` 保证。它只是一个模块级 Promise 链，只在同一个 DSH 进程内有效（KI-26）。同一仓库可能被多个进程同时合并：

- 用户打开了两个 DSH profile 或两个窗口；
- R3 的 `cowork merge` CLI 与宿主同时运行；
- 宿主重启时，旧进程还没有退出。

在这些情况下，两次合并可能交错执行 `git merge`。可能的后果是重复合并、错过冲突窗口，或者主仓库停在合并中途。

另外，受保护分支检查（`currentBranch` → `protectedBranchFailure`）在进入 `serializeMerge` 之前执行。即使在单进程内，检查与合并之间也有一个可以插入其他操作的窗口。

仓库已经有跨进程文件锁：[atomic-json.ts](../../../../src/store/atomic-json.ts) 的 `withProjectLock`。它保护的是 store 的写入，等待上限只有 5 秒，不适合包住耗时的 git 操作。

## Proposal

1. **新增专用合并锁** `.dsh-cowork/merge.lock`，与 store 写锁 `.write.lock` 分开。
   - 合并期间 store 照常获取写锁。两把锁的获取顺序固定为「先合并锁，后写锁」，任何代码路径都不允许反过来。
2. **扩大锁的范围。** 在 `mergeWorkItem` / `mergeLegacyThread`（以及 R9 新增的主题分支合并）外层用合并锁包住整个流程：前置条件检查、合并门禁、`git merge`、状态写入。R9 落地后，前置条件从「拒绝受保护分支」变为「当前必须是 `main`、工作区干净、`headCommit` 未变」，锁的范围不变。
   - 删除 `serializeMerge` 和模块级的 `mergeQueue`。
3. **锁的参数。**
   - 新增配置 `Config.merge.lockWaitMs`，默认 120000。
   - 等待超时时返回稳定错误码 `checkout/merge-busy`，details 中带上当前持锁者的 pid。`withFileLock` 只把 `<pid>\n` 写进「传入路径 + `.lock`」这一个记录文件，超时错误也不携带持锁者信息，实现要自己读这个记录文件补出 pid（R0 P5）。插件传入 `.write.lock` 时，pid 记录在 `.write.lock.lock`（[atomic-json.ts](../../../../src/store/atomic-json.ts) 的 `withProjectLock`，:70）；合并锁传入 `.dsh-cowork/merge.lock` 时，要读的是 `.dsh-cowork/merge.lock.lock`。
   - 持锁者进程已经不存在时，锁被接管；「过期」只按进程是否存在判定（`kill(pid, 0)` 返回 `ESRCH`），不按持锁时长判定：活着的进程即使持锁很久，等待方也只会等到超时。PID 只在同一主机、同一 PID 命名空间内有效。
   - 第一版没有主机名和开始时间：需要展示开始时间时，要么自己写一个 sidecar，要么直接使用 R3 的自有锁实现，不能只靠 `withFileLock`。
4. **锁原语的来源。** 本提案先用 `@deepseek-ai/dsh-atomic-write` 的 `withFileLock`，以不同的锁文件实现；R0 P5 用两个子进程验证了互斥、`SIGKILL` 后接管（90 ms）与超时，等待方式是 20→200 ms 指数退避轮询。R3 落地后换成核心层自有的 `fs-port`，语义不变。
5. **隔离成本不在本提案范围内。** `createCheckout` 已经使用 `git clone --local`，对象库通过硬链接共享。R0 P4 实测本仓库 5 次 clone 的中位数是 207 ms、clone 体积 80.3 MB（`.git` 59.0 MB 为硬链接，增量主要是 checkout 的约 21 MB）；`github_homepage` 中位数 62 ms、1.9 MB。因此不引入 `--shared`、`--reference` 或 worktree。

## Alternatives considered

**复用 store 写锁 `.write.lock`。** 一次合并可能持续数秒到数十秒，期间所有 store 写入（收件箱、活动、面板操作）都会因为 5 秒的等待上限失败。

**用 git 自己的 `index.lock` 作为互斥。** 它只保护单条 git 命令，不保护「检查 → 合并 → 写状态」这个序列；而且锁冲突时 git 直接报错，不会排队。

**保持现状，只在文档中提醒「不要并行合并」。** R3 的 CLI 会让多进程合并成为常规用法，而不再是边缘情况。

## Acceptance criteria

- [A1] 两个子进程同时对同一仓库调用合并，两次合并串行执行，没有交错的 `git merge`，第二次在第一次写完状态后才开始 — `tests`
- [A2] 持锁进程被 kill 后，下一次合并能识别过期锁并接管，不会无限等待 — `tests`
- [A3] 等待超时时返回 `checkout/merge-busy`，details 中有持锁者 pid（由实现从传入 `withFileLock` 的路径加 `.lock` 后的记录文件读出） — `source`
- [A4] 合并前置条件（R9 第 4 点：主仓库检出 `main`、工作区干净、`headCommit` 未变）在锁内检查：测试在等锁期间切换主仓库分支或弄脏工作区，合并以对应的前置条件错误结束，而不会在错误的状态下合并 — `tests`
- [A5] `serializeMerge` 已从源码中删除，`tests/support/public-surface.mjs` 和导出基线同步更新 — `source`
- [A6] [不变量目录](../../implemented/testing/2026-12-01-verification-contract.md)中的 `INV-SAFE-1` 保持 `holds`，并且新增的跨进程检查挂在它之下 — `tests`

## Risks

- **pid 过期判定在跨机器共享目录（网络盘）上不可靠。** 文档中写明仓库必须位于本地磁盘。
- **锁顺序约定只能靠代码评审和一条守卫测试维持。** 如果有人在持有写锁时请求合并锁，就可能死锁。守卫测试会断言 store 模块不 import 合并锁。
- 出现网络盘上的使用需求，或宿主提供仓库级互斥能力时，重新评估。
