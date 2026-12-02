# Proposal: 核心产品旅程

Status: proposed
Date: 2026-12-02
Class: testing

## Problem

V4 补齐了 seam、transcript 和状态模型三条证据通道，但“用户旅程”仍然只是目录里的描述，没有成为可执行的验收单位：

- **核心旅程没有被标记，也没有被绑定到场景。** `tests/acceptance/journeys.json` 有 8 条旅程，但没有任何字段说明哪几条是 V0.3 必须交付的核心旅程；`tests/e2e/manifest.json` 的场景也不声明它执行哪条旅程。结果是计划里“每个核心旅程至少一条 `default` keyless E2E”只能靠人工检查，删掉或停掉一个场景不会有守卫报红。
- **路由旅程只证明了新建。** `master-chain` 只覆盖“路由新建主题”；相关需求复用（焦点/结构化匹配）、唯一命中已解决主题、路由新建主题的标题与画像都没有 default E2E。L1（无关需求被投递给上一个主题）、H8/L8（标题截断、`scope`/`ownedPaths` 为空）仍以 missing 检查或文字登记存在。
- **工作项旅程的 default 证据缺主干。** `review-merge` 在 `e2e-work` 变体上证明 pass 后能合并；默认 main-only 仓库里的合并是拒绝（L2），但目录里 `merge-on-main` 仍是一条 missing 检查，而不是稳定 reproduction。H5（主题直接在主仓库提交、共享树评审被接受）、H10（第一个提交以空树为 base 被拒绝）、H2（reviewer 中止后请求永久 pending）都没有可执行 reproduction；L6 只有 unit reproduction，没有旅程级绑定。
- **收件箱和归档/恢复没有落到旅程。** 四类请求只在 master 身份下验证；“任意活动会话都能处理”只有 V4 的 seam reproduction。归档/恢复在工作项状态推进上的错误行为（L6）和误点归档没有确认/撤销入口（H11）没有可执行证据。
- **旧设计测试仍被当作承诺。** `a pass verdict on a shared work tree wakes nobody`、`a shared-tree request writes the pending file` 等测试把 H5 的旧设计断言成正确行为；它们没有绑定 reproduction 或退出条件，R9 修好共享树策略时不会得到“删除旧测试、恢复同名检查”的提示。

## Proposal

V5 只把核心产品旅程变成可执行证据，不修复产品行为（`src/**` 不动）；L1/L2/H2/H5/H10/H11 以 reproduction 固定，修复留给 R2/R4/R8/R9。

### 1. 旅程契约：core 与场景绑定

`tests/acceptance/journeys.json` 增加可选布尔字段 `core`；四条旅程标记为 `core: true`：`J-ROUTE`、`J-TOPIC`、`J-WORK-ITEM`、`J-INBOX`。`J-TOPIC` 的 steps/outcomes 扩展为“主题归档/恢复与工作项状态推进”，使 H11/L6 有明确归属；`J-INBOX` 的 outcomes 保持“任意活动会话都能处理”，其 violation 由 `INV-UI-1` 的 seam reproduction 承担。

`tests/e2e/manifest.json` 的每个场景增加 `journeys: ["J-..."]`，把场景绑定到它执行的旅程。`tools/invariant-catalog.mjs` 新增规则：

- 每条 `core: true` 旅程必须至少有一条 check 或 reproduction，其证据是 `e2e:<scenario>#<check>`，且该场景 `mode: keyless`、`env: default`、`journeys` 包含这条旅程；
- 每个 manifest 场景必须声明非空 `journeys`，且每个 id 都解析到 `journeys.json`；
- `core` 必须是布尔值；核心旅程仍然必须 `requiredEnvs` 含 `default`（V1 规则已有）。

这些规则进入 `invariantSelfTestCases`，由 `npm run check:self-test` 证明能红。V5 不实现 `reach` → 必测 lane 的自动推导（留给 V9），只证明“核心旅程有 default E2E”。

### 2. 路由旅程（J-ROUTE）

新增 default keyless 场景 `tests/e2e/scenarios/route-delivery.mjs`，在真实宿主里执行：

