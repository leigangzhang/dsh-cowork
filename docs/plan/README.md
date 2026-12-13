# 计划与记录索引

当前版本：V0.7（进行中）→ [plan/v0.7/PLAN.md](v0.7/PLAN.md)；L0 的前置核对与探针结论见 [L0_PREREQ_HANDOFF.md](v0.7/handoff/L0_PREREQ_HANDOFF.md)，迁回决策见 [决策记录](../../.agents/notes/proposed/architecture/2026-12-13-super-agent-migration.md)，设计文档见 [设计索引](v0.7/design/README.md)。

版本目录收纳该版的计划、契约、设计过程与交接记录；版本结束后冻结，不再作为当前权威。下面是各版本的入口与历史记录索引。

| 版本 | 状态 | 计划 | 契约 |
|---|---|---|---|
| V0.7 | 当前 | [PLAN.md](v0.7/PLAN.md) | — |
| V0.6 | 已交付 | [PLAN.md](v0.6/PLAN.md) | — |
| V0.5 | 已交付 | [PLAN.md](v0.5/PLAN.md) | [contract.md](v0.5/contract.md) |
| V0.4 | 已交付 | [PLAN.md](v0.4/PLAN.md) | — |
| V0.3 | 已交付 | [PLAN.md](v0.3/PLAN.md) | — |
| V0.2 | 已交付 | [PLAN.md](v0.2/PLAN.md) | — |
| V0.1 | 已交付 | [PLAN.md](v0.1/PLAN.md) | — |

## V0.5 收尾记录（G1–G6，2026-12-08）

