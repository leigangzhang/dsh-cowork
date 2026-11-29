# UI 复刻 M2：组件收敛

Status: plan（2026-11-28；M0 定形，M2 执行）

## 目标

把四个界面的控件收敛成一层项目内原语：一个概念一套实现、一套状态集、一份可达性要求。目标不是做通用组件库，而是让同一语义不再出现两套样式与两套交互。

边界事实：插件不能运行时 import 宿主 `ui-primitives` 的组件（[deepseek-harness-ui.md](../../deepseek-harness-ui.md) §2.4）。所以"复刻"是按宿主规则重画，不是复用组件；能共享的只有 CSS 变量、DOM 语义和交互契约。

## 规则

### 1 原语清单

每行是一个原语；"现状"列指出今天有几套实现。

| 原语 | 语义 | 现状 | 状态集 |
|---|---|---|---|
| 面板 tab 行 | 互斥视图切换（`role="tablist"` 语义） | `.cw-tabs` / `.cw-tab`（[styles.ts:53-57](../../../src/client/styles.ts#L53-L57)）与工作项视图 tab `.cwi-mode-option` 两套 | active / hover / focus-visible |
| 按钮 | 主操作、次操作、图标按钮 | `.cw-button`、`.cw-button-primary`、`.cw-icon-button`（[styles.ts:105-146](../../../src/client/styles.ts#L105-L146)）与工作项 `.cwi-primary` / `.cwi-secondary` 两套 | default / hover / active / focus-visible / disabled |
| 卡片 | 列表项容器（主题卡、工作项卡、请求卡） | `.cw-card` 带 `data-group`/`data-pending` 变体；工作项 `.cwi-card`（列表卡）与 `.cwi-thread`（批注卡，[rail-styles.ts:56](../../../src/client/work-item/rail-styles.ts#L56)）自成一套 | default / hover / selected / disabled（跨会话只读） |
| 徽章 | 只读状态标记（不参与点击） | `.cw-card-marker`（`data-marker` 变体）与 `.cwi-chip` / `.cwi-attachment-model` | 按枚举取色，无交互态 |
| 分组头 | 分组标题 + 计数 + 折叠 | `.cw-group-head`、`.cw-group-toggle`、`.cw-group-count`；工作项 `.cwi-group-title` 另有一套（[work-item/styles.ts:122](../../../src/client/work-item/styles.ts#L122)） | default / hover / expanded |
| ⋯ 菜单 | 浮层动作入口 | 面板的固定定位菜单（避开侧栏滚动裁剪）与工作项 `.cwi-menu-item` 两套 | closed / open / item hover / focus-visible |
| 回执 / 提示条 | 操作结果与只读提示 | `.cw-receipt`（`data-kind=ok|failed`）与工作项 `.cwi-receipt` | ok / failed / neutral |
| 加载 / 空 / 错误 | 三态占位 | `.cw-skeleton-bar`、`.cw-tab-placeholder`；工作项 `.cwi-skeleton`、`.cwi-empty`、`.cwi-error` | loading / empty / error（错误必带重试） |
| 输入 | 单行输入与搜索 | `.cw-req-input`（[styles.ts:1087](../../../src/client/styles.ts#L1087)）与 `.cwi-search-input`（[work-item/styles.ts:110](../../../src/client/work-item/styles.ts#L110)） | default / focus-visible / invalid / disabled |
| 焦点环 | 键盘可见焦点 | 两套样式各写一次；面板在 [styles.ts:151](../../../src/client/styles.ts#L151) | 2px accent outline，offset 2px |

新增原语进这张表才允许写；不加表就手写第二套实现，评审按 [review-acceptance.md](review-acceptance.md) 判红。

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

几何相似不是理由：同宽同高不改变语义（[deepseek-harness-ui.md](../../deepseek-harness-ui.md) §2.4 的易混对）。

### 4 状态、键盘与可达性

- 固定状态集：default / hover / active / focus-visible / disabled；hover 只是增强，不承载可达性。
- CSS hover 只写在 `@media (hover: hover)` 内；触摸端动作仍可见或经显式控件可达。
- `:focus-visible` 2px accent outline、offset 2px；不得用 `outline: none` 换取"干净"。
- 菜单：Esc 关闭并把焦点归还触发元素；tablist：`aria-selected` 与下划线同时切换；禁用用 `aria-disabled` + 不可触发，不只是变灰。
- 每个原语都要能只用键盘完成它的主任务。

### 5 实现形态

- 样式仍是字符串常量 + 一次 `<style data-plugin-css>` 注入（现状 `ensurePanelStyles` / `ensureWorkItemStyles` / `ensureAnnotationStyles`）；不引 Tailwind、组件库或运行时 CSS-in-JS。
- 组件是普通 React 函数组件，props 类型显式；不为了"可复用"预留没人要的 props。
- 产品文案不写在原语内部：label 由调用方的常量表提供（现状 [model.ts](../../../src/client/model.ts) 与 [inbox-model.ts](../../../src/client/inbox-model.ts) 的常量模式）。

## 验收清单

- [ ] 原语清单表覆盖四界面全部控件；每行有消费方（文件:行）、owner 样式文件、状态集。
- [ ] 同一语义只剩一套实现；未合并项在 [design-baseline.md](design-baseline.md) §5 登记 id 与退休触发。
- [ ] 三个互斥切换场景（面板 tab、工作项视图 tab、收件箱筛选）用同一原语，或写明语义差异与理由。
- [ ] 每个原语有键盘路径证明（测试或操作记录），焦点可见且可归还。
- [ ] 没有新增运行时依赖；样式注入仍是每个界面一次。
- [ ] 390px 下无重叠、裁切、页面级横向滚动或不可达主操作（口径见 [visual-acceptance.md](../work-item/visual-acceptance.md) §8–§9）。
- [ ] `npm run check` 通过，[style-guard.md](style-guard.md) 的守卫对新原语同样生效。

## 未决

- 共享原语是否新开目录（如 `src/client/ui/`）：新模块会同时命中 `tools/coverage-map.json` 的逐文件 100% 行覆盖与 `tools/export-baseline.json` 的导出登记。M2 开工前先把这两处的改法写进任务契约，否则新模块必红，且不能用降覆盖或加豁免绕过。
- 工作项 `.cwi-*` 前缀是否改名：默认不改；改名要一次动三份截图与现有测试，收益不足以支撑。
