# V4 接缝、transcript 与状态模型结果

- 日期：2026-12-02
- 决策记录：[2026-12-01-seams-transcripts-state-models](../../../../.agents/notes/implemented/testing/2026-12-01-seams-transcripts-state-models.md)
- 执行交接：[VERIFICATION_V4_HANDOFF.md](./VERIFICATION_V4_HANDOFF.md)
- 分支：`agent/verification-v4-seams`
- 基线：`main` `619cbfb`（PR #106 合并后）；V4 脚手架提交 `a1b98bb`
- 代码 HEAD：见 [release.json](../../../../tests/acceptance/evidence/release.json) 的 `headSha`（最终记录；其后只接受 evidence-only 路径的提交）
- 依赖：[PLAN-V0.3](../PLAN.md)

本文件只记录实际改动、实际运行的命令和结果，以及未运行项。契约内容以决策记录为准。

## 实际改动

### lane 与负向控制

- `tools/invariant-rules.mjs`：`LANES` 加 `transcript`；`CONTROL_KINDS` 用 `mutation` 取代 `unit-mutation`；`CONTROL_KIND_BY_LANE` 改为 unit/seam → `mutation`，keyless-e2e/browser/live/transcript → `fault`，budget → `budget-fixture`。
- `tools/invariant-checks.mjs`：`seam` 的 passing 检查必须有 `mutation` 控制；`transcript:<suite>#<claim>` 必须解析到静态注册表且恰好一次；`fault` 按 lane 使用 E2E 或 transcript 注册表，`expectedFailure` 必须与 fault 的 check/claim 键一致。e2e fault 规则拆成 `e2eFaultProblems`、`faultNameProblems`、`faultScenarioProblems`，transcript 规则独立。
- 8 条既有 `unit-mutation` 检查迁成 `mutation`（目录、`tests/acceptance/negative/support.mjs`、8 个元测试、`scripts/evidence/negative-controls.mjs`、`tools/check-invariants.mjs` 与 `tests/guards/evidence-gate.test.mjs` 的 fixture），没有保留两套 kind。
- `tools/invariant-catalog-selftest.mjs` 新增反例：seam passing 缺 mutation、seam passing 控制 kind 错误、transcript 未登记 claim、transcript 引用格式错误、transcript fault 用错注册表、E2E fault 用错注册表、fault 未指向被引用 claim、fault 的 `expectedFailure` 与 claim 键不一致。`check:self-test` 从 90 条反例升到 99 条。
- `tools/check-invariants.mjs` 增加 transcript 快照结构校验（纯函数来自 `tests/acceptance/transcripts/snapshot.mjs`），`npm run check` 不启动宿主。

### 接缝检查（H1/L3）

- 新增 `tests/acceptance/seams/inbox-actor.test.mjs`：真实 `src/client/api.ts` → 真实 `src/panel/api.ts` 收件箱路由 → 真实 `ProjectStore`；网络层以 `globalThis.fetch` 替换为真实路由调用并补 Host 头。主区会话（另一个 topic）提交卡片操作时返回 403 `inbox/not-member`；卡片所属 topic 自己提交时返回 200。这是 L3 reproduction。
- 新增 `tests/acceptance/seams/artifact-reply.test.mjs`：真实评论路由产生派发批次，真实 `src/platform/artifact-dispatch.ts` 与真实 `src/tools/artifact.ts` 共享一个 runtime；回复 id 被回复工具以 `artifact/not-found` 拒绝，`onTurnStart`/`onTurnEnd` 后批次变为 `failed`、`errorCode` 为 `artifact/reply-missing`。这是 H1 reproduction。
- `tests/acceptance/invariants.json` 新增 reproduction `inbox-actor`（INV-UI-1，owner R10）与 `artifact-reply-in-thread`（INV-COMM-2，owner R13）；同名 check 保持 `missing`。
- `tests/acceptance/reproductions/index.mjs` 的 seam lane 复用 unit 的 node:test 路径。

### transcript 快照（H3/H4/L9/L11）

