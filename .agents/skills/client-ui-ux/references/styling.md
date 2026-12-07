# 样式与 token

Status: current

本页拥有 UI 样式的所有权、语义 token 的使用方式和可执行样式守卫。它不列出运行时 token 清单；运行时绑定归 [theme.ts](../../../../src/client/theme.ts)，当前界面入口归 [cowork-ui.md](./cowork-ui.md)。

## 所有权

| 层 | 拥有 | 不拥有 |
|---|---|---|
| `src/client/theme.ts` | 运行时 token 绑定、项目语义别名 `--cwk-*`、明暗 fallback | 产品界面结构、具体控件样式 |
| `src/client/ui/styles.ts` | 共享原语的表面、菜单和焦点样式 | 页面布局、产品状态、业务文案 |
| 功能样式模块 | 该界面的布局、间距、密度和局部变体 | 第二套全局主题、共享控件副本 |

样式以字符串常量注入 `<style data-plugin-css>`，不引入组件库、Tailwind 或运行时 CSS-in-JS。共享控件只在 [components.md](./components.md) 的目录中登记；新增视觉差异优先表达为现有控件的变体或 `data-*` 状态。

## token

- 功能样式只消费语义角色，不直接写静态色板，也不定义共享或运行时的 token 名。
- 颜色、边框、表面和状态色通过项目别名解析；真实值只允许作为 `var()` 的 fallback，且只用于运行时缺少对应别名时保持可读。
- 字号、行高和字体族优先使用已有的排版角色；不要为单个元素发明字号。
- 圆角只取 [geometry.md](./geometry.md) 的角色刻度；全圆只用于有意设计的圆形或胶囊。
- 明暗主题由主题 owner 解析。功能样式不得写主题选择器，也不得为暗色复制一套平行色阶。

## 可机械检查的规则

`npm run check` 运行 [check-ui-style.mjs](../../../../tools/check-ui-style.mjs)，读取 `src/client/**` 的样式字符串并拒绝：

- 值位置的裸 hex、`rgb()`、`hsl()`、`white`、`black`；
- 非 token 的 `border-radius` 字面量；
- `font-weight` 大于 500；
- `!important`；
- 定义运行时命名空间中的 token；
- 没有焦点对偶的 `:hover`；
- 有动效但没有 `prefers-reduced-motion` 降级；
- `src/client/ui` 中可聚焦组件缺少焦点环挂钩。

存量违规冻结在 [ui-style-baseline.json](../../../../tools/ui-style-baseline.json)。基线是棘轮：新增违规在所在行判红；修掉一处必须在同一提交下调计数；删除或重命名选择器必须同步基线。不得用通配条目、放宽规则或删除断言换取绿色。

结构性规则仍归评审：[geometry.md](./geometry.md) 负责嵌套轮廓和抬升面，[review.md](./review.md) 负责运行态关系和证据。

## 交互状态

- 固定状态集：default、hover、active、focus-visible、disabled；hover 只是增强，不承载可达性。
- `:hover` 写在 `@media (hover: hover)` 内；触摸端必须有可见或显式可触发的动作入口。存量 hover 规则尚未全部包裹在媒体查询内，当前由守卫基线和评审冻结；新增或修改的 hover 必须使用媒体查询，不能扩大存量模式。
- `:focus-visible` 至少 2px 对比度达标的 outline，offset 不低于 0；不得以 `outline: none` 换取干净外观。
- 菜单关闭后把焦点归还触发器；禁用使用 `aria-disabled` 加不可触发，而不只是变灰。
- 动效必须有 reduced-motion 降级，并且不阻塞输入、焦点或关闭动作。

## 验收

- 改样式：`npm run check`。
- 改 `src/client/**` 的可见输出：按 [review.md](./review.md) 选择运行态检查，并运行 `npm run test:browser`。
- 改守卫、技能或 `tools/workflow.json`：加跑 `npm run check:self-test`。
