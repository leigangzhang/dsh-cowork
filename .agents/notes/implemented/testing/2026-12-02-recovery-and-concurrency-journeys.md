# Decision: 恢复与并发旅程

Status: implemented
Date: 2026-12-02
Class: testing

## Problem

V5 把四条核心旅程做成了可执行证据，但“中断后还能继续”和“两个进程同时做同一件事”仍然只有文字登记或单进程假象：

- **重启恢复没有证明到在途请求。** `host-restart` 只证明落盘的主题、索引和面板状态在同一个 `DSH_HOME` 重启后还能读回；它没有证明评审 pending 时重启会发生什么。`restart-review-pending`（KI-74）仍是 missing。
- **收件箱投递的崩溃窗口没有复现。** `inbox-redelivery`（KI-23）仍是 missing：投递成功、`deliveredAt` 落盘前崩溃会重复投递；当前没有任何测试把这段窗口变成外部状态断言。
- **跨进程合并只有单进程保护。** `merge-cross-process`（KI-26）仍是 missing：合并顺序由进程内 Promise 链保证，两个宿主同时对同一仓库执行 `cowork_checkout_merge` 的顺序与冲突窗口没有任何真实证据。
- **合并冲突只有单测。** `merge-conflict` 是 unit 检查（KI-46）；真实宿主上的冲突保留现场、main 不动、冲突文件可读没有 E2E。
- **首次使用的空目录没有场景。** `default-uninitialized` 环境已登记，但没有场景使用它；H10 的 `review-initial-commit` 只有 unit reproduction，没有与首次使用旅程绑定。
- **并行执行会碰到共享文件。** V6、V7、V8 会同时改 `tests/acceptance/invariants.json`、`tests/acceptance/evidence/release.json`、`tests/e2e/manifest.json` 和验证工具；没有明确的 rebase/重录协议时，先合并的分支会让后两个分支的证据过期。

## Decision

V6 只补恢复与并发旅程的证据，不修复产品行为（`src/**` 不动）。KI-23/KI-26/KI-74 以 reproduction 或 blocked 固定；修复仍归 R4/R5/R9。

### 1. 重启恢复

`tests/e2e/scenarios/restart-review-pending.mjs` 复用 V2 的 `ctx.restartHost()`：主题创建隔离工作项、提交评审区间并请求评审；`scripted-model.mjs` 的 hold 通道让 reviewer 回合停在 `reply: null`，场景在回合仍在运行时重启宿主（保留 `DSH_HOME`、新 origin、新 client）。重启后请求文件仍是 `pending`、主题 `reviewStatus` 仍是 `pending`、没有 verdict，reviewer 会话在宿主列表里是 `running=false`。这是当前行为的 reproduction（片段 `still pending`，KI-74）；`INV-FLOW-2` 删除同名 missing 检查并登记 reproduction，状态由证据重算为 `violated`。

### 2. 收件箱重投递（blocked）

真实宿主上无法在不改产品的前提下稳定构造“prompt 成功、`deliveredAt` 落盘前崩溃/写失败”的窗口：`Inbox.flush` 的 enqueue、prompt 入队与 `deliveredAt` 标记在同一个工具调用内完成，中间没有可注入的崩溃点；事后改文件权限只能让 enqueue 一起失败，不能只让标记失败。`INV-FLOW-2` 的 `inbox-redelivery` 因此登记为 `blocked`，写明退出条件，并用既有的 unit 证据固定当前窗口：`tests/store/inbox.test.mjs#a persistent deliveredAt write failure throws InboxMarkError and keeps the items` 与 `tests/platform/tool-runtime.test.mjs#deliverInbox reports a delivery whose deliveredAt mark never commits`。没有用日志、固定 sleep 或重试伪造 E2E。

### 3. 跨进程合并（blocked）

两个真实宿主无法在同一项目上同时作为合并方：项目索引只记录一个 `masterSessionId`，第二个宿主的会话必须先 `cowork_project_init { takeOver: true }` 才能通过 master 门禁，而 takeOver 会让第一个宿主失去合并权限；两个并发宿主也不能共享同一 `DSH_HOME`。`INV-SAFE-1` 的 `merge-cross-process` 因此登记为 `blocked`（KI-26），写明需要 R5 的跨进程合并队列或宿主级项目锁。没有为了凑证据去改产品锁，也没有把第二个宿主接进 harness：唯一消费者 blocked 时新增的未用管线只会扩大未测试面。

### 4. 冲突与首次使用

- `tests/e2e/scenarios/merge-conflict.mjs` 在已登记的 `e2e-work` 变体上产生真实冲突：工作项 clone 与集成分支改同一行，评审通过后合并返回 `checkout/merge-conflict`，clone 与冲突文件保留，`main` 与集成分支 HEAD 不变，仓库不留在合并中途，工作项仍 `reviewing`。这是 passing 检查 `merge-conflict-e2e`，负控 fault `merge-conflict-e2e` 跳过冲突编辑、让合并成功，拒绝断言必须红。`e2e-work` 仍是唯一的非受保护合并目标变体，`holds` 不依赖它。
- `tests/e2e/scenarios/first-use.mjs` 在 `default-uninitialized` 环境完成真实首次使用：未 `git init` 的空目录里 `cowork_project_init` 建库、面板 overview 与 `cowork_project_status` 读回、用户随后 `git init` 并提交第一个提交，主题克隆该提交并以空树哈希作为 `baseCommit` 请求评审。工具返回 `review/request-invalid`、`baseFound:false`、`headFound:true`，不创建 reviewer。这是 H10 的 keyless-e2e reproduction `review-initial-commit-e2e`，与 unit reproduction `review-initial-commit` 同缺陷；`first-use` 同时声明 `J-HOST`、`J-ROUTE`、`J-WORK-ITEM`，把 H10 绑定到首次使用路径。

