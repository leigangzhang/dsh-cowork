# V6 恢复与并发旅程结果

- 日期：2026-12-02
- 决策记录：[2026-12-02-recovery-and-concurrency-journeys](../../../../.agents/notes/implemented/testing/2026-12-02-recovery-and-concurrency-journeys.md)
- 执行交接：[VERIFICATION_V6_HANDOFF.md](./VERIFICATION_V6_HANDOFF.md)
- 分支：`agent/verification-v6-recovery`
- 基线：`main` `a687cda`（PR #108 合并后）；V6–V8 脚手架提交 `bb2fe31`
- 代码 HEAD：见 [release.json](../../../../tests/acceptance/evidence/release.json) 的 `headSha`（最终记录；其后只接受 evidence-only 路径的提交）
- 依赖：[PLAN-V0.3](../PLAN.md)

本文件只记录实际改动、实际运行的命令和结果，以及未运行项。契约内容以决策记录为准。

## 实际改动

### 重启恢复（KI-74）

- 新增 `tests/e2e/scenarios/restart-review-pending.mjs`（keyless、`default`、`J-WORK-ITEM`，11 个 check）：主题创建隔离工作项并提交评审区间，`scripted-model.mjs` 的 hold 通道让 reviewer 回合停在 `reply: null`；场景在回合仍在运行时 `ctx.restartHost()`（保留 `DSH_HOME`、新 origin、新 client）。重启后断言请求文件仍 `pending`、主题 `reviewStatus` 仍 `pending`、没有 verdict、reviewer 会话 `running=false`，以及旧 client/origin 未被复用。
- `INV-FLOW-2` 删除同名 missing 检查，新增 keyless-e2e reproduction `restart-review-pending`（片段 `still pending`，KI-74）；状态由证据重算为 `violated`。

### 收件箱与跨进程（blocked）

- `INV-FLOW-2` 的 `inbox-redelivery` 从 missing 改为 `blocked`（KI-23）：真实宿主上无法在不改产品的前提下稳定构造“prompt 入队成功、`deliveredAt` 标记失败”的窗口，描述里写明退出条件，并用既有 unit 证据固定当前窗口（`tests/store/inbox.test.mjs#a persistent deliveredAt write failure throws InboxMarkError and keeps the items`、`tests/platform/tool-runtime.test.mjs#deliverInbox reports a delivery whose deliveredAt mark never commits`）。
- `INV-SAFE-1` 的 `merge-cross-process` 从 missing 改为 `blocked`（KI-26）：项目索引只记录一个 `masterSessionId`，第二个真实宿主的会话必须先 takeOver 才能通过 master 门禁，而 takeOver 会让第一个宿主失去合并权限；两个并发宿主也不能共享同一 `DSH_HOME`。退出条件写在描述里，留给 R5 的跨进程合并队列或宿主级项目锁。
- 没有新增第二个宿主的 harness 管线：唯一消费者 blocked 时，未用的接线只会扩大未测试面；重启路径复用 V2 的 `restartHost()`，`context.mjs`、`scripted-model.mjs` 与 `scripts/evidence/e2e.mjs` 未改。

### 冲突与首次使用