- 新增 `tests/acceptance/transcripts/suites.mjs`：静态 suite/claim 注册表（`presets#role-tool-isolation`、`presets#master-no-unsolicited-followup`）；claim 在捕获上求值，失败 detail 包含错误事实。
- 新增 `tests/acceptance/transcripts/faults.mjs`：两条捕获层 fault（给 reviewer 捕获加 `cowork_checkout_merge`；给 master prompt 追加跟进承诺），纯函数 `faultedTranscript` 克隆后注入。
- 新增 `tests/acceptance/transcripts/snapshot.mjs`：快照格式、prompt 归一化（临时仓库路径与绝对时间戳替换为占位符）、漂移比较、结构校验与 decision 引用校验。
- 新增 `tests/acceptance/transcripts/snapshots.json`：三个预设的角色、prompt 哈希/长度、工具名与每个 schema 的 SHA-256；`decision` 指向已实现的 V4 决策记录。
- 新增 `scripts/evidence/transcripts.mjs`：复用 `startDshHost`、E2E fixture 与脚本模型；`--check`、`--record --decision --reason`、`--json`、`--fault`、`--list`。真实宿主捕获在本机稳定：连续两次捕获的 prompt 哈希、长度与全部工具 schema 哈希一致。
- 新增 `tests/guards/transcripts.test.mjs`：快照结构、decision 引用、preset 集合、纯漂移比较、claim 求值与 fault 注入的反例。
- 新增 `npm run transcripts:check` / `transcripts:record`；`tools/workflow.json` 新增 `transcripts` surface，release-evidence surface 接收新文件与命令。
- `tests/acceptance/invariants.json` 新增 transcript reproduction `role-tool-isolation`（INV-COST-1，owner R3）与 `master-no-unsolicited-followup`（INV-COMM-1，owner R12）；`tools-by-role`、`preset-promises-match-tools` 保持 `missing`，`master-claims-live` 保持 live `missing`。
- `tests/e2e/support/scripted-model.mjs`：每次请求都保留 system prompt 与工具定义，供 transcript 捕获读取；E2E 调用形状不变，但 call ledger 现在也携带这两个字段。未加开关，因为选项判断会让请求处理器越过已复核的复杂度预算（PR 的 code-health 曾因此失败）。
- `.github/workflows/heavy.yml` 与 `scripts/lib/heavy-contract.mjs`：heavy lane 新增阻塞命令 `transcripts`（`npm run transcripts:check`）。

### 状态机属性测试

- 新增 `tests/acceptance/properties/topic-workitem.test.mjs`：
  - passing `topic-state-enumeration`：active/idle/resolved 合法转换、阈值边界、marker 抑制 idle、block/unblock 还原、resolve/reopen 幂等；
  - passing `workitem-status-consistency`：状态词表、`activeWorkItemCount`（active+reviewing 计入在途）、`isMergeableWorkItemStatus`、未知状态拒绝；
  - reproduction `workitem-abandon-missing`：扫描 `src/**`，没有 `status: 'abandoned'` 的写入者；词表仍接受 `abandoned`；
  - reproduction `acceptance-does-not-advance-workitem`：真实 `archiveTopic` 在评审通过后仍可归档带 `reviewing` 工作项的主题，工作项不推进到 `merged`。
- 新增 `tests/acceptance/properties/review.test.mjs`：passing `review-verdict-projection`（三种 verdict 的 reviewStatus/blocked/awaitingReview/inbox kind/mergeNeeded）与 `review-duplicate-verdict-refused`（真实 `cowork_review_verdict` 第二次调用返回 `review/already-reviewed`，首个投影保留）。
- 新增 `tests/acceptance/properties/inbox.test.mjs`：passing `inbox-resolve-idempotent`（重复 resolve 的 `changed=false`、活动行不增加；不同动作返回 `inbox/request-resolved`）。
- 新增 `tests/acceptance/properties/store.test.mjs`：reproduction `external-edit-undetected`（外部把 topic 改成 resolved 且 `resolvedAt: null`，插件读回不一致状态且活动流为 0）。
- 新增 5 个 `tests/acceptance/negative/<check id>.test.mjs`；`support.mjs` 的 mutation 表增加 5 条实现变异。`npm run verify:negative` 从 13 条升到 18 条控制。
- 目录状态：18 条 passing（13 unit / 5 keyless-e2e）、22 条 missing、10 条 reproduction；状态重算为 8 `violated` / 6 `unverified` / 0 `holds`。

### 证据管道

