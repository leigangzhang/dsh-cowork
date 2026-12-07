# V3 证据生命周期与失败证明结果

- 日期：2026-12-01
- 决策记录：[2026-12-01-evidence-lifecycle-and-failure-proof](../../../../.agents/notes/implemented/testing/2026-12-01-evidence-lifecycle-and-failure-proof.md)
- 执行交接：[VERIFICATION_V3_HANDOFF.md](./VERIFICATION_V3_HANDOFF.md)
- 分支：`agent/verification-v3-evidence`
- 基线：`main` `f3b6bd2`（PR #105 合并后）；V3 脚手架提交 `38364ab`
- 代码 HEAD：`f0c8479`；其后只接受 evidence-only 路径的提交
- 依赖：[PLAN-V0.3](../PLAN.md)

本文件只记录实际改动、实际运行的命令和结果，以及未运行项。契约内容以决策记录为准。

## 实际改动

### 命名 check 与精确引用

- `tests/e2e/support/checks.mjs`：静态扫描每个场景的 `ctx.check` 名称。只接受字符串字面量；动态名称、重复名称、调用数与字面量数不一致都会报错。`tools/verify-invariants.mjs` 用它构建 ledger 并传给契约层。
- `tools/invariant-checks.mjs`：`e2e:` 证据只接受 `e2e:<scenario>#<check>`；场景必须是 manifest 中的 keyless 场景，check 名必须在 ledger 中恰好出现一次；`checks[].env` 与 reproduction 的 `env` 必须等于被引用场景的 manifest `env`。场景级旧形式直接红，legacy 输出删除。
- `tests/e2e/support/context.mjs`：`ctx.check` 重名直接失败；记录名称、是否通过和失败 detail。
- 场景稳定化：`master-chain` 的 session/topic 循环改为 4 条聚合断言；`review-merge` 的 activity 循环改为 3 条显式断言；`merge-on-main` 的 check 名内联为字面量，refusal detail 带上错误 code/message；`review-revision` 的两次 verdict 等待改为先等下游 topic 投影一致、再断言；`topic-panel` 新增 `the panel handled all four inbox kinds` 聚合 check。
- `tests/acceptance/invariants.json`：5 条场景级引用迁移为精确 check；4 条 `env` 迁到 `default`（`review-pass` 保持 `e2e-work`）；3 条 reproduction 的 `expectedFailure` 迁到可匹配片段。

### 负向控制

- 13 条 `passing` 检查全部声明 `negativeControl`；`tools/invariant-checks.mjs` 要求 kind 与 lane 匹配、非 passing 不得声明、unit 的元测试文件存在、fault 已登记且场景/check/片段一致。
- `tests/acceptance/negative/support.mjs` 与 8 个元测试：复制 `src/` 与 `tests/`，symlink `node_modules`，注入表内实现变异，要求每个 evidence 测试出现 `not ok` 且失败文本包含 `expectedFailure`；断言文本与失败片段来自真实运行。
- `tests/e2e/support/faults.mjs` 与 5 条 fault：脚本模型把路由指到已有主题（`route-new-e2e`）、评审后合并目标出现并发冲突（`review-pass`）、首个 verdict 返回 pass（`review-needs-revision`）、第二个 verdict 返回 needs_revision（`review-reject`）、面板跳过请求返回 502（`inbox-four-kinds`）。场景以 `faults` 导出声明支持，`ctx.fault(id)` 在注入点分支；runner 要求失败信息点名 fault 的 check 并打印 `EXPECTED-FAILURE`。
- `scripts/evidence/negative-controls.mjs`：unit 元测试 exit 0 且打印片段；e2e 命令非零退出且 `EXPECTED-FAILURE` marker 行包含片段。`npm run verify:negative` 执行全部 13 条。

### reproduction runner

- `tests/acceptance/reproductions/index.mjs`：执行全部 active reproduction；unit 要求 evidence 测试通过且断言文本包含片段，e2e 要求场景通过且被引用 check 的 detail 包含片段；证据失败时红并提示删除 reproduction、恢复同名 passing 检查。
- 3 条 reproduction 的 `expectedFailure` 已迁移：`route-last-route-fallback` → `加个边界测试`，`merge-main-refused` 与 `merge-on-main` → `checkout/protected-branch`。

### release 证据与 freshness

