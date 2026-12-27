# 核心重构（R0–R13 与验证框架）总交接

- 日期：2026-11-30
- 基线：`main` `0252a18`（v0.2.1 内部测试版发布准备合并后）
- 执行方式：在 DSH 中逐步执行，每步一个工作流、一个 `agent/redesign-<步骤>-<slug>` 分支、一个 PR；低敏感步骤按授权例外合并后直接进入下一步，高敏感改动、阻塞问题或无法如实通过的门禁停下等用户（见「自动执行规则」）
- 相关规则：[AGENTS.md](../../../../AGENTS.md)、[决策记录规则](../../../../.agents/notes/README.md)、[testing.md](../../../testing.md)、[tools/workflow.json](../../../../tools/workflow.json)

本文件只规定顺序、依赖、通用执行规则和停点。每一步要做什么、怎样才算完成，以对应的决策记录提案为准；不要在这里复述它们的内容。

> **2026-12-01 superseded：** 验证安排已由 [PLAN-V0.3](../PLAN.md) 取代。F、R1 不再执行；R2–R13 暂停，直到各自按 PLAN-V0.3 重新基线化。旧提案、draft 和分支不合并进新工作流；本文件保留 R0 与后续产品讨论的历史。
>
> **2026-12-09 superseded：** R1–R13、F2、F3、F5 的去留已由 V0.6 T1 裁决，见 [R 系列去留与不变量归属](../../../../.agents/notes/implemented/process/2026-12-09-redesign-series-disposition.md)；下表的提案链接随之指向 `rejected/` 或保留在 `proposed/`。

## 目标

把「需求 → 主题 → 隔离执行 → 评审 → 合并决定」这条闭环，变成一个可以脱离宿主验证、能经受重启和并发的核心，同时降低每次改动的流程成本。产品范围基本不变，只有一处有意的原则调整：按用户 2026-11-30 的决定，插件在用户验收通过并明确发起后，可以把主题分支合并到 `main`（R9）；合并仍不是自动的，冲突时中止合并、保持 `main` 不变。「数据留在仓库内」不变。

## 步骤与依据

| 步骤 | 内容 | 依据 | 详细交接 |
|---|---|---|---|
| R0 | 宿主与沙箱探针 | 无决策记录；结论写进结果文档，并按需修改 R1、R3、R4、R5、R7、R8、R9 提案 | [REDESIGN_R0_PROBE_HANDOFF.md](./REDESIGN_R0_PROBE_HANDOFF.md) |
| F | 以产品不变量为先的验证框架：不变量目录、真实默认环境、接缝检查、live 回放、发现回流 | [testing 提案](../../../../.agents/notes/implemented/testing/2026-12-01-verification-contract.md) | R0 完成后编写；R1 是它的第 1、2 阶段 |
| R1 | 核心闭环验收矩阵 | [testing 提案](../../../../.agents/notes/implemented/process/2026-12-09-redesign-series-disposition.md) | [REDESIGN_R1_ACCEPTANCE_HANDOFF.md](./REDESIGN_R1_ACCEPTANCE_HANDOFF.md) |
| R2 | 事件日志作为事实来源 | [architecture 提案](../../../../.agents/notes/implemented/process/2026-12-09-redesign-series-disposition.md) | R1 完成后编写 |
| R3 | 宿主无关核心、宿主端口、CLI | [architecture 提案](../../../../.agents/notes/implemented/process/2026-12-09-redesign-series-disposition.md) | R2 第 2 阶段后编写 |
| R4 | 用户验收门禁与手动 AI 复核 | [architecture 提案](../../../../.agents/notes/implemented/process/2026-12-09-redesign-series-disposition.md) | R0、R1 完成后编写 |
| R5 | 跨进程合并锁 | [architecture 提案](../../../../.agents/notes/implemented/architecture/2026-11-30-cross-process-merge-queue.md) | R1 完成后编写 |
| R6 | 证据与版本号解绑、heavy 按宿主集成面收窄 | [process 提案](../../../../.agents/notes/implemented/process/2026-11-30-risk-tiered-gates.md) | R1 完成后编写 |
| R7 | client bundle 压缩与按需加载 | [simplification 提案](../../../../.agents/notes/implemented/process/2026-12-09-redesign-series-disposition.md) | R0 完成后编写 |
| R8 | 路由先判断后投递，去掉「最近一次路由」 | [architecture 提案](../../../../.agents/notes/implemented/architecture/2026-11-30-routing-delivery-rules.md) | R1 完成后编写 |
| R9 | 每个主题一个独立分支，验收后合并到 main | [architecture 提案](../../../../.agents/notes/implemented/architecture/2026-11-30-topic-branch-merge-to-main.md) | R0、R1 完成后编写 |
| R10 | 面板操作以用户身份执行 | [architecture 提案](../../../../.agents/notes/implemented/process/2026-12-09-redesign-series-disposition.md) | F 完成后编写 |
| R11 | 面板的主题和收件箱自动更新 | [feature 提案](../../../../.agents/notes/implemented/process/2026-12-09-redesign-series-disposition.md) | F 完成后编写 |
| R12 | 预设由能力清单生成，master 每轮看到权威状态 | [architecture 提案](../../../../.agents/notes/implemented/architecture/2026-11-30-capability-consistent-presets.md) | R9 完成后编写 |
| R13 | 用户输入的投递契约（含讨论串回复修复） | [bug-fix 记录](../../../../.agents/notes/implemented/bug-fix/2026-11-30-user-input-delivery-contract.md) | F 完成后编写 |

