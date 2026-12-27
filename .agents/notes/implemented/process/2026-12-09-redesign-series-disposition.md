# Decision: R 系列去留与不变量归属

Status: implemented
Date: 2026-12-09
Class: process

## Problem

2026-12-01 起，V0.3 验证框架取代核心重构的验证安排，R2–R13 与 F2、F3、F5 进入「暂停，待按 V0.3 重新基线化」。结果是两处悬空：

- 14 条不变量里有 13 条的 `owner` 指向这些暂停步骤（`R2`–`R13`、`V8`），而 `tools/invariant-rules.mjs` 的 `OWNER` 只接受 `R\d+` 或 `V\d+`，无法表达「V0.7 的 L 步骤」；`V8` 这种旧写法也读不出所属版本。
- `.agents/notes/proposed/` 里 R1–R13 各有一份提案，其中多数被 V0.3–V0.5 的实现或 lab 定稿取代，却仍以「待执行」的姿态出现。

V0.6 计划 §1 的四问决定一项 R 工作是否在 V0.6 落地：修的是不是 critical/high 不变量；改的模块在 V0.7 L14 之后是否仍然存在；与 lab 定稿是否冲突；在当前 `main` 上重做是否不超过一个会话。第二问不满足时并入 V0.7，第三问不满足时被取代。本记录按这四问逐项裁决，并接受 2026-12-09 的 D1：R4 的「合并门禁只承认用户的 pass」由 lab 的合并许可取代。D1 取代 2026-11-30「评审属于用户，而不是流程内的自动步骤」的决定；旧评审路径在 V0.7 L14 之前行为不变。

## Decision

每个 R / F 项的结局只有四种：V0.6 落地、并入 V0.7 某个 L 步骤、已被 V0.3–V0.5 取代、放弃。`q1`–`q4` 指 §1 的四个问题。

