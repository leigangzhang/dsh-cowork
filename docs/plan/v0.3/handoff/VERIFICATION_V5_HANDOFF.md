# V5 核心产品旅程交接

- 日期：2026-12-02
- 上级计划：[PLAN-V0.3](../PLAN.md)
- 决策记录：[2026-12-02-core-product-journeys](../../../../.agents/notes/implemented/testing/2026-12-02-core-product-journeys.md)
- 上一阶段：[V4 结果](./VERIFICATION_V4_RESULT.md) · [V4 决策](../../../../.agents/notes/implemented/testing/2026-12-01-seams-transcripts-state-models.md)
- 分支：`agent/verification-v5-journeys`
- 基线：`main` `f911b93`（PR #107 合并后）；V5 脚手架提交见 `git log`
- 产出：V5 代码与文档改动、`docs/plan/v0.3/handoff/VERIFICATION_V5_RESULT.md`、迁移到 `implemented/testing/` 的 V5 决策记录

本文件只拥有 V5 的执行顺序、文件边界、停点和检查；承诺与验收以[决策记录](../../../../.agents/notes/implemented/testing/2026-12-02-core-product-journeys.md)为准，程序目标以 [PLAN-V0.3](../PLAN.md) V5 为准。

## 开始前

1. 确认当前分支是 `agent/verification-v5-journeys`，工作区干净；如果不在该分支，从 `main` 最新的 V4 合并提交（`f911b93`）创建工作分支，不要回到旧分支重做。
2. 阅读 [PLAN-V0.3](../PLAN.md) 的 V5 与 §4（契约设计）、[V5 决策](../../../../.agents/notes/implemented/testing/2026-12-02-core-product-journeys.md)、[V4 结果](./VERIFICATION_V4_RESULT.md)、[V4 决策](../../../../.agents/notes/implemented/testing/2026-12-01-seams-transcripts-state-models.md)、[当前不变量目录](../../../../tests/acceptance/invariants.json)、[旅程目录](../../../../tests/acceptance/journeys.json)、[环境登记](../../../../tests/acceptance/environments.json)、[E2E manifest](../../../../tests/e2e/manifest.json)、[场景索引](../../../../tests/e2e/scenarios/index.mjs)、[场景上下文](../../../../tests/e2e/support/context.mjs)、[faults](../../../../tests/e2e/support/faults.mjs)、[脚本模型](../../../../tests/e2e/support/scripted-model.mjs)、[目录校验](../../../../tools/e2e-coverage.mjs)、[目录编排](../../../../tools/invariant-catalog.mjs)、[旅程规则](../../../../tools/invariant-journeys.mjs)、[证据规则](../../../../tools/invariant-evidence.mjs)、[reproduction runner](../../../../tests/acceptance/reproductions/index.mjs)、[release 证据](../../../../tests/acceptance/evidence/release.json)、[testing.md](../../../testing.md)、[KNOWN_ISSUES.md](../../../KNOWN_ISSUES.md)、[R1 侦察](./REDESIGN_R1_HOMEPAGE_RECON.md)（L1、L2、H2、H5、H10、H11 的原始证据）。
3. 运行 `npm run change-scope -- --base f911b93`，确认脚手架提交只在文档、决策记录和索引内。
4. 本步骤不修改 `src/**` 产品行为；发现必须改产品代码才能完成某项检查时，停下并记录 reproduction 或 KI，不要顺手修复。
5. V4 结束状态：18 条 passing、10 条 reproduction、8 `violated` / 6 `unverified`；E2E 有 8 个 keyless 场景。V5 的新增行必须由证据重算，不手写状态。

## 冻结的边界

### inScope

