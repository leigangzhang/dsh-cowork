# Proposal: 恢复与并发旅程

Status: proposed
Date: 2026-12-02
Class: testing

## Problem

V5 把四条核心旅程做成了可执行证据，但“中断后还能继续”和“两个进程同时做同一件事”仍然只有文字登记或单进程假象：

- **重启恢复没有证明到在途请求。** `host-restart` 只证明落盘的主题、索引和面板状态在同一个 `DSH_HOME` 重启后还能读回；它没有证明评审 pending 时重启会发生什么。`restart-review-pending`（KI-74）仍是 missing：reviewer 会话不再运行，verdict 写不出来，请求停在 pending，主题字段可能互相矛盾。
- **收件箱投递的崩溃窗口没有复现。** `inbox-redelivery`（KI-23）仍是 missing：投递成功、`deliveredAt` 落盘前崩溃会重复投递；当前没有任何测试把这段窗口变成外部状态断言。
- **跨进程合并只有单进程保护。** `merge-cross-process`（KI-26）仍是 missing：合并顺序由进程内 Promise 链保证，两个宿主同时对同一仓库执行 `cowork_checkout_merge` 的顺序与冲突窗口没有任何真实证据。
- **合并冲突只有单测。** `merge-conflict` 是 unit 检查（KI-46）；真实宿主上的冲突保留现场、main 不动、冲突文件可读没有 E2E。
- **首次使用的空目录没有场景。** `default-uninitialized` 环境已登记（fixture 是未 `git init` 的目录），但没有场景使用它；H10 的 `review-initial-commit` 只有 unit reproduction，没有与首次使用旅程绑定。
- **并行执行会碰到共享文件。** V6、V7、V8 会同时改 `tests/acceptance/invariants.json`、`tests/acceptance/evidence/release.json`、`tests/e2e/manifest.json` 和验证工具；没有明确的 rebase/重录协议时，先合并的分支会让后两个分支的证据过期。

## Proposal

V6 只补恢复与并发旅程的证据，不修复产品行为（`src/**` 不动）。KI-23/KI-26/KI-74/KI-75 以 reproduction、blocked 或 unverified 固定；修复仍归 R4/R5/R9（跨进程锁需要宿主级能力，见 KI-26）。

### 1. 重启恢复

- 复用 `tests/e2e/support/context.mjs#restartHost()`（V2 已落地：同一 `DSH_HOME`、新 origin、重新认证、新 client），扩展它以便在“reviewer 回合仍在运行/已中止”时重启：场景可以用 `restartHost()` 取得新 client，旧 client 与旧 origin 继续作为断言对象。
- 新增 `restart-review-pending` 场景（keyless、`default`）：主题创建工作项并请求评审，reviewer 回合被脚本模型 hold；宿主重启（保留 `DSH_HOME`）后，请求文件仍是 `pending`、主题 `reviewStatus` 仍为 `pending`、没有 verdict，reviewer 不再运行。当前产品不恢复评审请求，因此这是 reproduction（片段 `still pending`，owner R4，KI-74），不是 passing 承诺。修复落地后删除 reproduction 并把同名检查恢复为 passing。
- 状态重算：`INV-FLOW-2` 新增 reproduction 后由 `unverified` 重算为 `violated`；`restart-review-pending` 的 missing 检查删除，证据由 reproduction 承担。

### 2. 收件箱重投递（崩溃窗口）

- 先在 seam/unit 层固定 at-least-once：投递成功、`deliveredAt` 写入失败/进程崩溃后，重放会再次投递（KI-23）。如果真实宿主无法在不改产品的前提下注入“prompt 成功后、写账本前崩溃”，登记 `blocked` + KI，写清退出条件，并用 unit/seam reproduction 固定当前窗口；不伪造 E2E。
- 若 E2E 可稳定构造：新增 `inbox-redelivery` 场景（keyless、`default`），用宿主进程重启或 store 写故障制造窗口，断言 inbox 记录被再次投递（`deliveredAt` 前后状态可读），并清理临时进程。reproduction 片段必须来自真实外部状态，不是日志文本。

