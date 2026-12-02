# Proposal: 证据生命周期与失败证明

Status: proposed
Date: 2026-12-01
Class: testing

## Problem

V1 把验证契约变成了可执行数据，V2 让默认环境真实并把场景绑定到环境登记；但"检查变绿"仍然不能证明具体断言执行过、也不能证明检查有能力失败：

- **场景级证据无法定位断言。** 13 条 `passing` 检查中有 5 条使用 `e2e:<scenario>` 引用（`master-chain`、`review-merge`、`review-revision` 两条、`topic-panel`），只能证明场景跑过；删掉或改名某条断言，场景依旧绿，引用也依旧通过。
- **没有负向控制。** 目录里 `negativeControl` 为 0 条。每条 `passing` 检查只证明"断言没失败"，没有证明"实现坏了这条断言会失败"。
- **check 的 env 声明与场景不一致。** `route-new-e2e`、`review-needs-revision`、`review-reject`、`inbox-four-kinds` 四条仍写 `env: e2e-work`，但这些场景在 V2 已迁到 `default`；守卫不比对，目录与 manifest 各说各话。
- **状态靠手写。** `verify-invariants` 只做方向一致性（`holds` 必须全 passing 等），不根据证据重算；`reproductions` 不会被执行，`violated` 可以长期停留，缺陷修掉后也不会有人被提醒。
- **证据只有一个 lane、一个版本文件。** 只有 `tests/e2e/evidence/0.2.1.json` 记录 keyless 场景；没有 release 证据、negative control 结果或 reproduction 结果，发布流程也不读取证据。
- **V2 遗留的守卫缺口。** `fixture` 锚点只校验 `#` 前的文件存在，错路径加合法锚点名可以通过 `npm run check`，运行时静默解析到 `tests/e2e/support/fixture.mjs`。

结论：在 V3 之前，`holds` 无法诚实支撑——没有机制阻止"只跑过场景""断言被删/改名""检查永不为假"的假绿，也没有 release 时刻的证据身份。

## Proposal

V3 只做证据生命周期与失败证明，不改产品行为（`src/**` 不动），不实现 V4 的 seam/transcript、V5 的旅程、V6 的恢复/并发、V7 的浏览器旅程、V8 的 live/budget 评测、V9 的严重度发布门槛。

### 1. 命名 check ledger 与精确引用

- `tests/e2e/support/context.mjs` 的 `ctx.check(name, condition, detail)` 产出的 `name` 是场景内稳定证据 ID；runner 记录 `checks[]`（名称、是否通过、失败细节），并在场景内拒绝重名。
- `tests/e2e/manifest.json` 的场景 id + check 名称组成公开证据契约；改名等于改证据 ID，目录必须同步。
- `tests/acceptance/invariants.json` 的 `checks[].evidence` 只允许两种形式：`<test file>#<test name>`（unit/seam，保持现状）和 `e2e:<scenario>#<check>`。`tools/invariant-checks.mjs` 校验 `e2e:` 引用的场景在 manifest 中且为 keyless、check 名在该场景的 ledger 中恰好出现一次；`e2e:<scenario>` 旧形式直接红，`verify-invariants` 的 legacy 打印随之删除。
- `checks[].env` 必须等于 manifest 中该场景的 `env`；四条仍写 `e2e-work` 的行迁到 `default`（`review-merge` 保持 `e2e-work`）。
- 浏览器与 live lane 采用同一 ledger 结构；V3 只给现有断言建立可命名入口，不重写旅程（V7/V8 补各自的 check）。

### 2. `negativeControl` 标准 runner

- 每个 `passing` 检查必须声明 `negativeControl: { description, expectedFailure }`；`npm run check` 校验结构。
- 新增 `scripts/evidence/negative-controls.mjs` 与 `npm run verify:negative`，按 lane 执行并判定"命令非零退出且输出匹配 `expectedFailure` 片段"：
  - unit：`tests/acceptance/negative/<check id>.test.mjs` 在临时副本里注入文档化的实现变异，运行目标测试并断言其失败；该文件本身是一个 green 的元测试，因此 `npm test` 仍然全绿。
  - keyless-e2e / browser / live：runner 提供标准 `--fault <id>` 注入；`tests/e2e/support/faults.mjs` 登记 fault，场景模块声明自己支持的 fault，注入只作用于 harness/模型/网络/时钟，不修改 `src/**` 断言。
  - budget：受控的 over-budget fixture；V8 之前没有 budget 检查，契约先落地。
- 没有真实故障可注入的 `passing` 检查只能登记 `blocked` + KI，不能伪造 fault 或放宽判定。