- `tests/acceptance/journeys.json`（`core` 字段与 `J-TOPIC` 的旅程描述）
- `tests/acceptance/invariants.json`（check/reproduction 行与状态）
- `tests/acceptance/seams/archive-no-confirmation.test.mjs`（H11 seam reproduction）
- `tests/acceptance/properties/review-request.test.mjs`（H5/H10 unit reproduction；可替换为同层的新文件）
- `tests/acceptance/negative/**`（仅新增 passing 检查的 mutation 元测试）
- `tests/acceptance/evidence/release.json`（最终 HEAD 重新生成）
- `tests/e2e/manifest.json`（场景 `journeys`、新场景、env）
- `tests/e2e/scenarios/index.mjs`
- `tests/e2e/scenarios/route-delivery.mjs`（新增）
- `tests/e2e/scenarios/review-abort.mjs`（新增）
- `tests/e2e/support/context.mjs`（仅 fault/观测辅助）
- `tests/e2e/support/faults.mjs`（新增两条 route fault 与必要的场景状态注入）
- `tests/e2e/support/scripted-model.mjs`（H2 的 hold/释放通道）
- `tests/e2e/support/fixture.mjs`（仅新增读取 index/review 文件的只读 helper）
- `tests/e2e/support/checks.mjs`（静态 ledger；仅在新场景需要时）
- `tests/e2e/coverage-debt.json`（仅删除被新场景覆盖的条目；不得新增条目）
- `tests/guards/invariants.test.mjs`
- `tests/guards/e2e-coverage.test.mjs`
- `tools/invariant-catalog.mjs`
- `tools/invariant-catalog-selftest.mjs`
- `tools/invariant-journeys.mjs`
- `tools/invariant-checks.mjs`（仅在核心旅程证据规则需要时）
- `tools/invariant-rules.mjs`（仅在共享谓词需要时）
- `tools/e2e-coverage.mjs`
- `tools/workflow.json`（新场景/测试的 surface）
- `docs/testing.md`
- `docs/plan/v0.3/handoff/VERIFICATION_V5_RESULT.md`
- `docs/plan/README.md`
- `docs/README.md`
- `docs/plan/v0.3/handoff/VERIFICATION_V5_HANDOFF.md`（仅修正链接）
- `.agents/notes/proposed/testing/2026-12-02-core-product-journeys.md`（落地时改写并移入 implemented）

### outOfScope

- 所有 `src/**` 产品行为：L1/L2/H2/H5/H10/H11 的修复属于 R2/R4/R8/R9，不在 V5。
- `reach` → 必测 lane 的自动推导（V9）、浏览器旅程（V7）、live/budget（V8）、恢复/并发（V6）。
- 新增、删除或重命名不变量；改变任何 `statement`；重命名旅程 id。
- 新增或删除 lane、改变 reproduction runner 的语义、引入第三方依赖。
- 把任何 reproduction 改成 passing，除非对应产品修复在同一 PR（V5 不包含）。
- `scripts/evidence/{e2e,verification-report,negative-controls}.mjs` 的语义改动；只有确有必要为 journey 输出接线时才做最小改动，并在结果文档说明。

## 执行顺序

### 1. 旅程契约

1. `tests/acceptance/journeys.json`：给 `J-ROUTE`、`J-TOPIC`、`J-WORK-ITEM`、`J-INBOX` 加 `core: true`；扩展 `J-TOPIC` 的 steps/outcomes，覆盖归档/恢复与工作项状态推进。其余旅程不加 `core`。
2. `tests/e2e/manifest.json`：每个场景加 `journeys`，至少覆盖：
   - `master-chain` → `J-ROUTE`、`J-HOST`
   - `topic-panel` → `J-TOPIC`、`J-INBOX`
   - `review-merge`、`review-revision`、`merge-on-main`、`topic-bash` → `J-WORK-ITEM`
   - `artifact-chain`、`artifact-recovery`、`live-artifact-chain` → `J-ARTIFACT`
   - `host-restart` → `J-HOST`
   - `live-master-chain` → `J-ROUTE`、`J-HOST`
   新场景按各自的旅程补。
3. `tools/invariant-catalog.mjs`：从 manifest 派生 `scenarioJourneys`，校验：场景 `journeys` 非空且全部解析到旅程目录；每条 `core: true` 旅程至少有一条 check 或 reproduction，其证据 `e2e:<scenario>#<check>` 指向 keyless、`env: default` 且 `journeys` 含该旅程的场景；`core` 必须是布尔值。
4. `tools/invariant-catalog-selftest.mjs`：合成目录补 `core` 与场景 `journeys`，新增反例：核心旅程无 default keyless 证据、场景引用未知旅程、场景缺 `journeys`、`core` 非布尔、核心旅程只有 variant 场景。
5. `tests/guards/invariants.test.mjs`：真实目录与合成反例一起跑绿；`tests/guards/e2e-coverage.test.mjs` 只补新场景的 surface 断言，不复制旅程规则。
6. `docs/testing.md`：在验证契约一节写明 `core` 与场景绑定的当前规则。

### 2. 路由旅程（J-ROUTE）

