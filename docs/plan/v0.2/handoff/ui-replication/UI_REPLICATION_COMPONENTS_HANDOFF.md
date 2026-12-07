# UI 复刻 M2：组件收敛

> 归档记录：本文只用于追溯，不是当前 UI 规则；截图和 manifest 已清理，证据见 PR #89 / Git 历史。

Status: plan（2026-11-28；M0 定形，M2 执行）

## 目标

把四个界面的控件收敛成一层项目内原语：一个概念一套实现、一套状态集、一份可达性要求。目标不是做通用组件库，而是让同一语义不再出现两套样式与两套交互。

边界事实：插件不能运行时 import 宿主 `ui-primitives` 的组件（[deepseek-harness-ui.md](./UI_REPLICATION_SOURCE_STUDY_RESULT.md) §2.4）。所以"复刻"是按宿主规则重画，不是复用组件；能共享的只有 CSS 变量、DOM 语义和交互契约。

## 规则

### 1 原语清单

每行是一个原语；"现状"列指出今天有几套实现。

| 原语 | 语义 | 现状 | 状态集 |
|---|---|---|---|
| 面板 tab 行 | 互斥视图切换（`role="tablist"` 语义） | 面板 `.cw-tab` 由共享 `Button role="tab"` 渲染（[styles.ts:54-58](../../../../../src/client/styles.ts#L54-L58)）；工作项视图 tab `.cwi-mode-option` 仍是自有标记，未迁 | active / hover / focus-visible |
| 按钮 | 主操作、次操作、图标按钮 | 面板 `.cw-button`、`.cw-button-primary`、`.cw-icon-button`、`.cw-breadcrumb`、`.cw-needs-you`、`.cw-footer-button`（[styles.ts:105-146](../../../../../src/client/styles.ts#L105-L146)）、工作项按钮与收件箱的 `.cw-req-action`/`.cw-req-open`/`.cw-inbox-pager-button`/`.cw-inbox-note-link`/`.cw-inbox-filter-clear` 都经共享 `Button` 渲染，各自保留类名 | default / hover / active / focus-visible / disabled |
| 卡片 | 列表项容器（主题卡、工作项卡、请求卡） | 面板 `.cw-card`（`data-group`/`data-pending` 变体）经 `Card as="article"`；工作项 `.cwi-card` 同；收件箱 `.cw-thread` 经 `Card as="article"`，`.cw-req-card`/`.cw-inbox-item-note` 经 `Card as="div"`；`.cwi-thread`（批注卡，[rail-styles.ts:56](../../../../../src/client/work-item/rail-styles.ts#L56)）仍自有 | default / hover / selected / disabled（跨会话只读） |
| 徽章 | 只读状态标记（不参与点击） | 面板 `.cw-card-marker`（`data-marker` 变体）、收件箱 `.cw-inbox-count`/`.cw-inbox-option-tag`/`.cw-req-exit` 与工作项 `.cwi-chip` 都经共享 `Chip`；tone 取 neutral/accent/ok/warn/danger/model；`.cwi-attachment-model` 仍是自有 span | 按枚举取色，无交互态 |
| 分组头 | 分组标题 + 计数 + 折叠 | 面板可折叠的 `.cw-group-toggle` 经共享 `Button`（`.cw-group-head`/`.cw-group-count` 是标记）；工作项 `.cwi-group-title` 仍是自有标记（[work-item/styles.ts:122](../../../../../src/client/work-item/styles.ts#L122)） | default / hover / expanded |
| ⋯ 菜单 | 浮层动作入口 | 面板卡片菜单、工作项排序菜单与查看器 ⋯ 菜单都经共享 `Menu`/`MenuItem`；面板只保留固定定位（避开侧栏滚动裁剪）与紧凑尺寸，查看器只保留锚点偏移，表面来自 `.cwk-menu` | closed / open / item hover / focus-visible |
| 回执 / 提示条 | 操作结果与只读提示 | `.cw-receipt`（`data-kind=ok|failed`）与工作项 `.cwi-receipt` | ok / failed / neutral |
| 加载 / 空 / 错误 | 三态占位 | 面板 `.cw-skeleton`/`.cw-skeleton-bar` 经 `Skeleton`、`.cw-notice` 三态经 `EmptyState`；收件箱 `.cw-inbox-loading`/`.cw-inbox-empty` 与 `.cw-inbox-error`（带重试）经 `EmptyState`；工作项 `.cwi-skeleton`/`.cwi-empty`/`.cwi-error` 同。`.cw-tab-placeholder` 是只读文本，未迁 | loading / empty / error（错误必带重试） |
| 输入 | 单行输入与搜索 | `.cw-req-input` 的单行用法经 `Input`、容器经 `Field as="label"`；`.cwi-search-input`（[work-item/styles.ts:110](../../../../../src/client/work-item/styles.ts#L110)）仍自有；收件箱的多行评论框与单选/复选行仍是原生控件（本表未覆盖） | default / focus-visible / invalid / disabled |
| 焦点环 | 键盘可见焦点 | 两套样式各写一次；面板在 [styles.ts:151](../../../../../src/client/styles.ts#L151) | 2px accent outline，offset 2px |

新增原语进这张表才允许写；不加表就手写第二套实现，评审按 [review-acceptance.md](./UI_REPLICATION_REVIEW_ACCEPTANCE_HANDOFF.md) 判红。

### 1.1 B1 迁移：面板 tab 行与主题列表（2026-11-29）

面板外壳 [panel.tsx](../../../../../src/client/panel.tsx) 与主题列表 [list.tsx](../../../../../src/client/list.tsx) 的控件已全部改由本表原语渲染，类名、`data-*`、`data-testid` 与 aria 契约保持不变。

| 面板控件 | 原语 | 保留的钩子 |
|---|---|---|
| tab 行（4 个） | `Button role="tab"` | `.cw-tab`、`data-testid="cw-tab"`、`data-tab`、`data-active`、`aria-selected` |
| 面包屑 / 刷新 / needs-you 横幅 / footer 入口 / 收件箱返回 | `Button` | 各自类名、`data-testid`（`cw-needs-you-banner`、`cw-inbox-back`）、`aria-label`、`disabled` |
| 主题卡外壳 | `Card as="article"` | `.cw-card`、`data-group`/`data-topic-id`/`data-marker`/`data-pending` |
| 卡片主按钮 / 筛选 / ⋯ | `Button` | `.cw-card-open`；`.cw-card-filter`（`aria-pressed`、`data-topic-id`/`data-active`）；`.cw-card-more`（`aria-haspopup`/`aria-expanded`/`aria-controls`） |
| 卡片标记 | `Chip` | `.cw-card-marker[data-marker]` |
| 已解决组折叠头 | `Button` | `.cw-group-toggle`、`aria-expanded`/`aria-controls` |
| ⋯ 菜单 / 菜单项 | `Menu` / `MenuItem` | `.cw-card-menu[data-flipped]`、`role=menu`/`menuitem`、`data-action`、`处理中…` 文案 |
| loading / empty / error | `Skeleton` / `EmptyState` | `.cw-skeleton` + `.cw-skeleton-bar`；`.cw-notice[data-notice]`、`role="alert"`、刷新/重试按钮 |

扩展的 props（全部可选、向后兼容，既有调用不需改）：

| 原语 | 新 props | 理由 |
|---|---|---|
| `Button` | `role?: 'tab'`、`ariaSelected`、`ariaControls`、`ariaHaspopup?: 'menu'`、`buttonRef` | tablist 的 tab 语义只能由按钮承担；⋯ 触发器既是菜单的定位锚点又是 Escape 的焦点目标，需要 ref |
| `Menu` | `id`、`style`、`data`、`onKeyDown`、`menuRef` | 触发器的 `aria-controls` 要指向菜单 id；固定定位菜单要传视口坐标；Tab/方向键/Home/End 归拥有者；首项聚焦与外点判断需要 ref |
| `MenuItem` | `className`、`data` | 保留 `.cw-card-menu-item` 与 `data-action` 语义色 |
| `EmptyState` | `data` | 保留 `.cw-notice[data-notice]` |

菜单表面归一化：面板只留定位与宽度，其余交给共享层。选择器写成 `.cw-card-menu.cwk-menu`（两个类）而不是 `.cw-card-menu`：共享表 [ui/styles.ts](../../../../../src/client/ui/styles.ts) 被内联进 `PANEL_CSS` 与 `WORK_ITEM_CSS` 两次，而 work-item 的 `<style>` 在面板之后挂载，单类名的 `.cw-card-menu` 会输给后挂载的 `.cwk-menu`（实测：位置会退回 `absolute` 而被定位到视口外）。`.cw-card-menu-item` 的盒模型规则整条删除——高度、内边距、字号由 `.cwk-menu-item` 拥有。打开态可见差异：菜单内边距 3→4px、项内边距 `0 9px`→`5px 8px`、项高 28→约 24px、字号 12→11.5px、项圆角 5→8px、边框色与阴影换成共享层 token。

### 1.2 B2 迁移：收件箱（2026-11-29）

[inbox.tsx](../../../../../src/client/inbox.tsx) 的控件已改由本表原语渲染，类名、`data-*`、`data-testid` 与 aria 契约保持不变。

| 收件箱控件 | 原语 | 保留的钩子 |
|---|---|---|
| 请求线程外壳 | `Card as="article"` | `.cw-thread`、`data-item-kind`/`data-request-id`/`data-request-kind`/`data-status`/`data-pending`/`data-topic-id` |
| 请求卡外壳 | `Card as="div"` | `.cw-req-card`、`data-request-kind`/`data-status`、`data-testid="cw-inbox-request-card"` |
| 通知行外壳 | `Card as="div"` | `.cw-inbox-item-note`、`data-item-kind`/`data-notice-id`/`data-topic-id` |
| 所有动作按钮 | `Button` | `.cw-req-action`（`data-action`）、`.cw-req-open`、`.cw-inbox-pager-button`（aria-label）、`.cw-inbox-note-link`、`.cw-inbox-filter-clear` |
| 计数 / 推荐 / 验证结果 | `Chip` | `.cw-inbox-count`、`.cw-inbox-option-tag`（tone=accent）、`.cw-req-exit`（`data-exit`） |
| 带标签的单行输入 | `Field as="label"` + `Input` | `.cw-req-field`、`.cw-req-label`、`.cw-req-input`、`data-testid="cw-inbox-answer"`/`cw-inbox-comment` |
| 多行评论框 | `Field as="label"` + 原生 textarea | `.cw-req-field`、`.cw-req-input`、`data-testid="cw-inbox-comment"` |
| loading / empty / error | `EmptyState` | `.cw-inbox-loading`、`.cw-inbox-empty`（`data-testid`）、`.cw-inbox-error`（重试） |

`Field` 新增 `as?: 'div' | 'label'`：收件箱的 `.cw-req-field` 用它自己的文字命名被包裹的控件，`div` 版本没有这个语义。`Chip` 的 tone 增加 `accent`，用于「推荐」标记。多行评论框没有专门的多行原语，用 `Field as="label"` 包住原生 textarea；单选/复选行与状态行（`.cw-req-status`、`.cw-inbox-receipt`）也不在原语表内，保留原生/文本节点。

### 1.3 B4 迁移：查看器 ⋯ 菜单（2026-11-29）

[viewer-header.tsx](../../../../../src/client/work-item/viewer-header.tsx) 的触发按钮改为 `Button`，浮层改为 `Menu`/`MenuItem`。查看器样式表只保留 `.cwi-menu` 的锚点偏移（`right/top/z-index`）；边框、填充、半径、阴影、项内边距、字号与 hover/focus 规则全部交回 `.cwk-menu`/`.cwk-menu-item`，与面板卡片菜单共用一套表面。打开态可见差异：项内边距 `6 8`→`5 8`、字号 11→11.5、项圆角 5→8、外框圆角 8→12、阴影改为宿主 elevation（见 [token-mapping](./UI_REPLICATION_TOKEN_MAPPING_HANDOFF.md) §5 的 T2）。

未迁移项（本轮有意保留）：`.cw-receipt` 保持 `<p role="status">`（短生命周期的状态行，不是空/错态，套 `EmptyState` 会带进动作容器）；`.cw-group-title`、`.cw-project`、`.cw-tab-placeholder` 是只读文本节点，无控件语义；工作项查看器内部（纸面、编辑器、附件、批注投递）仍用本界面自有实现，按批次另行迁移。

半径：B5 已核实完整宿主刻度（xs 4 / sm 8 / md 12 / lg 16 / xl 20 / panel 28），`theme.ts` 改为一步一角色并删掉 `pill`（宿主没有全圆角档，胶囊不再被压成 8px）。已验证的字面半径仍按守卫基线冻结；新增代码必须用 `--cwk-radius-*`。

### 2 一个概念一套实现

- 类名前缀：新增原语统一 `cw-`；`cwi-` 前缀保留（改名会同时打碎三份截图与测试），但不再新增。
- 变体用 `data-*` 表达，沿用现有 `data-group`、`data-kind`、`data-marker`、`data-pending` 的模式；不新增第二套语义类名（`cw-card-blocked-blue` 这类禁止）。
- 抽取门槛：同一语义出现第三个消费方时才抽到共享层（AGENTS.md 的"第三次再抽象"）；抽取时保留旧类名一版做别名，避免同一次改动同时动三处视觉。
- 视觉差异用 variant 表达，不复制一份 class 再改色。

### 3 组件选择由交互语义定

| 交互 | 正确控件 | 常见误用 |
|---|---|---|
| 只读状态 | 徽章（Tag 语义） | 用可选中胶囊冒充状态 |
| 可多选、互相独立的筛选 | 胶囊（Pill 语义） | 用 tablist 表达多选 |
| 互斥视图切换 | tablist（`aria-selected`） | 用按钮组或胶囊表达页面切换 |
| 有菜单内容的浮层 | 菜单（Esc 关闭、焦点归还） | 用 tooltip 承载动作 |

几何相似不是理由：同宽同高不改变语义（[deepseek-harness-ui.md](./UI_REPLICATION_SOURCE_STUDY_RESULT.md) §2.4 的易混对）。

### 4 状态、键盘与可达性

- 固定状态集：default / hover / active / focus-visible / disabled；hover 只是增强，不承载可达性。
- CSS hover 只写在 `@media (hover: hover)` 内；触摸端动作仍可见或经显式控件可达。
- `:focus-visible` 2px accent outline、offset 2px；不得用 `outline: none` 换取"干净"。
- 菜单：Esc 关闭并把焦点归还触发元素；tablist：`aria-selected` 与下划线同时切换；禁用用 `aria-disabled` + 不可触发，不只是变灰。
- 每个原语都要能只用键盘完成它的主任务。

### 5 实现形态

- 样式仍是字符串常量 + 一次 `<style data-plugin-css>` 注入（现状 `ensurePanelStyles` / `ensureWorkItemStyles` / `ensureAnnotationStyles`）；不引 Tailwind、组件库或运行时 CSS-in-JS。
- 组件是普通 React 函数组件，props 类型显式；不为了"可复用"预留没人要的 props。
- 产品文案不写在原语内部：label 由调用方的常量表提供（现状 [model.ts](../../../../../src/client/model.ts) 与 [inbox-model.ts](../../../../../src/client/inbox-model.ts) 的常量模式）。

## 验收清单

- [ ] 原语清单表覆盖四界面全部控件；每行有消费方（文件:行）、owner 样式文件、状态集。
- [ ] 同一语义只剩一套实现；未合并项在 [design-baseline.md](./UI_REPLICATION_DESIGN_BASELINE_HANDOFF.md) §5 登记 id 与退休触发。
- [ ] 三个互斥切换场景（面板 tab、工作项视图 tab、收件箱筛选）用同一原语，或写明语义差异与理由。
- [ ] 每个原语有键盘路径证明（测试或操作记录），焦点可见且可归还。
- [ ] 没有新增运行时依赖；样式注入仍是每个界面一次。
- [ ] 390px 下无重叠、裁切、页面级横向滚动或不可达主操作（口径见 [visual-acceptance.md](../../design/work-item/visual-acceptance.md) §8–§9）。
- [ ] `npm run check` 通过，[style-guard.md](./UI_REPLICATION_STYLE_GUARD_HANDOFF.md) 的守卫对新原语同样生效。

## 未决

- 共享原语是否新开目录（如 `src/client/ui/`）：新模块会同时命中 `tools/coverage-map.json` 的逐文件 100% 行覆盖与 `tools/export-baseline.json` 的导出登记。M2 开工前先把这两处的改法写进任务契约，否则新模块必红，且不能用降覆盖或加豁免绕过。
- 工作项 `.cwi-*` 前缀是否改名：默认不改；改名要一次动三份截图与现有测试，收益不足以支撑。
