# Cowork UI 复刻：设计源校准与 as-is 基线（M0）

Status: baseline（2026-11-28；M0 交付。M1–M4 的入口与缺口以此页为唯一清单）

本页拥有 UI 复刻的**设计源地图、四个界面的 as-is 基线、截图口径和缺口清单**。视觉 token、组件、守卫与评审的规则分别拥有在 [token-mapping.md](token-mapping.md)、[components.md](components.md)、[style-guard.md](style-guard.md)、[review-acceptance.md](review-acceptance.md)；本页不复制它们的规则。

## 1 权威顺序

动手前按这张表取事实，冲突时上面压下面。

| 优先级 | 来源 | 拥有 | 不拥有 |
|---|---|---|---|
| 1 | `src/client/**`（最新 main） | 当前真实渲染：结构、样式、状态、文案入口 | 为什么这样设计 |
| 2 | `docs/design/<feature>/` | 该界面的设计决定、可见规则、验收画板 | 当前代码的行号事实 |
| 3 | [deepseek-harness-ui.md](../../deepseek-harness-ui.md) | 宿主设计系统的规则语义与 gate 判据（参考实现） | dsh-cowork 的界面现状 |
| 4 | [PLAN-V0.2.md](../../PLAN-V0.2.md) | 产品范围与里程碑 | 界面现状与视觉规范 |

规则：

- **PLAN-V0.2.md 的界面段落只作历史。** 它写的是 M6–M12 阶段计划里的界面，不是现在的像素；照它改 UI 会改回旧状态。范围问题问 PLAN-V0.2，界面事实问代码。
- 文档与代码不一致时，按代码记录，并在 §5 登记缺口；不把文档改写成"将来会这样"，也不用状态注释代替缺口。
- 宿主 token 与组件的语义只认 [deepseek-harness-ui.md](../../deepseek-harness-ui.md) §2.2–§2.4；那篇报告的行号属于 `dsh-v0.2.2-rc.2` checkout，不是本仓库事实。
- 本页引用的行号以 2026-11-28 的工作树为准；行号漂移时改本页，不改代码语义。

## 2 界面地图

四个界面共用右侧栏外壳（`CoworkPanel` 的 tab 行）与一条会话区 View 挂载点。共同入口：

