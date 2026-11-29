# Cowork 面板 UI

右侧栏 `Cowork` 面板与会话区工作项查看器的当前 UI 事实，以及改 UI 时该看哪份规则。界面设计与复刻计划在 [design/ui-replication/design-baseline.md](design/ui-replication/design-baseline.md) 与四个子计划；本页只回答"现在长什么样、入口在哪、按什么规则改、怎么验"。

## 界面与入口

| 界面 | 入口 | 设计记录 | 状态 |
|---|---|---|---|
| 面板外壳与 tab 行 | [src/client/panel.tsx:161](../src/client/panel.tsx#L161) | [topic-page.md](design/topic/topic-page.md) | 已实现 |
| 主题页 v2（列表、分组、卡片、⋯ 菜单） | [src/client/list.tsx:98](../src/client/list.tsx#L98)、[model.ts:180](../src/client/model.ts#L180) | [topic-page.md](design/topic/topic-page.md) | 已实现 |
| 收件箱（请求卡与通知） | [src/client/inbox.tsx:69](../src/client/inbox.tsx#L69)、[inbox-model.ts:41](../src/client/inbox-model.ts#L41) | [topic-inbox.md](design/inbox/topic-inbox.md) | 已实现 |
| 工作项列表与查看器 | [work-item/panel.tsx:408](../src/client/work-item/panel.tsx#L408)、[work-item/list.tsx:851](../src/client/work-item/list.tsx#L851)、[view-registration.ts:29](../src/client/work-item/view-registration.ts#L29) | [work-item/](design/work-item/) 下的设计与 [visual-acceptance.md](design/work-item/visual-acceptance.md) | 已实现 |
| 项目记忆 | tab 已存在（[panel.tsx:80](../src/client/panel.tsx#L80)），body 是占位（[:619-621](../src/client/panel.tsx#L619-L621)） | [project-memory-tab.md](design/memory/project-memory-tab.md) | 未实现 |
| 活动记录（Artifact 工作室与活动流） | 同上占位分支 | [artifact-studio-activity-stream.md](design/artifact-studio/artifact-studio-activity-stream.md) | 未实现 |

浏览器半区的注册面（tab 类型、tab body、title、底栏入口、批注节点、工作项 View）都在 [src/client/index.tsx:33](../src/client/index.tsx#L33)。

## 样式落点

样式是 CSS 字符串常量，每个界面注入一次 `<style data-plugin-css>`，不引组件库、Tailwind 或运行时 CSS-in-JS。六个模块：

| 模块 | 拥有 |
|---|---|
| [src/client/styles.ts](../src/client/styles.ts) | 面板外壳、tab、列表、主题卡、收件箱、请求卡、菜单和焦点环 |
| [src/client/annotation-styles.ts](../src/client/annotation-styles.ts) | 批注投递消息的折叠与提示行 |
| [src/client/work-item/styles.ts](../src/client/work-item/styles.ts) | 工作项列表与查看器外壳、纸面、工具栏、菜单 |
| [src/client/work-item/reading-styles.ts](../src/client/work-item/reading-styles.ts) | Markdown 阅读排版 |
| [src/client/work-item/rail-styles.ts](../src/client/work-item/rail-styles.ts) | 批注栏与几何手柄 |
| [src/client/work-item/attachment-styles.ts](../src/client/work-item/attachment-styles.ts) | 附件缩略图与预览弹层 |

## token 与主题：当前事实

- 面板样式直接用宿主公开别名（`--dsw-alias-*`、`--dsw-specific-sidebar-fill`、`--dsh-content-font-size*`），设计稿色值只作 `var(--token, #hex)` 的 fallback；面板局部只有一个别名 `--cw-surface-muted`（[styles.ts:39](../src/client/styles.ts#L39)）。
- 工作项样式在这之上多一层 `--cwi-*` 薄层：亮色是字面色阶（[work-item/styles.ts:38-70](../src/client/work-item/styles.ts#L38-L70)），暗色经 `body[data-ds-dark-theme]` 改映射到宿主别名（[:73-100](../src/client/work-item/styles.ts#L73-L100)）。所以亮色不随宿主 token 变化，这是待迁移项 G3。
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
- 视觉结论只认运行态截图，口径见 [review-acceptance.md](design/ui-replication/review-acceptance.md) §3；当前四界面都还没有运行态截图（G1）。

证据选择以 [tools/workflow.json](../tools/workflow.json) 为准，本页不维护第二份清单。

## 相关

- UI 复刻的源地图、缺口与阶段：[design-baseline.md](design/ui-replication/design-baseline.md)。
- 按功能划分的设计文档索引：[design/README.md](design/README.md)。
- 宿主设计系统的规则语义：[deepseek-harness-ui.md](deepseek-harness-ui.md)。
- 测试分层与"怎样才算验证过"：[testing.md](testing.md)。
