# V5 核心产品旅程结果

- 日期：2026-12-02
- 决策记录：[2026-12-02-core-product-journeys](../../../../.agents/notes/implemented/testing/2026-12-02-core-product-journeys.md)
- 执行交接：[VERIFICATION_V5_HANDOFF.md](./VERIFICATION_V5_HANDOFF.md)
- 分支：`agent/verification-v5-journeys`
- 基线：`main` `f911b93`（PR #107 合并后）；V5 脚手架提交 `cd566d4`
- 代码 HEAD：见 [release.json](../../../../tests/acceptance/evidence/release.json) 的 `headSha`（最终记录；其后只接受 evidence-only 路径的提交）
- 依赖：[PLAN-V0.3](../PLAN.md)

本文件只记录实际改动、实际运行的命令和结果，以及未运行项。契约内容以决策记录为准。

## 实际改动

### 旅程契约

- `tests/acceptance/journeys.json`：`J-ROUTE`、`J-TOPIC`、`J-WORK-ITEM`、`J-INBOX` 加 `core: true`；`J-TOPIC` 的 steps/outcomes 扩到归档/恢复与工作项状态推进。
- `tests/e2e/manifest.json`：11 个既有场景各加非空 `journeys`；新增 `route-delivery`（keyless、`default`、`J-ROUTE`）与 `review-abort`（keyless、`default`、`J-WORK-ITEM`）。
- `tools/invariant-journeys.mjs`：新增 `core` 布尔规则、核心旅程 `requiredEnvs` 含 `default` 的规则、manifest 场景 `journeys` 非空且解析到旅程目录的规则，以及核心旅程的 keyless default E2E 证据规则。证据计数按“全部 E2E 引用”与“keyless + default + 列出该旅程”两档区分，分别给出“没有 E2E 证据”和“只有 variant/未绑定场景”的错误。
- `tools/invariant-catalog.mjs`：编排 manifest 旅程绑定与核心旅程证据规则；`tools/invariant-catalog-selftest.mjs` 新增 6 条反例（core 非布尔、核心旅程缺 default、场景缺 journeys、场景引用未知旅程、核心旅程无 E2E 证据、核心旅程只有 variant 场景），合成反例从 99 条升到 105 条。
- `tests/guards/e2e-coverage.test.mjs`：新增一条断言，确认 `route-delivery` 与 `review-abort` 是 keyless、`default` 且各自声明旅程；不复制旅程规则。
- `docs/testing.md`：在验证契约一节写明 `core` 与场景绑定规则，并压缩既有措辞以留在 1900 词预算内。

### 路由旅程（J-ROUTE）

- 新增 `tests/e2e/scenarios/route-delivery.mjs`（9 个 check）：
  - `route related reuse stays in the structured layer`、`route related reuse targets the profiled topic`；
  - `the panel route archived the topic in one request`、`route resolved match creates a new topic instead of messaging the archived one`；
  - `route automatic title is truncated to 24 code points`（H8 reproduction，片段 `truncated`）；
  - `route created topic has an empty profile`（L8 reproduction，片段 `empty profile`）；
  - `an unrelated intent reuses the last route target`（L1 reproduction，片段 `last-route`）；
  - 另有 topic 创建与两处中间状态检查。
- `tests/e2e/support/faults.mjs` 登记 `route-related-reuse`、`route-resolved-match-e2e`；场景用 `ctx.fault(id)` 在路由前直接改写 fixture 的 `index.json`（resolved ↔ active），不改产品代码。
- `tests/acceptance/invariants.json`：`INV-ROUTE-1` 新增 passing `route-related-reuse`、`route-resolved-match-e2e` 与 reproduction `route-last-route-misroute`（替换同名 missing check）；`INV-ROUTE-2` 新增 reproduction `route-title`、`route-created-topic-profile`，状态重算为 `violated`。

### 工作项旅程（J-WORK-ITEM）

- 新增 `tests/acceptance/properties/review-request.test.mjs`：真实 `cowork_review_request` 工具 + 真实 git + 真实 store。
  - H5 reproduction `review-shared-tree`：`workItemId: null` 的共享树请求被接受、创建 reviewer、主题 `awaitingReview: true`（断言消息含 `shared work tree`）。
  - H10 reproduction `review-initial-commit`：空树哈希 `4b825dc…` 作 `baseCommit` 返回 `review/request-invalid`、`details.baseFound === false`、`details.headFound === true`，不创建 reviewer（断言消息含 `baseFound:false`）。
- 新增 `tests/e2e/scenarios/review-abort.mjs`（10 个 check）：主题建隔离工作项并请求评审；`scripted-model.mjs` 新增 `hold(predicate)` / `releaseHold()`，reviewer 请求停在 `reply: null`；场景用 `ctx.client.rpc('session/cancel', { sessionId })` 取消，再让主题正常 handoff。断言请求文件仍 `pending`、主题 `reviewStatus: pending`、`awaitingReview: false`、reviewer 会话仍列出。H2 reproduction `review-reviewer-aborted`（片段 `awaitingReview false`），同名 missing check 删除。
- `merge-on-main` 保持 V4 的 keyless-e2e reproduction 与 missing check；manifest 补 `J-WORK-ITEM`。`review-revision`、`review-merge` 未改。
- L6 的 `acceptance-does-not-advance-workitem` 保持 unit reproduction，通过 `J-WORK-ITEM` 场景的旅程绑定进入核心旅程证据。

