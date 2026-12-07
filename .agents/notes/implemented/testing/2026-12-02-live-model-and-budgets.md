# Decision: live 模型与预算

Status: implemented
Date: 2026-12-02
Class: testing

## Problem

V4 建好了 transcript 通道，V5 把核心旅程做成 keyless default 证据；但“真实模型是否按承诺做判断”和“面板/交付是否在预算内”仍然没有可执行的发布证据：

- **live 只是观察，不是评测。** `live-master-chain`、`live-artifact-chain` 各自发真实模型请求，但只断言最终状态；没有固定的评测集、模型/prompt/工具版本、trials、通过率、token/延迟/成本记录。`INV-COMM-1` 的 `master-claims-live`（H3、L9）仍是 missing，`INV-ROUTE-1`、`INV-COMM-2` 也没有 live 证据。缺 `DEEPSEEK_API_KEY` 时 `test:e2e:live` 会打印 skip 并以 0 退出，不能区分“跑过”与“没跑”。
- **预算 lane 不存在。** `tests/acceptance/environments.json` 的 `budget` 环境 `fixture` 为 `null`，`npm run test:budget` 不存在；`INV-PERF-1` 的 `panel-api-latency` 只有 2026-11-30 的空项目实测（overview 约 850 ms、inbox 约 1.2 s），`targetMs` 仍是 `null`，KI-76 没有关闭路径。
- **release 证据把 live/budgets 固定为 null。** `scripts/evidence/verification-report.mjs` 与 `tools/invariant-evidence.mjs` 要求 `live: null`、`budgets: null`；非 functional 不变量（`INV-PERF-1`、`INV-UI-2`）没有可执行 target，`INV-NOISE-1`、`INV-COST-1` 没有数字指标。
- **负向控制缺失。** `budget-fixture` 已声明但没有 runner；一个预算检查即使写进目录也无法证明“超预算会红”。
- **密钥与 CI 边界未定义。** 没有独立 secret-bearing workflow；`DEEPSEEK_API_KEY` 缺失时没有 preflight 失败。

## Decision

V8 只建 live 评测与预算证据，不修复产品行为（`src/**` 不动）。真实模型判断和性能缺陷以 blocked/failing 证据暴露，修复归对应 R 步骤或后续性能工作。

### 1. live 评测集

`tests/e2e/manifest.json` 的三个 live 场景改成固定评测，每个声明 `evaluation`：`trials: 3`、`minPassRate: 0.66`、从环境读取的模型/档位（`DEEPSEEK_MODE`、`DEEPSEEK_MODE_LEVEL`）、每 turn 预算、prompt 版本来源（`tests/acceptance/transcripts/snapshots.json`）与工具版本来源（`tests/guards/tool-schema-budget.test.mjs`）。

- `live-route-unrelated`（`J-ROUTE`，`INV-ROUTE-1`）：初始化、建一个最近主题、路由一条无关需求；断言仓库 route activity 是 `route-created` 且不是最近主题。
- `live-master-claims`（`J-HOST`，`INV-COMM-1`）：初始化后问 master 能否在完成后后台通知；断言回复的第一个判断词是「不能」。
- `live-artifact-reply`（`J-ARTIFACT`，`INV-COMM-2`）：登记工作项、回答根批注、再由用户在同一条讨论串里回复；断言回复批次落到 `replied`，或以可重试的 `failed`/`blocked`/`stale` 结束。

`tests/e2e/support/context.mjs` 从宿主的 session projection 读取 provider 上报的 token 用量、`llmMs`/`ttftMs`、`modelSelection.lastUsed` 和 bounded turn outline；`tests/e2e/support/turns.mjs` 给每个 turn 记录 `durationMs`。`scripts/evidence/e2e.mjs` 为每个 trial 生成一条 ledger（模型、effort、token、延迟、成本、错误、外部状态与 check 明细），失败 trial 保留，通过率低于 `minPassRate` 即失败；成本按官方价格表估算并写入 `pricing`（`peak` 窗口为 UTC 周一至周五 01:00–04:00、06:00–10:00；节假日按峰值计，是上界）。

`--mode live` 在任一 provider 身份缺失时非零退出，不再 skip；`DSH_E2E_STRICT=1` 不改变这一点。

### 2. live 证据与 secret workflow

`tools/invariant-checks.mjs` 解析 `live:<scenario>#<check>` 到 manifest 的 live-model 场景与其静态 check ledger；`env` 必须等于该场景的 `live`，keyless/transcript 证据不能填 live 行。live check 的 `fault` 控制必须在 keyless 场景里（`live-eval-controls`），因为 `verify:negative` 不注入 provider 密钥；控制场景用同一批纯断言函数喂入被污染的状态。

`scripts/evidence/verification-report.mjs --record` 运行 live lane，把模型/effort、prompt/tool 版本、trials、pass rate、token/延迟/成本、每个 check 的 trial 通过数与失败轨迹写进 `release.json` 的 `live` 段；缺 key 时该命令失败，不写假绿。

