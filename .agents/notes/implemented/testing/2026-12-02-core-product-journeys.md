# Decision: 核心产品旅程

Status: implemented
Date: 2026-12-02
Class: testing

## Problem

V4 补齐了 seam、transcript 和状态模型三条证据通道，但“用户旅程”仍然只是目录里的描述，没有成为可执行的验收单位：

- **核心旅程没有被标记，也没有被绑定到场景。** `tests/acceptance/journeys.json` 有 8 条旅程，但没有任何字段说明哪几条是 V0.3 必须交付的核心旅程；`tests/e2e/manifest.json` 的场景也不声明它执行哪条旅程。结果是计划里“每个核心旅程至少一条 `default` keyless E2E”只能靠人工检查，删掉或停掉一个场景不会有守卫报红。
- **路由旅程只证明了新建。** `master-chain` 只覆盖“路由新建主题”；相关需求复用（焦点/结构化匹配）、唯一命中已解决主题、路由新建主题的标题与画像都没有 default E2E。L1（无关需求被投递给上一个主题）、H8/L8（标题截断、`scope`/`ownedPaths` 为空）仍以 missing 检查或文字登记存在。
- **工作项旅程的 default 证据缺主干。** `review-merge` 在 `e2e-work` 变体上证明 pass 后能合并；默认 main-only 仓库里的合并是拒绝（L2），但目录里 `merge-on-main` 仍是一条 missing 检查，而不是稳定 reproduction。H5（主题直接在主仓库提交、共享树评审被接受）、H10（第一个提交以空树为 base 被拒绝）、H2（reviewer 中止后请求永久 pending）都没有可执行 reproduction；L6 只有 unit reproduction，没有旅程级绑定。
- **收件箱和归档/恢复没有落到旅程。** 四类请求只在 master 身份下验证；“任意活动会话都能处理”只有 V4 的 seam reproduction。归档/恢复在工作项状态推进上的错误行为（L6）和误点归档没有确认/撤销入口（H11）没有可执行证据。
- **旧设计测试仍被当作承诺。** `a pass verdict on a shared work tree wakes nobody`、`a shared-tree request writes the pending file` 等测试把 H5 的旧设计断言成正确行为；它们没有绑定 reproduction 或退出条件，R9 修好共享树策略时不会得到“删除旧测试、恢复同名检查”的提示。

## Decision

V5 把核心产品旅程变成可执行证据，不修复产品行为（`src/**` 不动）；L1/L2/H2/H5/H10/H11 以 reproduction 固定，修复留给 R2/R4/R8/R9。

### 1. 旅程契约：core 与场景绑定

`tests/acceptance/journeys.json` 的可选布尔字段 `core` 标记 V0.3 必须交付的旅程；`J-ROUTE`、`J-TOPIC`、`J-WORK-ITEM`、`J-INBOX` 为 `core: true`。`J-TOPIC` 的 steps/outcomes 覆盖归档/恢复与工作项状态推进；`J-INBOX` 的“任意活动会话都能处理”仍由 `INV-UI-1` 的 seam reproduction 承担。

`tests/e2e/manifest.json` 的每个场景声明非空 `journeys`，并全部解析到旅程目录：`master-chain`、`live-master-chain` → `J-ROUTE`+`J-HOST`；`topic-panel` → `J-TOPIC`+`J-INBOX`；`review-merge`、`review-revision`、`merge-on-main`、`topic-bash`、`review-abort` → `J-WORK-ITEM`；`artifact-chain`、`artifact-recovery`、`live-artifact-chain` → `J-ARTIFACT`；`host-restart` → `J-HOST`；`route-delivery` → `J-ROUTE`。

`tools/invariant-journeys.mjs` 拥有三条规则，`tools/invariant-catalog.mjs` 编排：`core` 必须是布尔值；核心旅程的 `requiredEnvs` 必须含 `default`；每个核心旅程至少有一条 check 或 reproduction，其 `e2e:<scenario>#<check>` 证据来自 keyless、`default` 环境、且 `journeys` 列出该旅程的场景。`tools/invariant-catalog-selftest.mjs` 为每条规则和每个引用形态提供反例，`npm run check:self-test` 证明能红。`docs/testing.md` 记录当前规则。

