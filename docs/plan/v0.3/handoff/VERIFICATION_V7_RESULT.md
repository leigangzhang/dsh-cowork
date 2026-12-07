# V7 浏览器产品旅程结果

- 日期：2026-12-02
- 决策记录：[2026-12-02-browser-product-journeys](../../../../.agents/notes/implemented/testing/2026-12-02-browser-product-journeys.md)
- 执行交接：[VERIFICATION_V7_HANDOFF.md](./VERIFICATION_V7_HANDOFF.md)
- 分支：`agent/verification-v7-browser`
- 基线：`main` `a687cda`；V6/V7/V8 脚手架 `bb2fe31`；V6（PR #109）先合并到 `d66534f`，本分支 rebase 后重跑受影响 lane 并重录证据
- 代码 HEAD：见 [release.json](../../../../tests/acceptance/evidence/release.json) 的 `headSha`（最终记录；其后只接受 evidence-only 路径的提交）

本文件只记录实际改动、实际运行的命令和结果，以及未运行项。契约内容以决策记录为准。

## 实际改动

### 命名检查与场景注册

- 新增 `tests/browser/support/checks.mjs`：`check`、`beginCheckRun`/`finishCheckRun`、`recordTiming`、`mergedTimings`、`scenarioCheckNames`、`scenarioCheckLedger`、`browserManifestProblems`、`checkNameProblems`。只认字符串字面量；动态名、同模块重名、静态声明未执行、执行记录未声明都红。
- 新增 `tests/browser/support/checks.test.mjs`：7 条 unit 断言覆盖扫描、manifest 校验、静态/执行比对、运行记录、错误路径。
- 新增 `tests/browser/manifest.json`：11 个场景（`panel-topic`、`panel-layout`、`panel-inbox`、`panel-refresh`、`topic-archive`、`work-item-session`、`work-item-core`、`work-item-edit`、`work-item-viewer`、`panel-filter` 为 reload 前，`panel-recovery` 为 reload 后），各声明 `module`/`phase`/`env: browser`/`journeys`/`summary`/`covers`。
- `tests/browser/scenarios.mjs` 从 4254 行的单文件改为静态注册表（manifest id → runner）；场景代码拆到 `tests/browser/scenarios/{shared,panel-topic,panel-layout,panel-inbox,panel-refresh,topic-archive,work-item-support,work-item-session,work-item-core,work-item-edit,work-item-viewer,panel-filter,panel-recovery}.mjs`。既有场景函数的顺序由四个 work-item 模块与 `panel-recovery` 的原始顺序保持。
- `scripts/evidence/browser-panel.mjs`：`--list`/`--scenario`/`--fault`/`--json`；每次运行写 `.dsh-cowork/browser/browser-<run>.json`（场景、命名 check、页面错误、网络 4xx/5xx、耗时样本、身份）；targeted/fault 运行不写覆盖产物；after-reload 场景拒绝单独 `--scenario`。
- 新增 `tests/browser/faults.mjs`：`browser-inbox-resolve-500`、`browser-topic-reopen-500`；`--fault` 只跑注册场景，命名 check 失败时打印 `EXPECTED-FAILURE <scenario>:` 并非零退出。

### 旅程与 fixture

- `tests/browser/fixtures.mjs`：新增 `archive`、`refresh`、`actor` 三个主题与 `req-browser-refresh`、`req-browser-actor`，归档主题在 index 中保留一个 `reviewing` 工作项；refresh/actor 各自独占一个 topic 的 authorization 指针，避免 one-pending-authorization 规则互相覆盖。
- `panel-inbox`：四类请求正向检查、失败读取回滚、note open、以及 L3 的 `inbox/not-member` browser reproduction。
- `panel-refresh`：另一个活动会话写入收件箱状态、当前主区在 3 秒观察窗内仍显示旧状态；在 browser run 文件中记录 `overviewMs`/`inboxMs` 各 3 个样本。
- `topic-archive`：H11 无确认归档一个带未合并工作项的主题（`no confirmation`），以及恢复入口的 passing 检查。
- `panel-layout`、四个 work-item 模块、`panel-recovery` 提供布局/键盘/错误/重载恢复的命名检查。

### 证据管道