- `tests/acceptance/reproductions/index.mjs`：transcript reproduction 读取 `transcripts --json` 的 claim 结果，`matched` 要求 claim 失败且 detail 包含 `expectedFailure`；lane runner 改为表驱动；unit/seam 共用 test-file 路径。
- `scripts/evidence/verification-report.mjs`：unit 与 seam 一起按 test file 测量并按 lane 记录证据；transcript 运行真实宿主捕获；`composeCheckRow` 按 lane 取测量结果并记录命令。
- `tools/invariant-evidence.mjs`：未改规则；新 lane/`mutation` 通过同一套结构、行匹配与 freshness 检查。
- `tests/acceptance/invariants.json` 状态：INV-UI-1、INV-COMM-2、INV-COST-1、INV-COMM-1、INV-FLOW-3、INV-STATE-1 由 `unverified` 重算为 `violated`；INV-FLOW-2、INV-NOISE-1 保持 `unverified`。

### 范围增量（相对交接的 inScope）

- `tests/platform/artifact-dispatch.test.mjs`：V4 新增 17 个测试文件后，`npm test` 的并行负载让该文件原有的收尾竞态变得可复现：dedicated dispatcher 的交付在测试结束后仍会写 store，repo 被删除后变成未处理的 `artifact/not-found`。改动只做测试侧同步：专用 dispatcher 不再与 manager dispatcher 抢同一批次、等待 artifact record 与 dispatch log 都到达 `sent`、把 repo 删除延后到文件结束。`npm test` 连续 4 次全绿。
- `scripts/lib/heavy-contract.mjs`、`.github/workflows/heavy.yml`：交接允许 heavy workflow 接入 transcript 检查，但 heavy 发布器只接受 `HEAVY_COMMANDS` 中登记的命令；没有这个登记，新 step 会被发布器判成 unknown command。新增一条阻塞命令 `transcripts`。
- `tests/e2e/support/scripted-model.mjs`：真实宿主捕获需要 system prompt 与工具定义；无条件记录这两个字段，避免选项分支抬高请求处理器的复杂度。
- `tests/acceptance/transcripts/snapshot.mjs`：把快照纯规则从宿主脚本拆出，`npm run check` 与真实捕获共用同一份规则，避免 check 引入 fixture/TypeScript hook。
- `docs/plan/v0.3/handoff/VERIFICATION_V4_HANDOFF.md`：决策记录迁移后修正链接目标，不改交接结论。

## 检查证据

在最终代码 HEAD 生成证据；`release.json` 为唯一证据事实源。

| 命令 | exitCode | 结果 |
|---|---|---|
| `npm run change-scope -- --base 619cbfb` | 0 | 51 个 committed 路径；staged/unstaged/untracked 为空；没有 `src/**` |
| `npm run check` | 0 | conventions、project-rules、e2e-catalog、release-evidence、coverage-contract、invariant-catalog 全绿 |
| `npm run check:self-test` | 0 | 文档检查反例、`project-rules` 45 条、`invariant-rules` 99 条 |
| `npm test` | 0 | 1943 tests，0 fail（并行负载下连续 4 次） |
| `npm run test:coverage` | 0 | 159 个测试文件；owner 映射行覆盖 100% |
| `npm run check:clean` | 0 | 无本地运行时数据的副本中约定脚本通过 |
| `npm run verify:negative` | 0 | 18 条负控（13 mutation + 5 e2e fault） |
| `npm run reproduce` | 0 | 10 条 active reproduction |
| `npm run transcripts:check` | 0 | 3 个预设与快照一致 |
| `npm run evidence:record` | 0 | 干净 HEAD 重录 `release.json`；18 checks / 10 reproductions；summary 0 holds / 8 violated / 6 unverified |
| `npm run verify:evidence` | 0 | 证据绑定当前 HEAD、catalog 与 tarball |
| `npm run test:e2e` | 0 | 8 个 keyless 场景、171 checks、plugin 0.2.1 / DSH 0.2.1-rc.2 |
| `npm run typecheck` | 0 | 无 `src/**` 改动，类型检查通过 |
| `npm run build` | 0 | host + client 构建通过 |
| `npm run test:host-smoke` | 0 | 5/5 checks，plugin 0.2.1 |
| `npm run fallow:health` | 0 | 0 个新增发现；其余超过阈值的条目与 baseline 匹配 |
| `npm run fallow:audit -- --base 619cbfb` | 0 | 51 个改动文件；introduced/worsened complexity 均为 0（test 文件只警告） |

## 负向控制与 reproduction 覆盖

