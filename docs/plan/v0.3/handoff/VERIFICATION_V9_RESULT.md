# V9 结果：发布报告、回流与强制

- 日期：2026-12-02
- 交接：[VERIFICATION_V9_HANDOFF.md](./VERIFICATION_V9_HANDOFF.md)
- 决策：[2026-12-02-release-report-and-enforcement](../../../../.agents/notes/implemented/process/2026-12-02-release-report-and-enforcement.md)
- 上级计划：[PLAN-V0.3](../PLAN.md) V9
- 分支：`agent/verify-v9-release-gate`（从 `main` `f991f38` 创建，即 V7 的 PR #111 合并后）
- 证据 HEAD：`306a17d`（见 [release.json](../../../../tests/acceptance/evidence/release.json) 的 `headSha`；其后只允许 evidence-only 路径变化）

本文件只记录实际改动、实际运行的命令和结果，以及未运行项；承诺与验收以决策记录为准。

## 实际改动

### 发布门禁

- 新增 `tools/release-gate.mjs`：纯 severity 规则（critical/high 必须 holds；medium/low 非 holds 需 owner 与 `nextAction` 或 KI）、blocking lane 覆盖（build/unit/keyless E2E/browser/live/budget/negative/reproduction）与合成自检；不重跑 lane、不重录证据。
- 新增 `scripts/evidence/release-gate.mjs` 与 `npm run verify:release`：先运行 `verification-report --verify`（复用唯一 freshness/structure 实现），再输出按 severity 的摘要和逐条 blocker，`--json` 可写出同一决定。
- `.github/workflows/release.yml` 在 `verify:evidence` 之后、`npm publish` 之前运行 `verify:release`。
- `tests/acceptance/invariants.json` 给 `INV-ROUTE-2`、`INV-UI-2`、`INV-COST-1` 补 `nextAction`，使 medium/low 的未证明行满足 G6 的报告要求；状态、检查与断言不变。

### PR 比较与回流

- 新增 `scripts/ci/invariant-delta.mjs` 与 `npm run invariant-delta -- --base <ref>`：以 merge-base 的目录为 base，拒绝受影响不变量丢失 passing 证据、证据引用在所属 lane 未变时被替换、`holds` 降级、删除不变量；未受影响的既有红色只进报告。
- `pr-gate` 与 heavy 都用 merge-base 运行 delta；`scripts/ci/heavy-contract.mjs` 把 `invariant-delta` 登记为 blocking 命令。
- 新增 `tools/recon-guard.mjs` 与 `tests/acceptance/dispositions.json`：解析 `docs/plan/*/handoff/*_RECON.md` 的 H/L 行，每个 finding 必须有 `sources` 或唯一 disposition；`known-issue` 校验真实 KI，`deferred` 指向 R 步骤，`no-defect`/`host-boundary` 必须写理由。`INV-FLOW-1.sources` 增 `H10`；H6/L13/L14 进入 dispositions。
- `tools/invariant-catalog.mjs` 要求 2026-12-01 起的新决策记录有 `## Invariant impact`；`npm run check:self-test` 增加 catalog 反例。
- 三个 skill 增加不变量影响、旅程、lane、负控、未运行 lane 与 release report 要求；`pr-description` 骨架增加 `### Invariant impact`。
- 新增 `docs/plan/v0.3/handoff/REDESIGN_CONFORMANCE_HANDOFF.md`：R2–R13 逐条标记“需按 V2 契约 rebaseline”，不改提案正文。
- `docs/testing.md`、`AGENTS.md`、`docs/github-workflow.md`、`docs/README.md`、`docs/plan/README.md`、`tools/workflow.json` 同步；`docs/KNOWN_ISSUES.md` 新增 KI-78（high 例外未实现，V9 更严格）。

`src/**` 未改动。

## 命令与结果

最终 HEAD（提交后由 release.json 记录）：

