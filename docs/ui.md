# Cowork 面板 UI

右侧栏 `Cowork` 面板与会话区工作项查看器的当前 UI 事实，以及改 UI 时该看哪份规则。界面设计与复刻计划在 [design/ui-replication/design-baseline.md](design/ui-replication/design-baseline.md) 与四个子计划；本页只回答"现在长什么样、入口在哪、按什么规则改、怎么验"。

## 界面与入口

| 界面 | 入口 | 设计记录 | 状态 |
|---|---|---|---|
| 面板外壳与 tab 行 | [src/client/panel.tsx:268](../src/client/panel.tsx#L268) | [topic-page.md](design/topic/topic-page.md) | 已实现并已迁移到共享原语（M5/B1） |
| 主题页 v2（列表、分组、卡片、⋯ 菜单） | [src/client/list.tsx:135](../src/client/list.tsx#L135)（卡片 [:267](../src/client/list.tsx#L267)、状态 [:51](../src/client/list.tsx#L51)）、[model.ts:180](../src/client/model.ts#L180) | [topic-page.md](design/topic/topic-page.md) | 已实现并已迁移（M5/B1） |
| 收件箱（请求卡与通知） | [src/client/inbox.tsx:77](../src/client/inbox.tsx#L77)、[inbox-model.ts:41](../src/client/inbox-model.ts#L41) | [topic-inbox.md](design/inbox/topic-inbox.md) | 已实现并已迁移到共享原语（M6/B2） |
| 工作项列表与查看器 | [work-item/panel.tsx:408](../src/client/work-item/panel.tsx#L408)、[work-item/list.tsx:851](../src/client/work-item/list.tsx#L851)、[view-registration.ts:29](../src/client/work-item/view-registration.ts#L29) | [work-item/](design/work-item/) 下的设计与 [visual-acceptance.md](design/work-item/visual-acceptance.md) | 已实现；列表与批注栏已迁移 |
| 项目记忆 | tab 已存在（[panel.tsx:88](../src/client/panel.tsx#L88)），body 是占位（[:689](../src/client/panel.tsx#L689)） | [project-memory-tab.md](design/memory/project-memory-tab.md) | 未实现 |
| 活动记录（Artifact 工作室与活动流） | 同上占位分支 | [artifact-studio-activity-stream.md](design/artifact-studio/artifact-studio-activity-stream.md) | 未实现 |

浏览器半区的注册面（tab 类型、tab body、title、底栏入口、批注节点、工作项 View）都在 [src/client/index.tsx:33](../src/client/index.tsx#L33)。

## 样式落点

样式是 CSS 字符串常量，每个界面注入一次 `<style data-plugin-css>`，不引组件库、Tailwind 或运行时 CSS-in-JS。七个模块：

| 模块 | 拥有 |
|---|---|
| [src/client/styles.ts](../src/client/styles.ts) | 面板外壳、tab、列表、主题卡、收件箱、请求卡、菜单定位和焦点环 |
| [src/client/ui/styles.ts](../src/client/ui/styles.ts) | 共享原语样式 + `--cwk-*` 别名层（`CWK_CSS`，内联进面板表与工作项表） |
| [src/client/annotation-styles.ts](../src/client/annotation-styles.ts) | 批注投递消息的折叠与提示行 |
| [src/client/work-item/styles.ts](../src/client/work-item/styles.ts) | 工作项列表与查看器外壳、纸面、工具栏、菜单 |
| [src/client/work-item/reading-styles.ts](../src/client/work-item/reading-styles.ts) | Markdown 阅读排版 |
| [src/client/work-item/rail-styles.ts](../src/client/work-item/rail-styles.ts) | 批注栏与几何手柄 |
| [src/client/work-item/attachment-styles.ts](../src/client/work-item/attachment-styles.ts) | 附件缩略图与预览弹层 |

## token 与主题：当前事实

- 取色走宿主公开别名（`--dsw-alias-*`、`--dsw-specific-sidebar-fill`、`--dsh-content-font-size*`），设计稿色值只作 `var(--token, #hex)` 的 fallback；面板局部只有一个别名 `--cw-surface-muted`（[styles.ts:40](../src/client/styles.ts#L40)）。
- `--cwk-*` 是本仓库的薄别名层，由 [theme.ts](../src/client/theme.ts) 生成（18 个语义角色 + 半径；暗色只换 fallback），经 [ui/styles.ts:109](../src/client/ui/styles.ts#L109) 的 `CWK_CSS` 注入。
- 面板与工作项列表已用共享原语，DOM 同时保留旧 `cw-*`/`cwi-*` 类与新的 `cwk-*` 类。**双内联顺序陷阱**：`CWK_CSS` 同时内联进面板表与工作项表，工作项表挂载在后；面板内只写单类 `.cw-*` 的选择器会输给 `.cwk-*`，需要同时写两个类（例： [styles.ts:409](../src/client/styles.ts#L409) 的 `.cw-card-menu.cwk-menu`）。
- 工作项的 `--cwi-*` 现在是 `--cwk-*` 的薄别名（[work-item/styles.ts:38](../src/client/work-item/styles.ts#L38) 起）：亮色不再用字面色阶，暗色覆盖块已删除，G3 已关闭。
- 正文基准 13px（`--dsh-content-font-size-secondary`）；字体族用 `--ds-font-family-code` 与 `inherit`。
- 主题切换由宿主完成：暗色通过 `body[data-ds-dark-theme]` 生效，插件不自己判断主题。

目标规则（哪些 token 可以用、怎么 fallback、字重与半径的上限）拥有在 [token-mapping.md](design/ui-replication/token-mapping.md)；控件复用与状态集拥有在 [components.md](design/ui-replication/components.md)；样式守卫在 [style-guard.md](design/ui-replication/style-guard.md)。

## 改一个 UI 的步骤

1. 用 [ui skill](../.agents/skills/ui/SKILL.md) 走流程：先定位界面与代码入口，再取 as-is 事实。
2. 按 [design-baseline.md](design/ui-replication/design-baseline.md) §1 的权威顺序取事实；文档与代码冲突时以代码为准，并登记缺口。
3. 选规则 owner：颜色与 token 看 [token-mapping.md](design/ui-replication/token-mapping.md)，控件与状态看 [components.md](design/ui-replication/components.md)，几何数字看 [visual-acceptance.md](design/work-item/visual-acceptance.md)，宿主层面的规则看 [deepseek-harness-ui.md](deepseek-harness-ui.md)。
4. 改完跑守卫与测试，再按 [review-acceptance.md](design/ui-replication/review-acceptance.md) 补截图与覆盖记录。

## 验证

- 样式、文档与规则改动：`npm run check`（含 skill、文档分类、链接与发布检查）。
- 改到 `.tsx`/`.ts` 行为：`npm run test:coverage` + `npm run typecheck` + `npm run build`；面板交互加 `npm run test:browser`，交付前加 `npm run test:coverage:layered -- --base <verified-base>`。
- 改到 `tools/workflow.json` 或守卫：再加 `npm run check:self-test`。
- 视觉结论只认运行态截图，口径见 [review-acceptance.md](design/ui-replication/review-acceptance.md) §3；面板 12 格在 [design/ui-replication/assets/m5/](design/ui-replication/assets/m5/)，收件箱/查看器/项目记忆在 [design/ui-replication/assets/m6/](design/ui-replication/assets/m6/)，工作项两处在 [design/ui-replication/assets/m1/](design/ui-replication/assets/m1/)；工作项列表/批注栏的 before/after 与窄屏暗色仍缺（G1 部分关闭，[KI-65](KNOWN_ISSUES.md)）。

证据选择以 [tools/workflow.json](../tools/workflow.json) 为准，本页不维护第二份清单。

## 相关

- UI 复刻的源地图、缺口与阶段：[design-baseline.md](design/ui-replication/design-baseline.md)。
- 按功能划分的设计文档索引：[design/README.md](design/README.md)。
- 宿主设计系统的规则语义：[deepseek-harness-ui.md](deepseek-harness-ui.md)。
- 测试分层与"怎样才算验证过"：[testing.md](testing.md)。