| 共同入口 | 位置 | 说明 |
|---|---|---|
| 浏览器半区 apply | [src/client/index.tsx:33](../../../src/client/index.tsx#L33) | 注册 tab 类型、tab body、title、底栏入口、批注节点与工作项 View |
| 面板外壳与 tab 行 | [src/client/panel.tsx:161](../../../src/client/panel.tsx#L161) | `CoworkPanel`；tab 类型与顺序定义在 [:80-82](../../../src/client/panel.tsx#L80-L82) |
| 面板样式表 | [src/client/styles.ts:31](../../../src/client/styles.ts#L31) | `PANEL_CSS`，注入为 `<style data-plugin-css>` |

### 2.1 主题页 v2

右侧栏单列主题列表：四组状态分组、两行卡片、固定定位的 ⋯ 菜单；宽侧栏（≥620px）时并排收件箱。

| 代码入口 | 拥有 |
|---|---|
| [src/client/list.tsx:98](../../../src/client/list.tsx#L98) | `TopicList`、`TopicGroup`、`TopicCard`（[:158](../../../src/client/list.tsx#L158)、[:231](../../../src/client/list.tsx#L231)） |
| [src/client/model.ts:180](../../../src/client/model.ts#L180) | `buildTopicViewModel`：分组、状态点、卡片动作、归档文案 |
| [src/client/panel.tsx:161](../../../src/client/panel.tsx#L161) | tab 行、宽度模式、窄栏焦点态、收件箱接线 |
| [src/client/styles.ts:31](../../../src/client/styles.ts#L31) | 列表、卡片、状态点、菜单、焦点环、暗色适配 |

现有设计文档：[topic-page.md](../topic/topic-page.md)（Status: implemented）、其中 2026-11-10 的收件箱扩展段落指向 [topic-inbox.md](../inbox/topic-inbox.md)。交接记录：[TOPIC_PAGE_HANDOFF.md](../../handoff/TOPIC_PAGE_HANDOFF.md)。

as-is 截图：[topic-demo.png](../topic/assets/topic-demo.png) · [topic-demo-overview.png](../topic/assets/topic-demo-overview.png) · [topic-demo-archive.png](../topic/assets/topic-demo-archive.png)；可复现源 [topic-demo.html](../topic/assets/topic-demo.html) 与同目录 `topic-demo.css`。

### 2.2 收件箱

宽侧栏右侧列（`minmax(280px, 1fr)`，独立滚动）；窄侧栏改为顶部横幅进入面板内全宽收件箱。四类请求卡（评审、权限审批、ask-user、PLAN 待确认）+ 五类只读通知；解决后在卡片下方追加用户回复。

| 代码入口 | 拥有 |
|---|---|
| [src/client/inbox.tsx:69](../../../src/client/inbox.tsx#L69) | `InboxPanel`；请求线程 `RequestThread`（[:154](../../../src/client/inbox.tsx#L154)） |
| [src/client/inbox-model.ts:41](../../../src/client/inbox-model.ts#L41) | 宽栏断点 `WIDE_PANEL_MIN_PX = 620`、标题/空态/加载文案、四类 detail 顺序、筛选与通知标签 |
| [src/client/inbox-layout.ts](../../../src/client/inbox-layout.ts) | 两列列宽、列间距与容器几何常量 |
| [src/panel/inbox-api.ts](../../../src/panel/inbox-api.ts) | 面板路由与读模型装配 |

现有设计文档：[topic-inbox.md](../inbox/topic-inbox.md)（Status: implemented，§14 记录实现偏差）、跨对象决策 [cross-cutting-decisions.md](../cross-cutting/cross-cutting-decisions.md)。交接记录：[TOPIC_INBOX_HANDOFF.md](../../handoff/TOPIC_INBOX_HANDOFF.md)。

as-is 截图：[topic-reminder-demo.png](../inbox/assets/topic-reminder-demo.png)（1600×1950）· [已回复](../inbox/assets/topic-reminder-demo-replied.png) · [PLAN 修改](../inbox/assets/topic-reminder-demo-plan-revise.png) · [窄栏](../inbox/assets/topic-reminder-demo-narrow.png) · [筛选](../inbox/assets/topic-reminder-demo-filtered.png)。

### 2.3 工作项

两处界面：右侧栏工作项列表，以及挂在会话区 View 标签上的查看器（纸面 + 工具栏 + 批注栏 + 附件）。查看器内部已实现 Markdown 阅读/源码切换、块级与选区批注、附件双向管线、跨会话只读。

| 代码入口 | 拥有 |
|---|---|
| [src/client/work-item/panel.tsx:408](../../../src/client/work-item/panel.tsx#L408) | `WorkItemViewer`：加载/空/错误/冲突态、纸面与工具栏装配 |
| [src/client/work-item/list.tsx:851](../../../src/client/work-item/list.tsx#L851) | `WorkItemList`：搜索、待确认合并、已完成折叠卡 |
| [src/client/work-item/rail.tsx:544](../../../src/client/work-item/rail.tsx#L544) | `CommentRail`：两级批注栏（列表 ↔ 单条会话） |
| [src/client/work-item/view-registration.ts:29](../../../src/client/work-item/view-registration.ts#L29) | `bindWorkItemView`：挂进宿主 `conversation.view` |
| [src/client/work-item/styles.ts:33](../../../src/client/work-item/styles.ts#L33) | `WORK_ITEM_CSS`：本界面自有 `--cwi-*` 刻度（亮色 hex，暗色走宿主别名） |
| [src/client/styles.ts:31](../../../src/client/styles.ts#L31) | 列表在面板内的样式；查看器样式独立于面板表 |

现有设计文档：[work-item-artifact-viewer.md](../work-item/work-item-artifact-viewer.md)、[work-item-frontend.md](../work-item/work-item-frontend.md)、[work-item-backend.md](../work-item/work-item-backend.md)、[work-item-main-view-tab.md](../work-item/work-item-main-view-tab.md)、[work-item-rail-and-annotation.md](../work-item/work-item-rail-and-annotation.md)、[wysiwyg-markdown-editor.md](../work-item/wysiwyg-markdown-editor.md)、[attachment-pipeline.md](../work-item/attachment-pipeline.md)、[annotation-prompt-ux.md](../work-item/annotation-prompt-ux.md)；视觉基线 [visual-acceptance.md](../work-item/visual-acceptance.md)（仅本界面）。交接记录：[WORK_ITEM_HANDOFF.md](../../handoff/WORK_ITEM_HANDOFF.md) · [WORK_ITEM_RESULT.md](../../handoff/WORK_ITEM_RESULT.md)。

as-is 截图：[work-item-main-tab-demo.png](../work-item/assets/work-item-main-tab-demo.png)（3840×1800）· [批注栏](../work-item/assets/annotation-rail-demo.png) · [Markdown 阅读](../work-item/assets/wysiwyg-editor-demo.png) · [附件管线](../work-item/assets/attachment-pipeline-demo.png) · [查看器总览](../work-item/assets/work-item-demo.png)。

### 2.4 项目记忆

**as-is 是占位，不是界面。** 右侧栏 tab 已存在，body 渲染一行占位文案：

- [src/client/panel.tsx:80](../../../src/client/panel.tsx#L80) 声明 `memory` tab；[:619-621](../../../src/client/panel.tsx#L619-L621) 是占位分支，渲染"项目记忆标签与工作项类型扩展一起实现。"。
- 服务端已就绪：[src/domains/memory/memory.ts:40](../../../src/domains/memory/memory.ts#L40)（`MEMORY_KINDS`、文件与渲染）、[src/tools/memory.ts:34](../../../src/tools/memory.ts#L34)（记忆工具注册）、[src/app/apply.ts](../../../src/app/apply.ts)（注入）。
- 客户端没有对应组件、路由或样式；因此本界面没有可对照的 as-is 样式代码。

现有设计文档：[project-memory-tab.md](../memory/project-memory-tab.md)（Status: draft，design approved 2026-11-10；implementation not started）。

as-is 截图：[memory-demo.png](../memory/assets/memory-demo.png)（2560×1800，设计交互稿导出，**不代表运行态**）。

复刻判定：这个界面是"有设计稿、无实现"，复刻任务等于实现（M4 试点候选），不是改样式。它必须先补客户端组件与路由，才能进入 token/组件/守卫的范围。

## 3 截图口径

四界面的截图都来自 `docs/design/<feature>/assets/` 下可复现的 HTML 交互稿（同目录 `.html` + `.css` 是渲染源），**不是运行态实拍**。口径：

| 类别 | 允许 | 禁止 |
|---|---|---|
| 设计稿截图 | 说明布局意图、作为目标对照 | 作为 as-is 证据、作为"已实现"证明 |
| 运行态实拍 | as-is 基线与验收证据，按 [review-acceptance.md](review-acceptance.md) 采集 | 用设计稿渲染图冒充 |
| before/after | 改动前采集 before，内容/主题/视口/状态一致 | 事后补 before、用 fixture 冒充 before |

采集参数、画板尺寸与逐场景清单沿用 [visual-acceptance.md](../work-item/visual-acceptance.md) §1 与 §9（1280×900 亮/暗、768 窄屏、`deviceScaleFactor=2`），扩展到另外三个界面时以该文件为准并在 M1 起为面板与收件箱补同样一份基线。**运行态实拍**：M1 起采集。工作项列表与批注栏两处已在真实宿主 + Chromium 下按 1280/1024/768/390 与暗色 1280 出图，见 [assets/m1/](assets/m1/) 与 [M1 结果 §2.1](../../handoff/UI_REPLICATION_M1_RESULT.md)；主题页、收件箱、项目记忆仍只有交互稿导出，见缺口 G1。

## 4 阶段与子计划

| 阶段 | 交付 | 拥有的规则 |
|---|---|---|
| M0（本次） | 本页 + 四个子计划 + [docs/ui.md](../../ui.md) + [ui skill](../../../.agents/skills/ui/SKILL.md) | 源地图、缺口、口径 |
| M1 | 四界面 token 迁移 | [token-mapping.md](token-mapping.md) |
| M2 | 控件收敛为项目原语 | [components.md](components.md) |
| M3 | 规则变可执行守卫 | [style-guard.md](style-guard.md) |
| M4 | 试点迁移 + 评审验收闭环 | [review-acceptance.md](review-acceptance.md) |

顺序不可颠倒的理由：守卫要检查的规则由 M1/M2 定形；先写守卫会把当前存量钉成制度。

## 5 缺口清单

| id | 缺口 | 证据 | 去向 |
|---|---|---|---|
| G1 | 运行态 as-is 截图：工作项两处已采集（M1），主题页 / 收件箱 / 项目记忆仍只有交互稿导出 | §3；[assets/m1/](assets/m1/) 十张运行态图 + [M1 结果 §2.1](../../handoff/UI_REPLICATION_M1_RESULT.md)；其余界面仍是 `docs/design/*/assets/*.png` | 部分关闭；剩余三界面在 M4 试点前按 §3 采集，[review-acceptance.md](review-acceptance.md) 判红 |
| G2 | 主题页与收件箱没有共享视觉基线；只有工作项有 | [visual-acceptance.md](../work-item/visual-acceptance.md) 标题写明只拥有工作项 | M1 抽公共画板与测量口径，三界面共用 |
| G3 | 工作项亮色主题不吃宿主 token：`--cwi-*` 亮色是本地 hex，暗色才走 `--dsw-alias-*` | [work-item/styles.ts:38-70](../../../src/client/work-item/styles.ts#L38-L70) 对 [:73-100](../../../src/client/work-item/styles.ts#L73-L100) | [token-mapping.md](token-mapping.md) |
| G4 | 控件各自手写：tab、卡片、chip、⋯ 菜单、按钮、提示条在面板与工作项各有一套；没有项目原语层 | `cw-*` 与 `cwi-*` 两套类名前缀并存；宿主 `ui-primitives` 不能运行时 import | [components.md](components.md) |
| G5 | 样式规则没有门禁：`npm run check` 不检查 `src/client/**` 的样式字面量 | 计数与命令在 [style-guard.md](style-guard.md) §6；`tools/workflow.json` 的 forbidden-regex 指向 Markdown 与全仓库冲突标记/密钥，`source-hygiene` 只查 `console`、`debugger`、`@ts-ignore` | [style-guard.md](style-guard.md) |
| G6 | 项目记忆只有 tab 与占位文案，无实现 | [panel.tsx:619-621](../../../src/client/panel.tsx#L619-L621)；服务端 [memory.ts](../../../src/domains/memory/memory.ts) 已就绪 | 实现类工作，M4 试点；不在 M1–M3 的样式范围 |
| G7 | 评审与验收没有单一规则：工作项有验收清单，四界面共用的"谁的证据、怎么判红"缺失 | [visual-acceptance.md](../work-item/visual-acceptance.md) §9–§10 只覆盖工作项 | [review-acceptance.md](review-acceptance.md) |
| G8 | 设计源分散：PLAN-V0.2、feature 设计记录、交互稿、代码四者的先后顺序此前没有成文 | 各文档各写一段界面现状，没有统一裁定规则 | 本页 §1 |

活动记录（`activity`）tab 同样只有占位，但它不在本次四界面范围内，不登记为缺口。

## 6 未决项

- G3 的别名族选择（`--dsw-alias-brand-primary` 还是 `--dsw-alias-state-business-primary`）需要在 M1 用编辑器实测两主题后定；现有暗色映射用的是后者（[work-item/styles.ts:83](../../../src/client/work-item/styles.ts#L83)），默认沿用它。
- G1 的采集依赖真实宿主与 Chromium；本机能否稳定跑通浏览器 lane 到四界面，M1 开工前先用一条命令验证，不通过先修 lane。