### 3. 跨进程合并与冲突

- 新增跨进程合并场景（keyless、`default`）：在同一 fixture 上启动第二个宿主（或第二个真实进程）执行同一工作项的 `cowork_checkout_merge`，两个调用并发；断言 `main` 不变、工作项不被重复合并、合并结果可解释（成功一次或按门禁拒绝）。当前进程内锁不覆盖跨进程，这会成为 reproduction `merge-cross-process`（KI-26，片段 `merge` 相关的外部状态）；如果并发窗口无法稳定复现，登记 `blocked` + KI 并写退出条件。
- 新增冲突场景（keyless、已登记的 variant `e2e-conflict` 或现有 `e2e-work`，附 reason）：fixture 的 `main` 与工作项各改同一行，工作项评审通过后合并；断言合并被拒绝为冲突、clone 保留、冲突文件可读、`main` 与其 HEAD 不变、工作项未 merged。冲突是产品已处理的行为，因此该场景是 passing 检查；它需要一条负向控制（例如把冲突 fixture 改成无冲突，检查必须红）。
- `merge-on-main` 的 L2 reproduction 保留；`review-merge` 继续是 `e2e-work` 变体。

### 4. 首次使用与初始提交

- 新增 `first-use` 场景（keyless、`default-uninitialized`）：真实宿主在一个未 `git init` 的空目录里执行 `cowork_project_init`，断言返回的仓库状态、面板 overview 和后续工具行为。若产品在未初始化目录上无法完成首次使用，这就是 reproduction，而不是 skip。
- 把 H10 的 `review-initial-commit`（unit reproduction）绑定到 `J-WORK-ITEM` 的首次使用路径；如果 V6 能在真实宿主上稳定构造“第一个提交以空树为 base 请求评审”，补一条 keyless-e2e reproduction，否则保留 unit 证据并写清未覆盖的层次。

### 5. 清理、strict 与共享文件协议

- 场景失败/超时/重启路径必须在 `finally` 语义下停止第二个宿主进程、删除临时 `DSH_HOME` 与 fixture、释放端口；`DSH_E2E_STRICT=1` 下缺 `dsh` 或缺进程能力直接失败，不 skip。
- 所有新场景声明 `env`；新环境必须登记 `fidelity`/`reason`/`fixture`。变体环境不能支撑 `holds`。
- V6/V7/V8 并行执行时共享 `tests/acceptance/invariants.json`、`tests/e2e/manifest.json`、`tests/acceptance/evidence/release.json`、`tools/invariant-*.mjs`、`tools/workflow.json`：每个分支只改自己需要的行；合并后按「后合并者 rebase + 重跑受影响 lane + 用最终代码 HEAD 重录 release.json」处理，不手工编辑证据。

## Invariant impact

不新增、放宽或删除任何 `statement`；只补证据、reproduction 与环境：

- `INV-FLOW-2`：新增 keyless-e2e reproduction `restart-review-pending`（KI-74）；`inbox-redelivery` 变成 reproduction、blocked 或保持 missing（取决于崩溃窗口能否诚实构造）；状态由证据重算。
- `INV-SAFE-1`：新增 `merge-cross-process`（KI-26）的 reproduction 或 blocked 行；新增默认/变体环境下的冲突 passing 检查并配负向控制；`merge-protected`、`merge-gate`、`merge-conflict` 不变。
- `INV-FLOW-1`：`review-initial-commit` 与首次使用路径绑定；`merge-on-main` 不变。
- `INV-FLOW-3`：若首次使用暴露归档/状态推进问题，按 reproduction 登记；不改变 statement。
- `INV-STATE-1`、`INV-UI-1`、其余不变；`holds` 仍只来自 `default` 证据。

## Alternatives considered

**用 unit 测试模拟宿主重启。** unit 只能证明内存状态，证明不了一个已经不在运行的宿主；V6 必须复用真实 `startDshHost` + 同 `DSH_HOME` 重启，否则证据是假的。

