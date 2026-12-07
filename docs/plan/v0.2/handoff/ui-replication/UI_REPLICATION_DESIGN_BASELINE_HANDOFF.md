# Cowork UI 复刻：设计源校准与 as-is 基线（M0）

> 归档记录：本文只用于追溯，不是当前 UI 规则；截图和 manifest 已清理，证据见 PR #89 / Git 历史。

Status: baseline（2026-11-28；M0 交付。M1–M5 的入口与缺口以此页为唯一清单）

本页拥有 UI 复刻的**设计源地图、四个界面的 as-is 基线、截图口径和缺口清单**。视觉 token、组件、守卫与评审的规则分别拥有在 [token-mapping.md](./UI_REPLICATION_TOKEN_MAPPING_HANDOFF.md)、[components.md](./UI_REPLICATION_COMPONENTS_HANDOFF.md)、[style-guard.md](./UI_REPLICATION_STYLE_GUARD_HANDOFF.md)、[review-acceptance.md](./UI_REPLICATION_REVIEW_ACCEPTANCE_HANDOFF.md)；本页不复制它们的规则。

## 1 权威顺序

动手前按这张表取事实，冲突时上面压下面。

| 优先级 | 来源 | 拥有 | 不拥有 |
|---|---|---|---|
| 1 | `src/client/**`（最新 main） | 当前真实渲染：结构、样式、状态、文案入口 | 为什么这样设计 |
| 2 | `docs/plan/v0.2/design/<feature>/` | 该界面的设计决定、可见规则、验收画板 | 当前代码的行号事实 |
| 3 | [deepseek-harness-ui.md](./UI_REPLICATION_SOURCE_STUDY_RESULT.md) | 宿主设计系统的规则语义与 gate 判据（参考实现） | dsh-cowork 的界面现状 |
| 4 | [PLAN-V0.2.md](../../PLAN.md) | 产品范围与里程碑 | 界面现状与视觉规范 |

规则：

- **PLAN-V0.2.md 的界面段落只作历史。** 它写的是 M6–M12 阶段计划里的界面，不是现在的像素；照它改 UI 会改回旧状态。范围问题问 PLAN-V0.2，界面事实问代码。
- 文档与代码不一致时，按代码记录，并在 §5 登记缺口；不把文档改写成"将来会这样"，也不用状态注释代替缺口。
- 宿主 token 与组件的语义只认 [deepseek-harness-ui.md](./UI_REPLICATION_SOURCE_STUDY_RESULT.md) §2.2–§2.4；那篇报告的行号属于 `dsh-v0.2.2-rc.2` checkout，不是本仓库事实。
- 本页引用的行号以 2026-11-28 的工作树为准；行号漂移时改本页，不改代码语义。

## 2 界面地图

四个界面共用右侧栏外壳（`CoworkPanel` 的 tab 行）与一条会话区 View 挂载点。共同入口：