### 收件箱与归档（J-INBOX / J-TOPIC）

- `topic-panel` 绑定 `J-TOPIC`、`J-INBOX`；四类请求的 default keyless 证据与 `inbox-actor` seam reproduction 不变。
- 新增 `tests/acceptance/seams/archive-no-confirmation.test.mjs`：真实 `src/client/api.ts#resolveTopic` → 真实 `POST /api/cowork.topic.resolve` → 真实 `ProjectStore`；一次请求归档带 `reviewing` 工作项的主题，响应 JSON 不含 `confirm*`/`undo`/`restore*` 字段（断言消息含 `no confirmation`）。`INV-FLOW-3` 新增 seam reproduction `topic-archive-undo`，同名 missing browser check 删除；V7 的视觉确认写在 reproduction 描述里。
- 旧设计测试审计：`review-verdict.test.mjs` 与 `review-request-gate.test.mjs` 的共享树用例保留为低层 characterization（不进入目录，目录证据是新 properties 测试）；`route.test.mjs` 的 last-route 用例与 `work-item-merge.test.mjs` 的 protected-branch 用例本来就是 reproduction，保留。

### 证据与文档

- `tests/acceptance/evidence/release.json` 在最终代码 HEAD 重录：20 passing checks、17 reproductions，summary `0 holds / 10 violated / 4 unverified`。
- 决策记录由 `proposed/testing/` 移入 `implemented/testing/` 并按 implemented 骨架改写；`docs/plan/README.md`、`docs/README.md` 与本文件登记 V5；`VERIFICATION_V5_HANDOFF.md` 的决策链接改为 implemented 路径。
- `tools/workflow.json` 未改：既有 `e2e`、`transcripts`、`release-evidence` surface 的模式已覆盖新增场景与测试文件路径。

## 检查证据

在最终代码 HEAD 生成证据；`release.json` 为唯一证据事实源。

| 命令 | exitCode | 结果 |
|---|---|---|
| `npm run change-scope -- --base f911b93` | 0 | 21 个 committed 路径；staged/unstaged/untracked 为空；没有 `src/**` |
| `npm run check` | 0 | conventions、project-rules、e2e-catalog、release-evidence、coverage-contract、invariant-catalog 全绿 |
| `npm run check:self-test` | 0 | 文档检查反例、`project-rules` 45 条、`invariant-rules` 105 条 |
| `npm test` | 0 | 1947 tests，0 fail |
| `npm run test:coverage` | 0 | 161 个测试文件；owner 映射行覆盖 100% |
| `npm run check:clean` | 0 | 无本地运行时数据的副本中约定脚本通过（675 个文件） |
| `npm run verify:negative` | 0 | 20 条负控（13 mutation + 7 e2e fault） |
| `npm run reproduce` | 0 | 17 条 active reproduction |
| `npm run test:e2e` | 0 | 10 个 keyless 场景、190 checks、plugin 0.2.1 / DSH 0.2.1-rc.2 |
| `npm run transcripts:check` | 0 | 3 个预设与快照一致 |
| `npm run evidence:record` | 0 | 干净 HEAD 重录 `release.json`；20 checks / 17 reproductions；summary 0 holds / 10 violated / 4 unverified |
| `npm run verify:evidence` | 0 | 证据绑定当前 HEAD、catalog 与 tarball |
| `npm run typecheck` | 0 | 无 `src/**` 改动，类型检查通过 |
| `npm run build` | 0 | host + client 构建通过（release 模式 `DSH_COWORK_SOURCEMAP=0` 供证据使用） |
| `npm run test:host-smoke` | 0 | 5/5 checks，plugin dsh-project-cowork@0.2.1 |
| `npm run fallow:health` | 0 | 0 个新增发现；152 条既有超阈值条目与 baseline 匹配 |
| `npm run fallow:audit -- --base f911b93` | 0 | 402 个分析文件；introduced/worsened complexity 均为 0；CI 的 `fallow-gate` 计数器同样为 0 |

## 负向控制与 reproduction 覆盖

| 检查 | 控制 |
|---|---|
| `route-related-reuse` | fault：fixture 把候选主题标成 resolved，结构化层不再命中 |
| `route-resolved-match-e2e` | fault：fixture 把已解决主题改回 active，显式路由改为复用 |
| `route-focus`、`route-structured`、`route-model`、`route-new`、`route-resolved-match`、`merge-protected`、`merge-gate`、`merge-conflict`、`review-verdict-projection`、`review-duplicate-verdict-refused`、`topic-state-enumeration`、`workitem-status-consistency`、`inbox-resolve-idempotent` | mutation：既有实现变异 |
| `route-new-e2e`、`review-pass`、`review-needs-revision`、`review-reject`、`inbox-four-kinds` | fault：既有 E2E 边界 |

