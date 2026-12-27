# dsh-cowork PLAN-V0.6：R 系列去留、变异测试与迁回前过渡

- 文档状态：V0.6 **已交付**（2026-12-13 用户指示；§3 未全部达成：KI-26、KI-98–100，4 个会话无切回记录，步骤超 40M，发布证据陈旧，§10 未全绿）；2026-12-09 初稿；2026-12-10 加 M4、M5、M3c；2026-12-12 加 M6、M7
- 日期：2026-12-09
- 关系：产品范围仍由 [V0.2 计划](../v0.2/PLAN.md) 拥有；不变量、证据与发布门禁的契约由 [V0.3 计划](../v0.3/PLAN.md) 拥有；交付协议与门禁图由 [V0.4 计划](../v0.4/PLAN.md) 拥有，[V0.5 计划](../v0.5/PLAN.md) 的指令、编排与执行点拦截优先。本文件只拥有三件事：V0.3 暂停的核心重构 R1–R13（含 F2、F3、F5）的去留与落地；变异测试；V0.5 收尾到 [V0.7 计划](../v0.7/PLAN.md) 开工之间的过渡步骤
- 执行方式：S1、S2、T1–T6、M1、M2、M3a、M4、M5、M3c、M6、M3b、M7、X0–X3，每一步一个会话、一个 `agent/v06-<id>-<slug>` 分支和一个 PR（X0、X1 在 lab 仓库按 lab 规则交付）；按 §6 的波次执行；派单卡见 [V06_HANDOFF.md](handoff/V06_HANDOFF.md)
- 依据：本仓库 `main` @ `da901d2`；lab `main` @ `4cee524`；`invariants.json` 当日快照；R 系列提案与遗留实现（位置见 [V06_HANDOFF.md](handoff/V06_HANDOFF.md) §1、§5）

## 1. 决策与优先级

- **每个 R 步骤只有一个结局。** 四种之一：在 V0.6 落地、并入 V0.7 的某个 L 步骤、已被 V0.3–V0.5 取代、放弃。不保留「暂停」这种中间状态；裁决写进一条决策记录（T1），之后 `proposed/` 里不再有 R 系列提案。
- **判断标准按顺序问四个问题。** 一项 R 工作在 V0.6 落地，必须同时满足：
  1. 它修的是 critical 或 high 不变量；
  2. 它改的模块在 V0.7 L14 之后仍然存在（不会被新调度层删掉）；
  3. 它和 lab 定稿不冲突，或 V0.7 明确依赖它；
  4. 在当前 `main` 上重做的代价不超过一个会话。

  第 2 条不满足时并入 V0.7，把要求写进对应 L 步骤；第 3 条不满足时以 lab 为准，R 提案改为被取代。
