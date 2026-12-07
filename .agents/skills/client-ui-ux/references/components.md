# 共享组件

Status: current

本页拥有共享 UI 原语的目录、职责、状态集和选择规则。样式值归 [styling.md](./styling.md)，几何值归 [geometry.md](./geometry.md)，评审方法归 [review.md](./review.md)。

## 复用顺序

1. 先找已有共享原语，在组装后的页面里检查它的真实用法。
2. 现有原语能表达时，用已有变体或 `data-*` 状态，不复制一份新控件。
3. 只有职责、键盘路径或状态集确实不同，才新增原语；新增前先在本页登记职责和状态集。
4. 原语不持有产品状态、不读业务数据、不拼接业务文案；数据、动作和完整标签由调用方传入。

## 目录

| 原语 | 职责 | 状态集 | 关键约束 |
|---|---|---|---|
| `Button` | 触发动作、提交或导航 | default / hover / active / focus-visible / disabled | 主次操作使用同一几何；图标按钮必须有可访问名称 |
| `IconButton` | 只有图标的动作入口 | 同上 | 图标能自解释；悬停提示不能替代可访问名称 |
| `Card` | 列表项、分组内容或可点击容器 | default / hover / selected / disabled | 卡片可以是 `article`、`div` 或按钮语义，按内容选择 |
| `Chip` | 只读状态标记 | 按 tone 取色，无交互态 | 不冒充可选择的过滤器或 tab |
| `Menu` / `MenuItem` | 浮层动作、排序或分组操作 | closed / open / item hover / focus-visible | Esc 关闭并归还焦点；外部点击关闭；方向键可达 |
| `Skeleton` | 加载占位 | loading | 不伪装真实内容；保留可理解的加载语义 |
| `EmptyState` | 空、错误或只读提示 | empty / error / neutral | 错误必须给重试或明确的下一步 |
| `Field` / `Input` | 带标签的单行输入 | default / focus-visible / invalid / disabled | 标签、错误和帮助文本由调用方拥有 |
| `Tooltip` | 补充说明或动作名称 | hidden / visible | 只承载辅助信息；不作为唯一动作入口 |

本表是共享层的唯一目录。新增或删除原语时同步更新这里；未登记的共享控件按评审 finding 处理。

## 选择规则

| 交互 | 使用 | 不要使用 |
|---|---|---|
| 互斥视图切换 | tablist，`aria-selected` | 一组 `Chip` 或普通按钮 |
| 多选、互相独立的筛选 | 可选中胶囊或复选框 | tablist |
| 只读状态 | `Chip` | 可选中胶囊、按钮 |
| 有多个动作或分组 | `Menu` / `MenuItem` | 用 tooltip 承载动作 |
| 只解释一个动作或字段 | `Tooltip` | 菜单 |
| 主操作、次操作 | `Button` 的明确变体 | 可点击的 `Card` 伪装按钮 |

几何相似不是选择理由。先确定语义、键盘路径和状态集，再决定控件外形。

## 状态与可达性

- 每个交互原语都要有 default、hover、active、focus-visible、disabled 的完整规则；不需要的状态写明理由。
- 所有动作必须能只用键盘完成；菜单的 Esc、方向键、Home/End 和焦点归还由控件 owner 负责。
- tablist 同时切换 `aria-selected` 和可见选中态；禁用项保持可达说明，但不触发动作。
- 触摸端不依赖 hover；动作在无 hover 时仍可见或通过显式入口到达。

## 验收

- `npm run check` 检查样式守卫、文档链接和原语结构的可执行部分。
- 共享原语变更按 [review.md](./review.md) 检查全部受影响消费方，并运行 `npm run test:browser`。
- 新增交互原语时补行为测试；不要只断言 CSS 声明。