- 相关需求复用：先建一个带 `scope`/`ownedPaths` 的主题，再路由一条命中这些 token 的需求；断言 `action: reuse` 且 reason 走结构化层。check `route-related-reuse`（passing，fault `route-related-reuse`）。
- 已解决主题：归档后路由一条命中它标题的需求；断言 `resolved_match` 且新建主题。check `route-resolved-match-e2e`（passing，fault `route-resolved-match-e2e`）。
- 路由新建主题的标题与画像：断言标题被截断到 24 个码点、`scope` 与 `ownedPaths` 为空（H8/L8 当前行为）。reproduction `route-title`（片段 `truncated`）、`route-created-topic-profile`（片段 `empty profile`）。
- 无关需求误投：上一次路由之后，路由一条与主题无关、也没有新主题信号的需求；断言 `action: reuse`、reason 含 `last-route`（L1 当前行为）。reproduction `route-last-route-misroute`（片段 `last-route`）。

`INV-ROUTE-1` 新增两条 passing E2E 检查与一条 reproduction；`INV-ROUTE-2` 的两条 missing 检查转成 reproduction，状态由证据重算为 `violated`。旧 unit 检查（`route-focus`、`route-structured` 等）保留，不复制成 E2E。

### 3. 工作项旅程（J-WORK-ITEM）

- `review-revision`（default）与 `merge-on-main`（default）在 manifest 里绑定 `J-WORK-ITEM`；`review-merge` 继续作为 `e2e-work` 变体证明非 main 目标上的 pass→merge 机制。`INV-FLOW-1` 不新增 `holds` 证据；默认合并仍以 reproduction 存在。
- H10（第一个提交无法评审）：新增 unit reproduction `review-initial-commit`，用真实 review 工具/校验函数把空树哈希（`4b825dc…`）作为 `baseCommit`，断言返回 `review/request-invalid` 且 `baseFound:false`。片段 `baseFound:false`。
- H5（共享树评审被接受）：把 `tests/tools/review-verdict.test.mjs` 的 shared-work-tree 测试登记为 reproduction `review-shared-tree`（unit），或在 `tests/domains/review/review-request-gate.test.mjs` 中保留一条 characterization 并登记；断言当前接受 `workItemId:null`。片段 `shared work tree`。R9 落地时删除 reproduction 并恢复 `review-shared-tree` 为 passing。
- H2（reviewer 中止）：新增 default keyless 场景 `tests/e2e/scenarios/review-abort.mjs`。主题创建隔离工作项并请求评审；reviewer 回合开始后通过宿主 RPC `session/cancel` 取消；断言请求仍 `pending`、主题 `reviewStatus: pending` 而 `awaitingReview: false`、reviewer 未归档（H2 当前行为）。reproduction `review-reviewer-aborted`（片段 `awaitingReview false`）。为稳定制造“回合仍在运行”，扩展 `tests/e2e/support/scripted-model.mjs` 增加 hold/释放通道，并在测试清理时释放或断开。
- L6（验收不推进工作项）：保留 V4 的 unit reproduction `acceptance-does-not-advance-workitem`，在 manifest/catalog 中绑定 `J-WORK-ITEM`；不新增重复 E2E。

### 4. 收件箱与归档/恢复（J-INBOX / J-TOPIC）

- `topic-panel` 绑定 `J-INBOX` 和 `J-TOPIC`。四类请求的 default keyless 证据保持；任意活动会话的 violation 继续由 `INV-UI-1` 的 seam reproduction `inbox-actor` 承担（V4 已落地），V5 不重复。
- H11（误点归档没有确认/撤销入口）：新增 seam reproduction `topic-archive-undo`，用真实 `src/client/api.ts#resolveTopic` → 真实 `POST /api/cowork.topic.resolve` 路由 → 真实 store，归档一个带未合并工作项的主题，断言一次请求直接生效、响应没有确认或撤销字段（片段 `no confirmation`）。浏览器层的视觉确认仍由 V7 的 `topic-archive-undo` browser check 负责；本条 reproduction 的退出条件是 V7 或 R4 补上确认/撤销后删除。
- 归档/恢复与工作项状态的 default E2E 保持在 `topic-panel`；L6 的 unit reproduction 绑定到 `J-TOPIC`。