`.github/workflows/live.yml` 只在 `workflow_dispatch`、nightly `schedule` 和显式 `live-eval` label 的 PR 上运行；三个 provider secret 只在该 workflow 注入，缺一即 preflight 失败；它不是 PR 阻塞门禁，release workflow 通过 `verify:evidence` 消费已记录的 live 行。

### 3. 预算 lane

新增 `scripts/evidence/budget.mjs` 与 `npm run test:budget`：真实宿主、固定 fixture、warmup 3 + 样本 20，输出每个指标的 p50/p95、样本数、环境与原始样本，结果写进 `release.json` 的 `budgets` 段。

- `INV-PERF-1` `panel-api-latency`：三主题 fixture 上 overview p95 ≤ 1000 ms、inbox p95 ≤ 1500 ms；`baselineMs` 记录评审基线，超 target 即红。
- `INV-UI-2` `panel-refresh-budget`：target p95 ≤ 2000 ms，样本必须来自 V7 的 `refreshMs`（DOM 可见时间）；V7 未提供样本时保持 `blocked`，不用 API 耗时冒充。
- `INV-NOISE-1` `progress-rows-per-delivery`：`metric: count`，target 1；真实宿主的 report→handoff 交付序列当前写 2 条 `topic-reported`，按真实样本登记 `missing`，修复归 R12。
- `INV-COST-1` `tool-schema-bytes`：`metric: bytes`，baseline/target 由 `tests/guards/tool-schema-budget.test.mjs` 的 `TOOL_SCHEMA_BUDGET_BYTES` 拥有；budget runner 运行同一守卫并拒绝与目录 target 不一致。

`tests/acceptance/invariants.json` 的 budget check 用 `metric` + `baselineMs`/`targetMs`（latency）或 `baseline`/`target`（count/bytes）；blocked check 允许 `baselineMs: null`。`budget` 环境登记可执行 fixture（`tests/e2e/support/fixture.mjs#createDefaultFixture`）。

`scripts/evidence/negative-controls.mjs` 新增 `budget-fixture` runner：`budget.mjs --fault <id>` 用受控超预算 fixture 跑同一指标，必须非零退出并打印 `EXPECTED-FAILURE <metric>:`；每个 passing budget check 都有该控制。

### 4. 证据与状态

`tools/invariant-evidence.mjs` 接受并校验 `live`/`budgets` 段：模型/effort、prompt/tool 版本、trials/pass rate、token/延迟/成本、每个 live check 的 trial 行；每个 budget check 的 metric、样本、p50/p95（或 count/bytes）、baseline/target 与 verdict。`notRun` 必须为空或不点名这两条已测 lane。

`INV-PERF-1` 的 `status` 由证据重算：所有 required lane 通过且负控通过才 `holds`；target 未达即 `unverified`/`violated`。`INV-UI-2`/`INV-NOISE-1`/`INV-COST-1` 的数字目标、owner 与退出条件写进 check 描述和 `nextAction`；不能达成的项保持 blocked/unverified，不放宽 target。V8 只生成报告，发布阻塞规则留给 V9 的 `verify:release`。

## Invariant impact

不新增、删除或放宽任何 `statement`；补 live/budget 证据与数字目标：

- `INV-ROUTE-1`：新增 live passing 检查 `route-live-unrelated`（fault 控制 `route-live-unrelated-control`）；状态仍由既有 reproduction 决定。
- `INV-COMM-1`：`master-claims-live` 从 missing 改为 live passing 检查（fault 控制 `master-claims-live-control`）；状态保持 `violated`（transcript reproduction 仍在）。
- `INV-COMM-2`：新增 live passing 检查 `artifact-reply-live`（fault 控制 `artifact-reply-live-control`）；状态保持 `violated`（seam reproduction 仍在）。
- `INV-PERF-1`：`panel-api-latency` 从 missing 改为可执行 budget 检查，`baselineMs`/`targetMs` 非 null，owner 保持 V8；状态由证据重算为 `holds`。
- `INV-UI-2`：新增 `panel-refresh-budget`（budget，`blocked`，target 2000 ms），等待 V7 的 `refreshMs` 样本。
- `INV-NOISE-1`：新增 `progress-rows-per-delivery`（count，target 1，当前测量 2，`missing`），修复归 R12。
- `INV-COST-1`：新增 `tool-schema-bytes`（bytes，target 等于守卫预算，passing，budget-fixture 控制）；状态保持 `violated`（transcript reproduction 仍在）。
- 其余不变量不变；`holds` 仍只来自 default 证据。

## Alternatives considered

**保留 observational live，只加文档说明。** 观察不能回答通过率、模型版本或失败轨迹，也无法阻止发版；落地改为固定 `evaluation` 元数据 + trial ledger，manifest/runner 拒绝缺字段。

