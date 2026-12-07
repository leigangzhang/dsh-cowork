# Decision: 证据生命周期与失败证明

Status: implemented
Date: 2026-12-01
Class: testing

## Problem

V1 把验证契约变成了可执行数据，V2 让默认环境真实并把场景绑定到环境登记；但"检查变绿"仍然不能证明具体断言执行过、也不能证明检查有能力失败：

- **场景级证据无法定位断言。** 13 条 `passing` 检查中有 5 条使用 `e2e:<scenario>` 引用，只能证明场景跑过；删掉或改名某条断言，场景依旧绿，引用也依旧通过。
- **没有负向控制。** 目录里 `negativeControl` 为 0 条；每条 `passing` 检查只证明"断言没失败"，没有证明"实现坏了这条断言会失败"。
- **check 的 env 声明与场景不一致。** `route-new-e2e`、`review-needs-revision`、`review-reject`、`inbox-four-kinds` 四条写 `env: e2e-work`，但场景在 V2 已迁到 `default`；守卫不比对。
- **状态靠手写。** `verify-invariants` 只做方向一致性，不根据证据重算；`reproductions` 不会被执行，`violated` 可以长期停留。
- **证据只有一个 lane、一个版本文件。** 只有 `tests/e2e/evidence/0.2.1.json` 记录 keyless 场景；没有 negative control、reproduction 或 release 证据，发布流程也不读取证据。
- **V2 遗留的守卫缺口。** `fixture` 锚点只校验 `#` 前的文件存在，错路径加合法锚点名可以通过 `npm run check`，运行时静默解析到 `tests/e2e/support/fixture.mjs`。

## Decision

V3 只做证据生命周期与失败证明，不改产品行为（`src/**` 不动），不实现 V4–V9 的 seam、旅程、恢复、浏览器重写、live/budget 或发布分级。

### 1. 命名 check 与精确引用

`ctx.check('<name>', …)` 的名称是场景内唯一、稳定的证据 ID：context 拒绝重名，runner 记录名称、是否通过和失败细节。场景模块的 `ctx.check` 调用只允许字符串字面量；`tests/e2e/support/checks.mjs` 静态扫描每个场景的 ledger，`npm run check` 据此校验 `checks[].evidence` 与 `reproductions[].evidence` 的 `e2e:<scenario>#<check>` 引用：场景必须是 manifest 中的 keyless 场景，check 名必须在该 ledger 中恰好出现一次。`e2e:<scenario>` 旧形式直接红，`verify-invariants` 的 legacy 打印删除。

`checks[].env` 与 reproduction 的 `env` 必须等于被引用场景在 manifest 中的 `env`。四条历史行迁到 `default`，`review-pass` 保持 `e2e-work`。

v2 的 5 条场景级引用迁移为精确 check：`master-chain#route created a new topic`、`review-merge#the reviewed range merged`、`review-revision#the review file records needs_revision`、`review-revision#the topic records reject and is blocked`、`topic-panel#the panel handled all four inbox kinds`。为了让名称稳定，session/activity 循环里的动态 check 名改成聚合断言或显式命名。动态 `ctx.check` 名称会让 ledger 扫描失败，runner 也拒绝记录 ledger 读不出的名称。

### 2. 负向控制

每个 `passing` 检查必须声明 `negativeControl`，`state` 非 `passing` 的检查不得声明。按 lane 三种 kind：

- `unit-mutation`：`tests/acceptance/negative/<check id>.test.mjs` 是绿色的元测试；它在临时副本里注入表内文档化的实现变异（`tests/acceptance/negative/support.mjs`），运行该 check 自己的 evidence 测试，要求每个目标测试都出现 `not ok` 且失败文本包含 `expectedFailure` 片段。临时副本通过 symlink 共享 `node_modules`，并去掉继承的 coverage/test 环境，所以 `npm test` 与 `test:coverage` 不会污染父进程。
- `fault`：`tests/e2e/support/faults.mjs` 登记 fault（脚本模型、fixture 仓库、面板网络边界），场景模块在 `faults` 导出里声明支持，并在注入点用 `ctx.fault(id)` 分支；`scripts/evidence/e2e.mjs --fault <id>` 只跑该场景，要求失败信息点名 fault 的 check，并打印 `EXPECTED-FAILURE`。`scripts/evidence/negative-controls.mjs` 要求 e2e 命令非零退出且 marker 行包含 `expectedFailure`。
- `budget-fixture`：契约先落地；V8 之前没有 passing budget 检查，V8 实现 runner。

13 条 passing 检查全部有控制：8 个 unit 变异元测试 + 5 条 e2e fault。`npm run verify:negative` 执行全部控制；无真实故障可注入时登记 `blocked`，不伪造 fault。

### 3. reproduction runner

`tests/acceptance/reproductions/index.mjs` 执行全部 active reproduction，要求证据通过（错误行为稳定复现）。`expectedFailure` 必须能在本次运行捕获到的细节里逐字匹配：unit 证据测试通过后匹配其断言文本（characterization 断言错误行为，本身不会失败），e2e 匹配被引用 check 记录的失败 detail（工具失败 code/message）。证据开始失败时 runner 红，并提示删除 reproduction、恢复同名 passing 检查。这条与提案的"运行时失败细节"措辞不同，因为 characterization 测试是 green 的；实际可捕获的细节就是断言文本与工具失败 payload，结果文档记录该调整。