### 5. 证据与文档

`npm run evidence:record` 在最终代码 HEAD 重录 `tests/acceptance/evidence/release.json`；状态由证据重算。结果文档、索引更新与 decision record 迁移同一 PR 交付。

## Invariant impact

不新增、放宽或删除任何 `statement`；只补证据、reproduction 与 blocked 行：

- `INV-FLOW-1`：新增 keyless-e2e reproduction `review-initial-commit-e2e`（H10、`default-uninitialized`）；状态保持 `violated`。
- `INV-FLOW-2`：`restart-review-pending` 的 missing 检查删除，新增同名 keyless-e2e reproduction（KI-74）；`inbox-redelivery` 从 missing 改为 `blocked`（KI-23，退出条件与 unit 证据写在描述里）；状态保持 `violated`。
- `INV-SAFE-1`：新增 passing `merge-conflict-e2e`（`e2e-work` 变体、fault 负控）；`merge-cross-process` 从 missing 改为 `blocked`（KI-26）；`nextAction` 更新；状态保持 `unverified`。
- `INV-STATE-1`、`INV-UI-*`、`INV-ROUTE-*`、`INV-COMM-*`、`INV-COST-1`、`INV-PERF-1`、`INV-NOISE-1` 不变；`holds` 仍只来自 `default` 证据。

## Alternatives considered

**用 unit 测试模拟宿主重启。** unit 只能证明内存状态，证明不了一个已经不在运行的宿主；实际用真实 `startDshHost` + 同 `DSH_HOME` 重启，旧 client/origin 作为断言对象。

**用固定 sleep 等第二个进程写盘。** 并发顺序不可控，sleep 会让测试在快机和慢机上结果不同；V6 只允许有界轮询与外部状态断言。

**把跨进程锁和恢复逻辑直接修掉。** 那是 R4/R5/R9 的产品修复，会扩大 V6 范围并把验证 PR 变成产品 PR；实际按停点登记 blocked + KI，不伪造 E2E。

**为收件箱崩溃窗口伪造一个 E2E。** 没有外部状态断言的“证据”只是日志文本；实际登记 blocked 并用既有 unit 证据固定窗口。

**给第二个宿主加一套未用的 harness 管线。** 唯一的消费者 `merge-cross-process` 已 blocked；没有证据的管线只会增加未测试面，实际不新增。

**让冲突场景继续留在单测。** 单测证明不了真实宿主上的 clone 保留、main 不动和冲突文件可读；实际用 `e2e-work` 变体补真实场景并配 fault 负控。

## Consequences

- KI-74 现在有稳定 keyless-e2e reproduction；R4 落地恢复路径后必须删除该行并恢复同名 passing 检查，否则 `npm run reproduce` 会红。
- KI-23/KI-26 从 missing 变为 blocked，退出条件写在描述里；它们不假装通过，也不阻塞 INV-FLOW-2/INV-SAFE-1 的现状判断。
- `merge-conflict-e2e` 只在 `e2e-work` 变体上通过，`INV-SAFE-1` 仍因跨进程缺口保持 `unverified`；不把变体证据当成 `holds`。
- `first-use` 让 `default-uninitialized` 从“已登记未使用”变成可执行场景；H10 现在同时有 unit 与真实宿主证据。
- 新增三个 keyless 场景使 `npm run test:e2e` 运行时间增长（约 45 个 check），但没有按 check 数量拆场景。
- 没有 `src/**` 行为改动或数据迁移；回滚是 revert 本分支。只回滚 `release.json` 或状态重算会让 `npm run check` 红，必须同时还原目录与规则。

## Testing

- [A1] 重启 harness 在保留 `DSH_HOME` 的情况下重启宿主并重新认证，旧 client/origin 不被复用；`restart-review-pending` 的 origin/client 检查与宿主 teardown 覆盖 — `tests`
- [A2] `restart-review-pending` 在 `default` 环境可执行：请求仍 pending、无 verdict、reviewer `running=false`；reproduction 稳定命中 `still pending`；`npm run reproduce` 通过 — `tests`
- [A3] `inbox-redelivery` 登记 blocked + KI-23 + 退出条件，并用既有 unit 证据固定当前窗口；没有日志或固定 sleep 证据 — `tests`
- [A4] `merge-cross-process` 登记 blocked + KI-26 + 退出条件；没有修改产品锁，也没有未用的第二宿主管线 — `tests`
- [A5] `merge-conflict` 在 `e2e-work` 变体执行：clone 保留、冲突文件可读、main 与集成分支不动、工作项仍 reviewing；fault `merge-conflict-e2e` 让同名检查红 — `workflow`
- [A6] `default-uninitialized` 有可执行场景；首次使用失败登记为 reproduction，不是 skip；H10 有 keyless-e2e reproduction 并绑定 `J-WORK-ITEM` — `tests`
- [A7] 新场景/环境进入 manifest 与目录；`npm run check`、`npm run check:self-test`、`npm run verify:negative`、`npm run reproduce`、`npm run test:e2e`、`npm run verify:evidence` 按受影响范围通过 — `workflow`
- [A8] 最终代码 HEAD 重录 `release.json`，状态由证据重算；`change-scope` 不含 `src/**`；结果文档与索引更新；独立评审在最终 HEAD 通过 — `plan-docs`
