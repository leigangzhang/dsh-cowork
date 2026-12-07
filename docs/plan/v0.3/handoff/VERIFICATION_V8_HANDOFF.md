# V8 live 模型与预算交接

- 日期：2026-12-02
- 上级计划：[PLAN-V0.3](../PLAN.md)
- 决策记录：[2026-12-02-live-model-and-budgets](../../../../.agents/notes/implemented/testing/2026-12-02-live-model-and-budgets.md)
- 上一阶段：[V5 结果](./VERIFICATION_V5_RESULT.md) · [V5 决策](../../../../.agents/notes/implemented/testing/2026-12-02-core-product-journeys.md)
- 起始分支：`agent/verification-v6-v8-scaffold`（含本交接与 V6/V7/V8 提案）；执行时从它创建 `agent/verification-v8-live-budget`
- 基线：`main` `a687cda`（PR #108 合并后的最新 main）
- 产出：V8 代码与文档改动、`docs/plan/v0.3/handoff/VERIFICATION_V8_RESULT.md`、迁移到 `implemented/testing/` 的 V8 决策记录
- 并行关系：V8 与 [V6](./VERIFICATION_V6_HANDOFF.md)、[V7](./VERIFICATION_V7_HANDOFF.md) 可并行实现；三者串行审查与合并

本文件只拥有 V8 的执行顺序、文件边界、停点和检查；承诺与验收以[决策记录](../../../../.agents/notes/implemented/testing/2026-12-02-live-model-and-budgets.md)为准，程序目标以 [PLAN-V0.3](../PLAN.md) V8 为准。

## 开始前

1. 拿到本分支后，确认提案与交接提交是当前 HEAD 的祖先；在它之上创建 `agent/verification-v8-live-budget`。
2. 阅读 [PLAN-V0.3](../PLAN.md) 的 V8、V3（证据生命周期）、§4（契约设计）、[V8 决策记录](../../../../.agents/notes/implemented/testing/2026-12-02-live-model-and-budgets.md)、[V5 结果](./VERIFICATION_V5_RESULT.md)、[当前不变量目录](../../../../tests/acceptance/invariants.json)、[环境登记](../../../../tests/acceptance/environments.json)、[E2E manifest](../../../../tests/e2e/manifest.json)、[live 场景](../../../../tests/e2e/scenarios/live-route-unrelated.mjs)、[lane 预算](../../../../tests/e2e/support/lane-timeouts.mjs)、[e2e runner](../../../../scripts/evidence/e2e.mjs)、[证据生成器](../../../../scripts/evidence/verification-report.mjs)、[证据规则](../../../../tools/invariant-evidence.mjs)、[heavy 命令表](../../../../scripts/ci/heavy-contract.mjs)、[release workflow](../../../../.github/workflows/release.yml)、[testing.md](../../../testing.md)、[KNOWN_ISSUES.md](../../../KNOWN_ISSUES.md)（KI-36/KI-49/KI-76）。
3. 运行 `npm run change-scope -- --base a687cda` 与 `npm run gate-artifact -- --base a687cda`，确认起始分支只多了 V6/V7/V8 的提案与交接。
4. **先做 preflight**：确认 `dsh --version` 可用、`DEEPSEEK_API_KEY` 存在（真实 provider 与可用额度）；缺任何一个时 V8 无法产生 live 证据，按停点登记 blocked + KI，绝不把 skip 当绿。
5. 建立基线：`npm run test:e2e:live`（记录当前通过率/延迟/失败轨迹）、`npm run test:coverage`、`npm run test:e2e`；记录 `release.json` 当前 `live: null`、`budgets: null` 与 `notRun` 两条理由。
6. 起始状态：live 是 observational；`INV-COMM-1` 的 `master-claims-live` 是 missing；`INV-PERF-1` 的 `panel-api-latency` 是 missing、`targetMs: null`、owner V8、KI-76；`budget` 环境 `fixture: null`；没有 `npm run test:budget`；`CONTROL_KIND_BY_LANE.budget = budget-fixture`，但 negative runner 没有该 kind 的 runner。V8 不修复 `src/**`。

