# Proposal: 浏览器产品旅程

Status: proposed
Date: 2026-12-02
Class: testing

## Problem

浏览器 lane 已经能启动真实宿主和 Chromium、驱动右侧栏、统计 client TSX 覆盖并阻塞浏览器文件的覆盖门槛，但“用户在页面里能不能完成旅程”仍然不是不变量证据：

- **browser lane 没有命名检查。** `tests/browser/scenarios.mjs` 用 `assert` 断言，`browser-panel.mjs` 只输出覆盖摘要；一个浏览器 check 没有稳定名字，不能被 `tests/acceptance/invariants.json` 的 `browser:<scenario>#<check>` 引用，也不能进入 release 证据或 reproduction runner。
- **`ui` reach 的不变量没有浏览器证据。** `INV-UI-1`（任意主区会话处理收件箱卡片，L3）只有 keyless 四类请求和 seam reproduction；`INV-UI-2`（状态无需手动刷新，L7）的 `panel-live-refresh` 仍是 missing；`INV-FLOW-3` 的 `topic-archive-undo`（H11）在 V5 以 seam reproduction 存在，浏览器层没有检查。V5 明确把浏览器视觉确认留给 V7。
- **关键交互没有命名断言。** 宽窄布局、键盘焦点、错误回滚、SSE/刷新恢复只在 scenario 断言里零散出现，无法回答“哪条不变量、哪条检查、失败时哪个名字红”。
- **浏览器证据没有进入 release 报告。** `verification-report.mjs` 只测 unit/seam/keyless-e2e/transcript；`invariant-checks.mjs` 的 `browser:` 引用直接返回“没有注册 runner”；browser 负向控制没有自己的 fault 注册表；`release.json` 没有 browser 行。
- **页面耗时没有作为证据保留。** overview/inbox 接口耗时、状态写入到 DOM 可见的刷新时间只在浏览器 lane 内部观察，没有成为可复核的 budget 输入（V8 需要它）。

## Proposal

V7 把浏览器旅程变成命名检查与可复核证据，不修复产品行为（`src/**` 不动）。R10/R11/R4 的 UI 缺陷继续以 browser reproduction 固定，修复落地时删除 reproduction 并恢复同名 passing 检查。

### 1. 浏览器 check ledger 与场景注册

- 新增 `tests/browser/support/checks.mjs`（或等价模块）：`check(name, condition, detail)` 记录稳定 check 名，重复名或动态名直接红；源扫描从 scenario 模块读取字面量 check 名，供 `npm run check` 静态校验。
- `tests/browser/manifest.json` 声明每个浏览器场景的 `id`、`env: browser`、`journeys`、`summary` 与 `covers`；`tests/browser/scenarios.mjs` 拆成按旅程组织的模块（例如 `panel-inbox`、`panel-refresh`、`topic-archive`、`panel-layout`、`panel-recovery`），保留一个静态注册表。
- `scripts/evidence/browser-panel.mjs` 输出机器可读的 `browser-<run>.json`：场景 id、每个 check 的 name/passed/detail、页面错误、网络错误、耗时样本、client 覆盖摘要；`--scenario`、`--fault`、`--json` 与 `--list` 与 E2E lane 保持同样的用法。

### 2. 浏览器旅程