**用固定 sleep 等第二个进程写盘。** 并发顺序不可控，sleep 会让测试在快机和慢机上结果不同；V6 只允许有界轮询与外部状态断言。

**把跨进程锁和恢复逻辑直接修掉。** 那是 R4/R5/R9 的产品修复，会扩大 V6 范围并把验证 PR 变成产品 PR；V6 只把当前行为固定为 reproduction/blocked。

**为收件箱崩溃窗口伪造一个 E2E。** 没有外部状态断言的重投递“证据”只是日志文本；无法稳定构造时按停点登记 blocked + KI，不假装通过。

**让冲突场景继续留在单测。** 单测证明不了真实宿主上的 clone 保留、main 不动和冲突文件可读；V6 用已登记的 conflict fixture 补真实场景。

## Acceptance criteria

- [A1] 重启 harness 能在保留 `DSH_HOME` 的情况下重启宿主并重新认证；旧 client/origin 不被复用，临时进程与目录在失败路径清理 — `tests`
- [A2] `restart-review-pending` 在 `default` 环境可执行：请求仍 pending、无 verdict、reviewer 不再运行，reproduction 能稳定命中片段；证据来自外部状态 — `tests`
- [A3] `inbox-redelivery` 要么有可执行 reproduction（真实崩溃/写失败窗口），要么登记 blocked + KI + 退出条件；不得用日志或固定 sleep 冒充 — `tests`
- [A4] 跨进程合并有 reproduction 或 blocked + KI：两个真实进程/宿主的合并结果可解释，`main` 与工作项状态有外部断言 — `tests`
- [A5] 合并冲突有真实宿主场景：clone 保留、冲突文件可读、main 不动、工作项未 merged，并配一条 failure 负控 — `tests`
- [A6] `default-uninitialized` 有场景使用；首次使用失败是 reproduction/blocked，不是 skip — `tests`
- [A7] 新场景/环境进入 manifest 与目录；`npm run check`、`npm run check:self-test`、`npm run verify:negative`、`npm run reproduce`、`npm run test:e2e`、`npm run verify:evidence` 按受影响范围通过 — `workflow`
- [A8] 合并后最终 HEAD 重录 `release.json`，状态由证据重算；`change-scope` 不含 `src/**`；结果文档与索引更新 — `plan-docs`

## Risks

- **崩溃窗口不稳定。** 收件箱重投递与跨进程合并都可能依赖进程调度；无法稳定构造时按停点登记 blocked，不用重试掩盖。
- **第二个宿主的成本与端口冲突。** 两个宿主各占一个临时 `DSH_HOME`/端口；场景超时预算要覆盖启动与清理，失败路径必须杀掉子进程。
- **共享文件冲突。** 三个并行分支都会改目录、manifest 与证据；合并顺序不同会让后合并者的证据过期，必须在最终 HEAD 重录。
- **变体环境被当成默认证据。** 冲突/跨进程场景如果需要变体环境，`holds` 仍只能来自 `default`；变体只支撑 violated/unverified 的 reproduction。
- **提案前提不成立。** 如果某个产品能力（跨进程锁、评审恢复、崩溃注入）在 V6 范围外必须先修，停下修改提案，不静默扩大范围。

## Delivery stages

1. **环境与 harness**：重启/第二宿主/冲突/空目录 fixture 与 env 登记，清理语义 — 让恢复与并发场景有可执行底座。
2. **重启恢复**：`restart-review-pending` 场景与 `INV-FLOW-2` 行 — 让 KI-74 可执行。
3. **投递与跨进程**：`inbox-redelivery`、`merge-cross-process` 的 reproduction 或 blocked + KI — 让 KI-23/KI-26 有归属。
4. **冲突与首次使用**：冲突 passing 检查与负控、`default-uninitialized` 场景、H10 绑定 — 让合并与首次使用有真实证据。
5. **证据与收口**：重录 release、运行全套检查、结果文档与索引更新 — 交付可合并的 V6 PR。