| 检查 | 控制 |
|---|---|
| `route-focus`、`route-structured`、`route-model`、`route-new`、`route-resolved-match` | mutation：路由层 1/层 2/候选上限/主题预设/resolved 分支 |
| `merge-protected`、`merge-gate`、`merge-conflict` | mutation：受保护分支、脏工作树与 head 门、冲突错误码 |
| `route-new-e2e`、`review-pass`、`review-needs-revision`、`review-reject`、`inbox-four-kinds` | fault：E2E 边界 |
| `topic-state-enumeration` | mutation：已解决主题被报成 idle |
| `workitem-status-consistency` | mutation：reviewing 不再计入在途 |
| `review-verdict-projection` | mutation：reject 被投影成 needs_revision |
| `review-duplicate-verdict-refused` | mutation：已评审保护停用 |
| `inbox-resolve-idempotent` | mutation：终态重放三道保护同时停用 |

10 条 reproduction：`route-last-route-fallback`、`merge-main-refused`、`merge-on-main`、`inbox-actor`、`artifact-reply-in-thread`、`role-tool-isolation`、`master-no-unsolicited-followup`、`workitem-abandon-missing`、`acceptance-does-not-advance-workitem`、`external-edit-undetected`。unit/seam 匹配测试体内的错误行为断言；e2e 匹配运行 detail；transcript 匹配 claim 失败 detail。

## 与提案/交接的偏差

1. **transcript reproduction 的 `passed` 语义。** 提案写 `--json` 输出 `{id, passed, detail}`；实现里 claim 的 `passed` 表示"claim 成立"，reproduction 的 `passed` 表示"捕获成功执行"，`matched` 才表示"claim 失败且 detail 含片段"。这与 unit reproduction 的语义一致，结果文档记录该解释。
2. **H1 的失败码。** 交接只写最终 `artifact/reply-missing`；当前实现的回复工具对回复 id 返回 `artifact/not-found`（不是 `artifact/anchor-invalid`），测试同时断言该拒绝与 `onTurnEnd` 后的 `failed` / `artifact/reply-missing`。
3. **heavy 命令登记。** 交接允许改 heavy workflow，但发布器需要 `HEAVY_COMMANDS` 登记；新增 `transcripts` 阻塞命令，属范围增量。
4. **`mutation` 迁移的 harness 名称。** `unitMutationControl` 改为 `mutationControl`，因为 seam/属性检查复用同一 harness；8 个既有元测试同步改名，kind 语义未变。
5. **`presetShapeProblems` 的拆分。** 新增快照结构校验触发了 fallow 的 CRAP 门槛，按既有基线规则拆成标量字段、工具列表和单工具三个函数，没有放宽门禁或刷新 baseline。

## 未运行项

- `npm run test:browser`、`npm run test:coverage:layered -- --base 619cbfb`：本 PR 没有 `src/client/**` 或浏览器 lane 改动；PR 的 heavy lane 运行。
- `npm run test:e2e:live`、`npm run test:e2e:bash`、`npm run test:budget`：live/bash 是 observational 或需要 `DEEPSEEK_API_KEY` / bash sandbox；budget 属于 V8。
- 真实 GitHub heavy runner 上的 `transcripts` 阻塞命令：本地以同一命令验证，remote heavy lane 未在本机触发。
- release tag 发布路径：本地只验证 `verify:evidence` 与 `DSH_COWORK_SOURCEMAP=0` 重建；真实 tag 发布仍只能在 release lane 验证。

## 对 V5–V9 的影响

- V5：核心旅程的 check 名仍进入静态 ledger；seam/transcript 与 property 检查复用同一 `passing` + 负控契约。
- V6：恢复/并发场景可复用 `--fault` 与 seam 的端口注入；`release.json` 已接受多 lane 行。
- V7：browser lane 的负控入口已落地；本步骤未改浏览器旅程。
- V8：live/budget 仍是 `null` + `notRun`；预算检查继续使用 `budget-fixture`。
- V9：`transcripts:check`、seam/transcript 行与状态重算已就位，`verify:release` 可在此基础上聚合严重度门槛。

## 回滚

- 单个工作流分支：revert V4 的代码提交即可；没有 `src/**` 行为改动或数据迁移。
- 若只回滚 transcript 接入：删除 `scripts/evidence/transcripts.mjs`、`tests/acceptance/transcripts/`、`tests/guards/transcripts.test.mjs`、heavy `transcripts` 命令与对应目录行，并重录 `release.json`。
- 单独回滚 `release.json` 或状态重算会让 `npm run check` 红：必须同时还原目录、规则与报告生成器。