- **任意主区会话处理收件箱（`INV-UI-1`，L3）**：在另一个活动会话的主区视图打开收件箱卡片并点击通过/回答；当前以 `inbox/not-member` 失败，所以登记 browser reproduction `inbox-actor-browser`（片段来自页面错误文本或请求失败状态），退出条件 R10。四类请求在 master 主区的真实浏览器证据保留为 passing check。
- **状态自动出现（`INV-UI-2`，L7）**：在另一个会话写主题/收件箱变化，观察当前主区无需手动刷新在预算时间内出现；能观察到则登记 passing `panel-live-refresh` 并记录 `refreshMs` 样本，观察不到则登记 browser reproduction。不靠固定 sleep，等待 DOM 或响应状态。
- **归档/恢复（`INV-FLOW-3`，H11）**：点击归档带未合并工作项的主题；当前一次点击直接归档、没有确认或撤销入口，登记 browser reproduction `topic-archive-undo-browser`（片段 `no confirmation`）；R4/V7 后续补上确认/撤销时删除本行并恢复同名 browser passing 检查。恢复入口（已解决列表）本身能回到活动主题的行为登记 passing check。
- **布局、键盘与错误回滚**：宽/窄侧栏（宽度 ≥ 或小于 620px）、键盘 Tab/Enter/Escape、焦点不丢、路由 500/缺失数据/竞态下的错误提示与回滚，各登记稳定 check；这些是当前可用的行为，按真实观察登记 passing，不能通过的登记 reproduction 或 blocked。
- **刷新/重连**：页面刷新、SSE 断线重连、会话切换后的状态恢复；等待条件而不是 sleep。

### 3. 负向控制

- 新增 `tests/browser/faults.mjs`，fault 只在页面网络/宿主边界注入（例如 overview 500、inbox 缺数据、并发写竞态、按键/焦点错误），不改变 `src/**`，不反转断言。
- `browser-panel.mjs --fault <id>` 只跑 fault 注册的 scenario，命名的 check 必须失败；`scripts/evidence/negative-controls.mjs` 增加 browser fault runner。每个新增 passing browser check 都声明 `kind: fault` 的 `negativeControl`，`expectedFailure` 等于 fault 的 check 名。

### 4. 证据管道

- `tools/invariant-checks.mjs`：`browser:<scenario>#<check>` 解析到浏览器 check ledger；env 必须等于 manifest 的 `browser` 环境；fault 使用浏览器注册表；reproduction 支持 `lane: browser`。
- `scripts/evidence/verification-report.mjs`：运行一次 browser lane（或复用 `test:coverage:layered` 的同一 artifact 记录），把命名 check 写入 `release.json` 的 `checks[]`；`npm run verify:evidence` 的结构/新鲜度规则不变。
- `tests/acceptance/reproductions/index.mjs`：新增 browser runner，读取 browser run 的 check 结果并匹配 `expectedFailure` 片段。
- `tests/acceptance/invariants.json`：`INV-UI-1`、`INV-UI-2`、`INV-FLOW-3` 增加 browser checks/reproductions；`ui` reach 的每个不变量至少有一条 `browser:` 证据；状态由证据重算。
- 浏览器 lane 记录 `overviewMs`、`inboxMs`、`refreshMs` 的样本到 browser 证据；V8 定义 p50/p95、baseline/target 与负向控制，不把采样重复成第二套事实源。

### 5. 执行约束

- 一次运行复用同一个 Chromium context 与宿主；不重启浏览器来掩盖后端失败。
- 页面错误、缺 Chromium、缺宿主、未命名 check、重复 check 名都使 lane 红；`DSH_BROWSER_STRICT=1` 下不 skip。
- 失败/超时路径在 `finally` 中关闭页面、宿主与临时目录。
- 与 V6/V8 的共享文件（`tests/acceptance/invariants.json`、`manifest.json`、`release.json`、`tools/invariant-*.mjs`、`tools/workflow.json`）按“后合并者 rebase + 重跑受影响 lane + 最终 HEAD 重录”处理。

## Invariant impact

不新增、放宽或删除任何 `statement`；只补浏览器证据、reproduction 与证据管道：

- `INV-UI-1`：新增 browser passing 检查（master 主区四类请求）与 browser reproduction `inbox-actor-browser`（L3，R10）；seam reproduction 保留。
- `INV-UI-2`：`panel-live-refresh` 从 missing 变为 browser passing 或 browser reproduction（L7，R11）；新增刷新时延样本，供 V8 的 budget 使用。
- `INV-FLOW-3`：新增 browser reproduction `topic-archive-undo-browser`（H11，R4）与恢复入口的 browser passing 检查；V5 的 seam reproduction 保留。
- `INV-PERF-1`：不改变 statement；浏览器样本作为 V8 budget 的输入，V8 负责 target 与负控。
- 其余不变量不变；`holds` 仍只来自 `default` 证据，browser 环境是 `default` fidelity。

