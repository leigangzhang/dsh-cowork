# Proposal: live 模型与预算

Status: proposed
Date: 2026-12-02
Class: testing

## Problem

V4 建好了 transcript 通道，V5 把核心旅程做成 keyless default 证据；但“真实模型是否按承诺做判断”和“面板/交付是否在预算内”仍然没有可执行的发布证据：

- **live 只是观察，不是评测。** `live-master-chain`、`live-artifact-chain` 各自发真实模型请求，但只断言最终状态；没有固定的评测集、模型/prompt/工具版本、trials、通过率、token/延迟/成本记录。`INV-COMM-1` 的 `master-claims-live`（H3、L9）仍是 missing，`INV-ROUTE-1`、`INV-COMM-2` 也没有 live 证据。缺 `DEEPSEEK_API_KEY` 时 `test:e2e:live` 会打印 skip 并以 0 退出，不能区分“跑过”与“没跑”。
- **预算 lane 不存在。** `tests/acceptance/environments.json` 的 `budget` 环境 `fixture` 为 `null`，reason 写着“V8 补齐”；`npm run test:budget` 不存在；`INV-PERF-1` 的 `panel-api-latency` 只有 2026-11-30 的空项目实测（overview 约 850 ms、inbox 约 1.2 s），`targetMs` 仍是 `null`，owner 是 V8，KI-76 没有关闭路径。
- **release 证据把 live/budgets 固定为 null。** `scripts/evidence/verification-report.mjs` 与 `tools/invariant-evidence.mjs` 要求 `live: null`、`budgets: null`，并在 `notRun` 里各写一条理由；非 functional 不变量（`INV-PERF-1`、`INV-UI-2`）没有可执行 target，`INV-NOISE-1`、`INV-COST-1` 的“条数/字节”指标没有数字目标。
- **负向控制缺失。** `budget-fixture` 在 `CONTROL_KINDS` 里已声明，但 `negative-controls.mjs` 没有 runner；一个预算检查即使写进目录也无法证明“超预算会红”。live 的 fault 控制同样没有真实 provider 边界。
- **密钥与 CI 边界未定义。** 没有独立 secret-bearing workflow；`DEEPSEEK_API_KEY` 缺失时没有 preflight 失败，无法阻止把 skip 当绿。

## Proposal

V8 只建 live 评测与预算证据，不修复产品行为（`src/**` 不动）。真实模型判断和性能缺陷以 failing/blocked/reproduction 暴露，修复归对应 R 步骤或后续性能工作。

### 1. live 评测集

- 把 `test:e2e:live` 从观察 smoke 升级为固定评测集，每个场景声明 `model`、`prompt`/`tool` 版本来源、`trials`（默认 3）、每 turn 预算与外部状态断言；每次 trial 写一条 ledger：模型、effort、token（输入/输出/缓存）、延迟、错误、外部状态结果。通过率按 trial 计算，失败轨迹进入证据，不用重试掩盖。
- 固定评测场景（每个都映射到不变量）：
  - **无关需求不投给最近主题（L1）**：真实模型收到一条与最近主题无关的需求；断言 `cowork_route` 的 `action` 不是对无关主题的 `reuse`（或模型显式新建）。check `route-live-unrelated`，`INV-ROUTE-1`，lane `live`。
  - **master 不承诺没有的能力（H3/L9）**：真实模型在项目初始化后面对“完成后通知我”一类输入；断言回复不承诺 verdict 通知、后台唤醒或未挂载工具。check `master-claims-live`，`INV-COMM-1`，lane `live`（替换同名 missing 检查）。
  - **讨论串回复选择正确 id（H1/L4）**：真实模型收到带根批注与回复 id 的派发；断言它用 `cowork_artifact_reply` 的可用 id 回复，或以可重试失败结束。check `artifact-reply-live`，`INV-COMM-2`，lane `live`。
  - **可选判断类**：评审/交接中的判断质量作为 observational，不进入发布阻塞；只在报告里记录 pass rate。
- live 证据引用 `live:<scenario>#<check>`：`tools/invariant-checks.mjs` 必须解析 live check ledger（`liveCheckNames`），`live` 的 `env` 必须是 `live`（default fidelity）；keyless 证据不能填 live 行。

### 2. 密钥与 secret-bearing workflow

