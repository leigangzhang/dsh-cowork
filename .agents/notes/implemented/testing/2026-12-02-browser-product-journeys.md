# Decision: 浏览器产品旅程

Status: implemented
Date: 2026-12-02
Class: testing

## Problem

浏览器 lane 已经能启动真实宿主和 Chromium、驱动右侧栏、统计 client TSX 覆盖并阻塞浏览器文件的覆盖门槛，但“用户在页面里能不能完成旅程”仍然不是不变量证据：

- **browser lane 没有命名检查。** `tests/browser/scenarios.mjs` 用 `assert` 断言，`browser-panel.mjs` 只输出覆盖摘要；一个浏览器 check 没有稳定名字，不能被 `tests/acceptance/invariants.json` 的 `browser:<scenario>#<check>` 引用，也不能进入 release 证据或 reproduction runner。
- **`ui` reach 的不变量没有浏览器证据。** `INV-UI-1`（任意主区会话处理收件箱卡片，L3）只有 keyless 四类请求和 seam reproduction；`INV-UI-2`（状态无需手动刷新，L7）的 `panel-live-refresh` 仍是 missing；`INV-FLOW-3` 的 `topic-archive-undo`（H11）在 V5 以 seam reproduction 存在，浏览器层没有检查。
- **关键交互没有命名断言。** 宽窄布局、键盘焦点、错误回滚、SSE/刷新恢复只在 scenario 断言里零散出现，无法回答“哪条不变量、哪条检查、失败时哪个名字红”。
- **浏览器证据没有进入 release 报告。** `verification-report.mjs` 只测 unit/seam/keyless-e2e/transcript；`invariant-checks.mjs` 的 `browser:` 引用直接返回“没有注册 runner”；browser 负向控制没有自己的 fault 注册表；`release.json` 没有 browser 行。
- **页面耗时没有作为证据保留。** overview/inbox 接口耗时、状态写入到 DOM 可见的刷新时间只在浏览器 lane 内部观察，没有成为可复核的 budget 输入（V8 需要它）。

## Decision

V7 把浏览器旅程变成命名检查与可复核证据，不修复产品行为（`src/**` 不动）。R4/R10/R11 的 UI 缺陷继续以 browser reproduction 固定，修复落地时删除 reproduction 并恢复同名 passing 检查。

### 1. 命名 check、静态 ledger 与 manifest

`tests/browser/support/checks.mjs` 拥有浏览器检查契约：

- `check(name, condition, detail)` 记录一条命名检查；`condition` 可以是布尔、Promise 或 thunk，thunk 内抛出的断言错误仍让该检查失败并把消息留在 `detail`。同一次运行内重复名字是硬错误。
- `beginCheckRun`/`finishCheckRun` 把一次场景运行的检查与计时样本封成一个记录；`recordTiming` 只接受非负有限数值；`mergedTimings` 按指标合并样本。
- `scenarioCheckNames(source)` 只认 `check('…')`/`check("…")` 的字符串字面量。变量、模板字面量等动态名、同模块重名都是守卫问题（注释先被剥离，注释掉的调用不算声明）。
- `scenarioCheckLedger({ scenarios, readText })` 按 manifest 的 `module` 扫描每个场景；`checkNameProblems` 比较静态声明与执行记录，缺一或多一都红。
- `browserManifestProblems(manifest, ledger)` 校验格式版本、全局 `env`、场景 id 唯一、模块路径、phase、非空 `journeys` 与至少一条命名检查。`npm run check` 通过 `tools/verify-invariants.mjs` 调用它，不必启动宿主或 Chromium。

`tests/browser/manifest.json` 是证据元数据唯一来源：每个场景声明 `id`、`module`、`phase`（`before-reload`/`after-reload`）、`env: browser`、`journeys`、`summary`、`covers`。当前场景为 `panel-topic`、`panel-layout`、`panel-inbox`、`panel-refresh`、`topic-archive`、`work-item-session`、`work-item-core`、`work-item-edit`、`work-item-viewer`、`panel-filter`（reload 前）与 `panel-recovery`（reload 后）；work-item 的四个模块按原顺序执行，单文件保持在 50 KiB 读取上限附近。