### 2. 路由旅程（J-ROUTE）

新增 `tests/e2e/scenarios/route-delivery.mjs`（keyless、`default`、`journeys: ["J-ROUTE"]`）：

- 相关需求复用：先建带 `scope`/`ownedPaths` 的主题，再路由一条命中路径与标题 token 的需求；`route-related-reuse` 断言 `action: reuse` 且 reason 走 `layer2`。fault `route-related-reuse` 在路由前把该主题改成 resolved，路由因此新建，检查必须红。
- 已解决主题：用真实 `POST /api/cowork.topic.resolve` 归档后显式路由该 id；`route-resolved-match-e2e` 断言 `resolved_match` 且新建主题。fault `route-resolved-match-e2e` 把已解决主题改回 active，路由因此复用，检查必须红。
- `route-title`、`route-created-topic-profile` 以 keyless-e2e reproduction 固定 H8（标题截断到 24 个码点）与 L8（`scope`/`ownedPaths` 为空）。
- `route-last-route-misroute` 以 keyless-e2e reproduction 固定 L1（无关需求仍命中上一次路由），替换同名 missing 检查。

`INV-ROUTE-1` 新增两条 passing 检查与一条 reproduction；`INV-ROUTE-2` 新增两条 reproduction。两条 missing 检查行保留：目录禁止 `checks` 为空，且它们仍如实表示“承诺没有 passing 证据”；reproduction 行是当前错误行为的可执行证据。

### 3. 工作项旅程（J-WORK-ITEM）

- 新文件 `tests/acceptance/properties/review-request.test.mjs` 用真实 review 工具、真实 git 与真实 store 固定 H5/H10：共享树请求（`workItemId: null`）被接受并创建 reviewer（reproduction `review-shared-tree`）；空树哈希 `4b825dc…` 作为 `baseCommit` 返回 `review/request-invalid` 且 `baseFound:false`（reproduction `review-initial-commit`）。两条同名 missing 检查删除。
- 新增 `tests/e2e/scenarios/review-abort.mjs`（keyless、`default`、`journeys: ["J-WORK-ITEM"]`）：主题创建隔离工作项并请求评审；`tests/e2e/support/scripted-model.mjs` 的 `hold`/`releaseHold` 通道让 reviewer 回合保持运行；场景用 `ctx.client.rpc('session/cancel', { sessionId })` 取消，再让主题正常 handoff。请求文件仍 `pending`、主题 `reviewStatus: pending` 而 `awaitingReview: false`、reviewer 会话仍列出，即 KI-75 的状态。reproduction `review-reviewer-aborted`，同名 missing 检查删除。handoff 是场景的一部分：现场证据里该状态就是“请求永久 pending + 主题继续交接”后的样子。
- `merge-on-main` 的 manifest 绑定 `J-WORK-ITEM`；其 reproduction 在 V4 已存在，本步不新增。missing 检查行保留（`INV-FLOW-1` 的其余检查都在 `e2e-work` 变体上，`default` 环境覆盖规则需要一条 default check）。
- L6 的 `acceptance-does-not-advance-workitem` 保持 unit reproduction，由 `J-WORK-ITEM` 场景的旅程绑定进入旅程级证据；不新增重复 E2E。

### 4. 收件箱与归档（J-INBOX / J-TOPIC）