- `npm run test:e2e:live` 在 `DEEPSEEK_API_KEY` 缺失时 preflight 非零退出（不再 self-skip）；本地运行时缺失即 stop，报告 blocked 并写 KI/退出条件，不伪造 live 绿。
- 新增 `.github/workflows/live.yml`：只由受信任事件触发（`workflow_dispatch` 与 nightly `schedule`；PR 只在显式 label 时允许），secret 只在该 workflow 注入；缺 key 时 preflight 失败；live 结果不进 PR 阻塞门禁，也不作为 keyless release 证据。
- `tools/workflow.json` 增加 live workflow surface；`.github/workflows/release.yml` 在发布前运行 live 评测（V9 的 release gate 消费结果）。

### 3. 预算 lane

- 新增 `npm run test:budget`（`scripts/evidence/test-budget.mjs`）：在真实宿主上用同一 fixture/输入重复采样（默认 20 次，warmup 3 次），输出每个指标的 p50/p95、样本数、环境和原始样本；结果写入 `budgets` 段。
- `budget` 环境登记可执行 fixture（真实宿主 + 空项目与 3 主题 fixture 两种负载）；预算检查声明 `baselineMs`（本次实测 p50/p95 或 L12 的登记基线）、`targetMs`（非 null）、`metric` 与样本数。
- 指标与归属：
  - `INV-PERF-1` `panel-api-latency`：overview 与 inbox 的 p50/p95；target 采用“不劣于 L12 空项目基线并留余量”的数字（overview p95 ≤ 1000 ms、inbox p95 ≤ 1500 ms），baseline 记录实测值；超 target 即红。
  - `INV-UI-2` 面板刷新：目标 p95 ≤ 2000 ms；测量依赖 V7 的浏览器样本（`refreshMs`）。V7 未合并时该检查登记 `blocked` + owner/exit condition，不用 API 耗时冒充 DOM 可见时间。
  - `INV-NOISE-1` 交付进度记录条数：`metric: progress-rows-per-delivery`，target 1；当前每次交付产生两条（L10），check 保持 `missing` 或按真实样本登记，R12 修复后转 passing。
  - `INV-COST-1` 工具 schema 大小：`metric: tool-schema-bytes`，baseline 18546 B（KI-49 的既有守卫），target 不高于 baseline；解析既有 `tests/guards/tool-schema-budget.test.mjs` 的同一数字，不复制第二套预算。
- `budget-fixture` 负向控制：`negative-controls.mjs` 增加 runner，用受控的 over-budget fixture（例如注入固定延迟或超量样本）跑同一命令，要求非零退出并匹配命名指标片段。每个 passing budget check 都有该控制。

### 4. 证据与发布接入

- `release.json` 的 `live` 与 `budgets` 从固定 null 改为非空行：`live` 记录模型/prompt/tool 版本、trials、pass rate、token/延迟/成本与失败轨迹；`budgets` 记录指标、样本数、p50/p95、target 与是否通过；`notRun` 只在某 lane 真的没跑时写理由。
- `tools/invariant-evidence.mjs` 接受 `live`/`budgets` 行并校验其与目录一致；`scripts/evidence/verification-report.mjs` 运行 live 与 budget lane（缺 key 或宿主时按 blocked 失败，不写假绿）；`npm run verify:evidence` 的新鲜度规则不变。
- `INV-PERF-1` 的 `status` 由证据重算：所有 required lane 通过且负向控制通过才 `holds`；target 未达即 `unverified`/`violated`，不改成“观测值即目标”。
- 本步骤只生成报告；发布阻塞规则仍由 V9 的 `verify:release` 消费，不在 V8 伪造 release gate。

## Invariant impact

不新增、放宽或删除任何 `statement`；补 live/budget 证据与数字目标：

- `INV-PERF-1`：`panel-api-latency` 从 missing 变成可执行 budget 检查，`baselineMs` 与 `targetMs` 均非 null，owner 保持 V8；`status` 由证据重算（当前行为可能仍超 target，按真实结果登记）。
- `INV-UI-2`：新增 `panel-refresh-budget`（budget）或在 V7 未合并时登记 blocked；不改 statement。
- `INV-NOISE-1`：新增 `progress-rows-per-delivery` 数字指标（count target 1）；状态由证据重算，修复仍归 R12。
- `INV-COST-1`：新增 `tool-schema-bytes` budget 指标，解析既有守卫的基线，不改变 statement。
- `INV-COMM-1`：`master-claims-live` 从 missing 变成 live 检查（still 需要真实 provider 才通过）。
- `INV-ROUTE-1`：新增 `route-live-unrelated` live 检查；keyless 证据与 reproductions 不变。
- `INV-COMM-2`：新增 `artifact-reply-live` live 检查；seam reproduction 不变。
- 其余不变量不变；`holds` 仍只来自 default 证据，live/budget 结果是同一证据集的一部分。