`tests/browser/scenarios.mjs` 是静态注册表，只拥有 `BROWSER_SCENARIO_RUNNERS`（manifest id → 运行函数）并 re-export `engageSession`；场景代码拆在 `tests/browser/scenarios/*.mjs`，跨模块页面助手在 `tests/browser/scenarios/shared.mjs`。`browser-panel.mjs` 在启动宿主前同时校验 manifest 与注册表：manifest 场景没有 runner、runner 没有 manifest 场景、静态 ledger 有动态/重名/空检查都是 lane 红。

### 2. 浏览器 lane

`scripts/evidence/browser-panel.mjs` 保持一次运行、一个 Chromium context、一个真实宿主：

- `--list` 打印 manifest 场景；`--scenario <id>` 只跑一个 reload 前场景；`--fault <id>` 只跑 fault 注册的场景并注入页面网络故障；`--json <path>` 写出机器可读的 run 记录。after-reload 场景依赖 reload 前的会话状态，单独 `--scenario` 会明确拒绝，不做假的重现。
- 每次运行都写 `.dsh-cowork/browser/browser-<run>.json`：场景 id/phase、每条 check 的 name/passed/detail、页面错误、网络 4xx/5xx 行、耗时样本、真实宿主/Plugins 版本与 git 状态。失败仍保留 `browser-<run>/` 诊断目录。
- 命名检查在静态 ledger 或执行记录中缺一即红；页面错误使 lane 红；缺 `dsh`/Chromium 在 `DSH_BROWSER_STRICT=1` 下直接失败，绝不 skip 算绿。
- 全量运行的覆盖采集保持两阶段：reload 前场景跑完停一次覆盖、reload 后场景再收集；`coverage/client.json`、`coverage/browser.lcov` 与 layered gate 的身份绑定不变。targeted/fault 运行不写覆盖产物，避免覆盖证据被单场景运行覆盖。
- 耗时样本由 `panel-refresh` 场景写入 browser run 证据的 `overviewMs`/`inboxMs`（真实宿主上 3 次 HTTP 读）；`refreshMs` 只在观察到自动刷新时记录。当前产品不自动刷新，因此报告只有前两个指标，`panel-live-refresh` 以 reproduction 固定 L7，V8 的数字预算等 R11 落地后再定义。

### 3. 命名旅程

- **收件箱（`INV-UI-1`，L3）**：`panel-inbox` 的 `all four inbox request kinds are actionable from the master panel` 在真实 Chromium 中处理四类请求；另一个活动会话的卡片以该会话身份提交时，`an inbox card opened from another active session is refused with inbox/not-member` 记录 403 与卡片保持 pending 的当前行为（reproduction `inbox-actor-browser`，退出条件 R10）。
- **自动刷新（`INV-UI-2`，L7）**：`panel-refresh` 让 master 在同一项目的另一个活动会话主区写入收件箱状态，观察窗内可见卡片仍保持旧状态，而 API 已返回新状态；`the panel does not show another session change without a manual refresh` 以 `no auto refresh` 片段固定当前行为（reproduction `panel-live-refresh-browser`，退出条件 R11）。
- **归档/恢复（`INV-FLOW-3`，H11）**：`topic-archive` 用真实菜单归档一个仍带 `reviewing` 工作项的主题，MutationObserver 证明没有确认/撤销界面即完成一次 resolve 请求（reproduction `topic-archive-undo-browser`，片段 `no confirmation`，退出条件 R4）；同一场景的 `the resolved topic restores to its original group from the card menu` 证明恢复入口可用。
- **布局/键盘/错误/恢复**：`panel-layout`、`work-item`、`panel-recovery` 的命名检查覆盖宽窄侧栏、Tab/Enter/Escape 与焦点环、overview/inbox/detail 的错误提示与回滚、真实 reload 后的过滤器/工作项恢复、workspace 切换与空项目页面。每条都是一个稳定名字；不稳定或无法诚实构造的交互不进入证据。

### 4. 负向控制

