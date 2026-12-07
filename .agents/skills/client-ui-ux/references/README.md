# UI 设计系统

本目录保存 dsh-cowork 可复用的 UI 设计规则、组件约束、几何标准与评审方法，以及当前产品 UI 事实。设计规则不描述某个界面的当前实现，也不保存一次性的迁移过程；产品事实只记录当前界面入口。

## 这里回答什么

| 问题 | 文档 |
|---|---|
| 颜色、材质、样式所有权和可执行守卫怎么定？ | [styling.md](./styling.md) |
| 有哪些共享控件，什么时候复用或新增？ | [components.md](./components.md) |
| 圆角、嵌套轮廓和抬升面怎么选？ | [geometry.md](./geometry.md) |
| 一次 UI 改动要检查什么、证据怎么给？ | [review.md](./review.md) |
| 评审时怎样判断对齐、间距、密度、状态和几何？ | [review-cases.md](./review-cases.md) |
| 当前产品界面、代码入口和验证命令在哪里？ | [cowork-ui.md](./cowork-ui.md) |

## 边界

- 除 `cowork-ui.md` 的产品事实外，这里的规则与案例保持运行环境中立，不记录具体运行时的 token 名、组件实现或历史迁移过程。
- 当前渲染事实、运行时主题绑定和产品界面入口归 [cowork-ui.md](./cowork-ui.md) 与源码。
- 单个功能的设计意图归 [docs/plan/v0.2/design/](../../../../docs/plan/v0.2/design/README.md)。
- 历史执行记录和来源研究不进入本目录，也不能作为当前验收依据。

执行 UI 改动时，从 [client-ui-ux](../SKILL.md) 技能进入；处理宽度、触摸和窄屏时加载 [responsive-ui](../../responsive-ui/SKILL.md)。