1. 新增 `tests/e2e/scenarios/route-delivery.mjs`，在 `tests/e2e/scenarios/index.mjs` 注册，manifest 加 `route-delivery`（keyless、`default`、`journeys: ["J-ROUTE"]`）。
2. 场景内容按提案 §2：相关复用（passing）、已解决匹配（passing）、路由新建主题的标题/画像（两条 reproduction）、无关需求误投（一条 reproduction）。检查名必须是字符串字面量，进入静态 ledger。
3. `tests/e2e/support/faults.mjs`：登记 `route-related-reuse`、`route-resolved-match-e2e` 两条 fault，场景用 `ctx.fault(id)` 在路由前改写 index（例如把候选主题设为 resolved / 把已解决主题改回 active），使对应 check 红。fault 只改 fixture 状态，不改产品。
4. `tests/acceptance/invariants.json`：
   - `INV-ROUTE-1` 新增 passing `route-related-reuse`、`route-resolved-match-e2e`（`env: default`，`negativeControl.kind: fault`），新增 reproduction `route-last-route-misroute`（`lane: keyless-e2e`，`env: default`，片段 `last-route`）；删除同名的 missing check。
   - `INV-ROUTE-2` 把 `route-title`、`route-created-topic-profile` 两条 missing check 改成 keyless-e2e reproduction（片段 `truncated`、`empty profile`）；`status` 由证据重算为 `violated`。
5. `npm run reproduce -- --check route-last-route-misroute` 与 `verify:negative -- --check route-related-reuse` 先跑红/绿对照，再跑全量。

### 3. 工作项旅程（J-WORK-ITEM）

1. H10：在 `tests/acceptance/properties/review-request.test.mjs` 新增 characterization，用真实 review 校验/工具把空树哈希 `4b825dc642cb6eb9a060e54bf8d69288fbee4904` 作为 `baseCommit`，断言当前返回 `review/request-invalid` 且 `baseFound:false`。登记 reproduction `review-initial-commit`（lane unit，片段 `baseFound:false`），删除同名 missing check。
2. H5：把 `tests/tools/review-verdict.test.mjs` 的 shared-work-tree 用例或 `tests/domains/review/review-request-gate.test.mjs` 的 shared-tree 用例登记为 reproduction `review-shared-tree`（lane unit，片段 `shared work tree` 或 `shared-tree`，按实际断言文本选择）；不再把共享树接受当作现行承诺。若两条测试都保留，只把其中一条作为证据，另一条作为低层 characterization 并注明不进入目录。
3. H2：新增 `tests/e2e/scenarios/review-abort.mjs`（keyless、`default`、`journeys: ["J-WORK-ITEM"]`）：主题创建隔离工作项并请求评审；`tests/e2e/support/scripted-model.mjs` 增加 hold/释放通道，让 reviewer 回合保持运行；用 `ctx.client.rpc('session/cancel', { sessionId })` 取消；断言请求文件仍 `pending`、主题 `reviewStatus: pending` 且 `awaitingReview: false`、reviewer 未归档。登记 reproduction `review-reviewer-aborted`（片段 `awaitingReview false`），删除同名 missing check。
4. `merge-on-main`：在目录中把同名 missing check 转成现有场景的 keyless-e2e reproduction；manifest 补 `J-WORK-ITEM`。`review-revision`、`review-merge` 保持现状；`review-merge` 继续是 `e2e-work` 变体，不作为任何 `holds` 的唯一证据。
5. L6：保留 `acceptance-does-not-advance-workitem`，在 manifest/catalog 的旅程绑定中挂到 `J-WORK-ITEM`；不新增重复 E2E。

### 4. 收件箱与归档（J-INBOX / J-TOPIC）

1. H11：新增 `tests/acceptance/seams/archive-no-confirmation.test.mjs`：真实 `src/client/api.ts#resolveTopic` → 真实 `POST /api/cowork.topic.resolve` → 真实 store；种子主题带未合并工作项，断言一次请求直接归档、响应无确认/撤销字段（片段 `no confirmation`）。登记 reproduction `topic-archive-undo`（lane seam，`env: default`），删除同名 missing browser check；browser 视觉确认留给 V7，写进 reproduction 的 `description`。
2. `topic-panel` 的 manifest 绑定 `J-INBOX`、`J-TOPIC`；四类请求的现有 checks 保持。任意活动会话的 violation 继续由 `inbox-actor` seam reproduction 承担，不新增重复 E2E。
3. 旧设计测试审计：按提案 §5 逐个处理，至少覆盖 `review-verdict.test.mjs` 的 shared-work-tree 用例、`review-request-gate.test.mjs` 的 shared-tree 用例、`route.test.mjs` 的 last-route 用例、`work-item-merge.test.mjs` 的 protected-branch 用例。删除或登记 reproduction，退出条件写进 `description`。

