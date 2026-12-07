# UI 复刻交付说明（M0–M4）

> 归档记录：本文只用于追溯，不是当前 UI 规则；截图和 manifest 已清理，证据见 PR #89 / Git 历史。

Status: delivery result（2026-11-28；本工作流的交付证据清单。阶段细节见各阶段结果，本文只汇总与引用，不重复输出）

文件名说明：合同要求的名字是 `UI_REPLICATION_DELIVERY.md`，但 `docs-layout` 守卫只允许 `docs/plan/` 下出现 `*_HANDOFF.md` / `*_RESULT.md` / `*_RECON.md`（[tools/doc-gate-engine.mjs](../../../../../tools/doc-gate-engine.mjs)，`is not a handoff, result, or reconnaissance record`）。为不绕过门禁也不改 `tools/**`，本文件按守卫允许的 `_RESULT` 后缀落盘；内容与合同要求一致。

本文回答四个问题：交付了哪些文件、跑过哪些命令、证据落在哪里、还剩什么没做。

## 1 交付范围与分支边界

- 工作流：`dsh-cowork` 的 UI 生命周期复刻（M0 设计源 → M1 token/组件 → M2 样式守卫 → M3 评审验收 → M4 试点收口）。
- 分支：`agent/deepseek-harness-ui-report`（与 `origin` 同步）。本工作流共 15 个提交，从 `722f146`（M0）到 `1ff65bd`（M4）。
- **该分支同时承载两个工作流**：`1646cdf` 及之前是「DSH agent coding UI 报告」（[deepseek-harness-ui.md](./UI_REPLICATION_SOURCE_STUDY_RESULT.md)），`722f146` 之后是本复刻。PR [#89](https://github.com/leigangzhang/dsh-cowork/pull/89) 目前标题仍只写报告（`docs(deepseek-harness): add agent coding UI report`）、描述里没有复刻的内容，但分支上已含 20 个提交、覆盖两个工作流。
- 交付前必须二选一：①在 PR 描述里分节重述范围（A：报告；B：复刻 M0–M4，附本文链接），或 ②把复刻拆成独立 PR。**不得把两个工作流混成一个未说明的交付。**

## 2 M0–M4 产出

| 阶段 | 提交 | 结果记录 | 主要文件 |
|---|---|---|---|
| M0 设计源校准 | `722f146`、`859b234` | [M0 结果](./UI_REPLICATION_M0_RESULT.md) | [design-baseline](./UI_REPLICATION_DESIGN_BASELINE_HANDOFF.md)、[token-mapping](./UI_REPLICATION_TOKEN_MAPPING_HANDOFF.md)、[components](./UI_REPLICATION_COMPONENTS_HANDOFF.md)、[style-guard](./UI_REPLICATION_STYLE_GUARD_HANDOFF.md)、[review-acceptance](./UI_REPLICATION_REVIEW_ACCEPTANCE_HANDOFF.md)、[docs/ui.md](../../../../../.agents/skills/client-ui-write/references/cowork-ui.md)、[ui skill](../../../../../.agents/skills/client-ui-write/SKILL.md) + 六处注册 |
| M1 token 层与组件试点 | `ad05523`、`a65ba7a` | [M1 结果](./UI_REPLICATION_M1_RESULT.md) | [theme.ts](../../../../../src/client/theme.ts)、[ui/](../../../../../src/client/ui) 九个原语 + styles，迁移 `work-item/{list,thread-list,thread-card,rail}.tsx`、`work-item/styles.ts`、`styles.ts`；10 张运行态截图 |
| M2 样式守卫与基线 | `fb9d71e`、`524ffd5`、`0600d53`、`0c3ef81` | [M2 结果](./UI_REPLICATION_M2_RESULT.md) | [check-ui-style.mjs](../../../../../tools/check-ui-style.mjs)、[ui-style-baseline.json](../../../../../tools/ui-style-baseline.json)、`tests/guards/ui-style.test.mjs`、`client-style-guard` 接入 |
| M3 评审与验收流程 | `77f4ffa` | [M3 结果](./UI_REPLICATION_M3_RESULT.md) | ui skill 重写、code-review / pr-description / [agent-teams](../../../../agent-teams.md) 的 UI evidence 要求、review-acceptance 的矩阵与判红 |
| M4 试点收口 | `1ff65bd` | [M4 结果](./UI_REPLICATION_M4_RESULT.md) · [M4 交接](./UI_REPLICATION_M4_HANDOFF.md) | design-baseline 回写、KI-65…KI-71、下一批 backlog B1–B5 |
| E2E 证据重录 | `859b234`、`666ec23`、`60aabae`、`ed7fe2d` | 各阶段结果 §2/§验证 | `tests/e2e/evidence/0.2.0.json`（V3 已删除该旧证据文件）（每次改 `.agents/skills/**` 或 `tools/**` 后的门禁必需项） |

## 3 关键命令结果

在收口 head `1ff65bd` 实跑，七条全绿（数值见 [M4 结果 §3](./UI_REPLICATION_M4_RESULT.md)）：

| 命令 | 结果 |
|---|---|
| `npm run check` | exit 0，`check-invariants: ok`（含 `client-style-guard`、`e2e-catalog`、`coverage-contract`） |
| `npm run check:self-test` | exit 0，10 check kinds + 45 negative controls |
| `npm test` | exit 0，1897/1897 |
| `npm run typecheck` | exit 0（host + client） |
| `npm run build` | exit 0（`lib/client.js` 15550 KB + map） |
| `npm run test:coverage` | exit 0（136/136 测试文件；owner map 102 文件 line 100%） |
| `npm run test:browser` | exit 0（63 counted / 64 reported） |

独立复核：verification 任务（t12）逐条重跑这七条并复算指标；review 任务（t13/t19/t21/t10/t6）审过 M4/M2/M3/M1 的字节与断言未被削弱。审核记录以 AgentTeams 任务 id 为准（`.agent-teams/` 是本地运行目录，不入库，本文不伪造仓库内链接）。

## 4 截图路径

assets/m1/（截图已清理，证据见 PR #89 / Git 历史） 共 10 张运行态截图（真实 `dsh web 0.2.1-rc.2` + Chromium，DPR 2，locale `zh-CN`），sha256 两两不同：

- 工作项列表：`work-item-list-{1280,1024,768,390}-light.png` + `work-item-list-1280-dark.png`
- 批注栏：`comment-rail-{1280,1024,768,390}-light.png` + `comment-rail-1280-dark.png`

引用与场景说明在 [M1 结果 §2.1](./UI_REPLICATION_M1_RESULT.md)；as-is 位置在 [design-baseline §2.3](./UI_REPLICATION_DESIGN_BASELINE_HANDOFF.md)。矩阵 16 格已填 10，缺暗色 1024/768/390（KI-70）。

## 5 巡检结论

| 项 | 结论 | 证据 |
|---|---|---|
| 样式违规 | 217 → 191（全部是 `raw-color` 42 → 16） | [M4 结果 §1.1](./UI_REPLICATION_M4_RESULT.md)，t12 逐文件复算一致 |
| 守卫基线 | 19 条 / 191 处，只减不增；新 token/组件层 0 违规 | `tools/ui-style-baseline.json`、`node tools/check-ui-style.mjs` |
| Browser 覆盖 | ui 八个原语 100/100；card 91.11/100；menu 45.71/25（打开态无场景） | [M4 结果 §1.3](./UI_REPLICATION_M4_RESULT.md) |
| 缺口状态 | G3/G5/G7/G8 已关闭；G1 **部分关闭**（工作项两处有运行态图，三界面与 before/after 缺）；G2 未关闭；G4 部分关闭；G6 未关闭 | [design-baseline §5](./UI_REPLICATION_DESIGN_BASELINE_HANDOFF.md) |
| 设计源一致性 | PLAN-V0.2 只作历史，在五处成文；缺口状态以 design-baseline 单一承载 | [M3 结果 §5](./UI_REPLICATION_M3_RESULT.md)、review-acceptance §9 |

## 6 未完成项与剩余 backlog

未完成项（全部登记在 [KNOWN_ISSUES](../../../../KNOWN_ISSUES.md)，不在本交付内）：

| id | 内容 |
|---|---|
| KI-65 | 运行态截图只覆盖工作项两处；主题页/收件箱/项目记忆仍只有交互稿，且无 before/after |
| KI-66 | 项目记忆界面未实现 |
| KI-67 | 宿主 token 名未核实（T1 模型紫、T2 elevation、T3 半径刻度）+ 强调色族未实测 |
| KI-68 | 面板与收件箱未迁到共享原语（G4 部分关闭） |
| KI-69 | `menu.tsx` 打开态无场景驱动（floor 45/25） |
| KI-70 | 截图矩阵暗色 1024/768/390 缺格 |
| KI-71 | UI evidence 无 CI 硬门禁（规则只在 skill/guide 文字） |

下一批排期见 [M4 交接 §1](./UI_REPLICATION_M4_HANDOFF.md)：B1 面板 tab 与主题列表 → B2 收件箱 → B3 截图补齐与 before 基线 → B4 viewer-header ⋯ 菜单迁到 `Menu` → B5 宿主 token 补课。

## 7 未运行项

- `npm run test:e2e`：本轮收口只改 `docs/**`（e2e 证据的中性路径），已记录证据仍对当前 head 有效；E2E 上次实跑是 `ed7fe2d`（6 场景 153 检查，head `77f4ffa`，dirty=false）。
- before/after 截图对照（KI-65）、暗色窄屏格（KI-70）。
- 像素级人工视觉复核：本轮不改界面，没有可复核的运行态差异；M1 的实拍只证明存在与状态，不证明像素级一致。