### 3. Reproduction runner

- 保持 V1/V2 已交付的 characterization 语义：`reproductions` 是"固定当前错误行为"的 passing 证据，不属于 `passing` 承诺。
- 新增 runner `tests/acceptance/reproductions/index.mjs` 与 `npm run reproduce`：执行每条 active reproduction 的证据，要求证据通过（错误行为可稳定复现）；`expectedFailure` 必须是本次运行捕获到的失败细节的字面片段（unit：断言/错误文本；e2e：工具失败 code 与 message）。
- 证据开始失败（缺陷被修掉或 characterization 漂移）→ runner 红，必须删除 reproduction、恢复同名 passing 检查并更新状态。
- 迁移三条既有 reproduction 的 `expectedFailure` 到可匹配片段，并在 release 报告中列出 `violated`。

### 4. Release 证据与 freshness

- 新增 `tests/acceptance/evidence/release.json`（不手写），由 `scripts/evidence/verification-report.mjs` 生成，字段按 [PLAN-V0.3](../../../../docs/PLAN-V0.3.md) 4.4：`headSha`/`baseSha`/`diffSha256`/`porcelain`、`artifactSha256`/`catalogSha256`、`pluginVersion`/`dshVersion`/`nodeVersion`、`commands[]`、`checks[]`（lane/env/status/evidence/负向控制结果）、`reproductions[]`、`live`/`budgets`（V8 前为 `null` + 原因）、`summary`。
- `npm run verify:evidence` 校验结构、精确引用、negative control 与 reproduction 结果、HEAD/diff/artifact 绑定与 stale 规则：evidence-only 提交（`tests/acceptance/evidence/`、`docs/`、`README.md`、`.agents/notes/`）不失效，运行时/测试/catalog/打包改动立即过期。
- `npm run check` 只运行结构校验（不重跑 lane）；release 运行 freshness；`.github/workflows/release.yml` 在 `npm publish` 前执行 `npm run verify:evidence`。
- 删除 `tests/e2e/evidence/*.json` 与 `tools/e2e-coverage.mjs` 中重复的证据记录规则，`release.json` 成为唯一证据事实源；`tests/e2e` 目录哈希仍用于 catalog 身份。

### 5. 状态重算

- `tools/verify-invariants.mjs` 依据 release 报告重算：`holds` 要求所有 required lane 有当前 `passing` 检查、negative control 全部通过、无 active reproduction；`violated` 要求 reproduction runner 稳定复现；其余为 `unverified`。
- 与目录中手写 `status` 不一致时 `npm run check` 红；status 由证据产生，人工只能改证据或登记 `blocked`。

### 6. V2 遗留

- 修 LOW-1：`fixture` 带锚点时，路径必须解析到拥有 `FIXTURE_FACTORIES` 的模块，锚点必须存在于导出表；`npm run check:self-test` 增加错路径/未知锚点反例。
- V3 改动 `tests/e2e/**` 后必须重新生成证据。

## Invariant impact

不新增、放宽或删除任何产品承诺，`statement` 全部不变。

- `INV-ROUTE-1`、`INV-FLOW-1`、`INV-FLOW-2`、`INV-UI-1`：`checks[].evidence` 从场景级迁到精确 check，`checks[].env` 与 manifest 对齐；`INV-FLOW-1/merge-on-main` 的 reproduction 补可匹配的 `expectedFailure` 片段。
- 13 条 `passing` 检查补 `negativeControl`；这是对现有承诺证据的要求，不是新承诺。
- `INV-SAFE-1` 保持 `unverified`，`nextAction` 不变；`INV-PERF-1` 的 budget 证据仍属 V8。
- 状态重算规则加强不改变现有状态：当前没有 `holds` 不变量，13 条 `passing` 分属 `violated`/`unverified` 行。

## Alternatives considered

**只把 `e2e:<scenario>` 文本替换成 `#check`，不校验 ledger 与 env。** 引用仍然只是字符串；改名、删除断言或 env 漂移都不会让它变红。V3 的目的就是让引用可机械解析到真实执行过的 check。

**用外部 mutation testing 服务生成 negative control。** 需要把仓库和源码上传到第三方，违反"本地 only、不上传代码"的约束；`tests/acceptance/negative/` 的本地变异加 `--fault` 注入可以在仓库内完成同样的证明。

**让 reproductions 变成"期望失败"的普通测试直接进 `npm test`。** `npm test` 必须全绿，期望失败的测试会破坏基线；独立 runner 才能同时保留红色证据与绿色套件。