| 步骤 | 结局 | 承接步骤或被谁取代 | 对应不变量 | 参考代码 |
|---|---|---|---|---|
| R0 | 已交付（#95、#96） | 探针结论继续作为 R3、R4、R7、R9 的参考 | — | `docs/plan/v0.3/handoff/REDESIGN_R0_*` |
| R1 | 已被 V0.3 取代 | V0.3 V1 把矩阵写入 `invariants.json` 的 `check`，V5 用核心产品旅程覆盖闭环分支；矩阵不另建文件 | — | 无遗留实现 |
| F2 | 已被 V0.3 V5 取代 | V0.3 V5 的 keyless E2E 场景覆盖 R1 设想的路由、评审、合并分支；PR #98 关闭 | `INV-ROUTE-1` 等 | `origin/agent/redesign-f2-r1-scenarios`（PR #98） |
| F3 | 已被 V0.3 V9、V0.5 K2/K7 取代 | 发布报告与强制在 V9，流程 hook 与发布清单在 K2/K7；PR #100 关闭 | — | `origin/agent/redesign-f3-process-hooks`（PR #100）、克隆 `f3-fix` |
| F5 | 已被 V0.3 V9 取代 | `tools/recon-guard.mjs` 与 `tests/acceptance/dispositions.json` 已实现同一守卫；PR #97 关闭 | — | `origin/agent/redesign-f5-recon-guard`（PR #97） |
| R2 | 并入 V0.7 L6（`q2` 不满足） | 幂等投递键、外部改写检测、迁移报告写成事件三项要求写进 L6 | `INV-STATE-1`、`INV-FLOW-3` | 无遗留实现 |
| R3 | 核心与端口并入 V0.7 L3/L4（`q2`、`q4` 不满足）；**CLI 放弃** | lab `core/` 与 `ports/` 由 L3/L4 迁入；角色工具隔离归 L8 的 `TOOL_ACCESS` | `INV-COST-1` | 无遗留实现 |
| R4 | 已被 lab 合并许可取代（D1；`q3` 不满足） | 旧评审路径在 V0.7 L14 退役；评审挂起的终止路径（KI-74、KI-75）写进 V0.7 `J-WATCH` 的不变量；决定 A（主题在独立分支工作）由 R9 阶段 1 与 V0.7 L7 承接；决定 B（手动 AI 复核）随提案放弃 | `INV-FLOW-2`、`INV-FLOW-3` | 无遗留实现 |
| R5 | **V0.6 T2 落地**（`q1` critical，`q4` 一个会话） | V0.7 L7 的 `MergeHost` 直接使用 | `INV-SAFE-1` | 克隆 `r5` @ `b5df765`（基点 `cd2dd18`） |
| R6 | 已被 V0.4 E6/E7、V0.5 C3/C5 取代 | 证据与版本号解绑已落地；S1 核对「`pluginVersion` 复用键」不存在（复用键由 `tools/gates/record-lanes.mjs` 的 `reuseKeyOf` 计算），不登记 KI；PR #99 关闭 | — | 克隆 `r6-fix`（PR #99） |
| R7 | 并入 V0.7 L10（`q2` 不满足） | 压缩、sourcemap 开关修正与产物加载检查作为 §4.8 的参考 | — | 克隆 `r7-fix`（PR #103） |
| R8 | **V0.6 T3 落地阶段 1**（`q1` high，`q4` 一个会话） | 阶段 2（两步调用 `needs_choice`、画像随交接更新、误投撤回）由 V0.7 L4 与 lab 路由器一起实现 | `INV-ROUTE-1`、`INV-ROUTE-2` | 克隆 `r8-fix` @ `66f6a7e`（PR #101） |
| R9 | **V0.6 T6 落地阶段 1**（`q1` critical，`q4` 一个会话） | 阶段 2（主题自动克隆、主题会话以克隆为工作目录、`direct-change` 知会卡片）由 V0.7 L7 承接 | `INV-FLOW-1`、`INV-SAFE-1` | 无遗留实现；依据 lab `merge-flow.ts`、`merge-permit.ts` |
| R10 | 并入 V0.7 L10（`q2` 不满足） | 旧收件箱在 V0.7 L14 删除，不修旧路径 | `INV-UI-1` | 克隆 `r10`（没有提交） |
| R11 | 并入 V0.7 L10/L11（`q2` 不满足） | SSE、断线降级与 2 秒预算写进 L10 | `INV-UI-2` | 无遗留实现 |
| R12 | **V0.6 T4 落地阶段 1a**（`q1` high，`q4` 一个会话） | A5（live 回放）、A6（工具结果 `next` 字段）不在本步；V0.7 L8 在同一能力表上加新工具 | `INV-COMM-1`、`INV-NOISE-1` | 克隆 `r12` @ `ea62ea3`（基点 `dd5eb4f`） |
| R13 | **V0.6 T5 条件落地**（`q1` high；`q4` 在 T5 开工时确认） | 不落地时并入 V0.7 L5，写明回复 id 归一与投递生命周期；L10 承接投递可见性 | `INV-COMM-2` | 克隆 `r13-fix` @ `fd66750`、`origin/agent/redesign-r13-input-delivery` @ `8d89b96`（PR #102） |

版本管理提案 `proposed/process/2026-11-19-version-management.md` 不并入 R 系列裁决：与证据/版本解绑重叠的部分已被 V0.3 V3 与 PR #99 取代，未落地的是 CHANGELOG、版本一致性 guard 与版本边界退役。按 S1 的建议留在 `proposed/`；是否转为 V0.7 的步骤由用户在 V0.7 修订时决定。

不变量 `owner` 采用 `v0.<minor>/<步骤 id>`（如 `v0.6/T2`、`v0.7/L6`、`v0.3/V8`），步骤 id 为大写字母加数字，可带一个小写后缀（`L2b`）；`R\d+` 与裸 `V\d+` 被拒绝。同时增加「owner 的版本目录必须存在 `PLAN.md`，且该文件有该步骤的标题」这一校验：没有它，G2 的「指向一个存在的步骤」只能靠人工核对，而 V0.6 要修的正是这类悬空归属。`tests/acceptance/dispositions.json` 的 `deferred.ref` 使用同一格式，H6 的归属改为 `v0.7/L14`（旧评审路径退役时成本消失）。

## Invariant impact

