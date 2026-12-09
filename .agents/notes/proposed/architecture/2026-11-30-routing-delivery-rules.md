# Proposal: 去掉「最近一次路由」直接复用，路由先判断、后投递

Status: proposed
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

## Proposal

1. **第 1 层只保留显式指定。** 删除 `lastRouteTopicId` 的复用分支和对应的索引字段（迁移时丢弃旧值）。
   - 显式 `topicId` 仍由 `decideExplicitRoute` 处理，直接投递。
   - `focusTopicId`（由面板写入）不再直接复用，只作为第 2 层的加分项：焦点主题出现在候选中时加 1 分，不在候选中则不起作用。
2. **新建主题必须带画像。** `cowork_route` 在可能新建主题时，要求 master 同时给出：
   - `title`：不超过 24 个码点的短标题，由 master 概括，不是截断原话；
   - `scope`：一句话描述这个主题负责什么；
   - 可选的 `ownedPaths`。
   
   缺少时，工具返回 `route/profile-required`，不新建主题。`routeCreateTitle` 的截断只作为旧调用的兜底，并改为在词边界截断。
3. **画像随工作更新。** 主题每次 `cowork_handoff` 或提交验收请求时，插件把实际改动路径的公共前缀合并进 `ownedPaths`（上限沿用现有规则），让第 2 层随使用变准。
4. **先判断，后投递。** 非显式路由分成两步：
   - **判断**：`cowork_route` 不带 `topicId`、也不带 `forceCreate` 时，只计算并返回决定，不投递。返回内容包括 `action`（`reuse`、`create`、`needs_choice`、`resolved_match`）、候选和得分理由，以及插件建议的目标。
   - **投递**：只有满足以下两种条件之一时才直接投递：唯一候选的得分不低于 `ROUTE_THRESHOLD` 且领先第二名至少 `ROUTE_MARGIN`；或者没有任何候选（新建）。其他情况返回 `needs_choice`，由 master 用 `topicId` 或 `forceCreate` 再调用一次完成投递；master 拿不准时，用提问卡片问用户。
   
   第 3 层模型兜底保持不变，只在 1–3 个候选分不出高下时使用，其结果仍需满足上述阈值才能直接投递。
5. **主题内的需求漂移（H7）。** topic 预设增加一条：用户在主题里提出与本主题 `scope` 明显无关的新工作时，先建议用户回到 master 发起，或者由主题调用 `cowork_topic_create` 新建；不要默默承接。
6. **误投的补救。** 面板已有的改投路由 `/api/cowork.route.move` 在目标主题尚未开始处理该消息时，撤回原投递，再投到新主题。R0 P7 已确认宿主提供 `session/updateQueue`（`action.kind = "remove"`）：插件投递时自己生成的 `requestId` 就是排队消息的 `source.rpcId`，从 `session/projections` 或 `session/list` 的 `values.inbox.next-turn` 按它找到 `id` 后即可撤回；被撤回的消息不会进入模型调用。只有已经离开 pending 的消息撤不回来（`session/queue-item-not-found`），这种情况才在原主题中追加一条「该需求已改投，请忽略」的说明。

## Alternatives considered

**保留 `last-route`，但加一个相关度门槛。** 相关度要靠第 2 层的画像来算，而画像正是现在缺失的。补齐画像之后，第 2 层本身就能覆盖这种情况，`last-route` 不再带来额外价值，只留下误投风险。

**所有非显式路由都交给模型判断。** 每条需求多一次模型调用，增加成本和延迟（KI-36 尚未评估过）。而且模型判断同样需要主题画像作为输入，画像问题不解决，换成模型也不会更准。

**所有投递都要求用户确认。** 最安全，但会让每条需求都多一步操作。本提案只在插件拿不准（`needs_choice`）时才请 master 或用户选择。

## Acceptance criteria

- [A1] 路由核心中不再存在 `lastRouteTopicId` 分支；迁移会丢弃索引中的旧字段；单元测试断言：上一次路由到主题 X 后，一条与 X 画像无关的需求不会被复用到 X — `source`
- [A2] 新建主题时缺少 `title` 或 `scope` 返回 `route/profile-required`，并且不创建会话 — `tests`
- [A3] 非显式路由在 `needs_choice` 时不投递任何 prompt；master 随后带 `topicId` 再调用时才投递 — `tests`
- [A4] 主题交接后，改动路径的公共前缀被合并进 `ownedPaths`；下一条涉及这些路径的需求在第 2 层命中该主题 — `tests`
- [A5] keyless E2E 新增 `route-unrelated-intent`：连续两条无关需求产生两个主题，第一个主题不会收到第二条需求 — `e2e`
- [A6] [不变量目录](../../implemented/testing/2026-12-01-verification-contract.md)中的 `INV-ROUTE-1`、`INV-ROUTE-2` 由 `violated`（或 `unverified`）转为 `holds`，并且它们在 `default` 环境中的检查全部通过 — `tests`
- [A7] 改投时按 `requestId` 找到排队项并调用 `session/updateQueue` 的 `remove`；`session/queue-item-not-found` 时改为在原主题追加说明 — `tests`
- [A8] keyless E2E 断言被撤回的消息没有进入模型调用（用延迟回包的脚本化模型复现 P7） — `e2e`

## Risks

- **master 需要多做一步。** `needs_choice` 时多一次工具调用，如果 master 不遵守预设，可能反复调用判断。预设中要写明处理方式，并在 E2E 中覆盖。
- **主题画像的质量取决于 master 给出的 `title` 和 `scope`。** 画像写得过宽，同样会造成误投；第 3 点的路径累积可以逐步修正。
- 当 `needs_choice` 的比例在真实使用中持续偏高（例如超过一半的需求）时，重新评估阈值，或者引入模型判断。

## Delivery stages

1. 删除 `last-route` 分支、焦点改为加分项，并完成迁移。
2. 新建主题时必须带画像，画像随交接更新。
3. 先判断后投递，以及 master 预设的配套措辞。
4. 主题内需求漂移的预设措辞；改投时用 `session/updateQueue` 撤回，撤回失败时追加说明。
