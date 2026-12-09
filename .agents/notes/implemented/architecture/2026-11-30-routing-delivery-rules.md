# Decision: 路由阶段 1：删除最近一次路由复用，焦点改为加分，新建主题必须带画像

Status: implemented
Date: 2026-11-30
Class: architecture

## Problem

[src/domains/routing/routing.ts](../../../../src/domains/routing/routing.ts) 的第 1 层（会话局部性）会在没有显式 `topicId` 时，直接复用 `focusTopicId`；没有焦点时，再复用 `lastRouteTopicId`。只要该主题是 `active` 或 `idle`，并且需求里没有「新建」一类的字样，就会复用，完全不看需求内容。[src/tools/route.ts](../../../../src/tools/route.ts) 在做出复用决定的同时就把需求投递给了主题，投递之后无法撤回。

2026-11-30 的真实宿主测试（[侦察记录](../../../../docs/plan/v0.3/handoff/REDESIGN_R1_HOMEPAGE_RECON.md) L1）中：

- 第二条需求「写 `tools/wordcount.py`」与上一条「做静态主页」毫无关系，却按 `last-route` 被投给了主页主题；
- 主页主题照做，建了工作项；master 事后又新建主题，两个分支实现了同一个文件。

第 2 层的结构化匹配本该拦住这种情况，但它依赖主题的 `scope`、`ownedPaths`、`aliases`。路由新建的主题这三项都是空的，标题也只是原话的前 24 个码点（L8、H8）。所以第 2 层几乎总是没有候选，只剩第 1 层在起作用。

个人主页项目中，一个主题承接了五件不相关的事（H7），也是同一机制造成的。

2026-11-30 用户决定：不再保留「最近一次路由」，并优化路由的投递规则。

## Decision

阶段 1 已落地以下规则：

- 自动路由不再读取上一次路由的目标。`RouteContext` 只有 `nowMs` 与 `focusTopicId`；`decideRoute` 的第一层只处理显式 `topicId`（[decideExplicitRoute](../../../../src/domains/routing/routing.ts)），不再有 `last-route` 分支。索引中的 `lastRouteTopicId` 字段已删除：`ProjectIndexV2` 不再声明它，`normalizeProjectIndexV2` 读到时丢弃，v1 迁移不写入，`initIndex` 也不写。
- `focusTopicId`（`index.json` 的 `masterFocusTopicId`）只作为第 2 层加分项：它出现在候选中才加 1 分，候选的得分理由为 `focus`；它自身不构成候选、不决定复用。带「新开/另建」信号的需求直接 `create`，不加焦点分。
- 没有主题主语的短追问在会新建主题时返回 `route/profile-required`，不新建、不投递，也不回落到焦点主题。判定用 `hasRouteSubject`：剥掉新建信号和 `继续`、`好的`、`ok`、`go on` 一类追问词后，至少要有一个两字以上的中文串或非填充英文词。
- 新建主题必须由 master 给出 `title` 与 `scope`；缺任一项返回 `route/profile-required`，不创建会话。`ownedPaths` 可选，接受去重后的非空路径。`title` 超过 24 个码点时按词边界截断，作为旧调用的兜底；`routeCreateTitle` 不再从 intent 自动生成新标题。
- `cowork_route` 的 schema 增加 `title`、`scope`、`ownedPaths`。创建出的 `TopicRecordV2` 保存 master 给的 `title`、`scope` 与 `ownedPaths`，下一次结构化匹配可以直接使用。
- topic 预设增加一条：用户在本主题提出与 `scope` 明显无关的新工作时，建议回到 master 发起或另建主题，不要默默承接。

本阶段不包含：`needs_choice` 两步调用、画像随交接更新、误投撤回。它们与 lab 路由器的「≥ 4 分且领先 ≥ 1」规则一起，由 V0.7 L4 统一实现。

## Invariant impact

- `INV-ROUTE-1`（high）：删除 `route-last-route-fallback`、`route-last-route-misroute` 两条复现；`route-focus` 按新语义改为「焦点只在候选中加 1 分」，并新增 `route-last-route-misroute` 单元检查。当前状态 `unverified`：单元证据已补齐，但两个 keyless E2E 场景仍按不带画像的旧调用断言，本阶段按任务约束不改 `tests/e2e/**`；live 路由评测未在本机重跑（缺 `DEEPSEEK_API_KEY`）。
- `INV-ROUTE-2`（medium）：删除 `route-title`、`route-created-topic-profile` 两条复现，同名检查改为 passing 并带 mutation 负向控制；新建主题的标题来自 master，scope 与 ownedPaths 成为可匹配画像。当前状态 `holds`。
- `INV-COMM-1`（high）：topic 预设新增的「与本主题 scope 无关的新工作建议回 master」与 `cowork_route` 的 `route/profile-required`、`cowork_topic_create` 的实际能力一致，没有承诺不存在的工具；工具 schema 增加 `title`/`scope`/`ownedPaths` 参数，能力清单不需要新增。该不变量状态不变。