## 顺序与依赖

```mermaid
flowchart LR
  R0[R0 探针] --> F[F 验证框架]
  F --> R1[R1 验收矩阵]
  R1 --> R6[R6 门禁]
  R1 --> R8[R8 路由]
  R0 --> R9[R9 主题分支]
  R1 --> R9
  R9 --> R4[R4 用户验收]
  R5[R5 合并锁] --> R9
  R1 --> R2[R2 事件日志]
  R2 --> R3[R3 核心与 CLI]
  R0 --> R7[R7 bundle]
  F --> R10[R10 面板身份]
  F --> R13[R13 投递契约]
  F --> R11[R11 面板更新]
  R9 --> R12[R12 能力一致的预设]
  R2 -. 事件来源 .-> R11
```

建议的执行顺序：R0 → F（含 R1）→ R6 → R8 → R13 → R10 → R5 → R9 → R4 → R12 → R11 → R2 → R3 → R7。

- **F 放在所有修复之前**：先把「系统对用户承诺了什么」登记成不变量，并如实标出哪些已被违反；之后每个修复步骤都以让对应不变量转为 `holds` 作为验收。F 只建立框架和检查，不修复行为。
- **R6 紧随其后**：后面每一步都要付流程成本，先降下来。
- **R8、R9、R4 是用户能直接感受到的闭环问题**（误投、无法合并、评审挂起），排在基础设施之前。
- **R13、R10 紧跟 R8**：用户消息被吞（讨论串回复）和卡片无法处理是最直接的体验缺陷，改动也最局部。
- **R12 跟在 R9、R4 之后**：预设要描述的合并和验收规则，在这两步之后才稳定；能力清单可以先建，句子最后定稿。
- **R11 可以先用 store 写入作为事件来源**，R2 落地后再切换到事件日志。
- **R5 先于 R9**：R9 开始由插件合并到 `main`，合并必须在跨进程锁内进行。
- **R4 跟在 R9 之后**：验收的对象是主题分支，R4 第 1 阶段（门禁改为用户结论）也可以与 R9 并行。R4 的检查附件和手动复核（第 3、4 阶段）可以等 R3 的 `fs-port`。
- **R2 先于 R3**：CLI 读的是事件视图，不需要先读 `index.json`、后面再改。
- **R7 与其他步骤没有代码耦合**，可以在任何两步之间插入。