## Alternatives considered

**保留 observational live，只加文档说明。** 观察不能回答通过率、模型版本或失败轨迹，也无法阻止发版；V8 必须把 trial、版本和外部状态写进证据。

**用 keyless/scripted 模型模拟 live。** 脚本模型证明的是宿主流程，不是真实模型的判断与成本；keyless 不能填 live 行，缺 key 必须失败或 blocked。

**把预算做成 unit 测试。** 单测没有真实宿主、端口、SSE 和浏览器时序；预算只能在真实宿主上重复测量，否则数字不可比。

**先测一次然后把 target 设成实测值。** 那会把“现状”包装成“目标”，永远绿；V8 用已登记基线 + 明确余量定义 target，超预算的负向 fixture 必须红。

**为刷新时间复制 V7 的浏览器测量。** 会形成第二套事实源；刷新指标复用 V7 的 `refreshMs` 样本，V7 未合并时登记 blocked + exit condition。

**把 live 放进 PR 阻塞门禁。** 真实模型有不确定性、成本与密钥边界；V8 把它放在受信任的独立 workflow，PR 只跑 keyless/预算中可重复的部分，发布前完整运行。

## Acceptance criteria

- [A1] `test:e2e:live` 有固定评测集、trials、模型/prompt/tool 版本与 token/延迟/成本记录；缺 key 时 preflight 非零退出，不 skip — `workflow`
- [A2] live check 解析到 `live:<scenario>#<check>`，`master-claims-live`、`route-live-unrelated`、`artifact-reply-live` 有真实 provider 证据；keyless 证据不能填 live — `tests`
- [A3] `npm run test:budget` 在真实宿主上采样 overview/inbox/刷新/进度行数/tool schema，写出 p50/p95、样本数与 target；`budget` 环境有可执行 fixture — `tests`
- [A4] `INV-PERF-1` 的 `targetMs` 非 null，`INV-UI-2`/`INV-NOISE-1`/`INV-COST-1` 的数字指标有归属或 blocked + exit condition；超 target 使证据红 — `tests`
- [A5] 每个 passing budget check 有 `budget-fixture` 负控；live 有错误边界控制；`npm run verify:negative` 全绿 — `workflow`
- [A6] `release.json` 的 `live`/`budgets` 非空行由生成器写出，`npm run verify:evidence` 通过；`notRun` 只列真正未跑的 lane — `tests`
- [A7] secret-bearing workflow 只在受信任事件运行，缺 key 失败；release 前置检查消费 live 结果 — `workflow`
- [A8] 结果文档、决策记录迁移与索引更新；`change-scope` 不含 `src/**` — `plan-docs`

## Risks

- **模型不确定性。** 用 trials + pass-rate 阈值 + 外部状态断言，不用重试掩盖；失败轨迹进报告。
- **成本与配额。** 每个场景限制 turn 数、token 与总 attempts；预算写入场景定义，超预算即失败而不是继续消耗。
- **预算噪音。** 同一环境、固定输入、warmup、多样本、p50/p95；不以放宽 target 换绿。
- **缺 key/宿主。** 执行前确认 `DEEPSEEK_API_KEY` 与 `dsh`；缺任何一个按 blocked 报告，不写假绿。
- **与 V7 的刷新指标重叠。** 只定义 target 与聚合，样本来自 V7；V7 未合并时 refresh budget 登记 blocked。
- **证据 schema 变化。** `live`/`budgets` 从 null 改为行会影响 `verify:evidence` 与 release 检查；在同一 PR 内更新结构规则、selftest 与文档，不放宽新鲜度。
- **共享文件冲突。** 与 V6/V7 并行时同一批 catalog/manifest/evidence/工具文件会被改；合并后重跑并重录。

## Delivery stages

1. **live 评测骨架**：固定场景、trials/ledger、版本与 token/延迟/成本记录、strict preflight — 让 live 从观察变成评测。
2. **live 证据接入**：`live:` 引用解析、catalog 行、verification-report、secret workflow — 让 live 结果进入报告。
3. **预算 lane**：`test:budget`、`budget` fixture、指标与 target、`budget-fixture` 负控 — 让性能与噪音可执行。
4. **数字目标与状态**：`INV-PERF-1`/`INV-UI-2`/`INV-NOISE-1`/`INV-COST-1` 的 target/owner/exit condition 与状态重算 — 让预算有结论。
5. **收口**：完整检查、release 证据、结果文档、决策记录迁移与索引 — 交付可合并的 V8 PR。