## Alternatives considered

**保留 `last-route`，但加一个相关度门槛。** 相关度要靠第 2 层的画像来算，而画像正是现在缺失的。补齐画像之后，第 2 层本身就能覆盖这种情况，`last-route` 不再带来额外价值，只留下误投风险。

**所有非显式路由都交给模型判断。** 每条需求多一次模型调用，增加成本和延迟（KI-36 尚未评估过）。而且模型判断同样需要主题画像作为输入，画像问题不解决，换成模型也不会更准。

**所有投递都要求用户确认。** 最安全，但会让每条需求都多一步操作。阶段 1 只收紧自动复用与新建画像，`needs_choice` 留给阶段 2。

## Consequences

- 一条与主题画像无关的需求不会再被上一次路由拖进旧主题；误投的成因（`last-route`）从数据和代码里同时消失。
- 焦点仍然影响选择，但只在第 2 层已经找到相关候选时加 1 分。用户打开某个主题不会让下一条无关需求落进去。
- 新建主题的画像由 master 给出，标题与回复一致，scope/ownedPaths 让后续匹配有东西可算。代价是 master 新建主题时多两个参数；不传就得到 `route/profile-required`，而不是一个截断标题的空画像主题。
- 没有主语的短追问现在是错误而不是新主题。master 要么补上主语重试，要么显式传 `topicId` 继续某个主题；焦点主题不再是隐式兜底。
- 本阶段没有 `needs_choice`，非显式路由的结果仍然直接投递；画像随交接更新与误投撤回由 V0.7 L4 承接。V0.7 L4 的路由器复用同一套阈值与画像规则。
- 旧调用仍可以传超长标题，由 `routeCreateTitle` 按词边界截断；正常调用应传不超过 24 码点的标题。
- 仓库里的 keyless E2E 场景已按新参数改写：`cowork_route` 的创建调用补上 `title`/`scope`，`route-delivery` 断言标题与画像落盘、无关需求新建，`master-chain` 不再等待已删除的 `lastRouteTopicId`。keyless e2e 在本 head 通过。目录里的 `route-profile-e2e` 保持 blocked，只表示这个 head 的 release evidence 尚未重录；live 路由评测仍未重跑。重录 keyless/live 证据后，`INV-ROUTE-1` 才能改为 `holds`。

## Testing

- [A1] 上一次路由的目标不参与路由；索引不写 `lastRouteTopicId`。用例在 tests/tools/route.test.mjs（an unrelated intent is not reused to the previous route target），负向控制在 tests/acceptance/negative/route-last-route-misroute.test.mjs。 — `tests`
- [A2] 新建主题缺少 title 或 scope 返回 `route/profile-required`，且不创建会话。用例在 tests/tools/route.test.mjs（creating without a title or scope fails with route/profile-required and creates nothing）。 — `tests`
- [A3] 焦点只给候选加 1 分，不单独复用，也不调用模型。用例在 tests/tools/route.test.mjs 与 tests/domains/routing/routing.test.mjs；负向控制 tests/acceptance/negative/route-focus.test.mjs。 — `tests`
- [A4] 新建主题的标题原样来自 master，scope 与 ownedPaths 落盘并可被下一次结构化匹配使用。用例在 tests/tools/route.test.mjs；负向控制 tests/acceptance/negative/route-title.test.mjs 与 route-created-topic-profile.test.mjs。 — `tests`
- [A5] 无主题主语的短追问不新建、不回落到焦点。用例在 tests/domains/routing/routing.test.mjs 的 profile-guard 块与 tests/tools/route.test.mjs。 — `tests`
- [A6] keyless E2E 已覆盖：route-delivery 的「route stores the master-supplied title」「route created topic keeps the master profile」「an unrelated intent creates a new topic」，以及 master-chain 的创建调用；本机 `npm run test:e2e` 通过。live 的 route-live-unrelated 未在本机重跑，缺 `DEEPSEEK_API_KEY`；route-profile-e2e 保持 blocked 指 release evidence 尚未重录。 — `tests`