- 新增 `tests/e2e/scenarios/merge-conflict.mjs`（keyless、`e2e-work` 变体、`J-WORK-ITEM`，21 个 check）：工作项 clone 与集成分支改同一行，评审通过后合并返回 `checkout/merge-conflict`；clone 与冲突文件保留，`main` 与集成分支 HEAD 不变，仓库干净且无 `MERGE_HEAD`，工作项仍 `reviewing`，活动流没有 `work-item-merged`。
- `INV-SAFE-1` 新增 passing 检查 `merge-conflict-e2e`，负控 fault `merge-conflict-e2e` 跳过冲突编辑让合并成功，拒绝断言必须红；`e2e-work` 仍是唯一的非受保护合并目标变体，不支撑 `holds`。
- 新增 `tests/e2e/scenarios/first-use.mjs`（keyless、`default-uninitialized`、`J-HOST`/`J-ROUTE`/`J-WORK-ITEM`，13 个 check）：未 `git init` 的空目录里 `cowork_project_init` 建库，面板 overview 与 `cowork_project_status` 读回；用户随后 `git init` 并提交第一个提交，主题克隆该提交并以空树哈希 `4b825dc…` 作为 `baseCommit` 请求评审。工具返回 `review/request-invalid`、`baseFound:false`、`headFound:true`，不创建 reviewer、不写请求文件、主题保持未阻塞。
- `INV-FLOW-1` 新增 keyless-e2e reproduction `review-initial-commit-e2e`（片段 `baseFound:false`），与 unit reproduction `review-initial-commit` 同一缺陷（H10）。
- `tests/e2e/support/fixture.mjs` 新增 `initializeRepository`、`readGitStatus`、`gitRefExists`；`npm run test:e2e` 的 fixture 工厂仍是环境登记的入口，`createRepository` 复用 `initializeRepository`。

### 证据与文档

- `tests/e2e/manifest.json` 登记 `restart-review-pending`、`merge-conflict`、`first-use` 三个场景及其 `journeys`/`covers`；`tests/e2e/scenarios/index.mjs` 注册模块；`tests/e2e/support/faults.mjs` 登记 `merge-conflict-e2e`。
- `tests/acceptance/evidence/release.json` 在最终代码 HEAD 重录：21 条 passing check、19 条 reproduction，summary 由证据重算。
- 决策记录由 `proposed/testing/` 移入 `implemented/testing/` 并按 implemented 骨架改写；`docs/plan/README.md`、`docs/README.md` 与本文件登记 V6；`VERIFICATION_V6_HANDOFF.md` 的决策链接改为 implemented 路径。
- `tools/workflow.json`、`tests/acceptance/environments.json`、`tests/acceptance/journeys.json` 未改：既有 e2e surface 已覆盖新场景路径，冲突场景复用已登记的 `e2e-work` 变体，首次使用复用已登记的 `default-uninitialized` 环境，旅程 id 不变。

## 检查证据

在最终代码 HEAD 生成证据；`release.json` 为唯一证据事实源。

| 命令 | exitCode | 结果 |
|---|---|---|
| `npm run change-scope -- --base a687cda` | 0 | 18 个 committed 路径；staged/unstaged/untracked 为空；没有 `src/**` |
| `npm run check` | 0 | conventions、e2e-catalog、release-evidence、invariant-catalog 全绿 |
| `npm run check:self-test` | 0 | 文档检查反例、`project-rules` 45 条、`invariant-rules` 105 条 |
| `npm test` | 0 | 1947 tests，0 fail |
| `npm run test:coverage` | 0 | 161 个测试文件；owner 映射行覆盖 100% |
| `npm run check:clean` | 0 | 无本地运行时数据的副本中约定脚本通过（686 个文件） |
| `npm run verify:negative` | 0 | 21 条负控（13 mutation + 8 e2e fault） |
| `npm run reproduce` | 0 | 19 条 active reproduction |
| `npm run test:e2e` | 0 | 13 个 keyless 场景、235 checks、plugin 0.2.1 / DSH 0.2.1-rc.2 |
| `npm run transcripts:check` | 0 | 3 个预设与快照一致 |
| `npm run evidence:record` | 0 | 干净 HEAD 重录 `release.json`；21 checks / 19 reproductions；summary 0 holds / 10 violated / 4 unverified |
| `npm run verify:evidence` | 0 | 证据绑定最终 HEAD、catalog 与 tarball |
| `npm run typecheck` | 0 | 无 `src/**` 改动，类型检查通过 |
| `npm run build` | 0 | host + client 构建通过 |
| `npm run test:host-smoke` | 0 | 5/5 checks，plugin dsh-project-cowork@0.2.1 |
| `npm run fallow:health` | 0 | 0 个新增发现；151 条既有超阈值条目与 baseline 匹配 |
| `npm run fallow:audit -- --base a687cda` | 0 | complexity 0 introduced / 0 worsened；duplication 22 clone groups 为 warn |