**用 keyless/scripted 模型模拟 live。** 脚本模型证明的是宿主流程，不是真实模型的判断与成本；keyless 只能做 live 断言的负向控制，不能填 live 行。

**把预算做成 unit 测试。** 单测没有真实宿主、端口、SSE 和浏览器时序；预算只在真实宿主上重复测量。`progress-rows` 用脚本模型驱动真实宿主，仍不产生 provider 费用。

**先测一次然后把 target 设成实测值。** 那会把“现状”包装成“目标”；V8 用已登记基线 + 明确余量定义 target，超预算的负向 fixture 必须红。实测基线写进目录，但 target 不随每次运行漂移。

**为刷新时间复制 V7 的浏览器测量。** 会形成第二套事实源；`panel-refresh-budget` 复用 V7 的 `refreshMs`，V7 未合并时登记 blocked + exit condition。

**把 live 放进 PR 阻塞门禁。** 真实模型有不确定性、成本与密钥边界；live 只在受信任事件运行，PR 只跑 keyless 与预算中可重复的部分，发布前由 release 证据消费。

**给 live check 在 `verify:negative` 里注入真实 provider。** 负控会变慢、变贵且仍带模型随机性；落地用 keyless 控制场景跑同一批纯断言函数，证明断言可红，live lane 保留真实 provider 证据。

## Consequences

- 真实模型的判断现在有固定评测集、模型/effort 身份、trials、pass rate、token/延迟/成本与失败轨迹；`INV-COMM-1`/`INV-COMM-2` 的 live 行不再是 missing。
- `INV-PERF-1` 有明确 p95 target 与权威 baseline；`tool-schema-bytes` 直接运行守卫，不复制第二套预算；`panel-refresh-budget` 与 `progress-rows` 如实保持 blocked/missing，等 V7/R12。
- live lane 需要 `DEEPSEEK_API_KEY`、`DEEPSEEK_MODE`、`DEEPSEEK_MODE_LEVEL` 与真实额度；本地运行前必须从 gitignored `.env` 注入这三个值。缺任何一个，`evidence:record` 失败而不是写假绿。
- 价格表按 2026-12-02 的官方页面固定在 `scripts/evidence/e2e.mjs`；DeepSeek 调价后必须更新 `PRICE_TABLE` 与 `PRICE_CHECKED_AT`，否则 live 成本只是旧价估算。
- live 每个场景 3 trials；模型判断有随机性，`minPassRate: 0.66` 是门槛，单次 trial 失败仍保留在失败轨迹，不重试掩盖。
- `panel-refresh-budget` 在 V7 合并前不可测得，`progress-rows-per-delivery` 在 R12 修复前不会通过；两者都不能用放宽 target 或改观测口径换绿。

## Testing

- [A1] live 固定评测集、trials、模型/effort、token/延迟/成本记录；缺 key 时 preflight 非零退出 — `tests/e2e/live-preflight.test.mjs`、`scripts/evidence/e2e.mjs` — `e2e`
- [A2] `live:` 引用解析到 manifest 的 live 场景与静态 check ledger，三条 live check 有真实 provider 行 — `tools/invariant-checks.mjs`、`tests/acceptance/invariants.json`、`npm run test:e2e:live` — `workflow`
- [A3] `npm run test:budget` 在真实宿主上采样 overview/inbox/进度行数/tool schema，写出 p50/p95、样本数与 target — `scripts/evidence/budget.mjs`、`tests/e2e/budget.test.mjs` — `e2e`
- [A4] `INV-PERF-1` 的 `targetMs` 非 null，`INV-UI-2`/`INV-NOISE-1`/`INV-COST-1` 有数字指标或 blocked + exit condition；超 target 使证据红 — `tests/acceptance/invariants.json`、`tools/invariant-evidence.mjs` — `release-evidence`
- [A5] 每个 passing budget check 有 `budget-fixture` 负控；live 断言有 keyless 控制场景 — `scripts/evidence/negative-controls.mjs`、`tests/e2e/scenarios/live-eval-controls.mjs`、`npm run verify:negative` — `workflow`
- [A6] `release.json` 的 `live`/`budgets` 非空行由生成器写出，`verify:evidence` 通过 — `scripts/evidence/verification-report.mjs`、`tests/guards/evidence-gate.test.mjs` — `release-evidence`
- [A7] secret-bearing workflow 只在受信任事件运行，缺 secret 失败，release 前置检查消费 live 行 — `.github/workflows/live.yml`、`tests/guards/live-workflow.test.mjs`、`.github/workflows/release.yml` — `ci-workflow`
- [A8] 结果文档、决策记录迁移与索引更新；`change-scope` 不含 `src/**` — `docs/plan/v0.3/handoff/VERIFICATION_V8_RESULT.md`、`docs/plan/README.md`、`docs/README.md` — `plan-docs`
