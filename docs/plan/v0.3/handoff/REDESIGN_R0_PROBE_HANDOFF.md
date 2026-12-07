# R0 宿主与沙箱探针交接

- 日期：2026-11-30
- 上级交接：[REDESIGN_HANDOFF.md](./REDESIGN_HANDOFF.md)
- 分支：`agent/redesign-r0-probe`
- 基线：`main` `0252a18`
- 产出：`docs/plan/v0.3/handoff/REDESIGN_R0_PROBE_RESULT.md`；R1、R3、R4、R5、R7、R8、R9 提案在需要时的修改

R0 不改产品代码，只回答后续提案依赖的七个宿主和环境问题。探针代码放在 gitignored 的 `.dsh-cowork/probe/` 下，不进入 `src/`、`tests/` 或 `lib/`；结果文档必须写明每一个结论是如何观察到的，让别人可以复跑。

## 冻结的前提

- 宿主为本机安装的 DSH，版本以 `dsh --version` 为准，写进结果文档。宿主不是 `0.2.1-rc.2` 时，结果文档要标明。
- 沙箱策略为 `workspace-write`（KI-5）。其他策略下的结论不能代替。
- 使用临时 profile 和临时 `DSH_HOME`，做法与 `npm run test:host-smoke`（[scripts/evidence/host-smoke.mjs](../../../../scripts/evidence/host-smoke.mjs)）相同。不要在用户的日常 profile 上做探针。
- 探针中创建的会话在结束时全部归档；无法归档的会话要列在结果文档中（参考 KI-34）。

## 要回答的问题

每个问题都必须给出「是 / 否 / 有条件」的结论和观察到的证据。

### P1 会话能否以 `.dsh-cowork/` 下的子目录作为工作区

服务于 R9 第 1 点（主题会话的工作目录是自己的 clone）和 R4 第 6 点（手动 AI 复核的工作区）。主题和 reviewer 两种会话都要测。

- 在一个已初始化的 cowork 项目里，执行 `git clone --local <repo> <repo>/.dsh-cowork/reviews/probe/checkout`。
- 通过插件现有的会话切片（[session-slice.ts](../../../../src/platform/session-slice.ts)），以这个目录作为 `repoPath` 创建一个 `cowork-reviewer` 会话。
- 再以 `.dsh-cowork/topics/probe` 下的 clone 作为工作目录，创建一个 `cowork-topic` 会话。
- 两种会话都观察以下几点：
  - 会话能否创建并收到 prompt。
  - 宿主的 workspace 注册表里是否多出一个 workspace，归档会话后它是否会被清理（与 KI-39 的启动补建互相影响）。
  - 会话在左侧栏中的显示。

### P2 `workspace-write` 下 bash 的写入边界

服务于 R4 第 6 点（手动 AI 复核的工作区）。

- 在 P1 创建的会话中，用脚本化模型或真实模型让 bash 执行三次写入：写到会话目录内、写到 `../../..`（主仓库根目录）、写到 `/tmp`。分别记录成功或失败，以及错误信息。
- 如果写入主仓库成功，说明一次性 checkout 只能让写入「无害」，而不能「被阻止」。结论仍然有效，但 R4 的风险部分要相应改写。

### P3 client 端能否按需加载额外的脚本

服务于 R7 第 3 点。

- 在一个临时的插件构建中（不提交），让面板在点击时尝试两种方式：
  - 动态 `import()` 一个由插件 HTTP 路由提供的 ES 模块 URL；
  - 插入 `<script src>`，脚本内部调用 `window.__ModuleLoader__.load({ id: 'dsh-project-cowork-probe', ... })`。
- 记录每种方式在宿主 webview（desktop）和浏览器（web profile）中的结果：CSP 是否拦截、加载器是否接受第二个 id、加载后能否拿到 `react` 的同一个实例。

### P4 真实项目上的 clone 成本

服务于 R5 第 5 点。

- 在 `dsh-cowork` 和 `github_homepage` 两个仓库上，各执行 5 次 `git clone --local`，记录：
  - 耗时的中位数；
  - 新增的磁盘占用（`du -sh`）；
  - 对象库是否为硬链接（比较 inode）。
- 结论只需要回答：clone 成本是否已经需要 worktree 或 `--shared`。

### P5 文件锁的语义

服务于 R3 第 2 点和 R5。

- 阅读 `node_modules/@deepseek-ai/dsh-atomic-write` 中 `withFileLock` 的实现，回答以下问题，并给出源码位置：
  - 是否跨进程互斥；
  - 持锁进程崩溃后，锁如何判定过期；
  - 等待是轮询还是监听。
- 用两个 Node 子进程竞争同一个锁文件，验证读到的结论。
- 用 `grep` 确认宿主和其他已安装插件不会使用 `.dsh-cowork/.write.lock`。

### P6 E2E 能否在一个场景中重启宿主

服务于 R1 的 `restart-recovery` 场景。

- 阅读 [scripts/evidence/e2e.mjs](../../../../scripts/evidence/e2e.mjs) 与 [tests/e2e/support/](../../../../tests/e2e/support)：目前宿主的启动和停止由 runner 负责（`host.stop()`），场景本身拿不到重启能力。
- 回答：给场景上下文加一个 `restartHost()`，需要改哪些文件；重启后 fixture 目录和临时 `DSH_HOME` 是否保留；脚本化模型的连接是否需要重建。只需要给出改动清单，不需要实现。

### P7 能否撤回排队中的 prompt

服务于 R8 第 6 点（改投时撤回原投递）。

- 向一个正在运行的会话连续投递两条消息，第二条在宿主中处于排队状态。
- 查找宿主是否提供取消排队消息的接口（session 相关的 RPC 方法、`agent/inbox/spliced` 事件的 `removedCount` 字段），以及调用后第二条消息是否真的不会被处理。
- 结论只需回答：能否可靠撤回尚未开始处理的消息。

## 结果文档的格式

`docs/plan/v0.3/handoff/REDESIGN_R0_PROBE_RESULT.md` 中每个问题一节，包含：

- 结论；
- 方法（命令和关键代码片段的位置）；
- 观察到的输出（截取，不要整段粘贴日志）；
- 对哪份提案的哪一点有什么影响。

最后列出探针留下、没有清理干净的东西，例如未归档的会话或残留的 workspace。

## 验收

- 七个问题都有结论和可复跑的方法。
- R1、R3、R4、R5、R7、R8 或 R9 的前提被推翻时，在同一个 PR 中修改了对应的提案（仍然留在 `proposed/` 中），并在 PR 描述中说明。
- PR 只包含 `docs/plan/v0.x/` 下的文件、需要修改的提案、[docs/plan/README.md](../../README.md) 的登记。本地运行 `npm run check`。注意：只要修改了 `.agents/notes/` 下的提案，CI 的 classifier 就不会把这个 PR 判为 docs-only，会走完整 lane。

## 停点

PR 合并后停下，向用户汇报七个结论和对后续步骤的影响，等待确认后再开始 R1。