- `tools/invariant-checks.mjs`：`browser:<scenario>#<check>` 解析、browser env 对齐、browser fault 注册表、`ui` reach 至少一条 `browser:` 证据。
- `tools/invariant-catalog.mjs` / `tools/verify-invariants.mjs`：browser manifest、静态 ledger、browser fault 输入；`npm run check` 校验 manifest 结构而不启动宿主。
- `tools/invariant-catalog-selftest.mjs`：新增 7 条 browser/ui/旅程反例（合成反例 105 → 112）。
- `tests/acceptance/reproductions/index.mjs`：browser runner；`--browser-run <path>` 复用一次全量 run；`tests/acceptance/support/cli.mjs` 增加该选项。
- `scripts/evidence/negative-controls.mjs`：browser fault runner（`EXPECTED-FAILURE` marker）。
- `scripts/evidence/verification-report.mjs`：记录时跑一次 browser lane，写入 browser passing 行与 reproduction 行；先以保留 sourcemap 的构建测量，再以 release 模式重建打包，`artifactSha256` 保持可复现。
- `tests/acceptance/invariants.json`：`INV-UI-1` 增 `inbox-four-kinds-browser` 与 `inbox-actor-browser`；`INV-UI-2` 增 `panel-live-refresh-browser`（状态重算 violated）；`INV-FLOW-3` 增 `topic-archive-restore-browser` 与 `topic-archive-undo-browser`。
- `tests/guards/invariants.test.mjs`、`tools/workflow.json`（browser/release-evidence surface）、`docs/testing.md` 同步。

## 检查证据

在最终代码 HEAD 生成证据；`release.json` 为唯一证据事实源。V6 合并后本分支 rebase 到 `d66534f`，重跑了受影响的 lane 并在 `ec14a93` 重录。

| 命令 | exitCode | 结果 |
|---|---|---|
| `npm run change-scope -- --base a687cda` | 0 | 52 个提交路径（相对 `a687cda`；相对当前 main 的 PR diff 为 40 个文件）；staged/unstaged/untracked 为空；没有 `src/**` |
| `npm run check` | 0 | conventions、project-rules、e2e-catalog、release-evidence、invariant-catalog 全绿 |
| `npm run check:self-test` | 0 | 112 条 invariant 反例；project-rules 45；document kinds 全绿 |
| `npm test` | 0 | 1957 tests，0 fail |
| `npm run test:coverage` | 0 | 163 个测试文件；owner 映射 102 文件，行覆盖 100.00%（37356/37356） |
| `npm run test:browser` | 0 | 11 个场景、38 条命名检查、页面错误 0；63 个 client 文件计入覆盖 |
| `npm run test:coverage:layered -- --base a687cda` | 0 | 163 个测试文件、140 个计数文件、行覆盖 99.71%（43882/44011），browser floors 全绿 |
| `npm run check:clean` | 0 | 无本地运行时数据的副本中约定脚本通过 |
| `npm run verify:negative` | 0 | 23 条负控 = 13 mutation + 8 keyless e2e fault + 2 browser fault |
| `npm run reproduce` | 0 | 22 条 active reproduction，含 3 条 browser reproduction |
| `npm run test:e2e` | 0 | 13 个 keyless 场景、235 checks |
| `npm run transcripts:check` | 0 | 3 个预设与快照一致（同一次记录中运行） |
| `npm run evidence:record` | 0 | 干净 HEAD 重录 `release.json`；23 checks / 22 reproductions；summary 0 holds / 11 violated / 3 unverified |
| `npm run verify:evidence` | 0 | 证据绑定当前 HEAD、catalog 与 tarball（`50d90f5`） |
| `npm run typecheck` | 0 | 无 `src/**` 改动，类型检查通过 |
| `npm run build` | 0 | 测量构建保留 sourcemap；记录末尾以 `DSH_COWORK_SOURCEMAP=0` 重建并打包 |
| `npm run test:host-smoke` | 0 | 5/5 checks，plugin dsh-project-cowork@0.2.1 |
| `npm run fallow:health` | 0 | 与 baseline 相比 0 条新发现 |
| `npm run fallow:audit -- --base a687cda` | 0 | 0 introduced / 0 worsened complexity；dead code 0 |