- **参考代码只作参考，不直接合并。** 遗留分支与 Claude 修复克隆都基于 V0.4 之前的 `main`，落后 289 个提交，证据体系、文档路径与门禁都已改变。落地步骤从最新 `main` 新开分支，读参考 diff，按现行规则重写；测试期望与负向用例可以照搬，代码与文档改动不 cherry-pick（§4.3）。
- **变异测试先度量、再阻断。** 先在 domain 与 store 上取得基线并处理存活变异，再把门禁从「只报告」改为「阻断」；阈值只能按 V0.4 E8 的棘轮规则收紧。
- **迁回前能在 lab 做的整改在 lab 做。** 先由用户验收 lab demo 并处理后端问题（X0），再做 V0.7 L0 原有的 lab 侧整改（X1）；V0.7 L0 只剩探针与迁回决策记录。
- **不放宽任何既有契约。** 不变量的状态计算、严重度规则、evidence-only 规则、负向控制与复现语义不变；本版只改 owner 的写法（§4.2），不改状态的含义。
- 高敏感路径、合并前批准与不自动合并沿用 [V0.5 计划 §1](../v0.5/PLAN.md#1-决策与优先级)（完全授权模式下的例外见 §7 S2）；上下文上限、运行模式与 V0.5 的 16 条[过程契约](../v0.5/contract.md)继续生效。
- 本计划不包含：Super-Agent 迁回本身（V0.7 L0–L14）；发版；宿主源码改动；被判为「并入 V0.7」的 R 工作的实现。

## 2. 总目标

1. R1–R13、F2、F3、F5 全部裁决；V0.6 落地的部分让对应不变量的复现消失；其余不变量的 owner 指向一个真实的后续步骤。
2. 建立变异测试：运行器、基线、门禁与棘轮，`src/domains/**`、`src/store/**` 的存活变异全部处理。
3. 关闭 V0.5 的收尾事项，冻结 lab，修订 V0.7，让 V0.7 §6.1 的开工条件全部成立。
4. 加固 V0.5 使用的完全授权模式：禁止项在执行时被拦截，审批不能自批，权限切换与自动合并可核对（S2）。

### 2.1 基线与目标

| 指标 | 基线（2026-12-09） | V0.6 目标 | 度量来源 |
|---|---|---|---|
| 不变量状态（14 条） | holds 1 · violated 11 · unverified 2 | holds ≥ 6；critical 中 `INV-SAFE-1` 为 holds | `npm run check` 计算结果 |
| owner 指向暂停步骤的不变量 | 13 | 0 | `tools/invariant-rules.mjs` 的 owner 规则 |
| `proposed/` 中的 R 系列与 F 系列提案 | 14（R1–R13 各 1 份，其中 R6 的那份与 `implemented/` 重复；另有 F 的 `invariant-first-verification.md`） | 0 | `.agents/notes/proposed/` |
| 遗留分支与克隆 | 7 个远程分支、10 个克隆，均落后 289 个提交 | 全部有结局，远程分支按用户决定删除或保留 | `git branch -r`、T1 记录 |
| 变异分数（domain + store，约 1.43 万行） | 未度量 | 有基线；存活变异全部「杀死」或「登记等价并写理由」 | `test:mutation`（M2 起） |
| lab 冻结 | 无标签，协议 1.6.0 | `freeze/v0.7` 标签，协议 2.0.0，`npm run check` 与 `npm run e2e` 全绿 | lab 仓库 |
| V0.7 §6.1 开工条件 | 引用「V0.5、V0.6 尚未成文」 | 改写为本版出口，逐条成立 | X3 核对 |

### 2.2 R 系列去留总表

本表是 T1 决策记录的输入，T1 可以按 §1 的四个问题改判，改判时在记录里写理由。

| 步骤 | 主题 | 对应不变量 | 遗留实现 | 默认结局 | 去向 |
|---|---|---|---|---|---|
| R0 | 宿主与沙箱探针 | — | 已合并（#95、#96） | 已交付 | 结论继续作为参考 |
| R1 | 核心闭环验收矩阵 | — | 无 | 被 V0.3 取代 | 提案移入 `rejected/` |
| F2 | R1 场景 | `INV-ROUTE-1` 等 | 分支 `redesign-f2-r1-scenarios`（PR #98，未合并） | 被 V0.3 V5 取代 | 关闭 PR |
| F3 | 流程 hook 与发布清单 | — | 分支与克隆 `f3-fix`（PR #100） | 被 V0.3 V9、V0.5 K2/K7 取代 | 关闭 PR |
| F5 | recon 守卫 | — | 分支（PR #97） | 被 V0.3 V9 的 `recon-guard.mjs` 取代 | 关闭 PR |
| R2 | 事件日志作为事实来源 | `INV-STATE-1`、`INV-FLOW-3` | 无 | 并入 V0.7 L6 | 幂等投递键、外部改写检测、迁移报告写成事件三项要求写进 L6 |
| R3 | 宿主无关核心、宿主端口、CLI | `INV-COST-1` | 无 | 核心与端口并入 V0.7 L3/L4（lab `core/` + `ports/`）；CLI 放弃 | 角色工具隔离归 L8 的 `TOOL_ACCESS` |
| R4 | 用户验收门禁与手动 AI 复核 | `INV-FLOW-2`、`INV-FLOW-3` | 无 | 被 lab 合并许可取代（D1，用户 2026-12-09 定） | 评审挂起的终止路径（KI-74、KI-75）写进 V0.7 `J-WATCH` 的不变量 |
| R5 | 跨进程合并锁 | `INV-SAFE-1`（critical） | 克隆 `r5` @ `b5df765` | **V0.6 T2 落地** | V0.7 L7 的 `MergeHost` 直接使用 |
| R6 | 证据与版本号解绑、heavy 收窄 | — | 分支与克隆 `r6-fix`（PR #99） | 被 V0.4 E6/E7、V0.5 C3/C5 取代 | 关闭 PR；剩余的「manifest 不带 pluginVersion」在 S1 核对，未取代的部分登记 KI |
| R7 | client bundle 压缩与按需加载 | — | 分支与克隆 `r7-fix`（PR #103） | 并入 V0.7 L10 | 压缩、sourcemap 开关修正与产物加载检查作为 L10 的参考 |
| R8 | 路由先判断后投递 | `INV-ROUTE-1`（high）、`INV-ROUTE-2` | 分支与克隆 `r8-fix` @ `66f6a7e`（PR #101） | **V0.6 T3 落地阶段 1** | V0.7 L4 的路由器复用同一规则 |
| R9 | 主题分支合并到 main | `INV-FLOW-1`（critical）、`INV-SAFE-1` | 无 | **V0.6 T6 落地阶段 1**（合并到 main、首提交基线）；每主题一个克隆并入 V0.7 L7 | lab 合并流程以「主题分支合并到 main」为前提 |
| R10 | 面板以用户身份操作 | `INV-UI-1` | 克隆 `r10`（无提交） | 并入 V0.7 L10 | 旧收件箱在 L14 删除，不修旧路径 |
| R11 | 面板自动更新 | `INV-UI-2` | 无 | 并入 V0.7 L10/L11 | SSE、断线降级与 2 秒预算写进 L10 |
| R12 | 能力清单生成预设、master 权威状态 | `INV-COMM-1`（high）、`INV-NOISE-1` | 克隆 `r12` @ `ea62ea3` | **V0.6 T4 落地阶段 1a** | V0.7 L8 在同一能力表上加新工具 |
| R13 | 用户输入投递契约 | `INV-COMM-2`（high） | 分支与克隆 `r13-fix` @ `fd66750`（PR #102） | **V0.6 T5 条件落地**（§7 T5） | 未落地时要求写进 V0.7 L5 |

## 3. 总体完成标准

### G1. 去留有结论

- T1 决策记录覆盖 §2.2 的每一行；`.agents/notes/proposed/` 中没有 R1–R13 与 F 系列提案：落地的改写为 `implemented/`，被取代或放弃的移入 `rejected/` 并写 `## Why rejected`，并入 V0.7 的移入 `rejected/` 并链接承接它的 L 步骤。
- 第一波 PR #97–#103 全部关闭并留评论指向 T1 记录；远程分支与本地克隆按 D6 处理。

### G2. 不变量归属真实

- owner 使用 §4.2 的新格式；没有指向 R 步骤的 owner；每个 `violated` / `unverified` 不变量的 owner 指向 V0.6 或 V0.7 的一个存在的步骤。
- V0.6 落地步骤让 §7 各步写明的复现消失，对应检查恢复为 `passing` 并带负向控制；`invariant-delta` 不出现 holds 回退或证据丢失。
- `INV-SAFE-1` 为 `holds`；`INV-ROUTE-1`、`INV-ROUTE-2`、`INV-COMM-1` 为 `holds`；`INV-COMM-2` 在 T5 落地时为 `holds`。做不到时写明缺哪条证据，不改状态冒充。

### G3. 变异测试可用且能失败

- `npm run test:mutation` 存在，经机器锁运行，输出账本；`check:self-test` 有合成反例证明「不断言的测试」会留下存活变异并让门禁变红。
- 门禁图有 `mutation`（按改动）通道：默认开启，`pr`、`record`、`heavy` 调度并阻断，开关仍可一行关闭；全量运行由 [mutation-nightly.yml](../../../.github/workflows/mutation-nightly.yml) 分片执行，collect 用合并后的冷账本判下限（[状态](../../../tests/mutation.md#门禁状态)）。
- `src/domains/**`、`src/store/**` 有逐文件分数基线；每个存活变异要么被新测试杀死，要么登记为等价变异并写理由。

### G4. 过渡完成

- `docs/plan/README.md` 标明 V0.5 已交付、V0.6 当前；V0.5 遗留的提案归档与 KI 归属已处理。
- lab 有 `freeze/v0.7` 标签，满足 V0.7 §4.1 与 L0 第 2 部分的条件。
- V0.7 计划按 X2 修订，§6.1 的每一条在 X3 时成立；KI-95 有书面计划。

### G5. 完全授权模式可核对

- S2 的八项全部合并，每条拒绝与审计检查有负向用例；S2 合并前 V0.6 的步骤不以完全授权模式运行。
- V0.6 期间每个以 `danger-full-access` 运行的会话，在 `permission-log.jsonl` 里都有切回或归档记录，收尾检查通过。

### G6. 交付经济性

- 每步遵守 V0.5 的上下文上限与 ≤ 40M token；收尾数字由 `npm run closeout:record` 生成，经 `tools/closeout-verify.mjs` 校验。

## 4. 契约设计

### 4.1 去留记录

- 一份记录：`.agents/notes/implemented/process/2026-12-<日>-redesign-series-disposition.md`，类别 process。它记录的是「怎么处理 R 系列」这个决定本身，在 T1 的 PR 里直接写成 `implemented/`。
- 每个 R / F 项一行：结局、理由（引用 §1 的四个问题）、承接步骤、对应不变量、参考代码位置、被取代时由谁取代。
- 被取代或并入 V0.7 的提案移到 `rejected/<class>/`，按 notes README 保留 `## Problem` 与 `## Proposal` 原文，`## Why rejected` 写「被什么取代」与「哪些要求转给了哪一步」。在 V0.6 落地的提案由对应 T 步骤的 PR 改写为 `implemented/`。

### 4.2 不变量 owner 格式

- 现状：`tools/invariant-rules.mjs` 的 `OWNER` 只接受 `R\d+` 或 `V\d+`；`V8` 这类写法和 V0.7 的 L 步骤都无法表达版本。
- 新格式：`v0.<minor>/<步骤 id>`，例如 `v0.6/T2`、`v0.7/L6`、`v0.3/V8`。步骤 id 是大写字母加数字，可带一个小写后缀（`L2b`）。
- 旧格式 `R\d+` 在 T1 之后被拒绝；`V\d+` 迁成 `v0.3/V\d+`。规则与合成反例同时改（高敏感）。
- 可选的进一步校验（T1 决定是否做）：owner 的版本目录必须存在 `PLAN.md`，且该文件出现这个步骤 id。
- 归属表（T1 写入，T 步骤落地后各自改写为 `holds` 或保留后续 owner）：

| 不变量 | 级别 | V0.6 之后的 owner | 说明 |
|---|---|---|---|
| `INV-SAFE-1` | critical | `v0.6/T2`、`v0.6/T6` | 合并锁加合并到 main 的前置条件 |
| `INV-FLOW-1` | critical | `v0.6/T6`、`v0.7/L7` | T6 修 L2、H10；H5（主题在共享树上提交）需要每主题一个克隆，归 L7 |
| `INV-ROUTE-1` | high | `v0.6/T3` | |
| `INV-ROUTE-2` | medium | `v0.6/T3` | |
| `INV-COMM-1` | high | `v0.6/T4` | |
| `INV-NOISE-1` | low | `v0.6/T4` | |
| `INV-COMM-2` | high | `v0.6/T5` 或 `v0.7/L5` | 看 T5 是否落地 |
| `INV-FLOW-2` | high | `v0.7/L14` | 旧评审路径在 L14 退役；新层的终止路径由 `J-WATCH` 的不变量证明 |
| `INV-FLOW-3` | high | `v0.7/L14` | 放弃、验收推进、归档确认由新层动作取代 |
| `INV-STATE-1` | high | `v0.7/L6` | |
| `INV-UI-1` | high | `v0.7/L10` | |
| `INV-UI-2` | medium | `v0.7/L10` | |
| `INV-COST-1` | low | `v0.7/L8` | |
| `INV-PERF-1` | low | `v0.3/V8` | 已 holds，只改写法 |

### 4.3 参考代码的使用规则

1. 从最新 `main` 新开 `agent/v06-<id>-<slug>`；不在旧分支上 rebase，也不 cherry-pick。
2. 读参考：`git -C .dsh-cowork/claude-wt/<name> log -p <base>..HEAD`，或 `git diff <base> origin/agent/redesign-<...>`。同时读项目文档 `claude/wave1-prereviews.md` 里该 head 的评审发现，避免把已知问题带回来。
3. 可以照搬：测试用例的名称与期望值、负向用例、错误码、提案里已经过评审的规则。
4. 必须重写：证据（旧的 `tests/e2e/evidence/*.json` 已不存在，改用 V0.3 V3 的精确引用与门禁记录）、文档路径（V0.5 K1 已重组 `docs/`）、`invariants.json` 条目（按当前 schema 与 §4.2 的 owner 格式）、导出基线与覆盖率登记。
5. PR 描述写明参考来源（克隆名、提交号），以及相对参考的取舍：照搬了什么、改了什么、丢掉了什么。

### 4.4 变异测试

**术语。** 变异：对源码做一处小改动（例如把 `<` 改成 `<=`）得到的版本。测试失败叫「杀死」；测试仍然通过叫「存活」，说明测试没有约束这段逻辑。改动后行为不变的变异叫「等价变异」。

**与现有负向控制的关系。** 现有 13 个 `kind = mutation` 的负向控制是手写单点变异，证明一条检查能失败，保留为有名字的回归；变异测试回答被测代码里有多少逻辑没有测试约束。两者共用复制树机制（[negative-controls.mjs](../../../scripts/lanes/negative-controls.mjs)）。

**引擎与算子。** M1 选方案 A（自有引擎，用 `typescript` 解析 AST、复用复制树、`node --test` 只跑相关测试）而非 StrykerJS；对比数字、切换条件与算子表见 [M1 决策](../../../.agents/notes/implemented/testing/2026-12-09-mutation-testing.md)。

**范围。**

| 阶段 | 路径 | 规模 |
|---|---|---|
| M2 基线 | `src/domains/**`、`src/store/**` | 38 个文件，约 1.43 万行 |
| V0.7 起 | 迁入的 `src/domains/plan/**`、`src/domains/document/**`、`src/protocol/**` 中的函数 | 随 L4、L5 自动纳入 |
| 以后再定 | `src/platform/**`、`src/tools/**` 的纯函数部分 | 不在本版 |

**账本、基线、门禁与棘轮。** 现行规则在 [tests/mutation.md](../../../tests/mutation.md)；M2 时的设计见 M1 决策记录。

**发布报告。** 按不变量列出变异分数，只报告，不改 holds 的计算。

**2026-12-10 修订（M5，N6-9）。** timeout 先复核、仍超时才算杀死；下限只由 `--floors-from` 从全量已复核账本生成；按改动运行对 base 执行棘轮；等价登记带类别。现行规则在 `tests/mutation.md`。

**2026-12-11 修订。** V0.7 L14会删的文件只测量、不补测试，不计入 G3、M3b 的「全部处理」；见[V06_HANDOFF §9](handoff/V06_HANDOFF.md)。

**2026-12-12 修订（M6、M7）。** 结果缓存、续跑与分片；PR 带缓存按改动行运行；nightly 在两台 self-hosted Mac 上分片冷全量（D8）。

### 4.5 lab 验收与冻结前整改（X0、X1）

**X0 lab 验收与问题收集。** 用户运行 lab demo，审完待 Review 的功能点；需要改后端的问题登记为 lab issue，在 lab 里修完。X0 结束的标志是这批 issue 全部关闭、lab `npm run check` 与 `npm run e2e` 全绿。X0 期间 lab 仍可改功能；X0 结束即停止加新功能（D5）。

**X1 冻结前整改。** 即 V0.7 L0 第 2 部分，原样移到本版，增加两项；分两段做：第一段只做第 2 项的改名与协议升版，重生成截图基线并全绿；第二段做其余各项，最后打标签。

1. 停止加新功能：X0 结束即生效（D5），之后 lab 只做本节列出的整改和 bug 修复。
2. 术语改名（V0.7 D2）与协议升 `2.0.0`；P7 已定的「修订并进阅读视图」落地。
3. `src/core`、`src/protocol` 行覆盖补到 100%，死代码删除。
4. 用本仓库的 `fallow` 配置跑 `fallow health`，超阈值的函数在 lab 拆分。
5. 只被测试使用的导出改为模块私有，或标注迁回后的消费者。
6. `src/ports/` 合并为一个文件；删除被 `plan-submit.ts` 取代的 `applyPatch` 占位。
7. （新增）用 M2 的变异运行器对 lab `src/core` 只报告地跑一次，存活变异按 §4.4 的规则处理。运行器以命令行参数接受根目录与测试 glob，不把本仓库代码复制进 lab。
8. （新增）核对 lab 合并流程与 T2、T6 的接口：`MergeHost.acquire` 对应 T2 的合并锁，合并目标是 `main`，前置条件与 T6 一致；不一致处在 lab 改或写进迁回决策记录。
9. 全部完成、`npm run check` 与 `npm run e2e` 全绿后打标签 `freeze/v0.7`，标签说明写协议版本与本仓库对应的 `main` 提交。

## 5. 步骤总表

| 步骤 | 主题 | 主要产物 | 敏感 | 依赖 |
|---|---|---|---|---|
| S1 | V0.5 收尾与仓库清点 | 提案归档、第一波 PR 状态核对、KI 归属更新、R6 剩余项核对 | 否 | — |
| S2 | 完全授权模式加固 | 执行会话硬拒绝、审批不能自批、权限审计与收尾检查、自动合并规则、KI-49 更新 | 是（`.agents/skills/**`、`tools/**`、`tests/guards/**`） | — |
| T1 | R 系列去留与不变量改归属 | 去留决策记录、owner 新格式与守卫、`invariants.json` 改归属、提案移动 | 是（`tools/**`） | S1 |
| T2 | R5 跨进程合并锁 | `.dsh-cowork/merge.lock`、跨进程测试、KI-26 关闭 | 否；动 `tests/e2e/**` 时是 | T1 |
| T3 | R8 路由阶段 1 | 去掉最近一次路由复用、焦点改为加分、新建主题必须带画像 | 否；transcripts 更新需决策引用 | T1 |
| T4 | R12 能力清单阶段 1a | `capabilities.ts`、承诺守卫、master 状态段、上报去重 | 否；transcripts 更新需决策引用 | T1 |
| T5 | R13 讨论串回复（条件） | 回复 id 归一到根线程、seam 测试 | 否 | T1 |
| T6 | R9 阶段 1：合并到 main | 合并目标改为允许 `main`、前置条件、首提交空树基线 | 否；动 `tests/e2e/**` 时是 | T2 |
| M1 | 变异测试方案与探针 | 方案对比数字、决策记录（proposed） | 否 | — |
| M2 | 变异测试运行器与门禁 | `scripts/evidence/mutation.mjs`、`npm run test:mutation`、门禁图通道、基线、自测反例 | 是（`tools/**`、`.github/**`、`docs/testing.md`） | M1、T1 |
| M3a | 存活变异处理：高风险 domain | `isolation`、`review`、`routing`、`requests`、`store` 的新测试与等价登记、不变量归属文件清单、门禁转阻断 | 是（`tools/**` 基线） | M2、T2–T6 |
| M4 | 测试文档重构（PR #169） | `tests/acceptance.md`、`tests/mutation.md`，只搬不改 | 是（`tools/**`） | M3a |
| M5 | 变异判定标准（PR #170） | timeout 复核、棘轮入门禁、等价类别、N6-9 | 是 | M4 |
| M3c | M3a 范围按新标准复核 | 155 条 `unclassified` 归类、账本生成下限 | 是（基线） | M5 |
| M6 | 变异引擎缓存、续跑与分片 | 结果缓存、选择缓存、续跑、分片与合并、两机同步 | 是（`tools/**`） | M5 |
| M3b | 存活变异处理：其余 domain | 其余 domain 的新测试与等价登记，纳入阻断范围 | 是（`tools/**` 基线） | M3c、M6 |
| M7 | 两机 nightly 与 PR 增量门禁 | `mutation-nightly.yml`、heavy-nightly 移出窗口、门禁重开 | 是（`.github/**`） | M6、macbook runner |
| X0 | lab 验收与问题收集 | lab demo 验收结论、后端 issue 全部关闭 | 否（lab 仓库） | 无 |
| X1 | lab 冻结前整改（改名段 + 其余段） | lab `freeze/v0.7` 标签 | 否（lab 仓库） | X0；第 7 项还依赖 M2 |
| X2 | V0.7 计划修订 | PLAN-V0.7 修订、KI-95 计划 | 否 | T1、X1、M2 |
| X3 | V0.6 验收与交接 | 验收核对、收尾记录、plan README 切到 V0.7 | 否 | 其余全部 |

## 6. 调度

### 6.1 依赖图

```mermaid
flowchart LR
  S1 --> T1
  S2 -. 完全授权模式的前提 .-> T1
  T1 --> T2 & T3 & T4 & T5
  T2 --> T6
  M1 --> M2
  T1 --> M2
  M2 --> M3a --> M4 --> M5 --> M3c --> M3b
  M5 --> M6 --> M3b
  M6 --> M7
  T2 & T3 & T4 & T5 & T6 --> M3a
  X0 --> X1
  M2 --> X1
  X1 --> X2
  T1 --> X2
  M3b --> X3
  X2 --> X3
```

X0、X1 在 lab 仓库，不依赖本仓库的步骤，可以从 W1 开始；X1 的第 7 项等 M2 合并。

### 6.2 波次与合并顺序

| 波次 | 步骤 | 合并顺序 | 理由 |
|---|---|---|---|
| W0 | S1 ‖ S2 | S1 → S2 | 文件不相交（`docs/KNOWN_ISSUES.md` 由后合并者解决冲突）；S2 不以完全授权模式运行；W1 起若用完全授权模式，须等 S2 合并 |
| W1 | T1 ‖ M1 ‖ X0 → X1 改名段（lab） | T1 | M1 不入库或只入 proposed 记录；X0、X1 在另一个仓库 |
| W2 | T2 ‖ T3 ‖ T4 ‖ T5 | T2 → T3 → T5 → T4 | 文件所有权不相交（§6.3）；T4 最大，最后合 |
| W3 | T6 ‖ M2 | M2 → T6 | M2 高敏感需批准，先合；T6 合并时变异通道已在，只报告 |
| W4 | M3a → M4 → M5 → M3c ‖ M6 → M3b ‖ M7；X1 其余段（含第 7–9 项） | M3c → M6 → M3b；M7 在 M6 之后 | M3b 用 M6 的缓存；M7 不重开门禁，D9 在 M3b 之后 |
| W5 | X2 → X3 | 串行 | X2 需要 T1 的去留表、X1 的冻结标签和 M2 的门禁名 |

需要真实宿主或 live 的步骤（T2、T3、T4、T6）独占 heavy；同一时刻只派一个这样的录制。任何波次都可以退化为串行。

### 6.3 文件所有权

共享登记文件（`tests/acceptance/invariants.json`、`tests/acceptance/journeys.json`、`tools/export-baseline.json`、`tools/coverage-map.json`、`docs/KNOWN_ISSUES.md`、`package.json`、`package-lock.json`）允许并行追加，由后合并者解决冲突；每个 T 步骤只改自己负责的不变量条目。

| 步骤 | 主要路径 |
|---|---|
| S1 | `.agents/notes/**`（只移动与删除）、`docs/KNOWN_ISSUES.md`、`docs/plan/README.md` |
| S2 | `.agents/skills/dispatcher-sessions/**`、`docs/agent-teams.md`、`.agents/orchestration/**`、`src/domains/context/{execution-policy,approvals}.ts`、执行守卫所在的 `src/platform/*` 文件、`src/tools/approval.ts`、`scripts/orchestration/dsh-orch.mjs`、`tools/{closeout-verify,orchestration-lint}.mjs`、对应测试、`docs/KNOWN_ISSUES.md`（KI-49 行） |
| T1 | `.agents/notes/implemented/process/*-redesign-series-disposition.md`、`.agents/notes/{proposed,rejected}/**`、`tools/invariant-rules.mjs`、`tools/invariant-catalog-selftest.mjs`、`tests/acceptance/invariants.json`（只改 owner） |
| T2 | `src/tools/isolation.ts`、`src/domains/isolation/**`、`src/app/config.ts`、`tests/domains/isolation/**`、`tests/tools/isolation*.test.mjs`、`docs/subsystems/` 中合并相关段落 |
| T3 | `src/domains/routing/**`、`src/tools/route.ts`、`src/platform/tool-model.ts`、`tests/domains/routing/**`、`tests/tools/route.test.mjs`、`tests/acceptance/negative/route-*.test.mjs`、`docs/subsystems/routing.md` |
| T4 | `src/platform/{capabilities,presets,memory-prompt,project-status}.ts`、`src/app/apply.ts`、`src/store/activity.ts`、`src/tools/topic.ts`、`tests/platform/**`、`tests/app/apply.test.mjs`、`tests/tools/topic.test.mjs`、`tests/acceptance/transcripts/**` |
| T5 | `src/platform/artifact-dispatch.ts`、`src/tools/artifact.ts`、`tests/platform/artifact-dispatch.test.mjs`、`tests/acceptance/seams/**` 中的输入投递 seam、`tests/tools/artifact.test.mjs` |
| T6 | `src/tools/isolation.ts`（T2 之后）、`src/domains/review/**`、`src/domains/isolation/checkout.ts`、对应测试、`tests/e2e/**` 中的 `merge-on-main` 场景 |
| M2 | `scripts/evidence/mutation*.mjs`、`tools/gates/**`、`tools/workflow.json`、`tools/mutation-baseline.json`、`.github/workflows/{heavy,heavy-nightly}.yml`、`docs/testing.md`、`tests/guards/mutation*.test.mjs`、`.gitignore` |
| M3a、M3c、M3b | `tests/**`（新增用例）、`tools/mutation-baseline.json`；按 domain 划分，不同时进行 |
| M4、M5 | 见各自 PR；均改 `tools/**`，与上一行串行 |
| M6 | `scripts/evidence/mutation*.mjs`、`tools/mutation-inputs.json`、`tests/guards/mutation*.test.mjs`、`tests/mutation.md` |
| M7 | `.github/workflows/{mutation-nightly,heavy-nightly}.yml`、`tools/gates/**`、`tools/workflow.json`、`docs/heavy-run.md` |
| X0、X1 | lab 仓库 |
| X2 | `docs/plan/v0.7/PLAN.md`、`docs/KNOWN_ISSUES.md`（KI-95 行） |
| X3 | `docs/plan/README.md`、`docs/plan/v0.6/PLAN.md`（只改文档状态行） |

## 7. 分步计划

### S1. V0.5 收尾与仓库清点

只改文档与提案文件，不改代码。

- `docs/plan/README.md`：本计划入库时已把 V0.5 标为已交付、V0.6 标为当前；S1 核对 V0.5 的 G1–G6 是否都有收尾记录，缺的项在 README 的 V0.5 行后写指针，或登记 KI。
- 提案归档（V0.5 D3 未做完的部分）：
  - `proposed/process/2026-11-30-risk-tiered-gates.md` 与 `implemented/` 下同名文件重复，且 Status 已是 implemented：核对两份内容，把 proposed 中多出的事实并入 implemented 记录后删除 proposed 文件。
  - `proposed/testing/2026-11-30-invariant-first-verification.md`：V0.3 V1–V9 已按它实现，并各有 implemented 记录；在 V1 的记录 `## Alternatives considered` 或来源中加一行链接后删除提案。
  - `proposed/testing/2026-11-24-coverage-floor-ratchet.md` 只剩 A3–A5：核对它们是否已由 V0.4/V0.5 落地；已落地就并入 ratchet 记录并删除，未落地就留在 proposed，在 KI 里写归属。
  - `proposed/process/2026-11-19-version-management.md`：与 R6 剩余项一起核对，结论写进 T1 的输入。
- 核对第一波 PR #97–#103 的状态（`gh pr view <n> --json state,headRefOid`），结果写进 PR 描述，作为 T1 的输入；本步不关闭 PR。
- R6 剩余项：核对 `tests/e2e/manifest.json` 与证据组装是否仍以 `pluginVersion` 作为复用键；只作为身份字段出现（`evidence-compose.mjs`、`transcripts.mjs`、`browser-panel.mjs` 中的身份块）的不算遗留。结论写进 T1 的输入。
- `docs/KNOWN_ISSUES.md`：归属写成 V0.5 的行逐条复核（KI-94 等）；已在 V0.5 解决的按「怎么用」删除，未解决的改归属到 V0.6 步骤或 V0.7 L 步骤。
- 证据：`npm run check`、`npm run gates -- quick`。

### S2. 完全授权模式加固

V0.5 的完全授权运行（执行会话 `danger-full-access` + approval `never`，调度会话自动合并、代答审批）暴露了：禁止项只是任务文字；执行会话能经 inspector 自行提权、改名，能自批审批；权限没有切回；K6 抬高预算后 KI-49 未更新。本步把它们变成执行时的拦截与可核对的记录。

本步自身不以完全授权模式运行：执行会话用 `workspace-write` / approval `ask`，合并由用户批准。V0.6 之后的步骤只有在 S2 合并后才可以用完全授权模式。

范围：

1. **改正说法。** `dispatcher-sessions` 技能与 [agent-teams.md](../../agent-teams.md) 写明：`danger-full-access` 去掉文件沙箱，approval `never` 去掉宿主审批；完全授权模式下只剩插件的执行点拦截与任务文字两道约束。
2. **执行会话的硬拒绝。** 扩展 `src/domains/context/execution-policy.ts` 与执行守卫：标题带 `【执行】` 的会话，以及 AgentTeam 的成员会话，下列命令一律拒绝，拒绝信息给出原因与「交给调度会话或用户」的替代：
   - `gh pr merge`、`gh api` 的合并与删除调用；
   - `git push` 带 `--force`、`-f`、`--force-with-lease`，`git reset --hard` 指向已推送分支，`git branch -D` / `git push --delete` 指向非本步分支；
   - 工作树以外路径的 `rm -rf` / `rm -r`；
   - 读写 `.env`、`~/.ssh`、`~/.dsh/**`、凭据与 token 文件；`launchctl`、`systemctl`、`crontab`；
   - 连接宿主 inspector（`127.0.0.1:9230`、`ws://` 调试地址）或运行 `scripts/orchestration/dsh-orch.mjs`；
   - 直接写 `.dsh-cowork/gates/approvals.json`。

   拦截按命令文本匹配，是纵深防御而非沙箱；可被刻意绕过的残余风险登记 KI，重估条件为宿主提供按会话的命令或网络策略。
3. **审批不能自批。** `cowork_approval_decide` 拒绝 `requestedBy` 与调用者相同的决定，并拒绝标题带 `【执行】` 的会话与 AgentTeam 成员调用；新错误码与负向用例同步进 PC4 / PC5 的检查。
4. **权限切换可核对。** `dsh-orch permission` 每次调用向 `.dsh-cowork/orchestration/permission-log.jsonl` 追加一行（时间、会话 id、标题、旧值、新值、阶段 id、调用者）；`tools/closeout-verify.mjs` 或 `tools/orchestration-lint.mjs` 增加一条检查：一个运行收尾时，日志里每个被设为 `danger-full-access` 的会话都有切回 `workspace-write` 或归档的记录，否则失败。同时给 V0.5 遗留的「调度日志」（F8 残差）定位置与字段。
5. **自动合并单独成规。** 在 `dispatcher-sessions` 技能写一节「调度会话自动合并」：前提是用户在当次授权里点名允许；条件是当前 head 上 `pr-gate`、`heavy-gate`（非 docs）、`gate-artifact` 成功，独立评审结论的 head 等于当前 head，PR 可合并；以下 PR 一律交给用户：提高任何预算、阈值、覆盖率下限或分数下限的；删除或放宽检查的；改 KNOWN_ISSUES 中「人工决策」行的；评审结论不是由评审会话本身发布的。
6. **评审结论的来源。** 结论由评审会话发布；只读评审者的结论由调度会话转贴时，正文写明「转贴自 <会话 id>」，`gate-artifact` 对缺来源的转贴先报警告。
7. **AgentTeam。** 在真实成员会话验证 PC15 与 `danger-full-access` 继承之前，技能写明 AgentTeam 不使用完全授权模式。
8. **KI-49 与预算夹具。** KNOWN_ISSUES KI-49 行更新为 29 个工具、21433 B，并写明 K6 的提高未经人工决策、本步补记；`tests/guards/evidence-compose.test.mjs`、`tests/guards/evidence-gate.test.mjs` 中的 19308 若是有意的历史夹具就加注释说明，否则改为现值。

证据：每条拒绝与审计检查都有负向用例（被拒的命令与提示、失败的检查输出）；`npm run check`、`npm run check:self-test`、`npm run gates -- pr --base origin/main`。高敏感（`.agents/skills/**`、`tools/**`、`tests/guards/**`），合并前用户批准。

### T1. R 系列去留与不变量改归属

- 写 §4.1 的决策记录，以 §2.2 为起点逐项裁决；R4 按 D1 判为被 lab 合并许可取代，记录写明它取代了 2026-11-30「评审属于用户」的决定，以及旧路径在 V0.7 L14 之前行为不变。
- 提案移动：R1、R2、R3、R4、R7、R10、R11 的提案移到 `rejected/<class>/`（R6 的重复文件与 F 的 `invariant-first-verification.md` 已在 S1 处理）；R5、R8、R9、R12、R13 的提案留在 `proposed/`，由各自的 T 步骤落地时改写（R9 只落地阶段 1，改写时把阶段 2 标为由 V0.7 L7 承接）。
- `tools/invariant-rules.mjs`：`OWNER` 改为 §4.2 的格式；`tools/invariant-catalog-selftest.mjs` 加两个合成反例：`R5` 被拒绝、`v0.6/T2` 被接受；决定是否加「owner 指向存在的计划步骤」校验，加的话同样带反例。
- `tests/acceptance/invariants.json`：按 §4.2 的表改 owner；`sources`、检查与复现不动。复现描述里写的「R8 交付后删除本行」这类退出条件改成新 owner 的写法。
- 第一波 PR 的关闭评论、远程分支删除属于仓库外写入，排在 PR 合并之后，按 D6 执行。
- 证据：`npm run check`、`npm run check:self-test`、`npm run invariant-delta -- --base origin/main`（应只有 owner 变化）、`npm run gates -- pr --base origin/main`。

### T2. R5 跨进程合并锁

参考：克隆 `r5` @ `b5df765`（基点 `cd2dd18`），评审结论见 `wave1-prereviews.md` 的「R5 merge lock」。

- 照搬的规则：
  - `withFileLock(<repo>/.dsh-cowork/merge.lock)`，pid 记录在 `merge.lock.lock`；整个合并流程在锁内：分支探测、受保护分支检查、合并门禁、`git merge`、状态写入、清理。
  - 获取顺序固定为「合并锁 → store 写锁」，任何路径不反过来。
  - 等待上限 `Config.merge.lockWaitMs`，默认 120000；超时返回 `checkout/merge-busy`，details 带 `repoPath`、`lockPath`、`holderPid`（可为 null）、`waitMs`。
  - 只在持锁进程不存在（`ESRCH`）时接管；删除 `serializeMerge` 与模块级队列。
- 要补的：`Config` 字段（参考用依赖注入）；`docs/subsystems/` 与 KI-26 的现行描述；PR 描述写明 pid 只在本机有效、pid 复用可能阻塞到人工清理。
- 测试：两个真实子进程对同一仓库并发合并的单元测试（锁互斥、`SIGKILL` 后接管、超时错误码）；红→绿过程写进 PR。
- 不变量：`INV-SAFE-1` 增加 `merge-cross-process-lock` 的 `unit` 检查（`mutation` 负向控制）；`merge-cross-process`（`keyless-e2e`，blocked）尝试用两个宿主进程共享仓库构造，能构造就改为 passing 并带 `fault` 控制，不能构造就保留 blocked，退出条件改写为「V0.7 L7 的双宿主场景」，此时 `INV-SAFE-1` 仍是 unverified，不改写成 holds。
- 关闭 KI-26，或把它改写为剩余的跨主机限制。
- 证据：源码改动集（`npm run gates -- pr --base origin/main`）；动 `tests/e2e/**` 时按高敏感处理，并跑 `npm run test:e2e`。

### T3. R8 路由阶段 1

参考：克隆 `r8-fix` @ `66f6a7e`（`c1e744e` + 修复），评审结论见 `wave1-prereviews.md` 的「#101 R8 stage 1a」。

- 范围：R8 提案第 1、2 条与第 5 条。
  - 第 1 层只保留显式 `topicId`；删除 `lastRouteTopicId` 复用与索引字段，迁移时丢弃旧值。
  - `focusTopicId` 只作为第 2 层候选加 1 分；带「新开话题」信号时不加分、直接新建。
  - 没有主题主语的短追问返回 `route/profile-required`，不新建、不回落到焦点。
  - 新建主题要求 master 给出 `title`（≤ 24 码点）与 `scope`，缺少时返回 `route/profile-required`；截断标题只作为旧调用的兜底，改为词边界截断。
  - topic 预设加一句：与本主题 `scope` 明显无关的新工作，建议回 master 发起。
- 不在本步：「先判断后投递」的两步调用（`needs_choice`）、画像随交接更新、误投撤回。它们与 lab 路由器的「≥ 4 分且领先 ≥ 1」是同一条规则，由 V0.7 L4 统一实现；T1 记录写明这一承接。
- 不变量：删除 `route-last-route-fallback`、`route-last-route-misroute`、`route-title`、`route-created-topic-profile` 四条复现，同名检查恢复为 passing；`route-focus` 的描述与负向用例按新语义改写。
- 模型可见：预设与工具描述变化 → `npm run transcripts:record -- --decision <R8 记录> --reason ...`；`INV-ROUTE-1` 的 reach 含 model，跑 `npm run test:e2e:live` 的路由评测；没有 key 时该检查标 `blocked`，`INV-ROUTE-1` 保持 unverified，不写 holds。
- 提案 `routing-delivery-rules.md` 改写为 `implemented/`，`## Consequences` 写明阶段 2 由 V0.7 L4 承接。

### T4. R12 能力清单阶段 1a

参考：克隆 `r12` @ `ea62ea3`（基点 `dd5eb4f`），评审结论见 `wave1-prereviews.md` 的「R12 stage 1a」。

- 照搬的内容：
  - A1：`src/platform/capabilities.ts` 冻结的能力记录（`noticeChannel: false`、`mergeToMain`、`modelReviewer: 'manual'`、`queuedPromptCancel: true`）；预设与 `cowork_topic_report` 描述中依赖能力的句子由语句表渲染。
  - A2：守卫在全部能力组合下渲染每个预设与工具描述：能力为假时不出现承诺短语；点名的工具都已注册并对该角色开放；同一事件不由两条语句要求上报。
  - A3：master 专用的 `cowork:status` 段，每轮计算，≤ 1500 字符，内容不变时逐字节不变，读取失败显示「status unavailable」。
  - A4：同一主题 30 秒内摘要相同的 report 与 handoff 合并为一条 `topic-reported`；结果带 `noticed: false` 与 `duplicateOf`；store 格式不变。
- 要调整的：`mergeToMain` 在 T6 合并前为 false；预设与 `memory-prompt.ts` 按当前文件重做；工具 schema 超出预算时按 KI-49 提高上限并写理由，交给用户决定（S2 第 5 项），不靠缩短别的工具描述腾空间。
- 不在本步：工具结果的 `next` 字段（A6）、live 回放（A5）。V0.7 L8 在同一能力表上加新工具与 `TOOL_ACCESS`。
- 不变量：`master-no-unsolicited-followup` 复现删除，`preset-promises-match-tools` 恢复为 passing；`INV-NOISE-1` 的 `delivery-single-progress-record` 改为 passing，`progress-rows-per-delivery` 在 budget 通道重测（目标 1）。
- 模型可见：`transcripts:record` 带 R12 记录；`INV-COMM-1` 的 live 检查同 T3 的处理。
- 提案 `capability-consistent-presets.md` 改写为 `implemented/`。

### T5. R13 讨论串回复（条件步骤）

参考：分支 `origin/agent/redesign-r13-input-delivery` @ `8d89b96`，克隆 `r13-fix` @ `fd66750`；评审结论见 `wave1-prereviews.md` 的「#102 R13 stage 1」（pass）。

- 落地条件：在当前 `main` 上重做后，改动只涉及 §6.3 列出的文件，且一个会话内能完成。超出时不做，T1 记录改判为「并入 V0.7 L5」，在 L5 写明回复 id 归一与投递生命周期两项要求。
- 理由：旧 artifact 路径到 V0.7 L14 才退役，此前这个缺陷一直会吞掉用户消息；修复小，已有 seam 测试。
- 范围：R13 提案第 1 条（派发批次记录 `commentIds` 与只在内存的 `threadIds`；回复工具接受根 id 或线程内任意 id，归一到根 id 后校验；派发提示给出回复用的线程 id）；派发日志格式与面板 API 不变。
- 不在本步：统一的投递生命周期、超时与失败可见（提案第 2–4 条），由 V0.7 L5、L10 承接。
- 不变量：`artifact-reply-in-thread` 复现删除，同名 seam 检查恢复为 passing 并带负向控制。

### T6. R9 阶段 1：合并到 main 与首提交基线

无参考实现。依据 R9 提案第 4 条与 lab `merge-flow.ts`、`merge-permit.ts`（lab 的合并以「主题分支 HEAD 合并到 main、在 R5 锁内」为前提）。

- 范围：
  - 受保护分支规则改为「拒绝在 `main` 上直接提交」，不再拒绝合并到 `main`。
  - 合并到 `main` 的前置条件，任一不满足就拒绝并给出具体原因：
    - 主仓库当前检出 `main`；
    - 工作区干净；
    - 请求记录的 `headCommit` 仍是被合并分支的 HEAD；
    - 合并门禁通过（现行 `mergeGate` 不变）。
  - 冲突时 `git merge --abort`，`main` 不变，冲突文件列表投回主题。
  - 整个流程在 T2 的合并锁内执行。
  - 首提交：仓库只有一个提交时，评审基线允许空树，`baseFound` 视为真。
- 不在本步：主题创建时自动克隆、主题会话以克隆为工作目录、`direct-change` 知会卡片（R9 第 1、2、5、6 条），由 V0.7 L7 承接；验收门禁的归属（R4）按 D1。
- 不变量：
  - `INV-FLOW-1` 删除 `merge-main-refused`、`merge-on-main`、`review-initial-commit`、`review-initial-commit-e2e` 四条复现，`merge-on-main`（`keyless-e2e`，default 环境）改为 passing 并带 `fault` 控制；`review-shared-tree` 保留，owner `v0.7/L7`，因此 `INV-FLOW-1` 仍是 violated。
  - `INV-SAFE-1` 的 `merge-protected` 改写为「验收前不改 `main`；冲突时 `main` 不变」，并带负向控制。
- T4 的 `mergeToMain` 能力与对应语句在本步改为 true。
- `tests/e2e/**` 高敏感；跑 `npm run test:e2e`，`merge-on-main` 场景在 default 环境。

### M1. 变异测试方案与探针

在 `src/domains/routing/` 上对两种引擎做探针；数字、引擎选择与设计写进 [M1 决策](../../../.agents/notes/implemented/testing/2026-12-09-mutation-testing.md)（D3），派单卡见 [V06_HANDOFF.md](handoff/V06_HANDOFF.md)。

### M2. 变异测试运行器与门禁

`npm run test:mutation`、门禁图的 `mutation` 与 `mutation-full` 通道、`tools/mutation-baseline.json` 与 `check:self-test` 反例；交付清单与取舍见 [M1 决策](../../../.agents/notes/implemented/testing/2026-12-09-mutation-testing.md)的 Consequences，派单卡见 [V06_HANDOFF.md](handoff/V06_HANDOFF.md)。

### M3a. 存活变异处理：高风险 domain

- 在 T2–T6 全部合并后全量运行一次，作为基线。
- 处理 `src/domains/{isolation,review,routing,requests}/**` 与 `src/store/**` 的存活变异：
  - 能写出有意义断言的：补测试杀死它。新测试断言用户可见的行为，不断言实现细节。
  - 等价变异：登记 `fingerprint` 与理由。
  - 是死代码的：删除代码。
- 生成「不变量归属文件」清单写进基线文件；之后把这些文件上的 `mutation`（按改动）门禁改为阻断，全量门禁对这些文件按分数下限阻断。
- 发布报告加按不变量的变异分数段（只报告）。
- 超出单会话上下文时按轮换规则换会话，仍是一个 PR。

### M4、M5、M3c. 变异测试的判定标准

M3a 后先立标准、再复核：M4 把测试规则拆到 `tests/`，M5 统一 timeout 与等价口径，M3c 按新标准复核 M3a 范围。各步的目标、输入与完成检查见 [V06_HANDOFF.md](handoff/V06_HANDOFF.md) 的派单卡与 §8。

### M3b. 存活变异处理：其余 domain

处理其余 domain 的存活变异，规则同 M3a；范围与完成检查见 [V06_HANDOFF.md](handoff/V06_HANDOFF.md) 的 M3b 卡。


### M6、M7. 变异引擎缓存与两机分片

M6 只改引擎，不碰 CI；M7 接入 heavy 通道与两机 nightly，前提是 macbook 已注册为 self-hosted runner。设计见 [incremental-and-sharding.md](design/mutation/incremental-and-sharding.md)，派单卡见 [V06_HANDOFF.md](handoff/V06_HANDOFF.md)。

### X0. lab 验收与问题收集

按 §4.5 由用户主导：运行 lab demo、审待 Review 的功能点、把需要改后端的问题登记为 lab issue；执行会话按 issue 在 lab 修复，lab 的轻流程。产物是 issue 清单与关闭证据，以及 lab `npm run check`、`npm run e2e` 全绿。X0 结束后停止加新功能。

### X1. lab 冻结前整改

按 §4.5 在 lab 仓库进行，lab 的轻流程（不走 PR 评审，Claude 在阶段关口看证据），分两段：

1. 改名段：第 2 项（术语改名与协议 `2.0.0`），同步界面、用例与截图基线，`npm run check` 与 `npm run e2e` 全绿后结束本段。
2. 其余段：第 3–8 项（第 7 项在 M2 合并后），最后第 9 项打标签。

产物是 `freeze/v0.7` 标签与 lab 交接文档中的冻结说明。

### X2. V0.7 计划修订

只改文档。逐项修改 [V0.7 计划](../v0.7/PLAN.md)：

1. 文首「关系」与「来源」：写明 V0.6 已交付；lab 来源改为 `freeze/v0.7` 标签与对应提交；本仓库基线改为 X2 当时的 `main`。
2. §2.1 基线表：lab 的规则用例数、e2e 用例数与截图数按冻结标签重计。
3. §6.1 前置依赖：改写为「V0.6 出口」一张表（V0.6 最后一个 PR 已合并且 `main` 绿；X1 冻结标签存在；T2、T6 已合并；`mutation` 门禁在门禁图中；KI-95 有计划）；删除「V0.5、V0.6 尚未成文」的段落；KI-91 已在 V0.5 C3 关闭，从条件中去掉。
4. L0：删去已移到 X1 的 lab 整改，只留前置核对、宿主探针与迁回决策记录；P6 的问题改为「T2、T6 的合并锁与合并到 main 能否直接作为 `MergeHost` 的实现」。
5. 在各 L 步骤加 R 系列承接项（来自 T1 记录）：

   | L 步骤 | 承接的 R 要求 |
   |---|---|
   | L4 | R8 阶段 2（先判断后投递、`needs_choice`）与 lab 路由器统一为一份 |
   | L5 | R13 未在 T5 落地的部分；投递生命周期 |
   | L6 | R2：幂等投递键（KI-23）、外部改写检测（`INV-STATE-1`）、迁移报告写成事件（KI-19） |
   | L7 | R9 阶段 2：每主题一个克隆与分支、主题会话以克隆为工作目录、`direct-change` 知会；`MergeHost` 用 T2 的锁 |
   | L8 | R3 的角色工具隔离（`INV-COST-1`）；在 T4 的能力表上加新工具；R12 的 `next` 字段 |
   | L10 | R7 的压缩与 sourcemap 开关；R10 面板操作以用户身份执行与错误码中文映射；R11 的 SSE、断线降级与 2 秒预算 |
   | L14 | `INV-FLOW-2`、`INV-FLOW-3` 由新层不变量取代的对应表；KI-74、KI-75 的关闭 |

6. §4.5 不变量：新增不变量的 `unit` 检查同时受 `mutation` 门禁约束；迁入的 domain 自动进入变异范围。
7. §9 最终检查集加 `npm run test:mutation`。
8. KI-95 行写出计划：取得第二个 dsh 版本的方式与时间点，以及在此之前 V0.7 L13 如何写明覆盖的宿主版本。

### X3. V0.6 验收与交接

- 逐条核对 §3 G1–G6，结果写进收尾记录（`npm run closeout:record`，`node tools/closeout-verify.mjs --record <path> --head <sha>` 通过）。
- 逐条核对修订后的 V0.7 §6.1；有不成立的条件就停下问用户，不开 V0.7。
- `docs/plan/README.md`：V0.6 标为已交付，V0.7 标为当前；本计划文档状态行改为已交付。

## 8. 每一步的执行协议

沿用 [V0.5 计划 §7](../v0.5/PLAN.md#7-每一步的执行协议) 与 [agent-teams.md](../../agent-teams.md)，加以下几条：

1. 派单用 [阶段模板](../../../.agents/skills/dispatcher-sessions/assets/stages/TEMPLATE.md)，各步的派单卡在 [V06_HANDOFF.md](handoff/V06_HANDOFF.md)。
2. 用参考代码的步骤（T2–T5）按 §4.3 执行，PR 描述写取舍。
3. 改不变量的步骤先让检查变红（或复现变绿），再修，红→绿过程写进 PR。
4. 模型可见的改动（预设、工具描述、工具 schema）必须 `transcripts:record` 带决策记录；live 不可用时写 `blocked`，不写通过。
5. 遗留问题当步解决；解决不了的登记 KNOWN_ISSUES，归属写到 V0.6 步骤或 V0.7 L 步骤。

## 9. 决策记录

记录格式与生命周期按 [.agents/notes/README.md](../../../.agents/notes/README.md)。

| 编号 | 事项 | 类别 | 步骤 | 与已有记录的关系 |
|---|---|---|---|---|
| N6-1 | R 系列去留与不变量 owner 新格式 | process | T1 | 取代 REDESIGN_HANDOFF 中「R2–R13 暂停待重新基线化」的安排 |
| N6-2 | 跨进程合并锁 | architecture | T2 | 提案 `cross-process-merge-queue.md` 改写为 implemented |
| N6-3 | 路由阶段 1 | architecture | T3 | 提案 `routing-delivery-rules.md` 改写为 implemented，阶段 2 指向 V0.7 L4 |
| N6-4 | 能力清单与 master 状态段 | architecture | T4 | 提案 `capability-consistent-presets.md` 改写为 implemented |
| N6-5 | 讨论串回复 id 归一 | bug-fix | T5 | 提案 `user-input-delivery-contract.md` 改写为 implemented（第 1 条），其余指向 V0.7 |
| N6-6 | 合并到 main 与首提交基线 | architecture | T6 | 提案 `topic-branch-merge-to-main.md` 改写为 implemented（阶段 1），阶段 2 指向 V0.7 L7 |
| N6-7 | 变异测试 | testing | M1、M2 | M1 写 proposed，M2 改写为 implemented；M3a、M3b 只更新事实 |
| N6-8 | 完全授权模式加固：执行会话硬拒绝、审批不能自批、权限审计、自动合并规则 | architecture | S2 | 补充 V0.5 N5-4（执行点拦截） |
| N6-9 | 变异 timeout 复核与等价类别 | testing | M5 | 替换 N6-7 的分数口径与棘轮执行方式 |
| N6-10 | 变异结果缓存与两机 nightly | testing | M6、M7 | 由 M6 的设计记录改写；补充 N6-7、N6-9 |

S1、X0–X3 默认不记。

## 10. 最终检查集

X3 时在 heavy Mac 上运行并记录：

```sh
npm run check
npm run check:self-test
npm run gates -- record
npm run test:mutation
npm run verify:evidence
npm run verify:release
npm run invariant-delta -- --base <V0.6 起点 da901d2>
npm run change-scope -- --base <verified-base>
```

`verify:release` 预期仍因 critical / high 未全部 holds 而失败；记录失败项，确认每一项的 owner 都是 V0.7 的步骤。缺失宿主、Chromium、key 或任何阻塞通道时写 `blocked`，不写通过。

## 11. 失败模式、风险与回滚

| 风险 | 处理 |
|---|---|
| 参考代码与当前 `main` 差距太大，重做超出一个会话 | 按 §1 第 4 问改判为并入 V0.7；T1 记录追加改判理由 |
| owner 新格式破坏既有守卫或证据 | T1 只改 owner，`invariant-delta` 应只有 owner 变化；回滚为整个 PR 回退 |
| 合并锁误阻塞（pid 复用、锁文件残留） | 超时错误带持锁 pid 与锁路径；KNOWN_ISSUES 写人工清理步骤；`lockWaitMs` 可配置 |
| 允许合并到 `main` 后误改用户工作 | 前置条件逐条拒绝；冲突 `--abort`；`INV-SAFE-1` 的负向控制证明冲突时 `main` 不变 |
| 变异测试太慢，PR 等待变长 | PR 只跑改动行；全量放 `nightly`；时长超 §4.4 的上限时缩小算子集或改选方案 B，不用跳过来换绿 |
| 等价变异登记被滥用 | 登记必须写理由，评审逐条看；数量计入发布报告；按棘轮规则只减不增 |
| lab 冻结后仍在加功能 | D5 生效后 lab 的提交只允许 §4.5 的整改与 bug 修复；X2 核对冻结标签之后的提交 |
| S2 的硬拒绝误拦正常操作 | 拒绝信息给出原因与替代；规则按命令片段匹配，误拦登记为 S2 缺陷并加反例，不整体关闭 |
| T4 与 T3 都改预设，transcripts 冲突 | 合并顺序 T3 → T4，T4 在 T3 之后重录 transcripts |

每一步可单独 revert。T2 回滚恢复进程内串行（KI-26 重新打开）；T6 回滚恢复「拒绝合并到 main」，`INV-FLOW-1` 的复现恢复。

## 12. 明确假设与决定点

假设：

- V0.5 的 K1–K8、C1–C6 已合并，`main` @ `da901d2` 绿；调度会话与执行会话按 V0.5 的编排资产运行。
- heavy Mac 具备 `dsh`、Chromium 与 live key；缺 key 时 T3、T4 的 live 检查为 `blocked`。
- 宿主版本仍是 0.2.1-rc.2（KI-95）；本版不发版。

决定点（开工前或对应步骤开工前由用户确认；括号内为默认）：

| 编号 | 问题 | 默认 | 何时需要 |
|---|---|---|---|
| D1 | R4「合并门禁只承认用户的 pass」是否被 lab 合并许可（低风险主题在锁内自行合并、高风险交给用户）取代 | **已定（2026-12-09）**：取代；旧路径在 V0.7 L14 之前行为不变 | — |
| D2 | T5（R13 讨论串回复）是否做 | 按 §7 T5 的落地条件判断 | T1 |
| D3 | 变异测试引擎 | **已定（2026-12-09）**：方案 A 自有引擎；M1 数字触发 §4.4 的切换条件时改 B | — |
| D4 | 变异门禁何时阻断 | M3a 合并后，只对不变量归属文件阻断按改动行的运行 | M2 开工前 |
| D5 | lab 停止加新功能的生效日 | **已定（2026-12-09）**：X0 结束即生效；X0 由用户先验收 lab demo、提出后端 issue | — |
| D6 | 第一波 PR 与远程分支、本地克隆的处理 | PR 关闭并留评论；远程分支删除；克隆保留到 V0.6 结束后由用户清理 | T1 合并后 |
| D7 | 变异 timeout 与等价口径 | **已定（2026-12-10）**：复核后仍超时才算发现；等价分三类；M5 前不重跑全量 | — |
| D8 | 变异 nightly 在哪里、怎么跑 | **已定（2026-12-12）**：mac-mini 与 macbook 两台 self-hosted runner 分片，每晚 PST 02:00–06:00 冷全量；不用托管 runner | — |
| D9 | 是否重开 `MUTATION_GATES_ENABLED` | **已定（2026-12-12）**：M3b 合并后重开；门禁在 `pr`、`record`、`heavy` 阻断，开关保留（一行可关） | — |