## 冻结的边界

### inScope

- `tests/e2e/manifest.json`（live 场景元数据、trials/版本/预算字段、新场景）
- `tests/e2e/scenarios/live-*.mjs`（改写/新增固定评测场景）
- `tests/e2e/scenarios/index.mjs`（注册）
- `tests/e2e/support/context.mjs`、`tests/e2e/support/lane-timeouts.mjs`、`tests/e2e/support/scripted-model.mjs`（trial ledger、错误边界、必要时 harness）
- `scripts/evidence/e2e.mjs`（live strict preflight、trial/版本/token/延迟/成本输出）
- `scripts/evidence/budget.mjs`（新增，`npm run test:budget`）
- `scripts/evidence/verification-report.mjs`（live/budget 证据行）
- `scripts/evidence/negative-controls.mjs`（`budget-fixture` runner）
- `package.json`（`test:budget` 脚本）
- `tests/acceptance/environments.json`（`budget` fixture/reason；live 环境保持）
- `tests/acceptance/invariants.json`（live/budget checks、target、reproduction 与状态）
- `tests/acceptance/evidence/release.json`（最终 HEAD 重新生成）
- `tests/acceptance/reproductions/index.mjs`（仅 budget/live reproduction 需要的 runner）
- `tests/acceptance/negative/**`（仅新增 passing 检查的 mutation 元测试）
- `tests/guards/**`（live/budget 证据与 workflow 的守卫）
- `tools/invariant-rules.mjs`、`tools/invariant-checks.mjs`、`tools/invariant-catalog.mjs`、`tools/invariant-catalog-selftest.mjs`、`tools/invariant-evidence.mjs`（`live:`/`budget:` 引用、metric、target、非空 live/budgets 证据）
- `tools/workflow.json`（live/budget surface 与 release 命令）
- `.github/workflows/live.yml`（新增 secret-bearing workflow）、`.github/workflows/release.yml`、`.github/workflows/heavy.yml`（仅在需要接入时）
- `scripts/ci/heavy-contract.mjs`（仅当 budget/live 命令进入 heavy）
- `docs/testing.md`、`docs/plan/v0.3/handoff/VERIFICATION_V8_RESULT.md`、`docs/plan/README.md`、`docs/README.md`
- 本交接（仅修正链接）

### outOfScope

- 所有 `src/**` 产品行为：真实模型判断、面板性能、工具 schema 裁剪、重复进度记录的修复属于 R3/R11/R12 或后续性能工作，不在 V8。
- V6 的恢复/并发场景与 V7 的浏览器命名检查；`refreshMs` 样本由 V7 提供，V8 只定义 target/聚合。
- V9 的 `verify:release` 发布阻塞规则与 Recon/KI 回流；V8 只产出报告与证据。
- 新增、删除或重命名不变量；改变任何 `statement`；重命名旅程 id。
- 把 keyless/scripted 证据填进 live 行；把 skip 当绿。
- 放宽 target、增加重试掩盖模型/预算失败、降低门槛。

## 执行顺序

### 1. live 评测集与 strict preflight

1. `scripts/evidence/e2e.mjs`：`--mode live` 在 `DEEPSEEK_API_KEY` 缺失时非零退出（preflight 失败），不再打印 skip 后返回 0；`DSH_E2E_STRICT=1` 下同样失败。
2. `tests/e2e/scenarios/live-*.mjs` 改写为固定评测：每个场景声明 `model`、prompt/tool 版本来源、`trials`（默认 3）、每 turn 预算与外部状态断言；每次 trial 生成一条 ledger（模型/effort/token/延迟/错误/外部状态），失败轨迹保留。
3. 场景至少覆盖：无关需求不投给最近主题（`route-live-unrelated`，`INV-ROUTE-1`）、master 不承诺不存在的通知/工具（`master-claims-live`，`INV-COMM-1`）、讨论串回复使用正确 id（`artifact-reply-live`，`INV-COMM-2`）；可选的评审/交接判断只作 observational。
4. trial 通过率低于场景阈值即失败；不重试掩盖；失败轨迹写入证据。