## 每一步的通用规则

1. **开工前**：读这一步的决策记录提案和详细交接；确认 `main` 的最新提交，按 [pre-push-checks](../../../../.agents/skills/pre-push-checks/SKILL.md) 的要求运行 `npm run change-scope -- --base <verified-base>`。
2. **提案是可以修改的。** 执行中发现提案里的事实不成立（例如探针推翻了某个假设），就在同一个 PR 中修改提案，并在 PR 描述里说明修改了什么、依据是什么。提案落地之后就不能再改。
3. **落地即改写。** 交付这一步的 PR 同时把提案移到 `.agents/notes/implemented/<class>/`，并按 [决策记录规则](../../../../.agents/notes/README.md) 第 4 条改写（`## Proposal` → `## Decision`，验收条目 id 保留在 `## Testing` 中）。
4. **结果文档。** 每一步交付时写 `docs/plan/v0.3/handoff/REDESIGN_R<N>_RESULT.md`（探针等带主题后缀的步骤按该步交接写明的文件名）：实际做了什么、哪些验收条目由哪条命令证明、哪些没有运行以及原因、对后续步骤有什么影响。同时在 [docs/plan/README.md](../../README.md) 中登记。
5. **已知问题同步。** 一步交付后，被关闭的 KI 从 [KNOWN_ISSUES.md](../../../KNOWN_ISSUES.md) 中删除，证据写进结果文档；部分缓解的 KI 更新状态列。
6. **检查。** 按 [AGENTS.md](../../../../AGENTS.md)「Run relevant checks locally」中改动面对应的命令运行，只报告真正运行过的命令。PR 打开后启动独立评审；有新提交，就需要新的评审结论。
7. **停点。** 低敏感步骤的 PR 按授权例外合并后，在 PR 或结果文档中记录结果文档链接和下一步建议，直接进入下一步，不等待确认。高敏感改动、阻塞性问题、门禁无法如实通过时停下，向用户汇报并等待。

## 自动执行规则（2026-11-30 用户授权）

本节规定由编排方（Claude，经宿主 web profile 驱动）自动执行每一步时的规则。停点按「每一步的通用规则」第 7 条：低敏感步骤合并后直接进入下一步；高敏感改动、阻塞性问题、门禁无法如实通过时停下等用户。

- **一步一个会话。** 每一步（以及一步内的每个交付阶段）在 dsh-cowork 工作区新建一个会话，不复用旧会话，避免超长上下文。
  - 预设：`cordis`（创造模式）。
  - 主会话模型：`deepseek-flash`，推理等级 max。
  - 主评审子代理模型：`deepseek-v4-pro`，推理等级 high。