**保留 `tests/e2e/evidence/*.json`，另建 `release.json`。** 两份证据事实源必然漂移，且 freshness 要维护两套身份；V3 一次迁移后在同一个 PR 内删除旧文件。

**等 V9 再做 release 证据。** V9 的严重度发布门槛需要现成的 `release.json` 与 freshness 校验才能判断"证据属于当前 HEAD"；没有 V3，V9 无从判断。

## Acceptance criteria

- [A1] `ctx.check` 名称成为场景内唯一、稳定的证据 ID；场景结果记录 `checks[]`，重名在 runner 内失败 — `tests`
- [A2] `checks[].evidence` 的 `e2e:` 引用只接受 `e2e:<scenario>#<check>`；场景必须是 manifest 中的 keyless 场景，check 名必须存在于该场景 ledger；旧形式在守卫与 `check:self-test` 反例中变红 — `workflow`
- [A3] `checks[].env` 与 manifest 场景 `env` 一致；四条历史行迁到 `default` — `tests`
- [A4] 13 条 `passing` 检查全部声明 `negativeControl`；unit 用 `tests/acceptance/negative/` 的变异元测试，e2e 用 `--fault <id>`；故意破坏每类负控都会让 `npm run verify:negative` 红 — `workflow`
- [A5] `npm run reproduce` 执行全部 active reproduction：证据通过且失败细节含 `expectedFailure` 片段；证据开始失败时 runner 红 — `workflow`
- [A6] `tests/acceptance/evidence/release.json` 由 `scripts/evidence/verification-report.mjs` 生成，包含身份、命令、检查、负向控制、reproduction 与 summary；字段与 PLAN 4.4 一致 — `tests`
- [A7] `npm run verify:evidence` 校验结构、精确引用、freshness 与 stale 规则；evidence-only 提交不失效，运行时/测试/catalog 改动失效；`npm run check` 跑结构部分 — `workflow`
- [A8] `.github/workflows/release.yml` 在发布前运行 `npm run verify:evidence`；缺证据或过期证据让发布失败 — `ci-workflow`
- [A9] `verify-invariants` 依据报告重算状态并与目录比对；状态不一致红，`check:self-test` 有反例 — `tests`
- [A10] V2 的 fixture 锚点路径绑定缺口修复；错误路径/未知锚点在 `check:self-test` 中变红 — `tests`
- [A11] `npm test`、`npm run test:coverage`、`npm run check`、`npm run check:self-test`、`npm run verify:negative`、`npm run reproduce`、`npm run verify:evidence` 通过；最终代码 HEAD 重新生成证据；没有 `src/**` 行为改动 — `tests`

## Risks

- **负向控制成本高。** 13 条 `passing` 检查各需一个负控，unit 变异要能在不触碰产品语义的前提下稳定复现；fault 目录过大就失去可审查性，必须保持小集合并在结果文档列出。
- **精确引用增加迁移噪音。** 任何断言改名都会变红，这是目的，但要在同一 PR 内完成 5 条 e2e 引用的迁移，否则中间态无法绿。
- **删除旧证据的顺序风险。** 先建 `release.json` 并接入 `verify:evidence`，再删除 `tests/e2e/evidence/`，否则中间态门禁红；顺序写进交接。
- **release freshness 本地不可完整验证。** tag 发布只能在 heavy/release lane 或模拟 tag 下验证；本地只能验证结构与 stale 规则，未运行项要如实报告。
- **状态重算可能暴露既有红。** 重算后 `violated`/`unverified` 必须与证据一致；如果某行没有可执行证据，登记 `blocked` + KI，而不是放宽规则。
- **无真实故障可注入的检查。** 产品行为无法注入故障时，负控登记 `blocked` 并写明退出条件，不得伪造 fault 或把断言改成永假。

## Delivery stages

1. **V2 遗留与精确引用**：fixture 锚点守卫、ledger 与 check 名唯一性、`e2e:<scenario>#<check>` 迁移、env 对齐、legacy 清零。
2. **负向控制**：`negativeControl` 结构与 runner、unit 变异元测试、e2e `--fault` 注入、browser/live/budget 的契约入口。
3. **Reproduction runner**：执行 active reproductions、`expectedFailure` 片段匹配、修复即红。
4. **Release 证据**：`verification-report.mjs`、`verify:evidence`、`check`/`release` 接入、删除旧证据。
5. **状态重算与收口**：重算并比对状态、重新生成证据、结果文档、决策记录移入 implemented、独立评审；高敏感步骤在合并前等待用户批准。