- `tools/invariant-evidence.mjs`：pure 规则，校验身份、命令、passing check 行、负向控制、reproduction 行、`live`/`budgets` 为 `null` + `notRun` 原因、summary 重算；full 模式追加 HEAD 祖先、diff/catalog/tarball 绑定、evidence-only 路径与干净工作树。
- `scripts/evidence/verification-report.mjs`：`--record` 在干净工作树先以 `DSH_COWORK_SOURCEMAP=0` 重建 `lib/`（与 release workflow 同一构建模式；实测同模式重建后 tarball 哈希不变），再运行 unit evidence、完整 keyless E2E、负向控制与 reproduction，生成 `tests/acceptance/evidence/release.json`；`--verify` 执行 full 规则。`npm run check` 只跑结构部分。
- `tests/acceptance/evidence/release.json`：在代码 HEAD `f0c8479` 生成（先以 `DSH_COWORK_SOURCEMAP=0` 重建 `lib/`）；13 个 check 行、3 个 reproduction 行；summary 为 holds 0 / violated 2 / unverified 12。
- `.github/workflows/release.yml`：`fetch-depth: 0`；在 `npm pack`/`npm publish` 前运行 `npm run verify:evidence`。
- 删除 `tests/e2e/evidence/0.2.0.json`、`0.2.1.json` 与 `tools/e2e-coverage.mjs` 的重复证据规则；`scripts/evidence/e2e.mjs` 的 `--record` 退休，`--out` 只写运行摘要。

### 状态重算

- `tools/invariant-catalog.mjs`：状态由 release 证据重算，不再接受手写方向性声明；`holds`/`violated`/`unverified` 不一致直接红。
- 10 条没有 reproduction 的 `violated` 行改为 `unverified` 并补 `nextAction`；`INV-ROUTE-1` 与 `INV-FLOW-1` 保持 `violated`，其 reproduction 有可执行结果。`statement` 未改。

### V2 fixture 锚点

- `tools/invariant-journeys.mjs`：带锚点的 `fixture` 必须指向拥有 `FIXTURE_FACTORIES` 的模块，锚点必须是该 map 的键；多个锚点也红。`tools/invariant-catalog-selftest.mjs` 新增错路径、未知锚点、多锚点反例。

### 文档

- `docs/testing.md`、`docs/github-workflow.md`：改为 release 证据、负向控制与 reproduction 的当前规则；`docs/testing.md` 维持 1900 词预算。
- V3 提案移入 `.agents/notes/implemented/testing/` 并按 implemented 骨架改写；`docs/plan/README.md`、`docs/README.md` 登记 V3。
- `.agents/notes/implemented/testing/` 的决策记录和 `docs/testing.md` 记录了与提案措辞的两处微调（见「与提案的偏差」）。

### 范围增量（相对交接的 inScope）

- `tools/invariant-evidence.mjs`、`tests/e2e/support/checks.mjs`、`tests/e2e/support/faults.mjs`、`tests/acceptance/support/cli.mjs`、`tests/guards/evidence-gate.test.mjs`：交接列出了负控/release 产物但未列这些新模块；没有它们无法把规则做成可执行且可自测的单一事实源，或会在三个 CLI 间重复同一段调度。
- `docs/github-workflow.md`、`docs/plan/v0.2/handoff/ui-replication/UI_REPLICATION_*.md`：旧 E2E 证据被删除后，当前指南与历史记录的链接会坏；只改链接目标/文字，不改历史结论。
- `docs/plan/v0.3/handoff/VERIFICATION_V3_HANDOFF.md`：把「当前 E2E 证据」链接指向新的 release 证据，并修正决策记录路径（移动后旧链会坏）。
- `docs/README.md`：登记 V3 结果。

## 检查证据

在代码 HEAD `f0c8479` 生成证据；最终工作树是在其上补 release.json 的 evidence-only 提交。

| 命令 | exitCode | 结果 |
|---|---|---|
| `npm run change-scope -- --base f3b6bd2` | 0 | 52 个 committed 路径；staged/unstaged/untracked 为空；没有 `src/**` |
| `npm run check` | 0 | conventions、`project-rules`、`e2e-catalog`、`release-evidence`、`coverage-contract`、`invariant-catalog` 全绿 |
| `npm run check:self-test` | 0 | 文档检查反例、`project-rules` 45 条、`invariant-rules` 90 条 |
| `npm test` | 0 | 1917 tests，0 fail |
| `npm run test:coverage` | 0 | 147 个测试文件；owner 映射 102 个文件行覆盖 100%（37356/37356） |
| `npm run check:clean` | 0 | 649 个文件的无运行时数据副本中两个约定脚本通过 |
| `npm run verify:negative` | 0 | 13 条负向控制通过（8 unit + 5 e2e fault） |
| `npm run reproduce` | 0 | 3 条 active reproduction 通过 |
| `npm run evidence:record` | 0 | 在最终代码 HEAD 以 `DSH_COWORK_SOURCEMAP=0` 重建 `lib/`，运行 unit evidence、keyless E2E、negative controls 与 reproductions，写入 release.json（6 条命令） |
| `npm run verify:evidence` | 0 | release 证据绑定当前 HEAD、catalog 与 tarball |
| `npm run test:e2e` | 0 | 8 个 keyless 场景、171 checks、plugin 0.2.1 / DSH 0.2.1-rc.2 |
| `npm run typecheck` | 0 | 无 `src/**` 改动，类型检查通过 |
| `npm run test:host-smoke` | 0 | 打包 `lib/` 在临时 profile 中启动 |
| `npm run fallow:health` | 0 | 152 条超过阈值，低于基线 154；0 个新增发现 |
| `npm run fallow:audit -- --base f3b6bd2` | 0 | 52 个改动文件；introduced / worsened complexity 均为 0，dead code 与 duplication 无新增 |