### 5. 旧设计测试审计

逐条检查测试里把旧设计当作承诺的用例，按三种处理：删除；改成 catalog reproduction 并写退出条件；保留为低层 characterization 但不进入不变量证据。至少覆盖：

- `tests/tools/review-verdict.test.mjs#a pass verdict on a shared work tree wakes nobody and writes no inbox` → reproduction `review-shared-tree`（或删除并保留 gate 测试）。
- `tests/domains/review/review-request-gate.test.mjs#a shared-tree request writes the pending file, the index, and the brief` → 删除或标 reproduction。
- `tests/tools/route.test.mjs#layer 1 falls back to the last route target...` 已经是 `route-last-route-fallback` reproduction，保留。
- `tests/domains/isolation/work-item-merge.test.mjs#main and a detached HEAD are protected merge targets` 已经是 `merge-main-refused` reproduction，保留。

### 6. 不做

- 不修复 L1/L2/H2/H5/H10/H11；不把任何 reproduction 改成 passing，除非对应产品修复在同一 PR（V5 不包含）。
- 不做浏览器旅程（V7）、恢复/并发（V6）、live/budget（V8）、release gate/`reach` 推导（V9）。
- 不新增依赖；复用现有 E2E 宿主、fixture、faults 与 reproduction runner。
- 不新增、删除或改写任何 invariant `statement`。

## Invariant impact

不新增、放宽或删除任何 `statement`；只补证据、reproduction 与旅程绑定：

- `J-ROUTE`、`J-TOPIC`、`J-WORK-ITEM`、`J-INBOX` 标记 `core: true`；`J-TOPIC` 扩展归档/恢复与工作项状态的结果；manifest 场景补 `journeys`。
- `INV-ROUTE-1`：新增 passing E2E `route-related-reuse`、`route-resolved-match-e2e` 与 reproduction `route-last-route-misroute`；状态保持 `violated`。
- `INV-ROUTE-2`：`route-title`、`route-created-topic-profile` 两条 missing 检查转为 keyless-e2e reproduction；状态由 `unverified` 重算为 `violated`。
- `INV-FLOW-1`：新增 unit reproductions `review-shared-tree`、`review-initial-commit`；`merge-on-main` 从 missing check 转为 default reproduction；状态保持 `violated`。
- `INV-FLOW-2`：新增 keyless-e2e reproduction `review-reviewer-aborted`；`restart-review-pending`、`inbox-redelivery` 保持 missing（V6）。状态由证据重算。
- `INV-FLOW-3`：新增 seam reproduction `topic-archive-undo`；`topic-archive-undo` 的 browser check 留给 V7。状态保持 `violated`。
- `INV-UI-1`、`INV-STATE-1`、`INV-COMM-1`、`INV-COMM-2`、`INV-COST-1` 不变。
- 其余不变量不变；`holds` 仍只来自 default 证据。

## Alternatives considered

**继续用 `journeys.json` 只作文档，新增一个 handoff 清单检查核心旅程。** 清单会与 manifest、catalog 形成第三个事实源，场景改名或删除时清单不会自动红；V5 把绑定放进 manifest 与 catalog，让证据和场景一起失效。

**把所有 missing 检查都改成 E2E passing，等 R 修复后再变绿。** 这会把已知违反的承诺伪装成通过；V5 只把当前错误行为登记为 reproduction，修复落地时删除 reproduction、恢复同名 passing 检查。

**为每条旅程新建一个场景并复制 unit 断言。** 会放大 E2E 运行时间并制造第二套业务规则；V5 每个核心旅程只建一个 default 场景，unit 已覆盖的纯函数行为不重复。

**把 H11 只留给 V7。** 计划把 H11 列在 V5；但浏览器 lane 的 runner 在 V7 才落地。V5 用真实路由的 seam reproduction 固定“归档没有确认/撤销入口”，浏览器视觉确认的 check 仍留给 V7，并在 reproduction 描述里写退出条件。