### 2. live 证据接入

1. `tools/invariant-checks.mjs`：解析 `live:<scenario>#<check>` 到 live check ledger；`env` 必须是 `live`；keyless/transcript 证据不能填 live。
2. `scripts/evidence/verification-report.mjs`：运行 live lane（需要 key），把 live 行写入 `release.json` 的 `live` 段；缺 key 按 blocked 失败，不写假绿。
3. `release.json` 的 `live` 从 null 改为非空行；`tools/invariant-evidence.mjs` 接受并校验 live 行，`notRun` 只在确实未跑时写理由。
4. 新增 `.github/workflows/live.yml`：只在 `workflow_dispatch`/nightly `schedule`（以及显式 label 的 PR）运行；secret 只在该 workflow 注入；缺 key preflight 失败；结果不进入 PR 阻塞门禁，发布前由 release workflow 消费。

### 3. 预算 lane

1. 新增 `scripts/evidence/budget.mjs` 与 `npm run test:budget`：真实宿主、固定 fixture/输入、warmup + 多样本（默认 20，warmup 3），输出指标、p50/p95、样本数、环境与原始样本；结果写入 `release.json` 的 `budgets` 段。
2. `tests/acceptance/environments.json` 的 `budget` 环境登记可执行 fixture（空项目与 3 主题两种负载）；`reason` 不再写“V8 补齐”。
3. 指标与 target：
   - `INV-PERF-1` `panel-api-latency`：overview/inbox 的 p50/p95；`baselineMs` 记录实测值，`targetMs` 非 null（overview p95 ≤ 1000 ms、inbox p95 ≤ 1500 ms，来自 L12 基线的明确余量）；超 target 即红。
   - `INV-UI-2` `panel-refresh-budget`：target p95 ≤ 2000 ms；样本来自 V7 的 `refreshMs`。V7 未合并时登记 `blocked` + owner/exit condition，不拿 API 耗时冒充 DOM 可见时间。
   - `INV-NOISE-1` `progress-rows-per-delivery`：`metric` 为条数，target 1；当前每次交付两条（L10），按真实样本登记 `missing`/`violated`，修复归 R12。
   - `INV-COST-1` `tool-schema-bytes`：baseline 18546 B（KI-49 的既有守卫），target 不高于 baseline；解析同一数字，不复制第二套预算。
4. `negative-controls.mjs` 实现 `budget-fixture` runner：受控 over-budget fixture（例如注入固定延迟或超量样本）跑同一命令，要求非零退出并匹配命名指标片段；每个 passing budget check 都有该控制。

### 4. 证据与状态

1. `release.json` 的 `budgets` 从 null 改为非空行；`invariant-evidence.mjs` 接受并校验 budget 行（指标、样本数、p50/p95、target、是否通过）。
2. `INV-PERF-1` 的 `status` 由证据重算：所有 required lane 通过且负控通过才 `holds`；target 未达即 `unverified`/`violated`，不把“观测值”改成“目标”。
3. `INV-UI-2`/`INV-NOISE-1`/`INV-COST-1` 的数字目标、owner 与 exit condition 写清楚；不能达成的项登记 blocked/unverified，不放宽 target。
4. 本步骤只生成报告；发布阻塞规则留给 V9 的 `verify:release`，V8 不伪造 release gate。

### 5. 证据、文档与收口

1. `npm run evidence:record` 在最终代码 HEAD 重录 `release.json`；live/budgets 由生成器写出，`notRun` 只列真正未跑的 lane。
2. 写 `docs/plan/v0.3/handoff/VERIFICATION_V8_RESULT.md`：实际改动、命令与结果、模型/版本/trials/pass rate、token/延迟/成本、预算样本与 target、未运行项、对 V9 的影响、回滚、范围增量。
3. 在 `docs/plan/README.md` 与 `docs/README.md` 登记 V8；把 V8 提案移入 `implemented/testing/` 并按 implemented 骨架改写。
4. 由独立 reviewer 在最终 HEAD 评审；V8 触碰 `tests/**`、`tools/**`、`scripts/**`、workflow，按高敏感规则处理：检查全绿后停下等待用户批准，不自动合并。