## 浏览器检查与负控覆盖

- 命名 check：11 个场景共 38 条（`browser-<run>.json`）：panel-topic 3、panel-layout 1、panel-inbox 4、panel-refresh 1、topic-archive 2、work-item-session 5、work-item-core 4、work-item-edit 7、work-item-viewer 6、panel-filter 1、panel-recovery 4。
- passing browser 检查与负控：`inbox-four-kinds-browser` → `browser-inbox-resolve-500`；`topic-archive-restore-browser` → `browser-topic-reopen-500`。
- browser reproduction：`inbox-actor-browser`（`inbox/not-member`）、`panel-live-refresh-browser`（`no auto refresh`）、`topic-archive-undo-browser`（`no confirmation`）。
- 页面错误：0（全量运行在 `DSH_BROWSER_STRICT=1` 下断言）；网络 4xx/5xx 70 行来自场景自带的错误注入与 fault，不是 lane 失败。
- 耗时样本：`overviewMs` [4,4,5]、`inboxMs` [5,4,5]（rebase 后严格运行的 3 个样本）；`refreshMs` 未观察到，因 L7 仍成立。

## 与提案/交接的偏差

1. **场景拆分比交接的最小清单更细。** 交接要求至少 `panel-inbox`、`panel-refresh`、`topic-archive`、`panel-layout`、`panel-recovery`；过滤器设置在 reload 前必须最后运行，拆成 `panel-filter`；work-item 的场景按原顺序拆成 `work-item-session`/`-core`/`-edit`/`-viewer` 四个模块，保持单文件在 50 KiB 读取上限附近。
2. **`panel-live-refresh` 以 reproduction 落地。** 真实 Chromium 在 3 秒观察窗内看不到另一个活动会话写入的状态变化；R11 落地后删除 reproduction 并恢复同名 passing 检查。因此 `refreshMs` 没有样本，V8 的刷新预算继续 blocked。
3. **check 粒度是场景内可观察承诺。** 既有场景函数整体成为一个命名 check，关键外部状态另有独立名字；断言保留在 check 内部作为失败明细，没有为每条 `assert` 造一个名字。
4. **measurement build 与 release build 分开。** 浏览器覆盖映射需要 `lib/client.js.map`，而 release 构建显式不生成 sourcemap；记录时先以默认构建跑全部 lane，最后以 `DSH_COWORK_SOURCEMAP=0` 重建并打包，`verify:evidence` 仍绑定当前树可复现的 artifact。
5. **after-reload 场景不能单独 `--scenario`。** 它们读取 reload 前的 sessionStorage/chain 状态；lane 对这种调用给出明确错误而不是假的重现。

## 未运行项

- 真实 GitHub heavy runner：本地以同一组命令验证，remote heavy lane 未在本机触发。
- `npm run test:e2e:live`、`npm run test:e2e:bash`、`npm run test:budget`：live/bash 是 observational 或需要 `DEEPSEEK_API_KEY` / bash sandbox；budget 属于 V8。
- release tag 发布路径：本地只验证 `verify:evidence` 与 release 模式重建。

## 对 V8/V9 的影响

- V8：`overviewMs`/`inboxMs` 样本只在 browser run 文件（gitignored）与记录时的临时 run 中，**没有**写进 `release.json`（`budgets` 仍为 null）；V8 需要时应在自己的 budget lane 重测。`refreshMs` 为空，R11 修复后才能定义刷新预算。`panel-live-refresh` 的 reproduction 是 V8 blocked 预算的退出条件。
- V9：`ui` reach 规则与 browser 证据解析已进入 `tools/invariant-checks.mjs`，发布报告可直接复用同一 named check 与 fault。

## 回滚

- 单个工作流分支：revert V7 的代码提交即可；没有 `src/**` 行为改动或数据迁移。
- 若只回滚浏览器证据：删除 `tests/browser/**`、`scripts/evidence/browser-panel.mjs` 的 V7 改动、browser 目录行与三条 browser reproduction，并重录 `release.json`；`npm run check` 会因缺失 browser 证据先红，必须同时还原目录。
- 只回滚 `release.json` 或状态重算会让 `npm run check` 红：必须同时还原目录、规则与报告生成器。