## Alternatives considered

**继续用 assert + 覆盖摘要作为浏览器证据。** 没有稳定 check 名就没有 `browser:<scenario>#<check>` 引用、没有负向控制、不能进入 release 报告；V7 必须先把 ledger 建起来。

**把浏览器断言塞进 keyless E2E。** keyless E2E 没有 DOM、没有真实 Chromium，`ui` 的焦点、布局、刷新和错误回滚证明不了；独立 browser lane 是唯一诚实通道。

**把 R10/R11/R4 的缺陷直接修掉让浏览器检查变绿。** 那是产品修复，属于 R10/R11/R4；V7 只把当前错误行为登记为 reproduction，修复落地后删除。

**用截图作为主要证据。** 截图不可 diff、不可门禁；V7 以命名 check + 外部状态为主，截图只在需要时作为辅助人工证据。

**为宽窄布局建立固定截图矩阵。** 现有 UI 评审规则按影响范围选择状态；V7 只需要命名 check 与响应式断言，不引入第二套固定矩阵。

## Acceptance criteria

- [A1] 浏览器 lane 输出命名 check ledger；静态守卫拒绝未命名/重名 check，`browser:<scenario>#<check>` 能解析到真实 check — `tests`
- [A2] `inbox-actor-browser`、`topic-archive-undo-browser`、`panel-live-refresh`（或 passing 版本）在真实宿主 + Chromium 上可执行，片段来自外部状态 — `tests`
- [A3] 宽/窄布局、键盘焦点、错误回滚、刷新/重连各有命名 check；不通过的行为登记 reproduction 或 blocked，不伪造 — `tests`
- [A4] 每个新增 passing browser check 有登记的 fault，`npm run verify:negative` 全绿；browser reproduction 由 `npm run reproduce` 执行 — `workflow`
- [A5] `ui` reach 的每个不变量至少有一条 `browser:` 证据；`release.json` 包含 browser 行，`npm run verify:evidence` 通过 — `tests`
- [A6] 页面错误、缺 Chromium、缺宿主、未命名 check 都使 lane 红；`DSH_BROWSER_STRICT=1` 下无 skip — `workflow`
- [A7] `npm run build`、`npm run test:browser`、`npm run test:coverage:layered -- --base <verified-base>` 通过，页面错误为 0 — `tests`
- [A8] 结果文档、决策记录迁移与索引更新；`change-scope` 不含 `src/**` — `plan-docs`

## Risks

- **浏览器 lane 脆弱。** 真实 Chromium 与宿主对时序敏感；只允许有界轮询与状态等待，失败时保留证据，不加重试或 sleep。
- **证据管道改动面大。** browser 引用、fault 注册表、reproduction runner 与 verification-report 要同时改；一部分没接上会让 `check` 或 `verify:evidence` 红，按 step 顺序落地。
- **页面耗时与 V8 重叠。** V7 只采集原始样本，V8 定义 target/负控；如果两边各自定义指标，会形成第二套事实源。
- **隐私与数据。** 浏览器 lane 只能用合成 fixture，不加载真实用户会话或本地数据。
- **共享文件冲突。** 与 V6/V8 并行时同一批 catalog/manifest/evidence 文件会被改；合并后重跑并重录。

## Delivery stages

1. **ledger 与场景注册**：check 帮助函数、manifest、browser run JSON、静态守卫 — 让浏览器检查有稳定名字。
2. **旅程覆盖**：inbox、refresh、archive、layout/keyboard/error、reload/reconnect — 让 UI 旅程可执行。
3. **负向控制与证据**：browser faults、negative runner、catalog 引用、verification-report/release 行、reproduction runner — 让浏览器证据进入门禁。
4. **耗时样本**：overview/inbox/refresh 样本写入 browser 证据供 V8 使用 — 让预算有输入。
5. **收口**：全套检查、状态重算、结果文档与索引 — 交付可合并的 V7 PR。