| 共同入口 | 位置 | 说明 |
|---|---|---|
| 浏览器半区 apply | [src/client/index.tsx:33](../../../../../src/client/index.tsx#L33) | 注册 tab 类型、tab body、title、底栏入口、批注节点与工作项 View |
| 面板外壳与 tab 行 | [src/client/panel.tsx:268](../../../../../src/client/panel.tsx#L268) | `CoworkPanel`；tab 类型与顺序定义在 [:80-82](../../../../../src/client/panel.tsx#L80-L82) |
| 面板样式表 | [src/client/styles.ts:32](../../../../../src/client/styles.ts#L32) | `PANEL_CSS`（`CWK_CSS` + 面板规则），注入为 `<style data-plugin-css>` |

### 2.1 主题页 v2

右侧栏单列主题列表：四组状态分组、两行卡片、固定定位的 ⋯ 菜单；宽侧栏（≥620px）时并排收件箱。

| 代码入口 | 拥有 |
|---|---|
| [src/client/list.tsx:135](../../../../../src/client/list.tsx#L135) | `TopicList`（[:195](../../../../../src/client/list.tsx#L195) `TopicGroup`、[:267](../../../../../src/client/list.tsx#L267) `TopicCard`、[:51](../../../../../src/client/list.tsx#L51) `TopicStates`）；**已迁移**到 `Card`/`Button`/`Chip`/`Menu`/`Skeleton`/`EmptyState` |
| [src/client/model.ts:180](../../../../../src/client/model.ts#L180) | `buildTopicViewModel`：分组、状态点、卡片动作、归档文案 |
| [src/client/panel.tsx:268](../../../../../src/client/panel.tsx#L268) | tab 行、面包屑、宽度模式、窄栏焦点态、收件箱接线；tab/刷新/needs-you 等控件已走 `Button` |
| [src/client/styles.ts:32](../../../../../src/client/styles.ts#L32) | 列表、卡片、状态点、菜单定位、焦点环、暗色适配；菜单表面由 [ui/styles.ts:109](../../../../../src/client/ui/styles.ts#L109) 的 `CWK_CSS` 提供 |

现有设计文档：[topic-page.md](../../design/topic/topic-page.md)（Status: implemented）、其中 2026-11-10 的收件箱扩展段落指向 [topic-inbox.md](../../design/inbox/topic-inbox.md)。交接记录：[TOPIC_PAGE_HANDOFF.md](../TOPIC_PAGE_HANDOFF.md)。

as-is 截图（运行态实拍，M5 采集；同目录 `*-before.png` 是迁移前基线，manifest-after.json（截图已清理，证据见 PR #89 / Git 历史） 与 manifest-before.json（截图已清理，证据见 PR #89 / Git 历史） 记录 head 与拍摄参数）：1280 亮（截图已清理，证据见 PR #89 / Git 历史） · 1024 亮（截图已清理，证据见 PR #89 / Git 历史） · 768 亮（截图已清理，证据见 PR #89 / Git 历史） · 390 亮（截图已清理，证据见 PR #89 / Git 历史） · 1280 暗（截图已清理，证据见 PR #89 / Git 历史） · 1024 暗（截图已清理，证据见 PR #89 / Git 历史） · 768 暗（截图已清理，证据见 PR #89 / Git 历史） · 390 暗（截图已清理，证据见 PR #89 / Git 历史） · 菜单打开（截图已清理，证据见 PR #89 / Git 历史） · 筛选生效（截图已清理，证据见 PR #89 / Git 历史） · 已解决展开（截图已清理，证据见 PR #89 / Git 历史） · tab 焦点（截图已清理，证据见 PR #89 / Git 历史）。采集命令与复现条件见 [M5 结果 §4](./UI_REPLICATION_M5_RESULT.md)。B5 后的菜单态在 assets/m6/panel-1280-light-menu-open-after.png（截图已清理，证据见 PR #89 / Git 历史）（外框 R12、宿主 elevation）；M6 的其余 11 格与 M5 逐字节相同，因此面板的 before 基线仍用 M5 的 after 图（[M6 结果 §2.3](./UI_REPLICATION_M6_RESULT.md)）。

目标对照（交互稿导出，非 as-is）：[topic-demo.png](../../design/topic/assets/topic-demo.png) · [topic-demo-overview.png](../../design/topic/assets/topic-demo-overview.png) · [topic-demo-archive.png](../../design/topic/assets/topic-demo-archive.png)；可复现源 [topic-demo.html](../../design/topic/assets/topic-demo.html) 与同目录 `topic-demo.css`。

### 2.2 收件箱

宽侧栏右侧列（`minmax(280px, 1fr)`，独立滚动）；窄侧栏改为顶部横幅进入面板内全宽收件箱。四类请求卡（评审、权限审批、ask-user、PLAN 待确认）+ 五类只读通知；解决后在卡片下方追加用户回复。

| 代码入口 | 拥有 |
|---|---|
| [src/client/inbox.tsx:77](../../../../../src/client/inbox.tsx#L77) | `InboxPanel`；请求线程 `RequestThread`（[:184](../../../../../src/client/inbox.tsx#L184)） |
| [src/client/inbox-model.ts:41](../../../../../src/client/inbox-model.ts#L41) | 宽栏断点 `WIDE_PANEL_MIN_PX = 620`、标题/空态/加载文案、四类 detail 顺序、筛选与通知标签 |
| [src/client/inbox-layout.ts](../../../../../src/client/inbox-layout.ts) | 两列列宽、列间距与容器几何常量 |
| [src/panel/inbox-api.ts](../../../../../src/panel/inbox-api.ts) | 面板路由与读模型装配 |

现有设计文档：[topic-inbox.md](../../design/inbox/topic-inbox.md)（Status: implemented，§14 记录实现偏差）、跨对象决策 [cross-cutting-decisions.md](../../design/cross-cutting/cross-cutting-decisions.md)。交接记录：[TOPIC_INBOX_HANDOFF.md](../TOPIC_INBOX_HANDOFF.md)。

as-is 截图（运行态实拍，M6 采集；before/after 同命令同参数，manifest-after.json（截图已清理，证据见 PR #89 / Git 历史） 与 manifest-before.json（截图已清理，证据见 PR #89 / Git 历史））：before 1280 亮（截图已清理，证据见 PR #89 / Git 历史） · after 1280 亮（截图已清理，证据见 PR #89 / Git 历史） · after 1024 亮（截图已清理，证据见 PR #89 / Git 历史） · after 768 亮（截图已清理，证据见 PR #89 / Git 历史） · after 390 亮（截图已清理，证据见 PR #89 / Git 历史） · after 1280 暗（截图已清理，证据见 PR #89 / Git 历史） · after 1024 暗（截图已清理，证据见 PR #89 / Git 历史） · after 768 暗（截图已清理，证据见 PR #89 / Git 历史） · after 390 暗（截图已清理，证据见 PR #89 / Git 历史） · 请求卡（截图已清理，证据见 PR #89 / Git 历史） · 通知（截图已清理，证据见 PR #89 / Git 历史）。九格 before/after 逐字节相同（B2 无视觉变化）。

设计稿（目标对照，非 as-is）：[topic-reminder-demo.png](../../design/inbox/assets/topic-reminder-demo.png)（1600×1950）· [已回复](../../design/inbox/assets/topic-reminder-demo-replied.png) · [PLAN 修改](../../design/inbox/assets/topic-reminder-demo-plan-revise.png) · [窄栏](../../design/inbox/assets/topic-reminder-demo-narrow.png) · [筛选](../../design/inbox/assets/topic-reminder-demo-filtered.png)。

### 2.3 工作项

两处界面：右侧栏工作项列表，以及挂在会话区 View 标签上的查看器（纸面 + 工具栏 + 批注栏 + 附件）。查看器内部已实现 Markdown 阅读/源码切换、块级与选区批注、附件双向管线、跨会话只读。

M1 起列表与批注栏已迁到 [src/client/ui/](../../../../../src/client/ui) 的共享原语；查看器内部（纸面、编辑器、附件、批注投递）仍用本界面自有实现。

| 代码入口 | 拥有 |
|---|---|
| [src/client/work-item/panel.tsx:408](../../../../../src/client/work-item/panel.tsx#L408) | `WorkItemViewer`：加载/空/错误/冲突态、纸面与工具栏装配（未迁移） |
| [src/client/work-item/list.tsx:851](../../../../../src/client/work-item/list.tsx#L851) | `WorkItemList`：搜索、待确认合并、已完成折叠卡；**已迁移**到 `Card`/`Chip`/`Button`/`IconButton`/`Field`+`Input`/`Skeleton`/`EmptyState`，`data-testid` 与 `data-*` 契约不变 |
| [src/client/work-item/rail.tsx:544](../../../../../src/client/work-item/rail.tsx#L544) | `CommentRail`：两级批注栏；**已迁移**（`Button` 承担抽屉关闭与返回列表） |
| [src/client/work-item/thread-list.tsx:141](../../../../../src/client/work-item/thread-list.tsx#L141) | 批注栏列表级：筛选、已解决摘要、`Menu` 排序触发器（M1 新增「按时间排序」，默认仍按位置） |
| [src/client/work-item/thread-card.tsx:232](../../../../../src/client/work-item/thread-card.tsx#L232) | 批注卡：`Card`/`Chip`/`Badge`/`Button`；锚点 chip 与模型生成徽章走共享层 |
| [src/client/theme.ts:1](../../../../../src/client/theme.ts#L1) | 主题层：18 个语义角色 + 半径 → 宿主 `--dsw-alias-*`，暗色只换 fallback |
| [src/client/ui/styles.ts:1](../../../../../src/client/ui/styles.ts#L1) | 共享组件样式表：别名层 + `cwk-menu`/`cwk-tip`/`cwk-menu-trigger`，内联进面板与查看器两张表 |
| [src/client/work-item/styles.ts:33](../../../../../src/client/work-item/styles.ts#L33) | `WORK_ITEM_CSS`：`--cwi-*` 现在是 `--cwk-*` 的薄别名；亮色 hex 与暗色覆盖块已删除 |
| [src/client/styles.ts:31](../../../../../src/client/styles.ts#L31) | 面板样式；列表在面板内的样式；查看器样式独立于面板表 |
| [src/client/work-item/view-registration.ts:29](../../../../../src/client/work-item/view-registration.ts#L29) | `bindWorkItemView`：挂进宿主 `conversation.view` |

现有设计文档：[work-item-artifact-viewer.md](../../design/work-item/work-item-artifact-viewer.md)、[work-item-frontend.md](../../design/work-item/work-item-frontend.md)、[work-item-backend.md](../../design/work-item/work-item-backend.md)、[work-item-main-view-tab.md](../../design/work-item/work-item-main-view-tab.md)、[work-item-rail-and-annotation.md](../../design/work-item/work-item-rail-and-annotation.md)、[wysiwyg-markdown-editor.md](../../design/work-item/wysiwyg-markdown-editor.md)、[attachment-pipeline.md](../../design/work-item/attachment-pipeline.md)、[annotation-prompt-ux.md](../../design/work-item/annotation-prompt-ux.md)；视觉基线 [visual-acceptance.md](../../design/work-item/visual-acceptance.md)（仅本界面）。交接记录：[WORK_ITEM_HANDOFF.md](../WORK_ITEM_HANDOFF.md) · [WORK_ITEM_RESULT.md](../WORK_ITEM_RESULT.md)。

as-is 截图（列表与批注栏，运行态实拍，M1 采集）：列表 1280 亮（截图已清理，证据见 PR #89 / Git 历史） · 列表 1024 亮（截图已清理，证据见 PR #89 / Git 历史） · 列表 768 亮（截图已清理，证据见 PR #89 / Git 历史） · 列表 390 亮（截图已清理，证据见 PR #89 / Git 历史） · 列表 1280 暗（截图已清理，证据见 PR #89 / Git 历史） · 批注栏 1280 亮（截图已清理，证据见 PR #89 / Git 历史） · 批注栏 1024 亮（截图已清理，证据见 PR #89 / Git 历史） · 批注栏 768 亮（截图已清理，证据见 PR #89 / Git 历史） · 批注栏 390 亮（截图已清理，证据见 PR #89 / Git 历史） · 批注栏 1280 暗（截图已清理，证据见 PR #89 / Git 历史）。场景与参数见 [M1 结果 §2.1](./UI_REPLICATION_M1_RESULT.md)。

查看器在 M6 补了 before/after 与暗色窄屏格（manifest-after.json（截图已清理，证据见 PR #89 / Git 历史）、manifest-before.json（截图已清理，证据见 PR #89 / Git 历史））：before 1280 亮（截图已清理，证据见 PR #89 / Git 历史） · after 1280 亮（截图已清理，证据见 PR #89 / Git 历史） · after 1024 亮（截图已清理，证据见 PR #89 / Git 历史） · after 768 亮（截图已清理，证据见 PR #89 / Git 历史） · after 390 亮（截图已清理，证据见 PR #89 / Git 历史） · after 1280 暗（截图已清理，证据见 PR #89 / Git 历史） · after 1024 暗（截图已清理，证据见 PR #89 / Git 历史） · after 768 暗（截图已清理，证据见 PR #89 / Git 历史） · after 390 暗（截图已清理，证据见 PR #89 / Git 历史） · 菜单打开 亮（截图已清理，证据见 PR #89 / Git 历史） · 菜单打开 暗（截图已清理，证据见 PR #89 / Git 历史）。十格全部变化（B4 菜单表面、B5 纸面 R16→R12）。

目标对照（交互稿导出，非 as-is）：[work-item-main-tab-demo.png](../../design/work-item/assets/work-item-main-tab-demo.png)（3840×1800）· [批注栏](../../design/work-item/assets/annotation-rail-demo.png) · [Markdown 阅读](../../design/work-item/assets/wysiwyg-editor-demo.png) · [附件管线](../../design/work-item/assets/attachment-pipeline-demo.png) · [查看器总览](../../design/work-item/assets/work-item-demo.png)。

### 2.4 项目记忆

**as-is 是占位，不是界面。** 右侧栏 tab 已存在，body 渲染一行占位文案：

- [src/client/panel.tsx:80](../../../../../src/client/panel.tsx#L80) 声明 `memory` tab；[:688-690](../../../../../src/client/panel.tsx#L688-L690) 是占位分支，渲染"项目记忆标签与工作项类型扩展一起实现。"。
- 服务端已就绪：[src/domains/memory/memory.ts:40](../../../../../src/domains/memory/memory.ts#L40)（`MEMORY_KINDS`、文件与渲染）、[src/tools/memory.ts:34](../../../../../src/tools/memory.ts#L34)（记忆工具注册）、[src/app/apply.ts](../../../../../src/app/apply.ts)（注入）。
- 客户端没有对应组件、路由或样式；因此本界面没有可对照的 as-is 样式代码。

现有设计文档：[project-memory-tab.md](../../design/memory/project-memory-tab.md)（Status: draft，design approved 2026-11-10；implementation not started）。

as-is 截图（运行态实拍，M6 采集）：1280 亮（截图已清理，证据见 PR #89 / Git 历史） · 1024 亮（截图已清理，证据见 PR #89 / Git 历史） · 768 亮（截图已清理，证据见 PR #89 / Git 历史） · 390 亮（截图已清理，证据见 PR #89 / Git 历史） · 1280 暗（截图已清理，证据见 PR #89 / Git 历史） · 1024 暗（截图已清理，证据见 PR #89 / Git 历史） · 768 暗（截图已清理，证据见 PR #89 / Git 历史） · 390 暗（截图已清理，证据见 PR #89 / Git 历史）；八格都是占位文案，界面未随本批改动，因此没有 before/after。设计稿：[memory-demo.png](../../design/memory/assets/memory-demo.png)（2560×1800，交互稿导出，**不代表运行态**）。

复刻判定：这个界面是"有设计稿、无实现"，复刻任务等于实现（M4 试点候选），不是改样式。它必须先补客户端组件与路由，才能进入 token/组件/守卫的范围。

## 3 截图口径

四界面的截图都来自 `docs/plan/v0.2/design/<feature>/assets/` 下可复现的 HTML 交互稿（同目录 `.html` + `.css` 是渲染源），**不是运行态实拍**。口径：

| 类别 | 允许 | 禁止 |
|---|---|---|
| 设计稿截图 | 说明布局意图、作为目标对照 | 作为 as-is 证据、作为"已实现"证明 |
| 运行态实拍 | as-is 基线与验收证据，按 [review-acceptance.md](./UI_REPLICATION_REVIEW_ACCEPTANCE_HANDOFF.md) 采集 | 用设计稿渲染图冒充 |
| before/after | 改动前采集 before，内容/主题/视口/状态一致 | 事后补 before、用 fixture 冒充 before |

采集参数、画板尺寸与逐场景清单沿用 [visual-acceptance.md](../../design/work-item/visual-acceptance.md) §1 与 §9（1280×900 亮/暗、768 窄屏、`deviceScaleFactor=2`），扩展到另外三个界面时以该文件为准并在 M1 起为面板与收件箱补同样一份基线。**运行态实拍**：M1 起采集。工作项列表与批注栏两处在 1280/1024/768/390 与暗色 1280 出图（assets/m1/（截图已清理，证据见 PR #89 / Git 历史），[M1 结果 §2.1](./UI_REPLICATION_M1_RESULT.md)）；**面板**在 M5 采集 8 格 + 4 状态（assets/m5/（截图已清理，证据见 PR #89 / Git 历史））；**收件箱、查看器与项目记忆**在 M6 采集 四个视口 × 亮/暗，收件箱与查看器另有逐格 before（assets/m6/（截图已清理，证据见 PR #89 / Git 历史），[M6 结果](./UI_REPLICATION_M6_RESULT.md)）。工作项列表/批注栏的 before/after 与窄屏暗色仍缺，见 G1 与 [KI-65](../../../../KNOWN_ISSUES.md)。

## 4 阶段与子计划

| 阶段 | 交付 | 拥有的规则 |
|---|---|---|
| M0（已完成） | 本页 + 四个子计划 + [docs/ui.md](../../../../../.agents/skills/client-ui-write/references/cowork-ui.md) + [ui skill](../../../../../.agents/skills/client-ui-write/SKILL.md) | 源地图、缺口、口径；结果见 [M0 结果](./UI_REPLICATION_M0_RESULT.md) |
| M1（已完成） | token 层 `theme.ts` + `src/client/ui/` 九个原语 + 工作项两界面试点迁移 | [token-mapping.md](./UI_REPLICATION_TOKEN_MAPPING_HANDOFF.md)、[components.md](./UI_REPLICATION_COMPONENTS_HANDOFF.md)；结果见 [M1 结果](./UI_REPLICATION_M1_RESULT.md) |
| M2（已完成） | 样式守卫 `tools/check-ui-style.mjs` + 存量基线棘轮 | [style-guard.md](./UI_REPLICATION_STYLE_GUARD_HANDOFF.md)；结果见 [M2 结果](./UI_REPLICATION_M2_RESULT.md) |
| M3（已完成） | 评审/验收流程接入 code-review、pr-description、AgentTeams 与截图矩阵 | [review-acceptance.md](./UI_REPLICATION_REVIEW_ACCEPTANCE_HANDOFF.md)；结果见 [M3 结果](./UI_REPLICATION_M3_RESULT.md) |
| M4（已完成） | 试点收口：违规数/browser 覆盖/截图一致项统计、本页回写、迁移 backlog | 验收与评审规则沿用 review-acceptance；结果与 backlog 见 [M4 结果](./UI_REPLICATION_M4_RESULT.md) · [M4 交接](./UI_REPLICATION_M4_HANDOFF.md) |
| M5（已完成） | B1：面板 tab 骨架与主题列表迁到共享原语；before/after 矩阵、E2E 重录与 gate artifact | 验收与评审规则沿用 review-acceptance；结果见 [M5 结果](./UI_REPLICATION_M5_RESULT.md) |
| M6（本次） | B2 收件箱迁移、B3 三界面矩阵与 before 基线、B4 查看器菜单、B5 宿主 token 补课（T2/T3 关闭、T1 保留） | 验收与评审规则沿用 review-acceptance；结果见 [M6 结果](./UI_REPLICATION_M6_RESULT.md) |

顺序不可颠倒的理由：守卫要检查的规则由 M1/M2 定形；先写守卫会把当前存量钉成制度。

## 5 缺口清单

| id | 缺口 | 证据 | 去向 |
|---|---|---|---|
| G1 | 运行态 as-is 截图：工作项列表/批注栏（M1）、面板（M5）、收件箱/查看器/项目记忆（M6）已有；工作项列表/批注栏仍无 before/after 与窄屏暗色，项目记忆只有 after（未改动，重复像素无意义） | §3；assets/m1/（截图已清理，证据见 PR #89 / Git 历史） 十张 + assets/m5/（截图已清理，证据见 PR #89 / Git 历史） 十二张 + assets/m6/（截图已清理，证据见 PR #89 / Git 历史） 五十八张运行态图与两份 manifest；[M6 结果 §2.3](./UI_REPLICATION_M6_RESULT.md) | **部分关闭**（不得写成已全部关闭）；剩余工作项列表/批注栏与项目记忆实现见 [KI-65](../../../../KNOWN_ISSUES.md) / [KI-66](../../../../KNOWN_ISSUES.md) |
| G2 | 主题页与收件箱没有共享视觉基线；只有工作项有 | [visual-acceptance.md](../../design/work-item/visual-acceptance.md) 写明只拥有工作项；[review-acceptance.md](./UI_REPLICATION_REVIEW_ACCEPTANCE_HANDOFF.md) §3 已给出四界面共用的画板/容差口径 | 未关闭：共用口径已落地，面板与收件箱的逐界面几何基线仍缺，见 [KI-65](../../../../KNOWN_ISSUES.md) |
| G3 | 工作项亮色主题不吃宿主 token：`--cwi-*` 亮色是本地 hex，暗色才走 `--dsw-alias-*` | M1 已把亮色 hex 块换成 `--cwk-*` 别名并删除暗色覆盖块（[work-item/styles.ts:34](../../../../../src/client/work-item/styles.ts#L34) 起） | **已关闭**（M1，见 [M1 结果 §1](./UI_REPLICATION_M1_RESULT.md)） |
| G4 | 控件各自手写：tab、卡片、chip、⋯ 菜单、按钮、提示条在面板与工作项各有一套；没有项目原语层 | 工作项列表与批注栏（M1）、面板与主题列表（M5/B1）、收件箱与查看器 ⋯ 菜单（M6/B2+B4）已用上共享原语；仍未迁的是查看器内部（纸面、编辑器、附件、批注投递）、工作项视图 tab 与批注卡 `.cwi-thread` | **部分关闭**（M1 + M5 + M6）；剩余迁移登记在 [M4 交接](./UI_REPLICATION_M4_HANDOFF.md) 的未迁移项与 [M6 结果 §2.1](./UI_REPLICATION_M6_RESULT.md) |
| G5 | 样式规则没有门禁：`npm run check` 不检查 `src/client/**` 的样式字面量 | `npm run check` 现在跑 `client-style-guard`（[tools/check-ui-style.mjs](../../../../../tools/check-ui-style.mjs)），C1–C6 + 三条焦点/动效规则 gated，棘轮 18 条/186 处 | **已关闭**（M2） |
| G6 | 项目记忆只有 tab 与占位文案，无实现 | [panel.tsx:688-690](../../../../../src/client/panel.tsx#L688-L690)；服务端 [memory.ts](../../../../../src/domains/memory/memory.ts) 已就绪 | 未关闭：实现类工作，不在本工作流范围，见 [KI-66](../../../../KNOWN_ISSUES.md) |
| G7 | 评审与验收没有单一规则：工作项有验收清单，四界面共用的"谁的证据、怎么判红"缺失 | [review-acceptance.md](./UI_REPLICATION_REVIEW_ACCEPTANCE_HANDOFF.md) 现拥有证据分级、矩阵、容差、finding 格式与十条判红；code-review / pr-description / AgentTeams 已接入 UI evidence 要求 | **已关闭**（M3） |
| G8 | 设计源分散：PLAN-V0.2、feature 设计记录、交互稿、代码四者的先后顺序此前没有成文 | 各文档各写一段界面现状，没有统一裁定规则 | **已关闭**（M0，§1 权威顺序；PLAN-V0.2 只作历史在五处成文） |

活动记录（`activity`）tab 同样只有占位，但它不在本次四界面范围内，不登记为缺口。

## 6 未决项

- 强调色别名族：已按宿主 0.2.1-rc.2 实测——`state-business-primary` 是 `#4176e6`/`#7aaaff`，`brand-primary` 是 `#0f1115`/`#f9fafb`（近黑/近白，不是强调色），继续用 business 族（[token-mapping §5.1](./UI_REPLICATION_TOKEN_MAPPING_HANDOFF.md)）。
- 宿主 token 名：半径刻度已核实为 xs 4 / sm 8 / md 12 / lg 16 / xl 20 / panel 28，`theme.ts` 一步一角色并删除 `pill`（宿主没有全圆角档）；elevation（T2）用 `--dsw-elevation-prominent`；模型紫（T1）在宿主 token 清单与静态色板里都不存在，保留退化。
- 运行态截图：面板 8 格 + 4 状态、收件箱/查看器/项目记忆 8 格 × 3；工作项列表/批注栏的 before/after 与窄屏暗色仍缺，见 [KI-65](../../../../KNOWN_ISSUES.md)。
- wide 模式（面板内容宽 ≥620px 的两列布局）**没有采集**：1280 画板下侧栏内容宽约 575px，仍进 narrow；M6 的 B2 只采了窄栏全宽收件箱。补齐时机随 [KI-65](../../../../KNOWN_ISSUES.md) / [KI-70](../../../../KNOWN_ISSUES.md) 的下一轮截图任务。
- 半径 `xs` 的实际解析值从 8px（`radius-sm`）改为 4px（`radius-xs`），消费 `--cwi-radius-xs` 的小徽章（`.cwi-kind`、`.cwi-type-chip` 等）因此 R8→R4；工作项列表/批注栏没有 before/after，这项变化标**未检查**，归 [KI-65](../../../../KNOWN_ISSUES.md)。