只改 `owner` 的写法与写入。涉及的不变量：`INV-ROUTE-1`、`INV-ROUTE-2`、`INV-FLOW-1`、`INV-FLOW-2`、`INV-FLOW-3`、`INV-STATE-1`、`INV-UI-1`、`INV-UI-2`、`INV-COMM-1`、`INV-COMM-2`、`INV-COST-1`、`INV-PERF-1`、`INV-NOISE-1`、`INV-SAFE-1`。`tests/acceptance/invariants.json` 的 14 条不变量按计划 §4.2 的归属表改写 `owner`；22 条复现的 `owner` 改为使该复现消失的步骤，描述里的退出条件同步改写。`sources`、`checks`（含检查描述）不动；因提案退役而失效的 `decisions` 路径改指本记录。

状态不重算：`holds` 1、`violated` 11、`unverified` 2 保持不变，没有不变量因本记录转为 `holds`。`npm run invariant-delta -- --base origin/main` 只应出现 owner 与 decisions 的变化。

## Alternatives considered

**保留 R 编号，只把 R 映射到 V0.7 的 L 步骤。** 否决：映射表会成为第二个归宿，且读 `invariants.json` 的人无法一眼看出归属属于哪个版本；`v0.<minor>/<步骤>` 自带版本，不需要旁表。

**让 `owner` 继续保持自由文本。** 否决：`owner` 是机器读取的字段，G2 要求「没有指向 R 步骤的 owner」，只有正则化才能机械判定。

**本轮同时做「owner 指向存在的计划步骤」，但不加反例。** 否决：新规则没有合成反例就无法证明它会失败，而它读的是文件系统，比纯正则更容易静默失效；反例已加进 `tools/invariant-catalog-selftest.mjs`。

**在 `invariants.json` 里保留 R 步骤的 `nextAction` 措辞。** 否决：`nextAction` 与复现描述一样是退出条件，留着 `R8 落地…` 会让读者以为 R8 还会执行；检查块里的历史措辞留给 T3–T6 各自改写，本步不动检查。

**把 R2、R7、R10、R11 的提案留在 `proposed/` 并标「并入 V0.7」。** 否决：`proposed/` 表示可执行、待评审；并入 V0.7 的要求已经写进 L 步骤，保留提案会让它看起来仍待执行。当时按旧规则移入 `rejected/`；这些记录随后按 [2026-12-25 记录生命周期与技能规则](2026-12-25-record-lifecycle-and-skill-rules.md) 在裁决记录写清去向后删除。

## Consequences

- 第一波 PR #97–#103 的关闭评论、远程分支删除与克隆清理是仓库外写入，按 D6 排在 T1 合并之后由调度会话另派；本记录只给出去向，不代表已关闭。
- T2–T6 落地时各自把对应提案改写为 `implemented/`；R13 的条件不成立时，T5 把 `INV-COMM-2` 的 owner 改为 `v0.7/L5` 并在报告里给出 T1 之外的改判文字。
- `proposed/` 里不再有 R1、R2、R3、R4、R7、R10、R11 的提案；R5、R8、R9、R12、R13 的提案保留到各自的 T 步骤。
- 若某条 `violated` / `unverified` 不变量的 owner 计划步骤被取消或改名，`npm run check` 会因「PLAN.md 里没有该步骤标题」变红，归属必须当步修正，不能留到收尾。
- 这次裁决取代 [REDESIGN_HANDOFF](../../../../docs/plan/v0.3/handoff/REDESIGN_HANDOFF.md) 里「R2–R13 暂停，等待重新基线化」的安排。

## Testing

- [T1] `npm run check` 在 14 条不变量与 22 条复现的 owner 全部改写后仍然通过，`decisions` 没有指向已移动的 `proposed/` 文件 — `tools/verify-invariants.mjs` — `decisions`
- [T2] 合成反例证明 `R5` 被拒绝、`v0.6/T2` 被接受、`v0.7/L99` 因 PLAN.md 里没有该步骤而变红、`v0.9/T1` 因缺 PLAN.md 而变红 — `npm run check:self-test` — `tests`
- [T3] `npm run invariant-delta -- --base origin/main` 没有 holds 回退或证据丢失，只有 owner 与 decisions 变化 — `tests`
- [T4] `proposed/` 不再有 R1、R2、R3、R4、R7、R10、R11 的提案；它们去向记在本记录，原 `rejected/` 记录已按新规则删除 — `npm run check` — `plan-docs`