**为 H2 只写 unit/seam reproduction。** reviewer 中止是宿主生命周期事件，只有真实宿主的 `session/cancel` 能证明请求停在 pending；unit 模拟会证明一个不存在的生命周期。

## Acceptance criteria

- [A1] `journeys.json` 标记四条核心旅程，manifest 每个场景声明 `journeys`；守卫拒绝“核心旅程没有 default keyless 证据”和“场景引用未知旅程”，`npm run check:self-test` 覆盖反例 — `tests`
- [A2] `route-delivery` 在 default 环境执行相关复用、已解决匹配两条 passing 检查，并以稳定片段固定 L1/H8/L8 三条 reproduction — `tests`
- [A3] `J-WORK-ITEM` 的 default 场景覆盖 needs_revision/reject 与 L2 默认合并 reproduction；H5/H10/H2/L6 各有可执行 reproduction，`npm run reproduce` 通过 — `tests`
- [A4] `J-INBOX` 的任意会话证据仍由 seam reproduction 承担；H11 的 seam reproduction `topic-archive-undo` 可执行，browser check 保持 V7 归属 — `tests`
- [A5] 旧设计测试逐条删除或登记为 reproduction，退出条件写在描述里；没有测试继续把 H5 旧设计当作现行承诺 — `tests`
- [A6] 每个新增 `passing` E2E 检查都有登记的 fault 控制，`npm run verify:negative` 全绿；新增 reproduction 全部由 `npm run reproduce` 执行 — `workflow`
- [A7] release 证据包含新行，状态由证据重算，`npm run verify:evidence` 通过；`change-scope` 不含 `src/**` — `tests`
- [A8] 结果文档、决策记录迁移与 handoff/README 索引更新；独立评审在最终 HEAD 通过 — `plan-docs`

## Risks

- **H2 的取消时机不稳定。** 必须在 reviewer 回合已经开始、verdict 尚未写入时取消；用脚本模型 hold 通道 + `model.calls` 观察同步，不靠固定 sleep。无法稳定时登记 `blocked` + KI 与退出条件，不伪造 reproduction。
- **H11 的层次争议。** 路由层 reproduction 只能证明“一次请求直接归档、没有确认/撤销字段”，不能证明视觉确认；描述里写明 V7 拥有 browser check，避免把 API 证据冒充 UI 证据。
- **核心旅程守卫膨胀成第二套 reach 推导。** 只校验“default keyless 场景 + 旅程绑定”，不推导 lane；V9 再扩展。
- **E2E 运行时间增长。** 每个核心旅程只新增一个 default 场景；route-delivery 与 review-abort 复用现有 fixture 和宿主生命周期，不按 check 数量拆场景。
- **旧设计测试删除降低当前行为覆盖率。** 只删除与 H5 旧设计直接冲突的断言；其余 characterization 保留在 unit 层，不进入不变量证据。
- **reproduction 转 passing 的时机。** 每条 reproduction 的 `description` 必须写“对应修复落地后删除本行并恢复同名 passing 检查”，否则修复者会保留双份证据；这是与 R2/R4/R8/R9 的交接条件。

## Delivery stages

1. **旅程契约**：`core` 字段、manifest `journeys`、catalog/selftest 规则、`docs/testing.md` — 让核心旅程有可执行绑定。
2. **路由旅程**：`route-delivery` 场景、两条 passing 检查与 fault、三条 reproduction、`INV-ROUTE-1/2` 更新 — 让 L1/H8/L8 可执行。
3. **工作项旅程**：H5/H10 unit reproductions、`review-abort` 场景与 hold 通道、`J-WORK-ITEM` 绑定 — 让 H2/H5/H10/L2 可执行。
4. **收件箱与归档**：`J-INBOX`/`J-TOPIC` 绑定、H11 seam reproduction、旧设计测试审计 — 让任意会话与归档/状态推进有可执行证据。
5. **证据与收口**：重录 `release.json`、运行全套检查、结果文档、决策记录移入 implemented、独立评审 — 交付可合并的 V5 PR。