`tests/browser/faults.mjs` 注册只发生在页面网络边界的 fault：`browser-inbox-resolve-500`（所有 inbox resolve 返回 500，四类检查必须红）与 `browser-topic-reopen-500`（reopen 返回 500，恢复检查必须红）。`browser-panel.mjs --fault <id>` 只跑该场景，命名检查失败时打印 `EXPECTED-FAILURE <scenario>:` 并非零退出；`scripts/evidence/negative-controls.mjs` 的 browser runner 要求非零退出且 marker 命中，否则该负控失败。`tools/invariant-checks.mjs` 校验 fault 已注册、场景在 browser manifest 中、`expectedFailure` 等于 fault 的 check 名、且该 check 名在该模块静态 ledger 中恰好出现一次。

### 5. 证据管道

- `tools/invariant-checks.mjs` 把 `browser:<scenario>#<check>` 解析到 browser manifest 与静态 ledger；browser 证据的 `env` 必须等于该场景声明的 `browser`；browser fault 走自己的注册表；reproduction 支持 `lane: browser`。新增 `ui` reach 规则：每个 `ui` 不变量至少要有一条 `browser:` check 或 reproduction。
- `tests/acceptance/reproductions/index.mjs` 新增 browser runner：读取一次 browser run 的 named check，细节必须包含 `expectedFailure`；`--browser-run <path>` 让 `evidence:record` 复用已经跑过的全量 run，避免第二次启动宿主与 Chromium。
- `scripts/evidence/verification-report.mjs` 在记录时跑一次 browser lane，把 browser passing 行写进 `release.json`；耗时样本只留在 browser run 证据（gitignored）与记录时的临时 run 中，不写进 `release.json`；测量构建保留 sourcemap（浏览器覆盖映射需要），最后再以 `DSH_COWORK_SOURCEMAP=0` 重建打包产物，使 `artifactSha256` 仍是发布工作流可复现的那个。
- `tests/acceptance/evidence/release.json` 在最终代码 HEAD 重录；状态由证据重算。

## Invariant impact

不新增、放宽或删除任何 `statement`，只补证据与 reproduction：

- **`INV-UI-1`**：新增 passing browser 检查 `inbox-four-kinds-browser`（fault `browser-inbox-resolve-500`）与 browser reproduction `inbox-actor-browser`（L3，退出条件 R10）。seam 检查与 reproduction 保留。
- **`INV-UI-2`**：`panel-live-refresh` 保持 missing 行（承诺没有 passing 证据），新增 browser reproduction `panel-live-refresh-browser`，状态由 unverified 重算为 violated（L7，owner R11）。
- **`INV-FLOW-3`**：新增 passing browser 检查 `topic-archive-restore-browser`（fault `browser-topic-reopen-500`）与 browser reproduction `topic-archive-undo-browser`（H11，退出条件 R4）。V5 的 seam reproduction 保留。
- **`INV-PERF-1`**：不改变 statement；browser lane 只提供 `overviewMs`/`inboxMs` 原始样本，target 与负控仍归 V8。
- 其余不变量不变；`holds` 仍只来自 `default` 证据，browser 环境是 `default` fidelity。

## Alternatives considered

**继续用 assert + 覆盖摘要作为浏览器证据。** 没有稳定 check 名就没有 `browser:<scenario>#<check>` 引用、没有负向控制、不能进入 release 报告。V7 以命名 check 取代摘要，断言仍作为 check 内部的失败明细保留。

**把浏览器断言塞进 keyless E2E。** keyless E2E 没有 DOM、没有真实 Chromium，`ui` 的焦点、布局、刷新和错误回滚证明不了；独立 browser lane 是唯一诚实通道。

**把 R4/R10/R11 的缺陷直接修掉让浏览器检查变绿。** 那是产品修复，不属于 V7。V7 只把当前错误行为登记为 reproduction，并让 runner 在修复落地时变红，提示删除 reproduction、恢复同名 passing 检查。

**用截图作为主要证据。** 截图不可 diff、不可门禁；V7 以命名 check + 外部状态为主，截图只在需要时作为辅助人工证据。