### 5. 证据、文档与收口

1. `npm run evidence:record` 在最终代码 HEAD 重录 `release.json`；确认新 checks/reproductions 行、summary 由证据重算。
2. 写 `docs/plan/v0.3/handoff/VERIFICATION_V5_RESULT.md`：实际改动、命令与结果、未运行项、旅程/场景/检查覆盖、legacy/reproduction 变化、对 V6–V9 的影响、回滚方式、范围增量。
3. 在 `docs/plan/README.md` 与 `docs/README.md` 登记 V5；把 V5 提案移入 `implemented/testing/` 并按 implemented 骨架改写（`## Proposal` → `## Decision`，验收条目保留在 `## Testing`）。
4. 由独立 reviewer 在最终 HEAD 评审；V5 触碰 `tests/**`、`tools/**`、`tools/workflow.json`，按高敏感规则处理：完成检查后停下等待用户批准，不自动合并。

## 验收映射

- 提案 A1：`journeys.json` 的 `core`、manifest `journeys`、catalog 规则与 selftest 反例。
- 提案 A2：`route-delivery` 的两条 passing 检查与 fault、三条 reproduction、`INV-ROUTE-1/2` 行。
- 提案 A3：`review-revision`/`merge-on-main` 的 default 绑定、`review-shared-tree`/`review-initial-commit`/`review-reviewer-aborted`/`acceptance-does-not-advance-workitem` 四条 reproduction。
- 提案 A4：`topic-panel` 的 J-INBOX/J-TOPIC 绑定、`topic-archive-undo` seam reproduction 与 V7 退出条件。
- 提案 A5：旧设计测试审计清单与每条的处理结果。
- 提案 A6：新 passing 检查的 fault、`npm run verify:negative`、`npm run reproduce`。
- 提案 A7：release 证据、状态重算、`npm run verify:evidence`、无 `src/**`。
- 提案 A8：结果文档、决策记录迁移、索引更新、独立评审。

## 检查

至少运行并记录：

```sh
npm run change-scope -- --base f911b93
npm run check
npm run check:self-test
npm test
npm run test:coverage
npm run check:clean
npm run verify:negative
npm run reproduce
npm run test:e2e
npm run transcripts:check
npm run evidence:record
npm run verify:evidence
npm run typecheck
npm run build
npm run test:host-smoke
npm run fallow:health
npm run fallow:audit -- --base f911b93
```

本步骤改到 `tests/acceptance/**`、`tests/e2e/**`、`tests/guards/**`、`tools/invariant-*.mjs`、`tools/e2e-coverage.mjs`、`tools/workflow.json` 与 `docs/**`；PR 的 heavy lane 还会运行 browser、layered coverage 与 host-bash。任何需要在 `src/**` 增加行为才能通过的检查，按停点处理，不绕过。

## 停点

- H2 的 reviewer 取消无法在真实宿主稳定构造（回合时机、`session/cancel` 行为、请求文件不可读）：登记 `blocked` + KI 并写退出条件，不伪造 reproduction。
- H11 的路由层证据无法区分“没有确认”和“UI 层才有确认”：登记 `blocked` 并把 `topic-archive-undo` 留给 V7；不把 API 证据冒充浏览器证据。
- H5/H10 在不改产品代码时无法用真实工具构造（例如空树 base 在工具入口就被拒绝、shared-tree 只能手工造 index）：先把可执行部分做成 reproduction，剩余部分登记 `blocked` + KI，不改断言永假。
- 核心旅程守卫需要新增 schema 字段或跨目录数据，导致 V1–V4 的既有规则大面积改动：停下汇报，先改提案，不静默扩大范围。
- 新场景在 `default` 环境无法通过或必须依赖变体：不得把 `e2e-work` 标成 `default`；登记情况并停下。
- 状态重算暴露新行没有可执行证据：登记 `blocked`/`unverified` + owner，不回退规则。
- 门禁在如实证据下无法通过，或需要改动 `src/` 才能过：停下汇报，不绕过。

## 交付

1. 结果文档与决策记录迁移，按 V1–V4 的同一流程。
2. 独立 reviewer 在最终 HEAD 评审；实现者不自行终审。
3. PR 描述按 [pr-description](../../../../.agents/skills/pr-description/SKILL.md) 写清 journey/scenario/check 覆盖、负控与 reproduction 结果、release 接入与未运行项。
4. V5 属高敏感步骤：检查全绿后停下等待用户批准，不自动合并。