- **评审。** 每个 PR 由主评审子代理评审。重大改动（高敏感范围、流程或门禁规则、跨多个面的改动）另需一次独立的第二意见评审。`review-verdict:v2` 的 model 字段记录主评审模型，第二意见写在评审正文中。每个任务最多 3 轮评审；3 轮后仍有未关闭的问题，会话停下，交给用户的编排方（Claude）修复。
- **主会话加子代理。** 开发、独立评审、CI 跟进都由主会话和它的子代理完成。非必要不使用 AgentTeams：它换来更严格的审查，但 token 消耗成倍增加。
- **时间窗口。** 优先在 DeepSeek 计费的非峰值时段启动新的步骤。峰值时段是北京时间工作日 09:00–12:00 和 14:00–18:00；周末全天都是非峰值。峰值时段不启动新的步骤；已经在运行的步骤，跑到它最近的停点后再暂停。
- **Git。** 每一步从最新的 `main` 建 `agent/redesign-<步骤>-<slug>` 分支，提交、push，并按 [pr-description](../../../../.agents/skills/pr-description/SKILL.md) 开 PR。
- **合并。** 按 [AGENTS.md](../../../../AGENTS.md)「Manual merge」记载的授权例外执行；不符合例外的情况停下来等用户审核。例外不引入 auto-merge 机制，产品自身的主题分支合并行为不变（见「目标」）。
- **高敏感改动。** 满足以下任一条即属于高敏感：
  1. 改变存储格式或迁移（`src/store/schema.ts`、`src/store/migration.ts`、事件日志格式）；
  2. 改变合并、分支或对 `main` 的写入（`src/domains/isolation/**`、`src/tools/isolation.ts`）；
  3. 改变鉴权或成员校验（`src/panel/api.ts`、`src/panel/inbox-api.ts` 中的检查，以及 `src/domains/requests/authorization-decision.ts`）；
  4. 放宽或删除任何门禁、检查、断言的实现或规则（`.github/**`、`scripts/ci/**`、`scripts/evidence/**`、`scripts/review/**`、`tools/**`、`tests/guards/**`、`tests/e2e/**` 中的删除或放宽）；新增检查不算放宽；
  5. 发布与打包（`package.json` 的 `version`、`scripts/release/**`、`.github/workflows/release.yml`）。
  6. 改动合并授权、评审、门禁或流程规则本身，按整个路径计：`AGENTS.md`、`docs/plan/v0.3/handoff/REDESIGN_HANDOFF.md`、`.agents/skills/**`（整目录按保守口径计入，含同目录的写作/UI 类技能）、`docs/github-workflow.md`、`docs/agent-teams.md`、`docs/testing.md`、`docs/heavy-run.md`、`docs/plan/v0.2/design/github-flow/**`，以及本高敏感清单本身；此类 PR 必须由用户逐次批准，不得按授权例外合并。引入本例外的 PR #93 本身由用户手动合并。

  按这个定义，R2 的第 4、5 阶段、R5、R6、R9、R10 以及 R4 的门禁部分，预计需要用户审核。
- **监控。** 编排方定时检查会话状态和宿主响应。宿主接口持续 60 秒没有响应，或者页面卡死时，视为宿主内存溢出：重启 web profile 后，在新会话中从该步骤最近的停点继续，并在 PR 或结果文档中记录这次中断。
- **汇报。** 发现问题及时汇报。低敏感步骤合并后直接进入下一步；遇到阻塞性问题（门禁无法如实通过、探针推翻了某个提案的核心前提、高敏感改动等待审核）时停下，等待用户审核。

## 何时整体停止

出现以下任一情况，停止当前步骤，并向用户说明原因，不要自行调整方向：

- 某个门禁在如实的证据下无法通过（按 AGENTS.md「Closing the gate」处理）。
- R0 的结论推翻了某个提案的核心前提，并且无法通过修改提案来挽回。例如宿主既不允许子目录作为工作区，也不限制 bash 的写入范围，R4 第 6 点（手动复核在一次性 checkout 中运行）就无法实现。
- 一步的实际改动范围明显超出提案的 `## Delivery stages`（例如 R3 需要移动目录才能成立）。

## 开放问题（需要用户决定）

- **范围的归宿。** 按 AGENTS.md 规则，产品范围和里程碑由 PLAN 承载。本次重构不新增产品范围，所以暂时以本交接和十四条提案作为依据。如果需要新的 PLAN（例如 `docs/plan/v0.3/PLAN.md`），要同步更新 [publish.json](../../../../tools/publish.json) 和 [kinds.json](../../../../tools/kinds.json)，并在 R1 开始前完成。
- **个人主页项目的观察记录。** 从数据和日志中能看到的部分，已经整理在 [REDESIGN_R1_HOMEPAGE_RECON.md](./REDESIGN_R1_HOMEPAGE_RECON.md)。界面、交互和性能方面的问题，等真实宿主测试后再补充到同一份记录中。