- `topic-panel` 绑定 `J-INBOX` 与 `J-TOPIC`；四类请求的现有 default keyless 证据不变，任意活动会话的 violation 继续由 `INV-UI-1` 的 seam reproduction `inbox-actor` 承担。
- 新增 `tests/acceptance/seams/archive-no-confirmation.test.mjs`：真实 `src/client/api.ts#resolveTopic` → 真实 `POST /api/cowork.topic.resolve` → 真实 store。带 `reviewing` 工作项的主题由一次请求直接归档，响应没有确认/撤销字段（reproduction `topic-archive-undo`，片段 `no confirmation`）。同名 missing browser 检查删除；浏览器视觉确认归 V7，写进 reproduction 的 `description`。
- 旧设计测试审计：`tests/tools/review-verdict.test.mjs` 与 `tests/domains/review/review-request-gate.test.mjs` 的共享树用例保留为低层 characterization，不进入目录（新 properties 测试是 H5 的目录证据）；`tests/tools/route.test.mjs` 的 last-route 用例与 `tests/domains/isolation/work-item-merge.test.mjs` 的 protected-branch 用例本来就是 `route-last-route-fallback`、`merge-main-refused` reproduction，保留。每条 reproduction 的 `description` 写明对应修复落地后删除并恢复同名 passing 检查。

### 5. 证据与文档

`npm run evidence:record` 在最终代码 HEAD 重录 `tests/acceptance/evidence/release.json`；状态由证据重算，`summary` 与行集合由生成器写出。结果文档、索引更新与决策记录迁移同一 PR 交付。

## Invariant impact

不新增、放宽或删除任何 `statement`；只补证据、reproduction 与旅程绑定：

- 旅程目录：`J-ROUTE`、`J-TOPIC`、`J-WORK-ITEM`、`J-INBOX` 标记 `core: true`；`J-TOPIC` 扩展归档/恢复与工作项状态推进的结果；manifest 每个场景补 `journeys`，新增 `route-delivery` 与 `review-abort` 两个 keyless default 场景。
- `INV-ROUTE-1`：新增 passing E2E `route-related-reuse`、`route-resolved-match-e2e`（各带 `fault` 负控）与 keyless-e2e reproduction `route-last-route-misroute`；状态保持 `violated`。
- `INV-ROUTE-2`：新增 keyless-e2e reproduction `route-title`、`route-created-topic-profile`；两条 missing 检查保留；状态由 `unverified` 重算为 `violated`。
- `INV-FLOW-1`：新增 unit reproduction `review-shared-tree`、`review-initial-commit`；`merge-on-main` 的 default reproduction 沿用 V4 行；状态保持 `violated`。
- `INV-FLOW-2`：新增 keyless-e2e reproduction `review-reviewer-aborted`（H2、KI-75）；状态由 `unverified` 重算为 `violated`。
- `INV-FLOW-3`：新增 seam reproduction `topic-archive-undo`（H11、L6），browser check 留给 V7；状态保持 `violated`。
- `INV-UI-1`、`INV-STATE-1`、`INV-COMM-1`、`INV-COMM-2`、`INV-COST-1` 不变；`holds` 仍只来自 `default` 证据。

## Alternatives considered

**继续用 `journeys.json` 只作文档，新增一个 handoff 清单检查核心旅程。** 清单会与 manifest、catalog 形成第三个事实源，场景改名或删除时清单不会自动红；实际落地把绑定放进 manifest 与 catalog，删场景、删 `journeys` 或删核心旅程证据都会让守卫红。

**把所有 missing 检查都改成 E2E passing，等 R 修复后再变绿。** 这会把已知违反的承诺伪装成通过；实际落地只把当前错误行为登记为 reproduction，修复落地时删除 reproduction、恢复同名 passing 检查。

**为每条旅程新建一个场景并复制 unit 断言。** 会放大 E2E 运行时间并制造第二套业务规则；实际每个核心旅程只建一个 default 场景（`J-ROUTE` 用 `route-delivery`，`J-WORK-ITEM` 增补 `review-abort`），unit 已覆盖的纯函数行为不重复。

**把 H11 只留给 V7。** 计划把 H11 列在 V5；但浏览器 lane 的 runner 在 V7 才落地。实际用真实路由的 seam reproduction 固定“归档没有确认/撤销入口”，浏览器视觉确认的 check 仍留给 V7，并在 reproduction 描述里写退出条件。