| 命令 | 结果 |
|---|---|
| `npm run check` | pass（conventions、project-rules、release-evidence、invariant-catalog） |
| `npm run check:self-test` | pass（invariant 124 + recon 16 + release-gate 8 条合成反例） |
| `npm test` | pass（1995 tests） |
| `npm run test:coverage` | pass（owner map 102 文件，行覆盖 37356/37356 = 100%；160/170 test files reported） |
| `npm run test:host-smoke` | pass（5/5） |
| `npm run test:e2e` | pass（14 个 keyless 场景、238 checks） |
| `npm run test:e2e:live` | pass（3 场景 × 3 trials = 9/9；`deepseek-official/deepseek-flash`，effort high；token 输入 18,409 / 输出 17,765 / cache read 833,280；成本 $0.031840） |
| `npm run test:budget` | pass（overview p50 2.1/p95 2.7 ms，inbox p50 2.0/p95 2.3 ms；tool schema 19308/19308 B；progress 2 行 missing、refresh blocked） |
| `npm run verify:negative` | pass（28 条负控） |
| `npm run reproduce` | pass（22 条 reproduction） |
| `npm run transcripts:check` | pass（3 presets） |
| `npm run typecheck` | pass |
| `npm run build` | pass（`DSH_COWORK_SOURCEMAP=0`，`evidence:record` 内执行） |
| `npm run evidence:record` | pass：`release.json` head `306a17d`，28 checks / 22 reproductions，summary `{holds:1, violated:11, unverified:2}` |
| `npm run verify:evidence` | pass（证据提交后，HEAD `ead0bd3` 仍 current；review 修复后重录到 `306a17d`） |
| `npm run verify:release` | 预期红：9 个 blocker（`INV-FLOW-1`/`INV-SAFE-1` critical、7 条 high），8 条 blocking lane 全部记录且 exit 0；medium/low 4 行进报告 |
| `npm run test:browser`（`DSH_BROWSER_STRICT=1`） | pass（measurement build 含 sourcemap；63 counted client files / 64 reported；standalone 在 release build 后需先重建，见回滚/未运行说明） |
| `npm run test:coverage:layered -- --base f991f38` | pass（170 个测试文件、140 计数文件，line 99.71% = 43882/44011；floors 全绿） |
| `npm run fallow:health` | pass（143 above threshold，与 baseline 相同，0 new findings；11850 analyzed） |
| `npm run fallow:audit -- --base f991f38` | pass（0 introduced / 0 worsened） |
| `npm run change-scope -- --base f991f38` | pass（路径与提交计数见 PR Evidence；staged/unstaged/untracked 为空；无 `src/**`） |
| `npm run gate-artifact -- --base f991f38` | pass（见 PR Evidence 的最终 HEAD/diff SHA-256；最终 head 在 evidence-only RESULT/KI 提交之后重新记录） |

## 发布门禁的预期红

重录后的 summary 仍是 1 holds / 11 violated / 2 unverified。`verify:release` 的 9 个 blocker 是：`INV-ROUTE-1`、`INV-FLOW-2`、`INV-FLOW-3`、`INV-STATE-1`、`INV-UI-1`、`INV-COMM-1`、`INV-COMM-2`（high）与 `INV-FLOW-1`（critical violated）、`INV-SAFE-1`（critical unverified）。medium/low 的未证明行是 `INV-ROUTE-2`、`INV-UI-2`、`INV-COST-1`、`INV-NOISE-1`，均有 owner 和 `nextAction`/KI，只进报告。V9 不修复产品行为，修复属于 R2–R13。

## 一次录制失败与重跑

首次 `evidence:record` 在 `merge-conflict-e2e` 负控失败：E2E host 的 `npm pack --ignore-scripts` 以 exit null 结束（`dsh-host-session.mjs` 的 180 s 命令超时），aggregator 在负控阶段中止，没有写出 `release.json`。单独重跑 `npm run verify:negative`（28/28）与第二次 `evidence:record` 均通过，未修改任何断言、超时或重试。已登记 KI-79，下一次录制若复现则诊断 pack 阶段而不是放宽断言。

## 独立评审与修复

- 首轮评审 `deepseek-v4-pro`/effort high 在 head `ead0bd3` 给出 `needs_revision`（无 blocker）：medium 1 条（`invariant-delta` 的 lane 限定证据按目录放行）、low 3 条（heavy publisher 过渡描述、决策记录多列 transcript、RESULT change-scope 计数）。
- 修复 `306a17d`：lane 限定引用改为绑定 owning module（e2e/live 用场景模块，browser 通过 manifest 模块，transcript/budget 用注册表），补两条负控（同目录无关改动仍红、owning module 变更放行）；同时修正三处文档/计数。
- 修复触发全量证据重录（`306a17d`）；delta 评审待新 head。

## 未运行项

- `npm run test:e2e:bash`：观测性 lane，需要可用的 bash sandbox；不属于发布证据。
- GitHub 远程 `pr-gate`、`pre-merge`、heavy lane 与 release workflow：推送后才运行，本地不冒充。
- `verify:release` 的绿色路径只在合成目录上验证；真实产品在 critical/high 修复前不会绿。
- high 的“已批准 KI 例外”未实现（KI-78），这是有意更严格。

## 回滚

- 回滚该 PR 即移除 `verify:release`、`invariant-delta`、recon 守卫、dispositions、conformance 清单与 skills 改动；`release.json` 可由 `npm run evidence:record` 重建。
- 无产品数据迁移、无持久化格式变化、无 `src/**` 行为改动。

## 对后续步骤的影响

- R2–R13 现在有明确入口：先补 `## Invariant impact`、旅程、lane 与 reproduction 退出条件，再按 `verify:release` 的 blocker 逐条转 holds。
- 发布前必须同时通过 `verify:evidence` 与 `verify:release`；任何 critical/high 未证明项都会阻止 `npm publish`。