## 负向控制与 reproduction 覆盖

- 新增 passing `merge-conflict-e2e` 由 fault `merge-conflict-e2e` 覆盖：fixture 去掉冲突编辑后合并成功，`the conflicting merge is refused` 必须失败。
- 新增 2 条 reproduction：`restart-review-pending`（e2e，KI-74）与 `review-initial-commit-e2e`（e2e，H10），`npm run reproduce` 均稳定命中声明片段。
- `inbox-redelivery`（KI-23）与 `merge-cross-process`（KI-26）是 `blocked` 检查，不声明 negative control，也不进入 passing 证据。

## 与提案/交接的偏差

1. **`inbox-redelivery` 登记 blocked，不登记 E2E reproduction。** 交接允许这一停点；真实宿主上 enqueue 与标记在同一工具调用内完成，没有可注入的崩溃/写失败点，事后改权限会让 enqueue 一起失败。当前窗口由既有 unit 证据固定，退出条件写进检查描述。
2. **`merge-cross-process` 登记 blocked，不新增第二宿主 harness。** 两个真实宿主无法同时作为同一项目的合并方（单一 `masterSessionId` 与独立 `DSH_HOME`），未用的第二宿主管线没有证据价值；交接允许把修复留给 R5。
3. **`first-use` 在 init 之后由用户侧建立第一个提交。** 这样 H10 的空树 base 才能在真实宿主上稳定构造；因此新增了 keyless-e2e reproduction，而不是只保留 unit 证据。
4. **冲突场景复用 `e2e-work` 变体，没有新增 `e2e-conflict` 环境。** 该变体的 reason 已覆盖“merge 目标是受保护分支之外的已检出分支”，新增环境没有额外语义。
5. **`context.mjs`、`scripted-model.mjs`、`scripts/evidence/e2e.mjs`、`tools/workflow.json` 未改。** `restartHost()` 与 hold 通道已在 V2/V5 落地，新场景不需要新接线。
6. **`first-use` 的断言按 fallow 复杂度阈值拆分。** 首版的三个断言函数超过 CRAP 阈值（新增 3 条 health finding）；拆成谓词助手后 `fallow:health` 恢复 0 个新增发现，没有刷新 baseline。

## 未运行项

- `npm run test:browser`、`npm run test:coverage:layered -- --base a687cda`：本 PR 没有 `src/client/**` 或浏览器 lane 改动；PR 的 heavy lane 运行。
- `npm run test:e2e:live`、`npm run test:e2e:bash`、`npm run test:budget`：live/bash 是 observational 或需要 `DEEPSEEK_API_KEY` / bash sandbox；budget 属于 V8。
- 真实 GitHub heavy runner：本地以同一组命令验证，remote heavy lane 未在本机触发。
- 跨进程合并与收件箱崩溃窗口：按停点登记 blocked，没有可运行的 E2E。

## 对 V7–V9 的影响

- V7：V6 未新增 browser 行；V7 的 browser 场景与 `release.json` 在共享文件上按“只改自己需要的行”处理。若 V7 先合并，V6 rebase 后在最终 HEAD 重录 `release.json`。
- V8：budget/live 未改；`INV-PERF-1` 仍归 V8。
- V9：新增的 blocked 检查带 KI 与退出条件，release 报告可直接引用；`merge-conflict-e2e` 是变体证据，不支撑 `holds`。
- 合并顺序建议仍是 V6 → V7 → V8；任何冲突导致 head 变化都需要新的独立评审与证据重录。

## 回滚

- 单个工作流分支：revert V6 的代码提交即可；没有 `src/**` 行为改动或数据迁移。
- 若只回滚新增场景：删除三个场景文件与索引注册、manifest 行、fault 条目、`merge-conflict-e2e` passing 检查与两条 reproduction，并重录 `release.json`。
- 只回滚 `release.json` 或状态重算会让 `npm run check` 红：必须同时还原目录、blocked 行与报告生成器。