### 4. release 证据

`tests/acceptance/evidence/release.json` 由 `scripts/evidence/verification-report.mjs --record` 生成，是唯一证据事实源：`headSha`/`baseSha`/`diffSha256`/`porcelain`、`artifactSha256`/`catalogSha256`、`pluginVersion`/`dshVersion`/`nodeVersion`、`commands[]`、`checks[]`（lane/env/status/evidence/负向控制）、`reproductions[]`、`live`/`budgets`（V8 前 `null` + `notRun` 原因）、`summary`。生成要求干净工作树与可用 `dsh`，先以 `DSH_COWORK_SOURCEMAP=0` 重建 `lib/`（与 release workflow 同一构建模式，否则 tarball 哈希永远不会在 tag 上复现），再顺序运行 unit evidence、完整 keyless E2E、负向控制、reproduction；任一红即拒绝记录。

`npm run verify:evidence` 用 `tools/invariant-evidence.mjs` 校验结构、精确引用、负向控制与 reproduction 结果，再绑定 HEAD/diff/catalog/tarball：录制 HEAD 必须是当前 HEAD 或其祖先，之后只允许 evidence-only 路径（`tests/acceptance/evidence/`、`docs/`、`.agents/notes/`、`README.md`）变化；`porcelain` 必须为空，diff/catalog/tarball 哈希必须一致。`npm run check` 只跑结构部分。`.github/workflows/release.yml` 用 `fetch-depth: 0` 检出历史，并在 `npm pack`/`npm publish` 前运行 `npm run verify:evidence`；证据缺失或过期让发布失败。

旧的 `tests/e2e/evidence/*.json` 与 `tools/e2e-coverage.mjs` 的重复证据规则删除；`tests/e2e` 目录哈希继续作为 catalog 身份。`scripts/evidence/e2e.mjs` 的 `--record` 退休，`--out` 只写机器可读运行摘要。

### 5. 状态重算

`verify-invariants` 从 release 证据重算状态：`holds` 要求每条检查 `passing`、每行证据 measured 且负向控制通过、无 active reproduction；`violated` 要求每一条 reproduction 仍能复现；其余为 `unverified`。与目录中的手写 `status` 不一致时 `npm run check` 红。重算后 10 条没有 reproduction 的 `violated` 行按规则改为 `unverified` 并补 `nextAction`（INV-ROUTE-2、INV-FLOW-2、INV-FLOW-3、INV-STATE-1、INV-UI-1、INV-UI-2、INV-COMM-1、INV-COMM-2、INV-COST-1、INV-NOISE-1）；INV-ROUTE-1 与 INV-FLOW-1 保持 `violated`，其 reproduction 有可执行结果。

### 6. V2 fixture 锚点

`tools/invariant-journeys.mjs` 要求带锚点的 `fixture` 指向拥有 `FIXTURE_FACTORIES` 的模块，且锚点必须是该 map 的键；错路径、未知锚点、多个锚点都是红。`check:self-test` 与 `tests/guards/invariants.test.mjs` 覆盖这些反例。

## Invariant impact

不新增、放宽或删除任何产品承诺，`statement` 全部不变。

- `INV-ROUTE-1`：`route-new-e2e` 改精确引用 `e2e:master-chain#route created a new topic`，env 对齐 `default`；reproduction `route-last-route-fallback` 的 `expectedFailure` 迁到断言文本片段。
- `INV-FLOW-1`：`review-pass` 改精确引用并新增 `the reviewed range merged`；`merge-main-refused` 与 `merge-on-main` 的 `expectedFailure` 迁到 `checkout/protected-branch`；状态保持 `violated`。
- `INV-FLOW-2`：两条 e2e 引用改精确 check，env 迁到 `default`；状态按证据重算为 `unverified`，补 `nextAction`。
- `INV-UI-1`：`inbox-four-kinds` 改精确引用，场景新增四类聚合 check；状态重算为 `unverified`。
- `INV-ROUTE-2`、`INV-FLOW-3`、`INV-STATE-1`、`INV-UI-2`、`INV-COMM-1`、`INV-COMM-2`、`INV-COST-1`、`INV-NOISE-1`：没有可执行 reproduction，状态从 `violated` 改为证据可支撑的 `unverified`，补 `nextAction`。
- `INV-SAFE-1`、`INV-PERF-1`：保持 `unverified`。

## Alternatives considered

**只把 `e2e:<scenario>` 文本替换成 `#check`，不校验 ledger 与 env。** 引用仍然只是字符串；改名、删除断言或 env 漂移都不会让它变红。V3 的目的就是让引用可机械解析到真实执行过的 check。

**用外部 mutation testing 服务生成 negative control。** 需要把仓库和源码上传到第三方，违反"本地 only、不上传代码"的约束；`tests/acceptance/negative/` 的本地变异加 `--fault` 注入可以在仓库内完成同样的证明。