## 负向控制与 reproduction 覆盖

| 检查 | 控制 |
|---|---|
| `route-focus`、`route-structured`、`route-model`、`route-new`、`route-resolved-match` | unit：路由层 1/层 2/候选上限/主题预设/resolved 分支的实现变异 |
| `merge-protected`、`merge-gate`、`merge-conflict` | unit：受保护分支、脏工作树两道门、冲突错误码的实现变异 |
| `route-new-e2e` | fault：脚本模型把路由指到已有主题 |
| `review-pass` | fault：评审后合并目标出现并发冲突 |
| `review-needs-revision`、`review-reject` | fault：reviewer 返回错误 verdict |
| `inbox-four-kinds` | fault：面板网络让跳过请求返回 502 |

3 条 reproduction：`route-last-route-fallback`（unit，断言文本）、`merge-main-refused`（unit，断言文本）、`merge-on-main`（e2e，check detail）。unit 的片段匹配断言文本，是因为 characterization 测试本身是绿的；这是与提案措辞的偏差之一。

## legacy 变化

- 4 条场景级 `e2e:<scenario>` 引用清零；`verify-invariants` 不再打印迁移清单。
- 13 条 `passing` 检查全部有负向控制；此前为 0。
- `tests/e2e/evidence/*.json` 删除；`release.json` 成为唯一证据事实源。
- README 不再算 evidence-only：它进入 npm tarball，改动会改变 `artifactSha256`，必须重录。

## 未运行项

- `npm run test:browser`、`npm run test:coverage:layered -- --base f3b6bd2`：本 PR 没有 `src/client/**` 或浏览器 lane 改动；PR 的 heavy lane 运行。
- `npm run test:e2e:live`、`npm run test:e2e:bash`、`npm run test:budget`：live/bash 是 observational 或需要 `DEEPSEEK_API_KEY`/bash sandbox；budget 属于 V8。
- release freshness 的 tag 路径：本地只验证了 `npm run verify:evidence`，并用与 release 相同的 `DSH_COWORK_SOURCEMAP=0` 构建模式重录；真实 tag 发布仍只能在 release lane 验证，未声称已验证发布路径。
- `verify:evidence` 只能证明树身份、哈希绑定与 summary 自洽，不能证明 JSON 一定由录制器生成；手改报告并重算全部哈希无法在本地区分，发布仍依赖人工审查与 release lane。

## 与提案的偏差

1. **unit reproduction 的片段匹配对象。** 提案写"本次运行捕获到的失败细节（unit：断言/错误文本）"。characterization 测试是 green 的，运行不会产生失败文本；runner 改为要求测试通过，并匹配该测试体内钉住错误行为的断言文本。e2e 仍匹配运行时 check detail。
2. **check 名 ledger 的来源。** 提案没有指定 ledger 的存放位置。实现选择场景源码的静态字面量扫描（`tests/e2e/support/checks.mjs`），而不是在 manifest 里复制约 170 个名称；runner 在每次绿色场景后检查记录名都在静态 ledger 中，`npm run check` 拒绝引用 ledger 中不存在的名称。
3. **状态重算改变 10 条既有 `violated` 行。** 提案声称状态不变；按 PLAN 4.5 的规则，没有 reproduction 的 `violated` 不再有证据支撑，改为 `unverified` + `nextAction`，保留 finding/KI 与 owner。
4. **`scripts/evidence/e2e.mjs --record` 退休。** 交接检查表仍列该命令；`release.json` 成为唯一事实源后，旧的每版本证据文件不再写入，改用 `npm run evidence:record`。

## 对 V4–V9 的影响

- V4：seam/transcript 检查按同一 `passing` + `negativeControl` 契约登记；seam lane 的负控 kind 需要在 V4 决策中补齐。
- V5：核心旅程的 check 名直接进入静态 ledger 与精确引用；改断言名必须同步目录，否则红。
- V6：恢复/并发场景复用 `--fault` 与 context 的故障边界；`release.json` 的 `checks[]` 可直接记录多 lane 结果。
- V7/V8：`browser`/`live`/`budget` 的负控契约入口已落地，实例由各步补；`live`/`budgets` 在报告中保持 `null` + `notRun` 原因，V8 填充后结构校验会要求它们不再是 `null`。
- V9：`npm run verify:release` 可以在此之上聚合严重度门槛；`verify:evidence` 与 `release.json` 已提供 freshness 和 status 重算。

## 回滚

- 本 PR 是单个工作流分支，直接 revert 合并提交即可；没有 `src/**` 改动或数据迁移。
- 单独回滚 `release.json`/状态重算会让 `npm run check` 红：必须同时还原 `tools/invariant-*` 与 `tools/invariant-evidence.mjs` 的规则、`tests/acceptance/invariants.json` 的 status/负控/精确引用，并恢复旧证据文件。
- `.dsh-cowork/e2e/` 运行数据是 gitignored，不需要清理。