**为宽窄布局建立固定截图矩阵。** 现有 UI 评审规则按影响范围选择状态；V7 只保留命名检查与响应式断言，不引入第二套固定矩阵。

**复用一次全量 browser run 之外再为 reproduction 单独启动。** 会让 `evidence:record` 跑两次宿主与 Chromium，且两组证据可能来自不同构建。`--browser-run` 复用同一次 run，reproduction 与 passing 证据绑定同一份检查记录。

## Consequences

- 浏览器检查现在有稳定证据 id：`browser:<场景>#<检查>` 能静态解析、能进入 `release.json`、能被 `npm run reproduce` 执行；页面错误、动态/重复/未执行/未声明的 check 都使 lane 红。
- 每个 `ui` 不变量至少有一条浏览器证据；`INV-UI-1`、`INV-FLOW-3` 保持 violated（L3/H11 仍在），`INV-UI-2` 因 L7 的重现从 unverified 变为 violated。发版前这些高严重度项仍不允许放行。
- 负向控制限制在页面网络边界：不修改 `src/**`，不反转断言；两个 fault 各对应一条 catalog passing 检查。
- 单场景/故障运行不写覆盖产物，避免覆盖证据被单场景运行覆盖；全量运行仍然两阶段采集并绑定 layered gate 身份。
- `panel-live-refresh` 仍是当前错误行为的 reproduction，`refreshMs` 没有样本；R11 落地后删除该 reproduction、恢复 passing 检查，并由 V8 定义刷新预算。若 R11 一直不落地，V8 的刷新预算保持 blocked，而不是用接口耗时冒充刷新耗时。
- 浏览器 lane 仍然只在本地 heavy lane 运行（CI 没有 Chromium/`dsh`），这与 KI-50 一致；PR 的 heavy runner 负责它。
- 当前 check 粒度是“场景内可观察承诺”：既有场景函数整体成为一个命名 check，关键外部状态另有独立名字。单个断言仍保留在 check 内部作为失败明细；断言数量不等于 check 数量。

## Testing

- [A1] 命名 check ledger、manifest、静态守卫与 browser run JSON — `tests/browser/support/checks.mjs`、`tests/browser/manifest.json`、`tests/browser/checks.test.mjs`、`npm run check`（`browserManifestProblems` 与静态 ledger） — `tests`
- [A2] `inbox-actor-browser`、`panel-live-refresh-browser`、`topic-archive-undo-browser` 在真实宿主 + Chromium 上可执行，片段来自外部状态 — `tests/browser/scenarios/panel-inbox.mjs`、`panel-refresh.mjs`、`topic-archive.mjs`；`npm run reproduce` — `browser`
- [A3] 宽/窄布局、键盘焦点、错误回滚、刷新/重连各有一个命名 check — `tests/browser/scenarios/panel-layout.mjs`、`work-item.mjs`、`panel-recovery.mjs`；`npm run test:browser` — `browser`
- [A4] 每个新增 passing browser check 有已登记 fault，`npm run verify:negative` 全绿；browser reproduction 由 `npm run reproduce` 执行 — `tests/browser/faults.mjs`、`tests/acceptance/invariants.json` — `workflow`
- [A5] `ui` reach 的每个不变量至少一条 `browser:` 证据；`release.json` 包含 browser 行，`npm run verify:evidence` 通过 — `tests/acceptance/invariants.json`、`tests/acceptance/evidence/release.json`、`tools/invariant-checks.mjs` — `release-evidence`
- [A6] 页面错误、缺 Chromium、缺宿主、未命名 check 都使 lane 红；`DSH_BROWSER_STRICT=1` 下无 skip — `scripts/evidence/browser-panel.mjs`、`npm run test:browser` — `browser`
- [A7] `npm run build`、`npm run test:browser`、`npm run test:coverage:layered -- --base <verified-base>` 通过，页面错误为 0 — `npm run test:browser`、`npm run test:coverage:layered` — `tests`
- [A8] 结果文档、决策记录迁移与索引更新；`change-scope` 不含 `src/**` — `docs/plan/v0.3/handoff/VERIFICATION_V7_RESULT.md`、本文件、`npm run change-scope` — `plan-docs`