## 并行与合并协议

- V6、V7、V8 各自一个分支、一个 PR；实现可并行，审查与合并串行。
- 共享文件（`tests/acceptance/invariants.json`、`evidence/release.json`、`tests/e2e/manifest.json`、`tools/invariant-*.mjs`、`tools/workflow.json`、`scripts/evidence/verification-report.mjs`、`docs/plan/README.md`、`docs/README.md`）只改自己需要的行；后合并者 rebase 后重跑受影响 lane 并重录。
- V8 的 `panel-refresh-budget` 依赖 V7 的样本：V8 先合并时该检查保持 blocked + exit condition；V7 合并后由 V8 owner 重新评估，不能把 blocked 悄悄改成 passing。
- live lane 需要真实 key 与额度；预算 lane 需要 `dsh`。任一缺失时按 blocked 报告，不写假绿。

## 验收映射

- 提案 A1：固定 live 评测集、trials、版本/token/延迟/成本、strict preflight。
- 提案 A2：`live:` 引用与三条 live checks（route/master/artifact reply）。
- 提案 A3：`test:budget`、`budget` fixture、采样与 target。
- 提案 A4：`INV-PERF-1` 非 null target、其余数字指标/blocked + exit condition。
- 提案 A5：`budget-fixture` 负控、`verify:negative`。
- 提案 A6：`release.json` 的 live/budgets 非空、`verify:evidence`。
- 提案 A7：secret workflow 与 release 前置检查。
- 提案 A8：结果文档、决策迁移、索引更新、独立评审。

## 检查

至少运行并记录：

```sh
npm run change-scope -- --base a687cda
npm run check
npm run check:self-test
npm test
npm run test:coverage
npm run check:clean
npm run test:e2e
npm run test:e2e:live
npm run test:budget
npm run verify:negative
npm run reproduce
npm run transcripts:check
npm run evidence:record
npm run verify:evidence
npm run typecheck
npm run build
npm run test:host-smoke
npm run fallow:health
npm run fallow:audit -- --base a687cda
```

本步骤改到 `tests/**`、`tools/**`、`scripts/**`、`.github/**` 与 `docs/**`；PR 的 heavy lane 还会运行 browser、layered coverage 与 host-bash。缺 key/额度时 live 失败是预期结果，按停点报告，不绕过。

## 停点

- 没有 `DEEPSEEK_API_KEY`、额度不足或真实 provider 不可用：登记 blocked + KI 与退出条件，不把 keyless 证据填进 live，不跳过 preflight。
- 真实模型在 trials 下无法稳定达到阈值：报告真实 pass rate 与失败轨迹，调整评测集或阈值只能在提案里说明理由，不能重试掩盖或删除失败 trial。
- 预算 lane 噪音导致 target 不可判定：固定环境/输入/样本数，报告 p50/p95 与方差；不以放宽 target 换绿。
- `INV-UI-2` 刷新预算在 V7 合并前无法测得：登记 blocked + exit condition，不用 API 耗时冒充。
- `live:`/`budget:` 引用需要新增 schema 或跨目录数据，导致 V3–V7 的既有规则大面积改动：停下汇报，先改提案再扩大范围。
- `release.json` 的 live/budgets 非空规则与 V9 的发布阻塞冲突：停下协调，不伪造 release gate。
- 门禁在如实证据下无法通过，或需要改动 `src/` 才能过：停下汇报，不绕过。

## 交付

1. 结果文档与决策记录迁移，按 V1–V7 的同一流程。
2. 独立 reviewer 在最终 HEAD 评审；实现者不自行终审。
3. PR 描述按 [pr-description](../../../../.agents/skills/pr-description/SKILL.md) 写清 live 评测集与版本/trials、预算样本与 target、负控与 reproduction、release 接入与未运行项。
4. V8 属高敏感步骤：检查全绿后停下等待用户批准，不自动合并。