17 条 reproduction：`route-last-route-fallback`、`route-last-route-misroute`、`route-title`、`route-created-topic-profile`、`merge-main-refused`、`merge-on-main`、`review-shared-tree`、`review-initial-commit`、`review-reviewer-aborted`、`workitem-abandon-missing`、`acceptance-does-not-advance-workitem`、`topic-archive-undo`、`external-edit-undetected`、`inbox-actor`、`master-no-unsolicited-followup`、`artifact-reply-in-thread`、`role-tool-isolation`。unit/seam 匹配测试体内的错误行为断言；e2e 匹配运行 detail；transcript 匹配 claim 失败 detail。

## 与提案/交接的偏差

1. **`INV-ROUTE-2` 的两条 missing check 保留。** 目录规则要求 `checks` 非空；两条 reproduction 行承担当前错误行为，missing 检查行表示“承诺没有 passing 证据”。`INV-FLOW-1` 的 `merge-on-main` missing check 同理保留：其余检查都在 `e2e-work` 变体上，`default` 环境覆盖规则需要一条 default check。
2. **H5/H10 证据放在新 properties 文件。** 交接允许“可替换为同层的新文件”；`review-verdict.test.mjs` 与 `review-request-gate.test.mjs` 不在冻结 inScope 内，两个旧用例保留为低层 characterization，不进入目录。
3. **H2 场景在取消后增加一次正常 handoff。** 现场 KI-75 的状态就是“请求永久 pending + 主题继续交接”后 `awaitingReview` 变 false；不伪造取消本身清除该字段。取消时机由脚本模型 hold 与 `model.calls.reply === null` 同步，不用固定 sleep。
4. **`scripted-model.mjs` 的 hold 通道。** 新增 `hold`/`releaseHold` 并把响应写入抽成局部 `finish`；`close()` 会释放被 hold 的请求并 `closeAllConnections()`，失败路径不会挂住宿主。请求处理器仍是同步回调，未引入新的异步竞态。
5. **复杂度拆分。** `fallow:health` 首次把 `evidenceCountsByJourney` 与 `review-abort` 的 `scriptedTurn` 判为新增超阈值项，随后拆成 `catalogEvidenceRefs`/`addJourneyCounts`/`evidenceScenario` 与 `topicTurn`/`masterTurn`；没有刷新 baseline 或放宽门禁。CI 的 `code-health` 首轮还因 `scripted-model.mjs` 的请求回调从 80 行涨到 88 行、新记录构造器 CRAP 超阈值而红：本地 `fallow:audit` 只把它当 test-file 警告，但 `fallow-gate` 断言的是 `complexity_worsened`/`complexity_introduced` 计数器。最终把请求记录、工具结果、effort、回复与响应写入拆成小函数，回调缩到 15 行，两个计数器归零。
6. **`docs/testing.md` 预算。** 新增规则使词数超过 1900，按“压缩既有措辞”处理，没有提高预算。
7. **`tools/workflow.json` 未改。** 新文件路径被既有 surface 模式覆盖；交接允许但不要求新增 surface。

## 未运行项

- `npm run test:browser`、`npm run test:coverage:layered -- --base f911b93`：本 PR 没有 `src/client/**` 或浏览器 lane 改动；PR 的 heavy lane 运行。
- `npm run test:e2e:live`、`npm run test:e2e:bash`、`npm run test:budget`：live/bash 是 observational 或需要 `DEEPSEEK_API_KEY` / bash sandbox；budget 属于 V8。
- 真实 GitHub heavy runner：本地以同一组命令验证，remote heavy lane 未在本机触发。
- release tag 发布路径：本地只验证 `verify:evidence` 与 release 模式重建；真实 tag 发布仍只能在 release lane 验证。

## 对 V6–V9 的影响

- V6：`restart-review-pending`、`inbox-redelivery` 仍是 missing；`review-abort` 的 hold 通道与 `host-restart` 可复用，但重启后的评审恢复仍需产品能力。
- V7：`topic-archive-undo` 的 browser check 仍是 missing，reproduction 描述已写明该归属；`route-title`/`route-created-topic-profile` 的浏览器层展示不在 V5。
- V8：live/budget 仍是 `null` + `notRun`；核心旅程的 keyless default 证据已就位，live 评测可在此基础上扩展。
- V9：`journeys` 绑定与 `core` 守卫为 `reach` 推导和发布报告提供了旅程归属；本步未实现 lane 自动推导。

## 回滚

- 单个工作流分支：revert V5 的代码提交即可；没有 `src/**` 行为改动或数据迁移。
- 若只回滚新增场景：删除两个场景文件与索引注册、manifest 行、fault 条目、两条 passing 检查与相关 reproduction，并重录 `release.json`。
- 只回滚 `release.json` 或状态重算会让 `npm run check` 红：必须同时还原目录、规则与报告生成器。
