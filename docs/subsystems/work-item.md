# Work-item subsystem

工作项（work item）是一次隔离执行：从主题仓库当前 HEAD 克隆到 `.dsh-cowork/workitems/<id>`，在 `cowork/<id>` 分支上改动，评审通过后再合并。不需要隔离的主题直接在共享工作树执行，没有工作项记录。

## 数据结构

[WorkItemRecordV2](../../src/store/schema.ts) 存在 `index.json` 的 `workItems`：

- `workItemId`：同时是目录名与分支名，只接受 `[A-Za-z0-9_-]`；路径守卫拒绝 `..` 与仓库外目标。
- `topicId`：所属主题；一个主题可以拥有多个工作项。
- `path`、`branch`：clone 路径与 `cowork/<id>` 分支。
- `baseCommit`、`headCommit`：创建时的基线提交与最近一次对齐后的头提交。
- `status`：`active` / `reviewing` / `merged` / `abandoned`。只有 `active` 与 `reviewing` 算“在飞”；只有 `reviewing` 可合并。

## 创建与合并

- `cowork_work_item_create`（[src/tools/isolation.ts](../../src/tools/isolation.ts)）走 [src/domains/isolation/work-item.ts](../../src/domains/isolation/work-item.ts) 的创建流程：解析目标路径、检出分支、写 clone、最后写索引记录；任何一步失败都不留下半条记录。
- 合并前先过 `mergeGate`（[src/domains/review/review-request.ts](../../src/domains/review/review-request.ts)）：评审请求必须是 `pass`，被审范围必须对应当前工作项，`baseCommit` 必须仍是仓库 HEAD 的祖先，工作项必须处于 `reviewing`，clone 必须干净。任一条件不满足就返回稳定错误码，不做任何 git 写。
- `cowork_checkout_merge` 把工作项分支合入 `main`。前置条件（任一不满足即拒绝，不做任何 git 写）：主仓库检出 `main`（`checkout/main-required`）、主仓库工作树干净且只看插件自己的 `.dsh-cowork/` 状态（`checkout/dirty`）、评审请求的 `headCommit` 仍是工作项分支的 HEAD（`checkout/head-mismatch`）、`mergeGate` 通过。插件不直接往 `main` 提交，唯一的写入路径是这套合并。
- 冲突时 `git merge --abort`，`main` 保持合并前的 HEAD，clone 与冲突文件保留；冲突文件列表投回主题，主题在自己的 clone 里解决后重新评审。投递结果记在 `topicDelivered`/`topicDeliveryError`，不改变「已 abort」的结论。首提交评审可以用空树 id 作 `baseCommit`。
- 整个合并（分支探测、合并目标与工作树检查、合并门禁、`git merge`、状态写入与清理）持有跨进程文件锁 `<repo>/.dsh-cowork/merge.lock`，持锁 pid 记在同级 `merge.lock.lock`；获取顺序固定为「合并锁 → store 写锁」，任何路径都不反过来。另一进程持锁时最多等待 `merge.lockWaitMs`（[src/app/config.ts](../../src/app/config.ts)，默认 120000 ms）；超时返回 `checkout/merge-busy`，details 带 `repoPath`、`lockPath`、`holderPid`（记录不可读时为 null）与 `waitMs`。只在持锁进程已不存在（`ESRCH`）时接管；pid 只在本机有效，跨主机或跨 PID 命名空间不受保护，记录指向一个存活但并未合并的进程时要等到上限后人工删除 `merge.lock.lock`。
- 合并成功后工作项转 `merged`，活动流记 `work-item-merged`；失败按错误类型留在原状态，可重试。

## 接线与边界

| 面 | 入口 | 说明 |
|---|---|---|
| 工具 | `cowork_work_item_create`、`cowork_checkout_merge` | 合并是 master 的例外动作，必须已有 `pass` 评审 |
| 存储 | [src/store/project-store.ts](../../src/store/project-store.ts) | 索引写入与项目锁；clone 由 [checkout.ts](../../src/domains/isolation/checkout.ts) 管理 |
| 面板 | `/api/cowork.overview`、`/api/cowork.topic` | 读出工作项计数、路径、分支与状态，不读进程内状态 |
| 设计 | [plan/v0.2/design/work-item/](../plan/v0.2/design/work-item/) | 工作项页、阅读面、附件与视觉验收的设计过程 |

- 删除或 abandon 一个工作项要同时清 clone、分支与索引记录；孤立目录由清理流程回收，不能只删索引。
- 工作项路径不进入会话可见的绝对路径：面板看到的是仓库相对值，宿主路径只留在插件内部。
- 测试入口：`tests/domains/isolation/`、`tests/domains/review/`。