V0.5 的 C6 收尾记录在 PR [#157](https://github.com/leigangzhang/dsh-cowork/pull/157) 正文；G1–G6 的对应记录如下。

| 完成标准 | 收尾记录 |
|---|---|
| G1 一处归属与分层加载 | K1 见 PR [#144](https://github.com/leigangzhang/dsh-cowork/pull/144)，K2 见 PR [#145](https://github.com/leigangzhang/dsh-cowork/pull/145)；N5-1 未单独立决策记录 |
| G2 编排资产进仓 | [编排资产进仓](../../.agents/notes/implemented/process/2026-12-07-orchestration-assets-in-repo.md)（N5-3，PR #148） |
| G3 执行点拦截 | [三种运行模式与上下文上限](../../.agents/notes/implemented/process/2026-12-07-three-run-modes-and-context-cap.md)（N5-2）、[执行点拦截](../../.agents/notes/implemented/architecture/2026-12-07-execution-point-interception.md)（N5-4，PR #152）；16 条过程契约的负向用例见 C6 记录 |
| G4 记录可回查 | [记录闸门](../../.agents/notes/implemented/testing/2026-12-07-record-gates.md)（N5-5，PR #150） |
| G5 流水线与发版前 | [fallow 进门禁图](../../.agents/notes/implemented/testing/2026-12-08-fallow-gate-graph.md)（N5-7，PR #153）；C3 的样本见 [KI-94](../KNOWN_ISSUES.md)；N5-6（C1）未单独立决策记录 |
| G6 验收运行 | C6 记录见 PR [#157](https://github.com/leigangzhang/dsh-cowork/pull/157)：功能与规则通过，G6 的上下文轮换与上限未达标；V0.5 §8.2 规定 C6 默认不记 |

本索引保存 handoff、result 和 recon 记录；下面的表按功能与阶段列出它们。

## 功能交接

| 范围 | 记录 |
|---|---|
| 主题页 v2 前后端实现 | [TOPIC_PAGE_HANDOFF.md](./v0.2/handoff/TOPIC_PAGE_HANDOFF.md) |
| 右侧栏收件箱实现 | [TOPIC_INBOX_HANDOFF.md](./v0.2/handoff/TOPIC_INBOX_HANDOFF.md) |
| 工作项页前后端实现（阶段 0–5 已交付） | [WORK_ITEM_HANDOFF.md](./v0.2/handoff/WORK_ITEM_HANDOFF.md) · [WORK_ITEM_RESULT.md](./v0.2/handoff/WORK_ITEM_RESULT.md) |

## V0.6 去留、变异测试与过渡（S1、T1–T6、M1–M3、X1–X3，2026-12-09）

| 范围 | 记录 |
|---|---|
| 状态快照、派单顺序与每步派单卡 | [V06_HANDOFF.md](./v0.6/handoff/V06_HANDOFF.md) |

## V0.4 工程步骤（E1–E16，2026-12-03）

V0.4 的步骤与波次由 [PLAN-V0.4](./v0.4/PLAN.md) 拥有。R1 起不再按步写交接/结果对：任务契约写在会话提示或团队任务里，合并顺序以 PLAN-V0.4 §6.2 为准，交付度量写入[降载期交接](./v0.4/handoff/ENGINEERING_REDUCED_LOAD_HANDOFF.md)的 `## 交付台账`，遗留问题登记 [KNOWN_ISSUES](../KNOWN_ISSUES.md)。下表既有文件保留为历史；[tools/workflow.json](../../tools/workflow.json) 的 `required-sections` 只校验已存在的 `ENGINEERING_E*` 文件，不要求为新步骤新增文件。

| 范围 | 记录 |
|---|---|
| W1 E1 交付协议 v2 | [交接](./v0.4/handoff/ENGINEERING_E1_HANDOFF.md) · [结果](./v0.4/handoff/ENGINEERING_E1_RESULT.md) |
| W1 E8 数字棘轮 | [交接](./v0.4/handoff/ENGINEERING_E8_HANDOFF.md) · [结果](./v0.4/handoff/ENGINEERING_E8_RESULT.md) |
| W1 E3 拆分通道命令 | [交接](./v0.4/handoff/ENGINEERING_E3_HANDOFF.md) · [结果](./v0.4/handoff/ENGINEERING_E3_RESULT.md) |
| W1 复盘与降载期（R0–R2、E13 要点） | [降载期交接](./v0.4/handoff/ENGINEERING_REDUCED_LOAD_HANDOFF.md) |
| W1b E13 AgentTeam 交付经济性 | [交接](./v0.4/handoff/ENGINEERING_E13_HANDOFF.md) · [结果](./v0.4/handoff/ENGINEERING_E13_RESULT.md) |
| W1b E14 重负载锁与预算稳健性 | [交接](./v0.4/handoff/ENGINEERING_E14_HANDOFF.md) · [结果](./v0.4/handoff/ENGINEERING_E14_RESULT.md) |
| W2 E2 评审标记生成与诊断 | [交接](./v0.4/handoff/ENGINEERING_E2_HANDOFF.md) · [结果](./v0.4/handoff/ENGINEERING_E2_RESULT.md) |
| W2 E4 门禁图与调度器 | [交接](./v0.4/handoff/ENGINEERING_E4_HANDOFF.md) · [结果](./v0.4/handoff/ENGINEERING_E4_RESULT.md) |
| W3 E15 W2 复盘修订 | [交接](./v0.4/handoff/ENGINEERING_E15_HANDOFF.md) · [结果](./v0.4/handoff/ENGINEERING_E15_RESULT.md) |
| W3 E12 复盘与失败分类 | [交接](./v0.4/handoff/ENGINEERING_E12_HANDOFF.md) · [结果](./v0.4/handoff/ENGINEERING_E12_RESULT.md) |
| W3 E9 worktree 本地 git 钩子 | [交接](./v0.4/handoff/ENGINEERING_E9_HANDOFF.md) · [结果](./v0.4/handoff/ENGINEERING_E9_RESULT.md) |
| W3 E5 收拢清单 | [交接](./v0.4/handoff/ENGINEERING_E5_HANDOFF.md) · [结果](./v0.4/handoff/ENGINEERING_E5_RESULT.md) |
| R1 前置 E16 R1 前置修订 | [交接](./v0.4/handoff/ENGINEERING_E16_HANDOFF.md) · [结果](./v0.4/handoff/ENGINEERING_E16_RESULT.md) |

## 验证框架（V0.3，2026-12-01）

| 范围 | 记录 |
|---|---|
| 不变量优先验证框架的目标、阶段与完成标准 | [PLAN-V0.3.md](./v0.3/PLAN.md) |
| V1 验证契约与旧计划退场 | [VERIFICATION_V1_HANDOFF.md](./v0.3/handoff/VERIFICATION_V1_HANDOFF.md) · [结果](./v0.3/handoff/VERIFICATION_V1_RESULT.md) |
| V1 决策：可执行的不变量验证契约 | [2026-12-01-verification-contract](../../.agents/notes/implemented/testing/2026-12-01-verification-contract.md) |
| V2 真实环境与可重启宿主 | [VERIFICATION_V2_HANDOFF.md](./v0.3/handoff/VERIFICATION_V2_HANDOFF.md) · [结果](./v0.3/handoff/VERIFICATION_V2_RESULT.md) |
| V2 决策：真实默认环境与可重启宿主 | [2026-12-01-real-environments-and-restart](../../.agents/notes/implemented/testing/2026-12-01-real-environments-and-restart.md) |
| V3 证据生命周期与失败证明 | [VERIFICATION_V3_HANDOFF.md](./v0.3/handoff/VERIFICATION_V3_HANDOFF.md) · [结果](./v0.3/handoff/VERIFICATION_V3_RESULT.md) · [决策](../../.agents/notes/implemented/testing/2026-12-01-evidence-lifecycle-and-failure-proof.md) |
| V4 接缝、transcript 与状态模型 | [VERIFICATION_V4_HANDOFF.md](./v0.3/handoff/VERIFICATION_V4_HANDOFF.md) · [VERIFICATION_V4_RESULT.md](./v0.3/handoff/VERIFICATION_V4_RESULT.md) · [决策记录](../../.agents/notes/implemented/testing/2026-12-01-seams-transcripts-state-models.md) |
| V5 核心产品旅程 | [VERIFICATION_V5_HANDOFF.md](./v0.3/handoff/VERIFICATION_V5_HANDOFF.md) · [VERIFICATION_V5_RESULT.md](./v0.3/handoff/VERIFICATION_V5_RESULT.md) · [决策](../../.agents/notes/implemented/testing/2026-12-02-core-product-journeys.md) |
| V6 恢复与并发旅程 | [VERIFICATION_V6_HANDOFF.md](./v0.3/handoff/VERIFICATION_V6_HANDOFF.md) · [VERIFICATION_V6_RESULT.md](./v0.3/handoff/VERIFICATION_V6_RESULT.md) · [决策](../../.agents/notes/implemented/testing/2026-12-02-recovery-and-concurrency-journeys.md) |
| V7 浏览器产品旅程 | [VERIFICATION_V7_HANDOFF.md](./v0.3/handoff/VERIFICATION_V7_HANDOFF.md) · [VERIFICATION_V7_RESULT.md](./v0.3/handoff/VERIFICATION_V7_RESULT.md) · [决策](../../.agents/notes/implemented/testing/2026-12-02-browser-product-journeys.md) |
| V8 live 模型与预算 | [VERIFICATION_V8_HANDOFF.md](./v0.3/handoff/VERIFICATION_V8_HANDOFF.md) · [VERIFICATION_V8_RESULT.md](./v0.3/handoff/VERIFICATION_V8_RESULT.md) · [决策](../../.agents/notes/implemented/testing/2026-12-02-live-model-and-budgets.md) |
| V9 发布报告、回流与强制 | [VERIFICATION_V9_HANDOFF.md](./v0.3/handoff/VERIFICATION_V9_HANDOFF.md) · [VERIFICATION_V9_RESULT.md](./v0.3/handoff/VERIFICATION_V9_RESULT.md) · [决策](../../.agents/notes/implemented/process/2026-12-02-release-report-and-enforcement.md) |

## 核心重构（R0–R13，2026-11-30）

| 范围 | 记录 |
|---|---|
| 总交接：顺序、依赖、通用规则与停点 | [REDESIGN_HANDOFF.md](./v0.3/handoff/REDESIGN_HANDOFF.md) |
| R0 宿主与沙箱探针 | [REDESIGN_R0_PROBE_HANDOFF.md](./v0.3/handoff/REDESIGN_R0_PROBE_HANDOFF.md) · [结果](./v0.3/handoff/REDESIGN_R0_PROBE_RESULT.md) |
| R1 核心闭环验收矩阵 | [REDESIGN_R1_ACCEPTANCE_HANDOFF.md](./v0.3/handoff/REDESIGN_R1_ACCEPTANCE_HANDOFF.md) |
| R1 输入：个人主页项目真实使用侦察 | [REDESIGN_R1_HOMEPAGE_RECON.md](./v0.3/handoff/REDESIGN_R1_HOMEPAGE_RECON.md) |
| R2–R13 对 V2 验证契约的 conformance 清单 | [REDESIGN_CONFORMANCE_HANDOFF.md](./v0.3/handoff/REDESIGN_CONFORMANCE_HANDOFF.md) |

## UI 复刻历史（M0–M6，非当前规则）

`ui-replication/` 保存 UI 复刻的来源研究、旧规范快照、阶段结果和清理后的证据索引。这里的正文只用于追溯，不是当前 UI 规则，也不进入未来改动的验收依据。当前设计系统从 [client-ui-write](../../.agents/skills/client-ui-write/SKILL.md) 与 [client-ui-review](../../.agents/skills/client-ui-review/SKILL.md) 进入，产品 UI 事实见 [cowork-ui.md](../../.agents/skills/client-ui-write/references/cowork-ui.md)。

| 范围 | 记录 |
|---|---|
| 来源研究 | [UI_REPLICATION_SOURCE_STUDY_RESULT.md](./v0.2/handoff/ui-replication/UI_REPLICATION_SOURCE_STUDY_RESULT.md) |
| M0 设计源校准与旧规范 | [M0 结果](./v0.2/handoff/ui-replication/UI_REPLICATION_M0_RESULT.md) · [设计基线快照](./v0.2/handoff/ui-replication/UI_REPLICATION_DESIGN_BASELINE_HANDOFF.md) · [token 映射](./v0.2/handoff/ui-replication/UI_REPLICATION_TOKEN_MAPPING_HANDOFF.md) · [组件收敛](./v0.2/handoff/ui-replication/UI_REPLICATION_COMPONENTS_HANDOFF.md) · [样式守卫](./v0.2/handoff/ui-replication/UI_REPLICATION_STYLE_GUARD_HANDOFF.md) · [评审验收](./v0.2/handoff/ui-replication/UI_REPLICATION_REVIEW_ACCEPTANCE_HANDOFF.md) |
| M1 token 层与公共组件试点迁移 | [UI_REPLICATION_M1_RESULT.md](./v0.2/handoff/ui-replication/UI_REPLICATION_M1_RESULT.md) |
| M2 UI 样式守卫与 baseline | [UI_REPLICATION_M2_RESULT.md](./v0.2/handoff/ui-replication/UI_REPLICATION_M2_RESULT.md) |
| M3 评审与验收流程落地 | [UI_REPLICATION_M3_RESULT.md](./v0.2/handoff/ui-replication/UI_REPLICATION_M3_RESULT.md) |
| M4 试点迁移收口与设计源回写 | [UI_REPLICATION_M4_RESULT.md](./v0.2/handoff/ui-replication/UI_REPLICATION_M4_RESULT.md) · [M4 交接](./v0.2/handoff/ui-replication/UI_REPLICATION_M4_HANDOFF.md) |
| M5 B1 面板迁移 | [UI_REPLICATION_M5_RESULT.md](./v0.2/handoff/ui-replication/UI_REPLICATION_M5_RESULT.md) |
| M6 B2–B5 收件箱、查看器与主题收口 | [UI_REPLICATION_M6_RESULT.md](./v0.2/handoff/ui-replication/UI_REPLICATION_M6_RESULT.md) |
| 交付说明（M0–M4 证据清单与分支边界） | [UI_REPLICATION_DELIVERY_RESULT.md](./v0.2/handoff/ui-replication/UI_REPLICATION_DELIVERY_RESULT.md) |

## 代码健康度与模块结构（2026-11-13）

| 顺序 | 记录 |
|---|---|
| 先执行：代码健康度守卫 | [CODE_HEALTH_GUARDRAILS_HANDOFF.md](./v0.4/handoff/CODE_HEALTH_GUARDRAILS_HANDOFF.md) |
| 先执行结果：规则映射与证据 | [CODE_HEALTH_GUARDRAILS_RESULT.md](./v0.4/handoff/CODE_HEALTH_GUARDRAILS_RESULT.md) |
| 后执行：工具 → 领域模块 | [TOOL_DOMAIN_MODULES_HANDOFF.md](./v0.2/handoff/TOOL_DOMAIN_MODULES_HANDOFF.md) |
| 后执行 Stage 0：前置核查与去向登记 | [TOOL_DOMAIN_MODULES_RECON.md](./v0.2/handoff/TOOL_DOMAIN_MODULES_RECON.md) |
| 后执行结果：Stage 0–5 迁移与门禁 | [TOOL_DOMAIN_MODULES_RESULT.md](./v0.2/handoff/TOOL_DOMAIN_MODULES_RESULT.md) |
| 工作项 #74 回归、基线维护与 CI 接入 | [WORK_ITEM_HEALTH_HANDOFF.md](./v0.2/handoff/WORK_ITEM_HEALTH_HANDOFF.md) |
| 结果：P0/P1 回归修复、P2 基线与 P3 CI | [WORK_ITEM_HEALTH_RESULT.md](./v0.2/handoff/WORK_ITEM_HEALTH_RESULT.md) |

## V0.2（M6–M12）

| 范围 | 文档 |
|---|---|
| M6 宿主探针结果 | [M6_PROBE_RESULT.md](./v0.2/handoff/M6_PROBE_RESULT.md) |
| M6 实施交接 | [M6_HANDOFF.md](./v0.2/handoff/M6_HANDOFF.md) |
| M7 数据模型与迁移 | 没有单独的交接或结果文件；执行记录见 [store-v2 迁移实施记录](../../.agents/notes/implemented/architecture/2026-11-07-store-v2-migration-plan.md)，后续由 M8 启动交接承接 |
| M8 实施交接 | [M8_HANDOFF.md](./v0.2/handoff/M8_HANDOFF.md) |
| M8 交付结果 | [M8_RESULT.md](./v0.2/handoff/M8_RESULT.md) |
| M9 实施交接 | [M9_HANDOFF.md](./v0.2/handoff/M9_HANDOFF.md) |
| M9 交付结果 | [M9_RESULT.md](./v0.2/handoff/M9_RESULT.md) |
| M10 实施交接 | [M10_HANDOFF.md](./v0.2/handoff/M10_HANDOFF.md) |
| M10 交付结果 | [M10_RESULT.md](./v0.2/handoff/M10_RESULT.md) |
| M11 实施交接 | [M11_HANDOFF.md](./v0.2/handoff/M11_HANDOFF.md) |
| M11 交付结果 | [M11_RESULT.md](./v0.2/handoff/M11_RESULT.md) |
| M12 实施交接 | [M12_HANDOFF.md](./v0.2/handoff/M12_HANDOFF.md) |
| M12 交付结果 | [M12_RESULT.md](./v0.2/handoff/M12_RESULT.md) |
| Cowork 面板侦察 | [PANEL_RECON.md](./v0.2/handoff/PANEL_RECON.md) |
| Cowork 面板实施交接 | [PANEL_HANDOFF.md](./v0.2/handoff/PANEL_HANDOFF.md) |
| Cowork 面板交付结果 | [PANEL_RESULT.md](./v0.2/handoff/PANEL_RESULT.md) |

## V0.1（M0–M4）

| 范围 | 文档 |
|---|---|
| M0 API 风险探针 | [M0_PROBE_RESULT.md](./v0.1/handoff/M0_PROBE_RESULT.md) |
| M1 实施交接 | [M1_HANDOFF.md](./v0.1/handoff/M1_HANDOFF.md) |
| M1 S0 探针 | [M1_S0_RESULT.md](./v0.1/handoff/M1_S0_RESULT.md) |
| M1 交付结果 | [M1_RESULT.md](./v0.1/handoff/M1_RESULT.md) |
| M2 实施交接 | [M2_HANDOFF.md](./v0.1/handoff/M2_HANDOFF.md) |
| M2 收口修复交接 | [M2_FIX_HANDOFF.md](./v0.1/handoff/M2_FIX_HANDOFF.md) |
| M2 P0 探针 | [M2_PROBE_RESULT.md](./v0.1/handoff/M2_PROBE_RESULT.md) |
| M2 交付结果 | [M2_RESULT.md](./v0.1/handoff/M2_RESULT.md) |
| M3 实施交接 | [M3_HANDOFF.md](./v0.1/handoff/M3_HANDOFF.md) |
| M3 收口修复交接 | [M3_FIX_HANDOFF.md](./v0.1/handoff/M3_FIX_HANDOFF.md) |
| M3 P0 探针 | [M3_PROBE_RESULT.md](./v0.1/handoff/M3_PROBE_RESULT.md) |
| M3 交付结果 | [M3_RESULT.md](./v0.1/handoff/M3_RESULT.md) |
| M4 实施交接 | [M4_HANDOFF.md](./v0.1/handoff/M4_HANDOFF.md) |
| M4 P0 探针 | [M4_PROBE_RESULT.md](./v0.1/handoff/M4_PROBE_RESULT.md) |
| M4 交付结果 | [M4_RESULT.md](./v0.1/handoff/M4_RESULT.md) |

这些记录回答“当时交付了什么、怎么验证、为什么这样决定”，不是当前行为的事实源。当前范围、规则和开放问题从 [docs/README.md](../README.md) 进入。
