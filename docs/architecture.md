# Architecture

`dsh-project-cowork` 是一个 DSH 宿主插件加一块浏览器面板。它把一次用户需求变成主题会话、隔离工作项、评审请求和可见的交付记录。产品范围与里程碑由当前计划拥有；本页只给跨子系统的行为地图：由什么组成、一次请求经过哪些层、状态落在哪里、新行为应该加在什么地方。单个子系统的完整说明见 [subsystems/](subsystems/README.md)。

## 组成

| 层 | 入口 | 它拥有的行为 |
|---|---|---|
| 插件装配 | [src/app/apply.ts](../src/app/apply.ts) | 读取配置、构造 store 与面板端口、注册工具/预设/提示词段/面板路由，并把每个注册挂到 disposer 上 |
| 配置 | [src/app/config.ts](../src/app/config.ts) | `Config` 字段、唯一默认值表 `CONFIG_DEFAULTS` 与 `normalizeConfig` |
| 工具 | [src/app/tools.ts](../src/app/tools.ts) → [src/tools/](../src/tools/) | 二十六个 `cowork_*` 工具的注册顺序与领域实现 |
| 域模型 | [src/domains/](../src/domains/) | `routing`、`topic`、`review`、`isolation`、`artifact`、`notices`、`memory`、`requests` 的纯规则与流程 |
| 持久化 | [src/store/](../src/store/) | `.dsh-cowork/` 的唯一写者、索引与评审/收件箱/通知/制品文件、schema 与迁移 |
| 宿主适配 | [src/platform/](../src/platform/) | 会话、工作区、预设、工具运行时、记忆与批注提示词、制品事件与文件端口 |
| 面板 HTTP | [src/panel/](../src/panel/) | 十条 Exact Fetch 路由与工作项/制品路由，同源围栏、错误信封与 wire 类型 |
| 前端 | [src/client/](../src/client/) | 右侧栏入口、主题页、收件箱、工作项主区 View 标签、Markdown 阅读与批注、样式 token |
| 预设与提示词 | [src/platform/presets.ts](../src/platform/presets.ts)、[memory-prompt.ts](../src/platform/memory-prompt.ts)、[annotation-prompt.ts](../src/platform/annotation-prompt.ts) | `cowork-master`、`cowork-topic`、`cowork-reviewer` 三个运行时预设与两个系统提示词段 |
| 外壳 | [package.json](../package.json)、[cordis.patch.yml](../cordis.patch.yml) | 包清单、宿主兼容范围、client 入口与 bundle patch |

## 一次请求的路径

1. **装配。** 宿主加载插件时调用 `apply`：校验并归一化配置，准备按仓库根构造 `ProjectStore` 的端口，注册面板路由、工具、预设、记忆与批注提示词段；`enableDevRoutes` 为真时另开 loopback 健康路由。所有注册都由 `ctx.effect` 的 disposer 拥有，重载与卸载不能留下半注册状态。
2. **路由。** 用户在 `cowork-master` 会话提出需求，master 调 `cowork_route`。插件按第三层模型回退与确定性规则选择已有主题或新建主题；主题是一个原生 DSH 会话（`sessionController.create`），使用 `cowork-topic` 预设。路由结果写 `index.json` 的 `masterFocusTopicId` / `lastRouteTopicId`。
3. **执行。** 主题会话在自己会话里完成工作。需要隔离时创建 work item：`.dsh-cowork/workitems/<id>` 的 clone 加 `cowork/<id>` 分支；不需要隔离时直接在共享工作树执行。工作项状态只从 `active`/`reviewing` 走向 `merged` 或 `abandoned`。
4. **评审。** 主题调 `cowork_review_request`，插件写 `reviews/<topicId>-<requestId>.json`，创建独立的 `cowork-reviewer` 会话（不给文件写工具）并把评审 brief 交给它。verdict 回到插件与主题；`needs_revision`/`reject` 进入收件箱或通知账本。`pass` 之前 `cowork_checkout_merge` 拒绝合并。
5. **可见性。** 面板路由从同一个 store 读状态，不直接读会话事件；浏览器只传 `sessionId`，项目根由宿主会话 cwd 反查。写操作一案一锁：`ProjectStore` 持有 `.dsh-cowork/.write.lock`，活动行在提交后追加。
6. **投递。** 收件箱与主题通知是两套账本：`inbox.json` 只记 master 必须决定的事，`notices.json` 记每事件的 1:1 送达状态。两者的投递失败不改变业务状态，只留在账本里等待重放。