**让 reproductions 变成"期望失败"的普通测试直接进 `npm test`。** `npm test` 必须全绿，期望失败的测试会破坏基线；独立 runner 才能同时保留红色证据与绿色套件。

**保留 `tests/e2e/evidence/*.json`，另建 `release.json`。** 两份证据事实源必然漂移，且 freshness 要维护两套身份；V3 在同一个 PR 内删除旧文件。

**等 V9 再做 release 证据。** V9 的严重度发布门槛需要现成的 `release.json` 与 freshness 校验才能判断"证据属于当前 HEAD"；没有 V3，V9 无从判断。

## Consequences

- 任何改 check 名、删断言、改场景 env、漏负向控制或 `negativeControl` 失效都会让 `npm run check` / `npm run verify:negative` 红，而不是只让场景 summary 红。
- unit 变异测试按检查复制 `src/` 与 `tests/`，使用 symlink 共享依赖；`npm test` 与 `test:coverage` 的运行时间增加约 3–5 秒，不进入父 coverage。
- 5 条 e2e fault 各启动一次真实宿主；`npm run verify:negative` 与 `npm run evidence:record` 是重 lane，按发布/最终 HEAD 运行，不在普通 PR 的重路径重复。
- `release.json` 生成顺序固定：先提交代码，再在干净树录制，最后只提交证据与文档；之后任何非 evidence-only 改动都要求重录，`npm run verify:evidence` 会拒绝。
- evidence-only 路径是 `tests/acceptance/evidence/`、`docs/`、`.agents/notes/`；`README.md` 进入 npm tarball，改动它必须重录。
- `verify:evidence` 证明的是“当前树与报告身份一致、summary 与重算状态一致”，不是“报告一定由录制器生成”：手改报告并重算全部哈希在本地不可区分，发布仍以人工审查和 release lane 为边界。
- 状态由证据产生；`violated` 不再是可以手写的标签，没有 reproduction 的已知缺陷以 `unverified` + `nextAction` 保留 owner。
- `browser`/`live`/`budget` 的 fault 契约已落地，但 V7/V8 之前没有 passing 检查，所以 `verify:negative` 不会执行这三条 lane 的实例。
- 本决策不触碰 `src/**`，没有产品行为或发布面变化。

## Testing

- [A1] `ctx.check` 名称成为场景内唯一、稳定的证据 ID；场景结果记录 `checks[]`，重名在 context 内失败 — `tests`：`tests/e2e/support/context.mjs`、`npm run test:e2e`、`npm test`
- [A2] `checks[].evidence` 的 `e2e:` 引用只接受 `e2e:<scenario>#<check>`；场景必须是 manifest 中的 keyless 场景，check 名必须在静态 ledger 中恰好出现一次；旧形式在守卫与 `check:self-test` 反例中变红 — `workflow`：`npm run check`、`npm run check:self-test`
- [A3] `checks[].env` 与 manifest 场景 `env` 一致；四条历史行迁到 `default` — `tests`：`npm run check`
- [A4] 13 条 `passing` 检查全部声明 `negativeControl`；8 个 unit 变异元测试与 5 条 e2e fault 由 `npm run verify:negative` 执行，故意破坏任一控制会让它红 — `workflow`：`npm run verify:negative`、`npm test`
- [A5] `npm run reproduce` 执行全部 active reproduction：证据通过且捕获细节含 `expectedFailure` 片段；证据开始失败时 runner 红 — `workflow`：`npm run reproduce`
- [A6] `tests/acceptance/evidence/release.json` 由 `scripts/evidence/verification-report.mjs` 生成，包含身份、命令、检查、负向控制、reproduction 与 summary — `tests`：`npm run evidence:record`、`tests/guards/evidence-gate.test.mjs`
- [A7] `npm run verify:evidence` 校验结构、精确引用、freshness 与 stale 规则；evidence-only 提交不失效，运行时/测试/catalog 改动失效；`npm run check` 跑结构部分 — `workflow`：`npm run verify:evidence`、`npm run check`
- [A8] `.github/workflows/release.yml` 在发布前运行 `npm run verify:evidence`；缺证据或过期证据让发布失败 — `ci-workflow`：`.github/workflows/release.yml`
- [A9] `verify-invariants` 依据报告重算状态并与目录比对；状态不一致红，`check:self-test` 有反例 — `tests`：`npm run check`、`npm run check:self-test`
- [A10] V2 的 fixture 锚点路径绑定缺口修复；错误路径/未知锚点在 `check:self-test` 中变红 — `tests`：`tests/guards/invariants.test.mjs`、`npm run check:self-test`
- [A11] `npm test`、`npm run test:coverage`、`npm run check`、`npm run check:self-test`、`npm run verify:negative`、`npm run reproduce`、`npm run verify:evidence` 通过；最终代码 HEAD 重新生成证据；没有 `src/**` 行为改动 — `tests`：结果文档 `docs/plan/v0.3/handoff/VERIFICATION_V3_RESULT.md`
