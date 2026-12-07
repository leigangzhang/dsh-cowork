# Cowork 产品 UI 集成

Status: current

本页记录 dsh-cowork 当前界面、代码入口、样式落点、运行时主题绑定和验证命令。可复用的 UI 规则在 [.agents/skills/client-ui-ux/references/](./README.md)，功能设计意图在 [docs/plan/v0.2/design/](../../../../docs/plan/v0.2/design/README.md)。本页是产品集成事实，不是设计系统规范。

## 界面与入口

| 界面 | 入口 | 设计记录 |
|---|---|---|
| 面板外壳与 tab 行 | [src/client/panel.tsx](../../../../src/client/panel.tsx) | [topic-page.md](../../../../docs/plan/v0.2/design/topic/topic-page.md) |
| 主题页 v2（列表、分组、卡片、菜单） | [src/client/list.tsx](../../../../src/client/list.tsx)、[src/client/model.ts](../../../../src/client/model.ts) | [topic-page.md](../../../../docs/plan/v0.2/design/topic/topic-page.md) |
| 收件箱（请求卡与通知） | [src/client/inbox.tsx](../../../../src/client/inbox.tsx)、[src/client/inbox-model.ts](../../../../src/client/inbox-model.ts) | [topic-inbox.md](../../../../docs/plan/v0.2/design/inbox/topic-inbox.md) |
| 工作项列表与查看器 | [src/client/work-item/](../../../../src/client/work-item) | [work-item/](../../../../docs/plan/v0.2/design/work-item) |
| 项目记忆 | tab 已存在，body 为占位 | [project-memory-tab.md](../../../../docs/plan/v0.2/design/memory/project-memory-tab.md) |
| 活动记录 | tab 已存在，body 为占位 | [artifact-studio-activity-stream.md](../../../../docs/plan/v0.2/design/artifact-studio/artifact-studio-activity-stream.md) |

浏览器半区的注册面（tab 类型、tab body、title、底栏入口、批注节点、工作项 View）在 [src/client/index.tsx](../../../../src/client/index.tsx)。

## 样式落点

样式是 CSS 字符串常量，每个界面注入一次 `<style data-plugin-css>`；不引入组件库、Tailwind 或运行时 CSS-in-JS。

| 模块 | 拥有 |
|---|---|
| [src/client/styles.ts](../../../../src/client/styles.ts) | 面板外壳、tab、列表、主题卡、收件箱、请求卡、菜单定位和焦点环 |
| [src/client/ui/styles.ts](../../../../src/client/ui/styles.ts) | 共享原语样式 + `--cwk-*` 别名层（`CWK_CSS`，内联进面板表与工作项表） |
| [src/client/annotation-styles.ts](../../../../src/client/annotation-styles.ts) | 批注投递消息的折叠与提示行 |
| [src/client/work-item/styles.ts](../../../../src/client/work-item/styles.ts) | 工作项列表与查看器外壳、纸面、工具栏、菜单 |
| [src/client/work-item/reading-styles.ts](../../../../src/client/work-item/reading-styles.ts) | Markdown 阅读排版 |
| [src/client/work-item/rail-styles.ts](../../../../src/client/work-item/rail-styles.ts) | 批注栏与几何手柄 |
| [src/client/work-item/attachment-styles.ts](../../../../src/client/work-item/attachment-styles.ts) | 附件缩略图与预览弹层 |

## 运行时主题绑定

- [theme.ts](../../../../src/client/theme.ts) 是运行时 token 适配层：把项目语义角色映射到运行时公开的 `--dsw-*` 别名，并保留缺少别名时的亮暗 fallback。
- 设计稿或本地色值只作 `var(--token, <fallback>)` 的 fallback；新增样式不得直接写字面色值。
- `--cwk-*` 是本仓库的薄别名层，角色定义在 `theme.ts`；功能样式按角色消费，不复制运行时 token 名。
- 明暗主题由运行时解析。功能样式不得写主题选择器，也不得维护第二套暗色覆盖块。
- 暗色通过 `body[data-ds-dark-theme]` 生效；[theme.ts](../../../../src/client/theme.ts) 只在该属性下切换 fallback，组件不自行判断主题。
- `CWK_CSS` 同时内联进面板表与工作项表，工作项表挂载在后；面板覆盖共享类时必须使用双类选择器（如 `.cw-card-menu.cwk-menu`），不要用单类选择器与后挂载的共享表竞争。
- 共享原语、组件目录和状态规则以 [components.md](./components.md) 为准；颜色、字重和守卫规则以 [styling.md](./styling.md) 为准；圆角、嵌套和材质以 [geometry.md](./geometry.md) 为准。

## 改一个 UI 的步骤

1. 加载 [client-ui-ux](../SKILL.md) 技能；影响宽度、触摸或截断时同时加载 [responsive-ui](../../responsive-ui/SKILL.md)。
2. 在本页定位界面、代码入口和样式 owner；当前渲染事实以 `src/client/**` 为准。
3. 读该功能的设计记录，确认意图；需要几何数值时读 [geometry.md](./geometry.md)，需要控件选择时读 [components.md](./components.md)。
4. 按 [review.md](./review.md) 选择影响范围和证据；普通本地改动不需要固定截图矩阵。
5. 改动后运行样式守卫、浏览器 lane 和命中的行为测试；在报告里区分已检查、缺陷和未检查。

## 验证

- 样式、文档、规则或技能改动：`npm run check`。
- 改到 `.tsx`/`.ts` 行为：`npm run test:coverage`、`npm run typecheck`、`npm run build`；渲染变化加 `npm run test:browser`。
- 改到 `tools/workflow.json`、守卫或技能：加 `npm run check:self-test`。
- 交付前用 `npm run change-scope -- --base <verified-base>` 选择最终证据集；证据命令以 [tools/workflow.json](../../../../tools/workflow.json) 为准。
- 运行态截图放在 `.dsh-cowork/ui-review/` 或另一个本地目录，不提交进设计系统；长期过程证据由单独的历史决定，不进入当前规则。

## 相关

- 可复用 UI 设计系统：[.agents/skills/client-ui-ux/references/README.md](./README.md)
- 功能设计索引：[docs/plan/v0.2/design/README.md](../../../../docs/plan/v0.2/design/README.md)
- 测试与证据策略：[docs/testing.md](../../../../docs/testing.md)
- UI 技能：[client-ui-ux](../SKILL.md) · [responsive-ui](../../responsive-ui/SKILL.md)
