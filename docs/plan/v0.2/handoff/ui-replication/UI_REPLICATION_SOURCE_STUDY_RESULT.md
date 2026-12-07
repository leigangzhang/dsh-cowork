# DeepSeek Harness Agent Coding UI 设计与实现实操报告

> 归档记录：本文只用于追溯，不是当前 UI 规则；截图和 manifest 已清理，证据见 PR #89 / Git 历史。

本报告研究 deepseek-harness 的 `dsh-v0.2.2-rc.2` 检出版本（`package.json` version `0.2.2-rc.2`；仓库当前处于该 tag 的 detached HEAD），以 UI 设计开发生命周期为主线，整理该仓库 agent coding Web UI 的架构、设计系统、实现契约与实操步骤。报告落点在 dsh-cowork 仓库，因此对 deepseek-harness 的源码路径一律使用行内代码而非 Markdown 链接，避免本地链接失效。

## 读者、结果与失败恢复

- 读者前提：了解 React + TypeScript、pnpm workspace、Cordis 插件模型；不需要先读完 deepseek-harness 源码。
- 读完得到：能画出「Host 会话事件 → 浏览器 boot → 模块系统 → Cordis loader → slot 树 → React 像素」的完整链路；能按生命周期新增或修改一个 UI 特性，并跑对相应检查。
- 最常见失败与恢复：新增 client 插件漏掉三个注册面之一，表现为 build/typecheck/boot 的不同阶段报错；恢复步骤见[第 7 章](#7-常见失败与恢复速查)。样式不达标通常先红在 `pnpm run test:gui` 的样式 guard；恢复先改用共享 token，见[第 5 章](#5-阶段四测试评审与验收)。

命令证据声明：文中命令均核对自 `dsh-v0.2.2-rc.2` 检出版本的 `package.json`、`docs/development.md`、`docs/testing.md` 与包 README；本次任务未在该仓库重跑整条 build/test 链，已实际执行的只读核对单独标注。将命令用于真实开发前，在 deepseek-harness 仓库内先跑该仓库自己的最小检查。

## 1 生命周期总览

下图是 DSH Web UI 开发的主线，后续章节按这六个阶段展开。

```mermaid
flowchart LR
  A[阶段一<br>设计系统与设计判断] --> B[阶段二<br>架构设计<br>事件到像素]
  B --> C[阶段三<br>实现与联调]
  C --> D[阶段四<br>测试 / 评审 / 验收]
  D --> E[阶段五<br>文档与发布]
  E --> F[阶段六<br>回归与复盘]
  A -.产出.-> A1[视觉规范/组件目录/规则 owner]
  B -.产出.-> B1[分层图/Slot 树/数据流]
  C -.产出.-> C1[插件包/组件/样式/i18n]
  D -.产出.-> D1[test:gui 绿 + 视觉评审记录 + 验收结论]
  E -.产出.-> E1[doc-sync 绿 + 包发布检查]
  F -.产出.-> F1[Agent Note 与复盘]
```

| 阶段 | 要回答的问题 | 关键输入 | 关键出口 |
|---|---|---|---|
| 1 设计系统 | 用什么 token、圆角、海拔、菜单材质、组件资产，以及按什么设计判断选择 | `docs/web-styling.md`、`docs/ui-radius.md`、`.agents/skills/dsh-client-ui-ux/SKILL.md`、`ui-primitives` | 视觉契约、组件选择与设计判断 |
| 2 架构设计 | 数据怎么从 Host 到像素，扩展点在哪 | `docs/subsystems/web-client.md`、`slots.md`、`conversation.md` | 分层图、slot 树、数据流 |
| 3 实现与联调 | 新特性放在哪个包、注册哪些面、怎么写样式 | `packages/client/AGENTS.md`、`packages/README.md`、`packages/bundle/web-app/*` | 新 client 包或新组件 + `dev:web` 可见 |
| 4 测试/评审/验收 | 内环测试、浏览器快照、样式 guard 是否绿；整页视觉关系是否成立；390px 与状态验收是否通过 | `packages/client/AGENTS.md`、`docs/testing.md`、`docs/ui-design-review-cases.md`、`docs/cookbook/reviewing-ui-design.md`、`.agents/skills/dsh-responsive-ui/SKILL.md` | `test:gui` 绿、`DSH_SNAPSHOT=replay test:web` 绿、视觉评审记录、designer/product 审批 |
| 5 文档与发布 | 文案是否本地化、文档是否同步、包是否可发布 | `docs/AGENTS.md`、`scripts/verify-client-ui-i18n.ts`、`publint` | `doc-sync` 绿、发布视图闭合 |
| 6 回归与复盘 | 非平凡改动的决策是否落盘 | `.agents/notes/README.md` | Agent Note |

## 2 阶段一：理解产品与设计系统

阶段一的核心目标：动手前先说清楚“做什么、给谁用、按什么规则做、用哪些现成东西”。做到能回答四个问题就够了：这个功能解决什么任务、入口和状态有哪些、该放哪个包和 slot、该复用哪个组件和哪些 token。

核心实现方法：先看产品入口和真实状态，再读设计规则与组件目录，最后把结论收敛成一句可执行的选择。顺序上先看 2.1 的整体链路，知道规则和组件最终挂在哪里；再看 2.2 的 token、2.3 的视觉规范、2.4 的组件资产、2.5 的设计判断和评审 owner。这样后面写代码时，选包、选 slot、选组件、选样式都有依据，而不是边写边猜。

### 2.1 全景：Web UI 是插件化的 React 组合

DSH Web UI 不是单体前端应用。Host 把启用插件的 `dsh.client` 声明编译成 boot graph；浏览器内核先把插件树全部激活，再由 `ui-renderer` 只做一次根 slot 渲染。之后每个界面区域都是一个 slot，每个功能包只往自己的 slot 注册组件。

```mermaid
flowchart TB
  subgraph R1[" "]
    direction LR
    S1["S1 Host 端"] --- N1["扫描 dsh.client 声明<br/>产出 boot graph"]
  end
  subgraph R2[" "]
    direction LR
    S2["S2 Boot graph"] --- N2["window.__DSH_BOOT__<br/>每行一个插件 bundle"]
  end
  subgraph R3[" "]
    direction LR
    S3["S3 client-modules"] --- N3["lib/client.js 懒 CJS<br/>执行只注册 factory"]
  end
  subgraph R4[" "]
    direction LR
    S4["S4 Cordis Loader"] --- N4["inject: ['slots']<br/>service 满足才激活"]
  end
  subgraph R5[" "]
    direction LR
    S5["S5 client-web boot"] --- N5["模块段 + 插件段<br/>失败保留 boot 页"]
  end
  subgraph R6[" "]
    direction LR
    S6["S6 ui-renderer"] --- N6["uiRenderer.mount(container)<br/>hydrate boot DOM"]
  end
  subgraph R7[" "]
    direction LR
    S7["S7 root slot"] --- N7["renderSlot('root')<br/>全应用唯一 ctx 级入口"]
  end
  subgraph R8[" "]
    direction LR
    S8["S8 ui-layout AppFrame"] --- N8["三列布局<br/>main keyed conversation"]
  end
  subgraph R9[" "]
    direction LR
    S9["S9 区域 slot"] --- N9["sidebar/main/rightbar<br/>shell.leading/bottom/overlay"]
  end
  subgraph R10[" "]
    direction LR
    S10["S10 特性包"] --- N10["ctx.slots.register(...)<br/>父声明、子渲染"]
  end
  subgraph R11[" "]
    direction LR
    S11["S11 ui-primitives"] --- N11["Button 等共享原子<br/>零 Cordis、只吃 props"]
  end
  R1 --> R2
  R2 --> R3
  R3 --> R4
  R4 --> R5
  R5 --> R6
  R6 --> R7
  R7 --> R8
  R8 --> R9
  R9 --> R10
  R10 --> R11
```

分层与归属如下，依赖方向只能从 Host 状态向下到 React，用户动作沿回调反向回传。

| 层 | 主要 owner | 职责 |
|---|---|---|
| Host application | 业务服务与 `packages/api/*-controller` Host 侧 | 权威状态、持久化、变更顺序、权限策略、流生产 |
| Transport/API assembly | `client/connection`、`api/gateway`、`api/remotes` | 连接代际、生成式 `ctx.remote`、事件转发、取消与结果 |
| Client models | `api/session-controller/client`、`api/workspace-controller/client` | React-free 的 Host 镜像，对象身份与订阅稳定 |
| UI adapters | `client/ui-session`、`client/ui-workspace` | 把模型 observable 转成 root/Provider 绑定 slot 源 |
| Conversation data | `client/ui-conversation`、`ui-chat`、`ui-trajectory` 等 target | 会话事件装配为目标快照，拥有共享外壳与输入流 |
| Composition/rendering | `client/ui-slots`、`client/ui-renderer`、`client/ui-layout`、特性包 | 声明扩展点、派生组件 props、绑定 observable、挂载树 |

### 2.2 设计 token 与主题

`ui-theme` 拥有三层 token：`--dsw-static-*` 静态色板、`--dsw-alias-*` 语义别名、`--dsw-specific-*` 具体面材质，以及排版、阴影、滚动条与明暗主题；动效 token 使用 `--ds-*` 前缀。特性组件只消费 `--dsw-alias-*` 语义别名，不复制静态色值，不写字面颜色；`ui-theme` 的颜色 token guard 还会拒绝特性样式表里的静态色板引用与 hex/颜色函数字面量。`ui-layout` 把解析后的 `ThemeSnapshot` 投影到文档：`html color-scheme`、`body[data-ds-dark-theme]`、别名 token、`--dsh-content-font-size`、`--dsh-code-font-size`、`--dsh-terminal-font-size`、各非空 `--dsh-font-family-<role>` 列表、一个随 body 背景变化的 `<meta name="theme-color">`。第三方主题还能通过 `ThemeDefinition.icons` 替换 ui-primitives 的产品图标。

```mermaid
flowchart LR
  Pref[用户选择 light/dark/system<br>与 10-22px 字号] --> Theme[ui-theme ThemeRuntime]
  Theme --> Snap[不可变 ThemeSnapshot]
  Snap --> Layout[ui-layout presenter]
  Layout --> DOM[html/body 变量与元数据]
  CSS[ui-theme 八张全局样式表] --> DOM
  Features[特性包 CSS Modules] -.消费别名.-> DOM
```

`src/styles/` 八张表按顺序导入：`base.css`、`corner-shape.css`、`design-platform.css`、`focus.css`、`onboarding.css`、`scrollbar.css`、`gradient-shadow-text.css`、`shiki.css`。`base.css` 拥有共享半径刻度与 settings-card 材质别名；`gradient-shadow-text.css` 从 `--dsh-content-font-size` 派生正文与次级字号阶梯，并拥有 shadow scale 与 elevation token。

### 2.3 视觉规范速查

以下规范由 deepseek-harness 的 `docs/ui-radius.md` 与 `docs/web-styling.md` 拥有，实现侧另有自动化 guard 兜底。

| 主题 | 规则 |
|---|---|
| 圆角刻度 | R4（<H20 小细节）、R8（H20–28 紧凑控件）、R12（H32–40 标准控件/单行单元格）、R16（大控件/多行单元格/代码块、diff 与各类预览卡）、R20（独立内容卡）、R28（主外壳）。Button `sm`=H28/R8、`md`=H36/R12 |
| 全圆 | 头像与状态点用 `50%`，胶囊可用 `999px`；每处全圆必须同规则配对 `corner-shape: round` |
| 曲线 | 支持引擎用 `corner-shape: superellipse(1.5)`；`corner-shape` 不继承，theme 应用到元素与其 `::before`/`::after` |
| 嵌套几何 | 圆形同心内缩：inner R = max(0, outer R − inset)，两弧共圆心并使用 `round`；贴边 fill 由外壳拥有可见角；独立子卡片按自己语义档选半径。超级椭圆不等距，严格等距用圆弧 |
| 海拔 | 菜单/弹层/对话框/面板/浮动按钮/composer 用 `border: 0` + `--dsw-elevation-panel|prominent|soft`；0.5px hairline 是第一层 shadow，禁止再叠中性 border |
| 颜色 | 特性组件只消费 `--dsw-alias-*`；`ui-theme` 颜色 guard 拒绝特性样式表的静态色板引用与 hex/颜色函数/`white`/`black` 字面量，特性脚本中的静态色板引用同样被拒 |
| 中性边框 | 按钮/输入/卡片/行分隔线/填充型分隔线统一 0.5px，实际宽度经 `--dsh-hairline-width`（0.5px fallback）按设备像素取整；虚线 affordance 与状态色边框保留 1px |
| 菜单 | 标准菜单外层 R16、4px padding、R12 item；compact 外层 R12、4px padding、R8 item。自定义 `role="menu"/"listbox"` 必须包 `MenuSurface` |
| 焦点 | `:focus-visible` 环用 `--dsw-focus-ring-color` 与 `--dsw-focus-ring-width`（2px）；pointer 模态下普通控件隐藏环，可编辑文本保留自身反馈 |
| 链接 | 可点击文件/来源链接用 `--dsw-alias-link`、`font-weight: 500`，静止无下划线，hover/focus 用 3px offset 点线下划线 |
| 动效 | 保留 reduced-motion；`TextShimmer` 用于运行中标题/摘要的共享扫光，运行态状态点动画锚定 document time zero 保持相位一致 |
| 输入能力 | CSS hover 效果置于 `@media (hover: hover)`；JS hover 预览用 `(any-hover: hover)` 并忽略 touch 进入；`pointer: coarse` 用于触摸尺寸决策 |

### 2.4 组件资产目录

`ui-primitives` 是唯一跨特性包共享控件的地方；插件不能运行时 import 另一个插件的组件。写控件前先查这张表，能复用就复用，有意的视觉差异提成 prop，第二个包需要同一控件时才 promote 进 `ui-primitives`。

| 资产 | 代表导出 |
|---|---|
| 基础控件 | `Button`、`Switch`、`SegmentedControl`、`Checkbox`、`Input`、`Pill`、`Tag`、`StateDot`、`PathLabel`、`DisclosureRow` |
| 菜单与浮层 | `Menu`、`MenuItemButton`、`MenuGroup`、`MenuSurface`、`Modal`、`Tooltip`、`HoverCard`、`ImageLightbox`、`Toast` |
| 表单与设置 | `SettingsForm`、`SettingsValueField`、`SettingsSecretField`、`SettingsFormModel`、`settingsNumberField`、`settingsTextField` |
| Agent 输出渲染 | `MarkdownText`、`MarkdownDelegateProvider`、`CodeBlock`、`TerminalBlock`、`ReadBlock`、`DiffBlock`、`SearchBlock`、`WebBlock`、`JsonTree`、`JsonBlock` |
| 图标与品牌 | `icons/*`、`FishLogo`、`BrandWordmark`、`FileTypeIcon`、权限字形、插件 artwork |

易混对：`Tag` 是只读徽章，`Pill` 是可选中胶囊；`Pill` 是互相独立的 chips，`SegmentedControl` 是互斥 tablist；`DisclosureRow` 是 24px 并排布局，不是卡片。

### 2.5 设计判断与规则 owner

UI 开发入口是 `.agents/skills/dsh-client-ui-ux/SKILL.md`。设计阶段先按改动影响面选择检查力度，再按决策类型选规则 owner；常规改动不需要完整设计审计。

| 改动 | 必须做的检查 | 额外记录 |
|---|---|---|
| 本地文案、图标复用、颜色或间距 | 打开实际页面，检查受影响元素、相邻元素与相关状态；跑相关测试 | 简要报告结果与缺口；默认不需要 plan、轴线图、场景清单、源码快照或截图报告 |
| 页面布局、共享组件、全局样式 | 追踪受影响消费者，检查不同布局/内容/状态变体在整页中的表现 | 简要声明 scope；需要说明或回归风险时保留起始版本与可比较截图 |
| 显式全面评审 | 覆盖约定区域与相关状态，区分「已检查无问题」「缺陷」「未检查」 | 使用 `docs/cookbook/reviewing-ui-design.md` 做覆盖记录、发现与证据 |

按决策类型选 owner，而不是默认加载所有参考：

| 决策 | owner |
|---|---|
| 共享轴、文字起点、居中、树缩进、完整 icon box | `dsh-client-ui-write/references/alignment.md` |
| 语义分组、内外 gap、重复节奏、分区 | `dsh-client-ui-write/references/spacing.md` |
| 图标选择与 icon button、可访问标签、焦点 | `dsh-client-ui-write/references/icons.md` |
| 颜色、排版与既有处理 | `dsh-client-ui-ux/SKILL.md#visual-foundation`；token 归 `docs/web-styling.md` |
| 组件几何、嵌套轮廓、状态填充 | `dsh-client-ui-ux/SKILL.md#component-geometry`；值归 `docs/ui-radius.md` |
| 反馈生命周期、loading、浮层、滚动、平台窗口 | `dsh-client-ui-ux/SKILL.md#interaction-and-feedback`；失败保证归 `dsh-error-handling` |
| 响应式、移动交互、截断、icon-only | `.agents/skills/dsh-responsive-ui/SKILL.md` |
| 官方插件 artwork 与功能预览 | `.agents/skills/dsh-official-plugin-artwork/SKILL.md` |
| 文案、locale 归属、组件语义 | `dsh-prose-standard`、locale owner、`ui-primitives` catalog |
| 密度、层级、组合状态、组件选择 | `docs/ui-design-review-cases.md` 第 3–6 节 |

设计基线：复用 token 与完整处理；颜色两主题都验；新增或改动的 feature CSS 字重 ≤500；用 theme 排版角色再参考页面 scale；13px 是既定行/细节尺寸；图标与相邻文本用同一前景。反馈按生命周期选：瞬态用 `shell.overlay` 上的 Toast，失败操作保留可见数据，查询/字段错误用原位 notice，列表加载用 skeleton、页面加载用 spinner，浮层必须能关闭、贴边留 margin、需要时 portal 逃逸裁剪。

## 3 阶段二：架构设计——从会话事件到像素

### 3.1 数据路径

```mermaid
sequenceDiagram
  participant H as Host 业务服务
  participant R as Remote/connection
  participant M as Client models
  participant C as Conversation
  participant S as Slots
  participant V as React 像素

  H->>R: 流/事件/基线
  R->>M: 连接代际 + 类型化数据
  M->>C: SessionEventLikeEntry 窗口
  C->>S: target snapshot + 标准 hooks
  S->>V: 五类派生 props
  V-->>S: 用户回调
  S-->>C: 命令/交互
  C-->>R: ctx.remote / scoped waterfall
  R-->>H: 权威变更
```

durable Session 显示路径是：Host Session log → packed Remote `follow`/`page` history → Client `SessionEventLikeEntry` window → Conversation Contexts → target snapshot（`chat`、`trajectory` 或其他注册 target）→ Slot view → React。transient 控制路径是：Host control baseline → Remote snapshot stream → `SessionManager` projection stores → Session/list snapshots → 标准 hooks → 组件。

### 3.2 Boot 与模块系统

`client-web` 是 boot 内核，拥有三样东西：模块系统、Cordis Loader、framework-free boot 页。Host 注入 `window.__DSH_BOOT__` 与 `window.__ModuleLoader__` facade；模块段 prefetch `immediately` 层，插件段挂载 Loader 并激活每个 graph entry，等完整 roster 稳定且 boot audit 接受后才把 boot DOM 交给 `ui-renderer` hydrate。browser required list 上的 inactive entry 会拒绝启动；其他 inactive entry 只产生一条 console warning；失败仍保留在 boot 页并报出名字与原因，而不是白屏。

`client-modules` 采用 lazy-CJS 模型：执行 bundle 只注册 factory，模块体副作用（含 CSS 注入）在 materialization 时运行。这样插件代码不会在注册时提前执行，也让 HMR 可以按 graph row 失效、prefetch 新脚本、drain 旧 fiber、`entry.refresh()` 重建。

### 3.3 Slot 组合系统

`ui-slots` 是 React-free 的注册表核心，`ui-renderer` 是唯一把 bare observable 绑成 React hooks 的地方。组件永远收不到 `ctx`；它拿到的 props 由五个 share 派生。

| Share | 组件类型 | 内容 |
|---|---|---|
| runtime | `PropsRuntime<K>` | owner 传值 + session/global 标准座位 |
| children | `PropsRenderSlots<S>` | 声明子 slot 后静态收窄的 `renderSlot` |
| factories | `PropsRenderFactories` | `renderFactorySlot`，用于可复用 assembly |
| store | `PropsStore<H>` | 声明 store 后的 selector hook 与 draft-stripped actions |
| inject | `InjectFace<I>` | apply 闭包经 `inject` 工厂返回的私有数据/回调/hooks |
| locale | `PropsLocale<N>` | 声明 locale namespace 后的 `t` |
| wrapped content | `children`（hoc） | hoc 层收到下一内层；owner content 在最内层，每层最多渲染一次 |

slot 有两个正交轴：cardinality 与 scope。

| 轴 | 值 | 语义 |
|---|---|---|
| cardinality | `single` | 一个单元格，优先级胜者渲染 |
| cardinality | `list` | 按 `id` 寻址，按 `order` 再按注册序 |
| cardinality | `keyed` | owner 派发 `entryKey`，匹配者渲染并收到 key 专属 props |
| cardinality | `chain` | 每个 entry 给纯 `select(owner)`，第一个非 null 按优先级渲染并收到 `matched` |
| cardinality | `hoc` | entry 按 `order` 再 `priority` 再注册序把 owner 的 `children` 包成层，最低层最外层；可选 `key` 只匹配 owner 的 `entryKey`，无 key 是通配层 |
| scope | `root` | 一个 root 作用域组件与 store |
| scope | `session-maybe` | 继承 Provider binding，但可无 Session 渲染 |
| scope | `session` | 需要已解析 Provider，收到确定 Session 值 |

声明即授权：注册到未声明 slot、重复声明 child、把共享 store 挂到两个 scope、chain 不带 `select`，都会在加载期报错。跨包 UI 用 `ctx.slots.inject(name, () => ctx.slots.register(...))` 等待 owner 声明；这是 Cordis effect，owner 塌陷时贡献一并移除。

`dsh-v0.2.2-rc.2` 的 `docs/subsystems/slots.md` 只展开 Conversation 路径并区分「声明 owner」与「可复用 Factory 根」；下面的树是主干，完整树与每个 key 的 cardinality/scope/owner 以该文件为准。

```text
root [AppFrame]
├─ main[key=conversation] [ConversationPanel]
│  └─ main.conversation [ConversationRoot / ConversationMainPanel]
│     ├─ conversation.header [ConversationHeader]
│     │  ├─ conversation.header.leading
│     │  └─ conversation.session.header [ConversationSessionHeader]
│     │     ├─ conversation.session.header.lineage / .actions / .utilities / .views.actions / .corner
│     └─ Factory: conversation.content [ConversationContent]
│        ├─ conversation.session [ConversationSession / DefaultConversationViews]
│        │  └─ conversation.view
│        │     ├─ id=chat [ChatView]
│        │     │  ├─ conversation.chat.text-interaction [list]
│        │     │  ├─ conversation.chat.markdown.fence [hoc, keyed by fence language]
│        │     │  └─ conversation.chat.flow [ChatFlow]
│        │     │     └─ conversation.chat.node [ChatNodeSeat dispatch]
│        │     │        ├─ key=tool-call [ToolCallTree] → tool.call.toolview
│        │     │        │  └─ key=read_image [ReadImageRow / ToolRow] → tool.call.images
│        │     │        ├─ key=command [CommandNodeView] → conversation.chat.commandview
│        │     │        └─ key=turn-tail [TurnTailNodeView] → conversation.chat.turnTail / .assistant-actions
│        │     └─ id=trajectory [TrajectoryView / TrajectoryTable] → conversation.trajectory.images
│        ├─ conversation.composer → conversation.approval.detail / conversation.plan-review.actions
│        ├─ conversation.composer.bar [InputBar]
│        │  └─ conversation.input.attachments / .permission / .plan / .model / .overlay / .left / .right
│        ├─ conversation.input.dock → id=queue [QueueDock]
│        ├─ conversation.hero.frame [hoc] → id=pixel-whale [PixelWhale]
│        └─ conversation.hero.brand.mark / .workspace / .agentPreset / .options
├─ rightbar [track] → rightbar.session → sidebar.right.pane.tab
├─ shell.leading
├─ shell.bottom [root-scoped single]
└─ shell.overlay → shell.quota-notice
```

新增的 root-scoped 扩展位还包括 `plugins.add.actions`、`sidebar.panellist.actions`、`conversation.session.header.views.actions`、`sidebar.right.tab.guide.actions` 等 More 菜单行，以及 `sidebar.panel.icon` factory；这些位置让入口定制不必替换整个列表。

### 3.4 Conversation 装配

`ui-conversation` 是 target-neutral 的装配层，`ui-chat`/`ui-trajectory` 是具体 target。事件 Definition 必须为每个 `(kind, id)` 稳定关联；最早加载的 start 初始化 State，后续 Match（包括再次 start）按 `seq` 确定性 update。只有 update 没有 start 时，Context 保持 pending，直到翻页补到 start。

| 概念 | 职责 |
|---|---|
| Event Definition | 匹配单个 durable 或 Client-only transient 事件，按稳定 `(kind,id)` 折叠 State，可选物化节点 |
| Context | 引擎拥有的有序 Match 与当前 State；start 缺失时不产出 State |
| Location | 由 durable 边界事件推导的 Session/Turn/Step 坐标 |
| View Definition | 每 Session 一个增量 builder，拥有该 target 的最终快照类型 |
| Group Definition | 从物化 Node 派生一个 target 的根引用与分组快照 |
| View | 如 Chat/Trajectory，只读自己的 target snapshot 并渲染 |

业务定义使用同一接口处理 live `assistant/live-chunk` 与 durable settlement；Assistant 流在重连时由 compact stream 重放，历史页不展开已结算消息。Tool call 节点则保持一个 `callId` 跨越 preparing/dispatched/result 三阶段。`dsh-v0.2.2-rc.2` 起 Definition 可注册为函数或按事件类型分表；`match` 返回 `exclusive: true` 时在 target 内独占该事件，同 target 的重复 claim 会 throw。Chat 节点用 `groupTree` 声明 exchange/input/turn/process 位置；增量 flush 失败会重建整个已加载窗口并以 `ConversationUpdateError` 上报。

### 3.5 Agent coding UI 功能地图

| 领域 | 包 | 关键契约 |
|---|---|---|
| 会话适配 | `client/ui-session` | `SessionProvider`、`useSessions`、`useSessionStatus`、`useSessionRetainInfo`、`useSessionAccess`、`useSession`、`sessionId`、`useProjection`、session-scope `useAccess` |
| 会话外壳与输入 | `client/ui-conversation` | event/view/group registry、`useConversation`/`useInput`/`inputActions`、composer chain |
| 聊天 | `client/ui-chat` | `conversation.chat.node`、process group、滚动跟随、工作详情折叠 |
| 工具调用 | `client/ui-tool` | `tool.call.toolview` keyed slot；未注册名走 generic card；Runtime 权威于 call/result 配对 |
| 审批 | `client/ui-approval` | Remote waterfall pending request；Enter 批准/Escape 拒绝；只支持 allow-once/reject |
| 计划 | `client/ui-plan` | `conversation.input.plan` 单座；`/plan` 进入，chip 退出；计划卡入 `conversation.chat.turnTail` |
| 目标 | `client/ui-goal` | `useProjection('goal')`；edit/pause/resume/clear；`/goal` 命令气泡 |
| 用户提问 | `client/ui-user-questions` | 提供 `userQuestionPanels` 能力；`ask_user_question` 卡片与计时 |
| 交付物 | `client/ui-deliverables` | 变更文件卡、`present` delivery 卡、结尾内联文件链接、`changes-review` tab |
| 命令 | `client/ui-commands` | `/` 源；`leadingInput`/`popupSelect`/`action`/`execute` 四种派发；`ctx.commandUi` |
| 触发管线 | `client/ui-input-trigger` | `/` 与 `@` 检测、分组候选菜单、pick/drill 路由 |
| 引用 | `client/ui-reference` | `@file`/`@session` 补全，原子引用序列化 |
| 技能 | `client/ui-skill` | `tool.call.toolview` 的 `skill` key；`/` skill 源 |
| 子代理 | `client/ui-subagent` | lineage 面包屑、子会话目录、continuation 路由、`@` 源 |
| 左侧导航 | `client/ui-sidebar` | 品牌行、New Session、workspace/session 浏览、settings |
| 右侧面板 | `client/ui-sidebar-right` | docking surface、`ctx.sidebarRightTabs.register`、`openResource`/`openTab` |
| 终端 | `client/ui-sidebar-terminal` | `terminal.new`、shell 选择器、Take control、重连 |
| 文件树 | `client/ui-sidebar-files` | `workspace.files` 命令、会话 cwd 懒列 |
| 浏览器 | `client/ui-sidebar-browser` | 沙箱 iframe / Desktop `<webview>`，地址与安全校验 |
| 文档预览 | `client/ui-sidebar-documentpreview` | `dsh-resource://file/**` fallback tab，text-pages/bytes-complete/renderer 三种读法 |
| 后台任务 | `client/ui-jobs` | `ctx.jobs` 流镜像、可展开输出面板、`job.kill` |
| 工作流回放 | `client/ui-workflow-run` | 顶层 workflow run 的 run→phase→member 嵌套披露节点 |
| 模型选择 | `client/ui-model-selection` | `/model` popup + `conversation.input.model` 座 |
| 权限预设 | `client/ui-permission-presets` | `/permission` 与 composer 权限控制，Settings 只影响未来会话 |
| Agent Teams | `experimental/client-ui-agent-team` | header action 展示 roster + 只读 task board + 进入成员会话 |
| Docking | `client/ui-dockkit` | 纯逻辑引擎 + 渲染组件；embedder 经 props 提供 labels/tab renderer/intents |

## 4 阶段三：实现与联调

### 4.1 新增一个 client UI 插件包

完整示例参考 `packages/client/ui-workspace`，最小骨架参考 `packages/client/ui-sidebar` 或 `ui-user-questions`。三个注册面缺一不可，分别在不同阶段失败。

| 步骤 | 内容 | 缺失时的失败点 |
|---|---|---|
| 1 包骨架 | `package.json`（`@deepseek-ai/dsh-client-<name>`，exports `.`/`./client`/`./src/*`/`./package.json`，有包内图片再加 `./assets/*`，`dsh.client` manifest，`files`）；`tsconfig.json`（extends `tsconfig.base.client.json`，每 workspace 依赖一条 `references`）；`tsdown.config.ts`（`clientBundle(import.meta.dirname, ['lib/types/index.js'])`）；`src/index.ts`；可选 `src/css-modules.d.ts`；README 含 Model Experience 段 | 依赖检查、publint、构建失败 |
| 2 `tsconfig.client.json` | aggregate `references` 增加包 | `typecheck` 看不到包，类型门禁失败 |
| 3 `packages/bundle/web-app/cordis.patch.yml` | 增加一条 `dsh.client` 行 | boot 图没有该行，浏览器不加载 |
| 4 `packages/bundle/web-app/package.json` | 增加 workspace 依赖 | profile boot 解析 bare row 名失败，import 报错 |

`dsh.client` manifest 语义：`platform: 'web'` 恒为；必须声明 `./client` export；`immediately: true` 只给 stage-one prefetch 基础设施行；`inject` 是信息性 package-name 依赖边（preflight 展示、HMR diff），不决定激活顺序；非 baseline `external` 请求会把动态 supplier 排在 consumer 前。baseline externals 以 `PLATFORM_MODULES` 实际表为准，不要重复声明；`packages/experimental/` 下带 `dsh.client` 的包同样纳入依赖策略覆盖。

激活顺序只由 Cordis fiber 的 service inject 等待决定。向其他包的 slot 贡献 UI 用 `ctx.slots.inject(name, () => ctx.slots.register(...))`，而不是裸 `slots.register`。

### 4.2 新增一个组件

1. 先查 `packages/client/ui-primitives/README.md#component-catalog`；插件不能 import 另一插件组件，共享控件只放 `ui-primitives`。
2. 组合通过 `register`：把 slot 加进 `SlotMap`，在父 entry 的 `children` 声明，再注册组件。组件或 assembly 设计为可复用即可用 Component Factory，不要求多个 caller 或无关父；一次性组件不必用 Factory。
3. props 从五个 share 派生，Factory 用 `Factory*PropsOf`；跨 remount 的共享状态进 declared store，组件私有状态留本地。
4. 组件测试直接喂 props：store 数据用 `createXXXStore().create()`，框架 hooks 用普通 stub，断言用户可见行为，不测 class 名/hook 内部/render 次数。
5. 样式只写 token；产品文案走 locale；代码注释英文。
6. `pnpm run test:gui` 绿；改到可见 assembled 输出再加 `DSH_SNAPSHOT=replay pnpm run test:web`。
7. 非平凡改动同 PR 需要 Agent Note。

### 4.3 最小注册示例

头部动作（来源：`docs/subsystems/slots.md` 示例，保留语义）：

```tsx
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'

type HeaderActionProps = PropsRuntime<'conversation.session.header.actions'>

function HeaderAction({ useSession }: HeaderActionProps) {
  const running = useSession(snapshot => snapshot.running)
  return <button disabled={running}>Review</button>
}

export const inject = ['slots']

export function apply(ctx: Context): void {
  ctx.slots.inject('conversation.session.header.actions', () =>
    ctx.slots.register({
      name: 'conversation.session.header.actions',
      id: 'review',
      order: 100,
    }, HeaderAction))
}
```

工具视图（来源：`packages/client/ui-tool/README.md`，保留语义）：

```tsx
ctx.slots.inject('tool.call.toolview', () =>
  ctx.slots.register({
    name: 'tool.call.toolview',
    key: '<wire tool name>',
  }, BusinessToolRow))
```

业务包只注册自己的 wire Tool 名与原子视图，不配对 Session 事件、不重建 transcript、不拥有 root/subcall topology。

### 4.4 样式与文案

- 用 CSS Modules + `clsx`；不引组件库，不用 Tailwind。
- 特性组件只消费 `--dsw-alias-*`；共享 token 改动进 `ui-theme/src/styles/`，语义别名随同静态刻度一起进。颜色 guard 拒绝特性样式表里的静态色板引用与 hex/颜色函数字面量。
- 抬升面 `border: 0` + elevation shadow；全圆配对 `corner-shape: round`；自定义菜单包 `MenuSurface`。CSS hover 效果置于 `@media (hover: hover)`；JS hover 预览用 `(any-hover: hover)` 并忽略 touch 进入。
- 包内图片放在 `src/client/assets/`，代码用相对 `import`、CSS 用相对 `url()` 引用；包声明 `./assets/*` 与 `lib/assets`，构建产物经 client-modules asset route 加载。
- 每段产品可见文案（含 a11y name、tooltip、placeholder、状态/单位格式化、primitive chrome）进 typed locale dictionary，经 `t` 座位或已本地化 prop 到达组件。
- 用户/模型/线上的原样数据与代码 token 不翻译；内部匹配用 discriminant 或 stable id，不用本地化文本。

### 4.5 联调与 HMR

```sh
pnpm run dev:web              # 完整 build 后启动 host + client bundle 重建 watcher
pnpm run dev:web --skip-build # 复用现有产物树
pnpm run dev:web --no-serve   # 只跑 watcher，配合别处已启动的 server
pnpm --filter <pkg> bundle    # 探活 dsh web server 前先重建该包；registry 只 serve lib/client.js
```

`dev:web` 的 Host 从源码运行，浏览器加载的是构建产物；watcher 按 mtime/ctime/size 轮询并通过 `/plugins/events` SSE 推 `graph`/`rebuilt` 帧。HMR 是粗粒度重载：React 组件 state 丢失，session/workspace/connection 状态保留；失败不回滚旧 bundle，失败项在 Settings → Plugins → Plugin list 可重试。

## 5 阶段四：测试、评审与验收

### 5.1 测试梯队

| 梯队 | 命令 | 用途 |
|---|---|---|
| 内环 | `pnpm run test:gui` | `vitest run packages/client packages/host`，无浏览器无 server，秒级 |
| 浏览器 | `pnpm run test:web` | 先 `npm run build`，再 Chromium smoke pair + keyless replay e2e |
| 快照 | `pnpm run test:web:refresh` | build + `DSH_SNAPSHOT=refresh vitest --config vitest.web.config.ts` |
| 录制 | `pnpm run test:snapshot:record` | `DSH_SNAPSHOT=record vitest --config vitest.snapshot.config.ts --update` |

`DSH_SNAPSHOT` 三态：`replay` 只读回放（CI 强制）；`refresh` 在重放输入仍有效时更新期望输出；`record` 带 key 重新录制 fixtures。`refresh`/`record` 只本地跑，每个 diff 都要人工 review；更新期望只应在确认是有意输出变化之后。

组件 spec 的 jsdom 环境来自 spec 首行 `// @vitest-environment jsdom` pragma，共享 config 保持 node-env。source plane 走 workspace import 解析到 `src`；消费 `lib/` 的门禁显式声明依赖。

### 5.2 样式 guard

| Guard | 拒绝 |
|---|---|
| radius guard | 本地字面半径（>4px 且 <99px 的 px 值）或引用不存在的 `--dsw-radius-*` token；例外按 file/selector/declaration 钉在 `radius-exceptions.expected.json` |
| corner-shape guard | `superellipse(1.5)` 不在 `@supports` 内；全圆不配对 `corner-shape: round` |
| elevation guard | 抬升面用 `--dsw-alias-border-*` 中性边框叠 elevation shadow；中性实线边框非 0.5px |
| color-token guard | 特性样式表引用静态色板，或使用 hex/颜色函数/`white`/`black` 字面量；特性脚本引用静态色板 |
| menu-surface guard | 自定义 `role="menu"/"listbox"` 不包 `MenuSurface`；feature/platform CSS 覆盖菜单 fill/backdrop-filter |

### 5.3 视觉评审

自动化 guard 只能证明 token 合法，不能证明整页关系成立。`docs/ui-design-review-cases.md` 拥有评审原则与案例，`docs/cookbook/reviewing-ui-design.md` 拥有全面评审工作流；两者先于实现和交付生效。

评审基线先把适用规则合在一起，再判断组装后的界面是否传达了关系：

| Owner | 评审贡献 | 跨页比较 |
|---|---|---|
| `ui-radius.md` | 角色先于尺寸；inset/flush/独立子卡；曲线与例外 | 外壳、字段、hover fill、指示器、裁剪边一起看 |
| `web-styling.md` | 语义色、排版对、hairline、海拔、菜单材质、动效 | 同角色表面、两主题、Desktop 原生背板 |
| `dsh-client-ui-ux` | 组件复用、层级、loading、反馈归属、窗口 clearance | loaded/empty/error 与真实周边页面 |
| `dsh-responsive-ui` | 空间分配先于截断、输入能力、焦点与主操作可达 | 宽/窄、键盘/触摸同一任务 |
| `dsh-official-plugin-artwork` | 插件 artwork 语义、光学平衡、透明区 | 列表与详情语境；动作图标独立 |
| `dsh-error-handling` | 可见失败、保留有效状态、安全下一步 | 字段修正/操作失败/查询失败 |
| `ui-primitives` catalog + 包 README | 既有变体、焦点/交互、特性要求 | 目标组件角色 vs 相似替代品 |

评审优先级固定：对齐与空间分组最先，然后密度、层级、状态、组件选择、图标光学、几何。发现必须写成可观察关系，例如「title 与首个 action 的 gap 小于 action 内部 gap，title 在视觉上粘到了第一个 action」，而不是「间距看起来不对」或「都用了 token」。

| 优先级 | 判断对象 | 失败模式 |
|---|---|---|
| 对齐 | 文字起点、icon 中心、控件边缘、重复动作列 | 同角色共享轴断裂；独立 role 被强行对齐 |
| 空间分组 | label 到内容、item 到 item、group 到 group、section 到 section | 内 gap ≥ 外 gap；层级被压平 |
| 密度 | 可用空间分配给任务内容，而不是到处减 gap 或字号 | 过度压缩或过度稀疏 |
| 层级 | 下一个阅读/决策步骤是否可见 | 用五种强调同时堆在标题上；有效文本难读 |
| 状态 | selected/hover/focus/disabled/expanded 同时出现的区分 | hover 行比选中行更像选中；focus 被 selection 吞掉 |
| 组件选择 | 由交互语义选组件，再让 peers 视觉一致 | 几何相似导致导航/toggle/checkbox 混用 |
| 图标光学 | 图标与相邻文本的前景、重心、尺寸适配 | 局部补偿字形导致另一角色错位 |
| 几何 | 半径、曲线、inset、材质、状态填充一起看 | 同半径数字不同高度仍不协调；hover 改变可见轮廓 |

评审 scope 按视觉影响选，而不是按文件数或包边界：

| 改动 | 最小检查范围 |
|---|---|
| 本地文案/图标/颜色/间距 | 读取所在页或模态；检查 owning group、相邻 group 与共享轴/角色的 peers，包括远处 peers |
| 页面/表单/卡片布局，新页面/模态 | 整页或整个模态，含滚动与展开内容 |
| 共享组件 | 追踪所有消费者，在装配语境中检查每个不同布局/内容/状态变体 |
| 全局排版/token/样式 | 映射受影响组件族与页面布局，按族展开覆盖 |
| 行为变化但样式不变 | 检查能改变可见关系的状态：loading/error/disabled/expanded/focus |

全面评审按「整页 → 组间 → 组内」三遍走，并用关系清单记录覆盖：`Page or dialog and entry / Semantic groups and cross-group relationships / Inspected conditions / Finding and owner / Evidence after correction / Uninspected`。普通改动不需要覆盖表，但必须报告结果与未检查项。

证据规则：实际应用截图是主证据，production-component fixture 只覆盖其渲染条件；before/after 必须保持 content/theme/locale/viewport/zoom/device scale/state/content anchor 一致，before 必须在编辑前保留且包含未提交工作，不能事后用 fixture 冒充 before。颜色/状态/图标必须两主题与真实尺寸检查；尺寸、焦点、draft、dismissal 与主操作可达在布局变化后复查。

### 5.4 验收

通过标准不是「截图好看」，而是行为验收与视觉验收叠加：

| 维度 | 通过标准 |
|---|---|
| 最小视口 | 390 CSS px 下无意外重叠、裁剪、页面级横向滚动或不可达主操作；低于 390px 可放宽 |
| 决策顺序 | 先调整空间分配或换行，再截断/icon-only/移入 More；主操作与主状态不得被省略；不靠全局裁剪、统一缩字号或缩小点击目标 |
| 截断与标题 | 截断内容必须能在次级页面或菜单看到；错误与关键信息不截断；页面标题优先完整显示，动作区可换行 |
| icon-only | 图标含义清楚或用户熟悉，且 hover 有 tooltip；「More account information」这类导航不缩成 icon |
| 移动 hover | CSS hover 在 `@media (hover: hover)` 下；JS hover 忽略 touch 事件；无 hover 时动作仍可见或经显式控件可达；selected/expanded/enabled/pressed/focus 不受 hover 能力影响 |
| 移动 tooltip | 仅动作名/快捷键的辅助 tooltip 在移动端不显示；补充解释类 tooltip 支持 tap-to-show |
| 移动键盘 | 移动端不自动拉起输入键盘，除非产品明确要求 |
| 输入能力与字段 | 用 `(pointer: coarse)`/`(hover: none)`/宽度查询，不解析 UA；coarse 指针下文本字段取 16px 下限防 iOS 缩放 |
| 视觉评审 | 5.3 的评审关系成立；两主题、约束宽度、长内容、相关状态与整页上下文都查过 |
| 审批 | 明显用户可感知的 UI/交互改动必须获得 designer 或 product review；没有该角色时申请指定 reviewer |

交付时区分：自动化元数据检查、行为测试、人工视觉检查三类证据；区分「已检查无问题」「缺陷」「未检查」。缺失必需场景时写明缺什么、为什么、下一步怎么验，不得宣称完整验收。

### 5.5 验收清单

1. `pnpm run test:gui` 绿。
2. 涉及可见 assembled 输出时，`DSH_SNAPSHOT=replay pnpm run test:web` 绿；更新期望前看过 diff。
3. 新 client 包三个注册面齐全，`typecheck`/`build` 绿。
4. `pnpm run verify-client-ui-i18n` 绿，无硬编码产品文案。
5. 样式 guard 绿；`docs/web-styling.md`、`docs/ui-radius.md` 被影响时同步更新。
6. 视觉评审按 5.3 scope 走过，普通改动报告结果与缺口，全面评审有覆盖记录。
7. 验收按 5.4 维度通过，含 390px、两主题、状态、移动 hover/tooltip/keyboard 与 designer/product 审批。
8. 包发布面闭合：`files` 覆盖每个相对 runtime import 与产出 asset；需要构建产物的检查先 `pnpm run build`。

## 6 阶段五：文档与发布

| 检查 | 命令 | 覆盖 |
|---|---|---|
| 文档同步 | `pnpm run doc-sync` | 类型等价、doc-typecheck、翻译配对等文档 gate 聚合 |
| 文档快速检查 | `pnpm run test:docs` | 不构建的 doc-quick |
| UI 文案 | `pnpm run verify-client-ui-i18n` | 拒绝硬编码产品文案 |
| Markdown 链接 | `pnpm run verify-md-links` | 本地 Markdown 链接目标 |
| 包卫生 | `pnpm run hygiene` | publint + verify-node-next-types |

发布不因「文件存在」而自动发生：deepseek-harness 的 `files` 列表是包发布视图；缺失的 runtime import 或产出 asset 会被 publint 拒绝。任何改变行为的文档/注释/JSDoc 都随代码一起更新；Agent Note 只在用户要求或对公共工具/格式/预设/架构契约有实质影响时创建，落地后不可改写以逆转决定。

## 7 常见失败与恢复速查

| 症状 | 根因 | 恢复 |
|---|---|---|
| boot 页报某个 entry 缺失 service / import failure | 插件未注册进 boot graph，或 bundle 未构建 | 检查 `web-app/cordis.patch.yml` 的 `dsh.client` 行、`web-app/package.json` dependency；`pnpm --filter <pkg> bundle` 后重试 |
| `typecheck` 看不到新包 | `tsconfig.client.json` 缺 `references` | 补 aggregate reference，重跑 `pnpm run typecheck` |
| `dev:web` 页面没有新特性 | registry serve 的是 `lib/client.js`，不是源码 | 先 `pnpm --filter <pkg> bundle` 再探活 |
| HMR 后旧 UI 未换新 | client bundle 重建了但浏览器未同步 | 看 Settings → Plugins → Plugin list 的 page-local 同步失败与 Retry |
| 样式 guard 红 | 字面半径/非法 token/全圆未配对/菜单未包 MenuSurface/海拔叠边框 | 改共享 token；全圆补 `corner-shape: round`；菜单包 `MenuSurface`；重跑 `pnpm run test:gui` |
| `verify-client-ui-i18n` 红 | 组件里有硬编码产品文案 | 文案移入 typed locale dictionary，经 `t` 或已本地化 prop |
| 快照 diff 不通过 | 输出确实变化，或误用 `refresh` | 确认是有意变化后 `refresh`；CI 只读 replay；重录需 key |
| 消费 `lib/` 的检查失败 | 没先构建 | `pnpm run build` 后重跑 |
| `verify-package-dependencies` 红 | Host value import 未分类 | 在 `safeHostDependencyExports`/`peerRequiredHostExports` 分类后再 `--fix` |
| `pnpm run dev:web` 失败 | 完整构建不通过或端口占用 | 先用 `pnpm run build` 定位；用 `--port` 换端口；排查 sandbox 证据 |

## 8 关键源码地图

| 关心什么 | 入口 |
|---|---|
| Web 应用入口 | `apps/web/src/main.ts`、`packages/client/web/src/boot.ts` |
| boot 页与失败可见 | `packages/client/web/src/boot-page.ts` |
| 模块加载 | `packages/client/modules/src/client/*`、`packages/client/web/src/platform.ts` |
| 连接与信任 | `packages/client/connection/src/*`、`src/api-request-trust.ts` |
| 会话模型 | `packages/api/session-controller/src/client/*` |
| slot 核心 | `packages/client/ui-slots/src/*` |
| React 绑定 | `packages/client/ui-renderer/src/*` |
| 主题 token | `packages/client/ui-theme/src/styles/*` |
| 布局 | `packages/client/ui-layout/src/*` |
| 会话外壳 | `packages/client/ui-conversation/src/client/*` |
| 聊天节点 | `packages/client/ui-chat/src/client/*` |
| 工具调用 | `packages/client/ui-tool/src/client/*` |
| 共享原子 | `packages/client/ui-primitives/src/*` |
| 状态引擎 | `packages/client/store/src/*` |
| 文档规范 | `docs/web-styling.md`、`docs/ui-radius.md`、`docs/ui-design-review-cases.md`、`docs/subsystems/web-client.md`、`docs/subsystems/slots.md`、`docs/subsystems/conversation.md` |
| 评审工作流 | `docs/cookbook/reviewing-ui-design.md`、`docs/ui-design-review-cases.md` |
| 设计/评审技能 | `.agents/skills/dsh-client-ui-ux/SKILL.md` 及其 `references/`、`.agents/skills/dsh-responsive-ui/SKILL.md`、`.agents/skills/dsh-error-handling/SKILL.md`、`.agents/skills/dsh-official-plugin-artwork/SKILL.md` |
| 新包登记 | `packages/bundle/web-app/cordis.patch.yml`、`packages/bundle/web-app/package.json`、`tsconfig.client.json` |
| 样式 guard | `packages/client/ui-theme/tests/*.client.spec.ts` 与 `tests/expected/*.expected.json` |

## 9 术语

| 词 | 含义 |
|---|---|
| boot graph | Host 注入浏览器的插件启动图，`window.__DSH_BOOT__` 行集合 |
| client plugin | 带 `dsh.client` 声明的浏览器插件包，Node 侧 apply 通常为空 |
| Slot | 类型化 React 扩展位；声明=渲染授权=运行时 spec |
| Component Factory | 设计为可复用的组件或 assembly；不要求多个 caller 或无关父节点 |
| share | 注册组件拿到的五类派生 props 之一 |
| store | entry 声明的共享视图/交互状态，非业务数据 |
| Conversation Definition | 把 Session 事件折叠成 target 节点状态的注册物 |
| target | Chat/Trajectory 等由 View Definition 物化的会话视图 |
| Remote waterfall | Host 作用域事件下发给 Client 的等待/响应通道 |
| impact scope | 按视觉影响选择的评审范围：本地组/整页/共享消费者/全局样式/行为状态 |
| review baseline | 把 radius、styling、UIUX、responsive、artwork、error、primitives 规则合并后再评审整页关系 |
| HMR | client bundle 重建后的页面内刷新，粗粒度重载 |