**为 H2 只写 unit/seam reproduction。** reviewer 中止是宿主生命周期事件，只有真实宿主的 `session/cancel` 能证明请求停在 pending；unit 模拟会证明一个不存在的生命周期。实际用脚本模型的 hold 通道加真实 `session/cancel`。

**把 H5 的旧设计测试直接删除。** 删除会丢失“共享树被接受”这一当前行为的低层描述；实际保留两条 characterization，把同类行为在 `tests/acceptance/properties/review-request.test.mjs` 中做成目录证据，并在各自描述里写退出条件。

## Consequences

- L1/L2/H2/H5/H10/H11 现在各有稳定 reproduction；修复落地时必须删除对应行并恢复同名 passing 检查，否则目录会同时保留两套证据。
- `route-title`、`route-created-topic-profile`、`route-last-route-misroute` 由真实宿主场景驱动；场景删除或 check 改名会让 `npm run check` 与 `npm run reproduce` 同时红。
- `review-abort` 的稳定构造依赖脚本模型 hold 与主题 handoff；不靠固定 sleep，取消时机由 `model.calls` 的 `reply: null` 同步。handoff 使 `awaitingReview` 变 false，这是 KI-75 现场状态的一部分，reproduction 描述如实写明。
- `INV-FLOW-1` 与 `INV-ROUTE-2` 保留部分 missing 检查行：前者是 `default` 环境覆盖规则的要求，后者是“checks 不得为空”的要求；两者都由对应 reproduction 承担当前错误行为，不把 missing 当作通过。
- `e2e-work` 仍是唯一证明 pass→merge 的 default 之外的场景；默认合并继续以 reproduction 存在，R9 交付后重评该环境。
- 新增两个 keyless 场景使 `npm run test:e2e` 的运行时间增长，但不按 check 数量拆场景；`review-merge` 与 `review-revision` 未改。
- 回滚：单个工作流分支 revert 即可；没有 `src/**` 行为改动或数据迁移。只回滚 `release.json` 或状态重算会让 `npm run check` 红，必须同时还原目录与规则。

## Testing

- [A1] `journeys.json` 标记四条核心旅程，manifest 每个场景声明 `journeys`；守卫拒绝“核心旅程没有 default keyless 证据”“场景引用未知旅程”“场景缺 journeys”“core 非布尔”“核心旅程只有 variant 场景”，`npm run check:self-test` 覆盖这些反例 — `tests`
- [A2] `route-delivery` 在 `default` 环境执行相关复用、已解决匹配两条 passing 检查，并以稳定片段固定 L1/H8/L8 三条 reproduction；`npm run verify:negative` 执行两条 fault — `workflow`
- [A3] `review-revision`、`merge-on-main` 与 `review-abort` 覆盖 `J-WORK-ITEM` 的 default 证据；H5/H10 由 unit reproduction 固定，H2 由 keyless-e2e reproduction 固定，L6 保持 unit reproduction 并绑定旅程；`npm run reproduce` 通过 — `tests`
- [A4] `topic-panel` 绑定 `J-INBOX`/`J-TOPIC`；H11 的 seam reproduction `topic-archive-undo` 可执行，browser check 保持 V7 归属并写进描述 — `tests`
- [A5] 旧设计测试逐条删除、登记或保留为低层 characterization；没有测试继续把 H5 旧设计当作现行承诺，退出条件在 reproduction 描述里 — `tests`
- [A6] 每个新增 `passing` E2E 检查都有登记的 fault 控制，`npm run verify:negative` 全绿；新增 reproduction 全部由 `npm run reproduce` 执行 — `workflow`
- [A7] release 证据包含新行，状态由证据重算，`npm run verify:evidence` 通过；`change-scope` 不含 `src/**` — `tests`
- [A8] 结果文档、决策记录迁移与 handoff/README 索引更新；独立评审在最终 HEAD 通过 — `plan-docs`