## 磁盘面

所有项目状态落在仓库根的 `.dsh-cowork/`，跨进程共享靠这个目录，不靠对话历史。字段与权威定义见 [subsystems/context.md](subsystems/context.md)；写入语义见 [src/store/project-store.ts](../src/store/project-store.ts)。

| 路径 | 内容 |
|---|---|
| `index.json` | v2 项目索引：master 会话、主题、工作项、路由焦点 |
| `activity.jsonl` | 有界事件流（证据，不是状态源） |
| `inbox.json` | master 收件箱，最多 50 条 |
| `requests/<requestId>.json` | 四类用户请求记录 |
| `handoffs/`、`proposals/` | 主题交接与决策提案的审计文件 |
| `notices.json` | 主题通知投递账本 |
| `reviews/` | 每次评审请求的 pending/verdict 记录 |
| `workitems/` | 隔离工作项 clone 与分支 |
| `artifacts/` | 工作项制品、评论、附件与事件 |
| `memory/` | `constraints.md`、`decisions.md`、`facts.md` |
| `.write.lock` | 上述写入共用的项目锁 |

## 扩展点：新行为加在哪里

| 改动 | 归属 | 同时更新 |
|---|---|---|
| 新工具或工具参数 | [src/tools/](../src/tools/) 的领域模块，由 [src/app/tools.ts](../src/app/tools.ts) 按文档顺序注册 | `tests/tools/`、[tools/workflow.json](../tools/workflow.json)、对应 `subsystems/` 页 |
| 新面板路由或 wire 字段 | [src/panel/api-contract.ts](../src/panel/api-contract.ts) 与登记路由的模块 | [src/client/api.ts](../src/client/api.ts)、`tests/panel/`、契约测试 |
| 新预设或提示词段 | [src/platform/presets.ts](../src/platform/presets.ts) 或对应 `*-prompt.ts`，在 [src/app/apply.ts](../src/app/apply.ts) 装配 | 预设/提示词测试、`package.json` 的兼容范围 |
| 新持久字段或文件 | [src/store/schema.ts](../src/store/schema.ts)、[migration.ts](../src/store/migration.ts) 与唯一写者 | `tests/store/`、迁移演练、`subsystems/` 页 |
| 新可见界面 | [src/client/](../src/client/) 与样式 owner | 先加载 [client-ui-ux](../.agents/skills/client-ui-ux/SKILL.md)；写 `test:browser` 证据 |
| 新跨子系统行为 | 本页 | 对应 `subsystems/<name>.md`；设计意图写进当前版本的 `plan/v0.x/design/` |
| 新检查或证据面 | [tools/workflow.json](../tools/workflow.json) 与对应工具 | 证明它能失败的负向用例 |

## 边界

- **只用宿主公开扩展点。** 工具注册表、路由、预设注册表、会话控制器、工作区注册表、提示词段与文件系统端口都已由宿主导出；插件不改宿主源码，也不依赖私有字段。
- **源码面与产物面分开。** [规则](../AGENTS.md#source-plane-and-artifact-plane-stay-separate)；本页只说明入口与扩展点，不复制该规则的执行方式。
- **主题就是原生会话。** [规则](../AGENTS.md#topic--native-dsh-session)；本页的数据流以 DSH 会话为起点。
- **单编排器。** [规则](../AGENTS.md#no-multi-orchestrator)；本插件承担主题、工作项与评审，不承担团队编排。
- **本地边界。** [规则](../AGENTS.md#local-only)。
- **一处归属。** [规则](AGENTS.md#one-home-per-fact)。本页拥有跨子系统地图；`subsystems/` 拥有当前行为；`.agents/notes/` 拥有理由；`tools/workflow.json` 拥有证据。
