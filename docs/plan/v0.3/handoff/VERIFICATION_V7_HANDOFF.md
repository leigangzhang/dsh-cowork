# V7 浏览器产品旅程交接

- 日期：2026-12-02
- 上级计划：[PLAN-V0.3](../PLAN.md)
- 决策记录：[2026-12-02-browser-product-journeys](../../../../.agents/notes/implemented/testing/2026-12-02-browser-product-journeys.md)
- 上一阶段：[V5 结果](./VERIFICATION_V5_RESULT.md) · [V5 决策](../../../../.agents/notes/implemented/testing/2026-12-02-core-product-journeys.md)
- 起始分支：`agent/verification-v6-v8-scaffold`（含本交接与 V6/V7/V8 提案）；执行时从它创建 `agent/verification-v7-browser`
- 基线：`main` `a687cda`（PR #108 合并后的最新 main）
- 产出：V7 代码与文档改动、`docs/plan/v0.3/handoff/VERIFICATION_V7_RESULT.md`、迁移到 `implemented/testing/` 的 V7 决策记录
- 并行关系：V7 与 [V6](./VERIFICATION_V6_HANDOFF.md)、[V8](./VERIFICATION_V8_HANDOFF.md) 可并行实现；三者串行审查与合并

本文件只拥有 V7 的执行顺序、文件边界、停点和检查；承诺与验收以[决策记录](../../../../.agents/notes/implemented/testing/2026-12-02-browser-product-journeys.md)为准，程序目标以 [PLAN-V0.3](../PLAN.md) V7 为准。

## 开始前

1. 拿到本分支后，确认提案与交接提交是当前 HEAD 的祖先；在它之上创建 `agent/verification-v7-browser`。
2. 阅读 [PLAN-V0.3](../PLAN.md) 的 V7、V3（证据与负控）、[V7 决策](../../../../.agents/notes/implemented/testing/2026-12-02-browser-product-journeys.md)、[V5 结果](./VERIFICATION_V5_RESULT.md)、[当前不变量目录](../../../../tests/acceptance/invariants.json)、[旅程目录](../../../../tests/acceptance/journeys.json)、[环境登记](../../../../tests/acceptance/environments.json)、[browser lane](../../../../scripts/evidence/browser-panel.mjs)、[浏览器场景](../../../../tests/browser/scenarios.mjs)、[浏览器 fixture](../../../../tests/browser/fixtures.mjs)、[browser 证据](../../../../scripts/evidence/browser-evidence.mjs)、[client 覆盖](../../../../scripts/evidence/client-coverage.mjs)、[layered coverage](../../../../scripts/evidence/coverage-layered.mjs)、[证据规则](../../../../tools/invariant-evidence.mjs)、[testing.md](../../../testing.md)、[UI 评审规则](../../../../.agents/skills/client-ui-review/references/review.md)、[client-ui-review skill](../../../../.agents/skills/client-ui-review/SKILL.md)。
3. 运行 `npm run change-scope -- --base a687cda` 与 `npm run gate-artifact -- --base a687cda`，确认起始分支只多了 V6/V7/V8 的提案与交接。
4. 确认本机有 `dsh` 与 Chromium：`node_modules/.bin/playwright install chromium` 只在确实缺浏览器时执行；缺任一依赖时按 blocked 报告，不以 skip 算绿。
5. 建立基线：`npm run build`、`npm run test:browser`、`npm run test:coverage:layered -- --base a687cda`；记录当前页面错误、场景数与覆盖摘要。
6. 起始状态：browser lane 使用 assert 与覆盖摘要，没有命名 check；`INV-UI-1` 有 seam reproduction `inbox-actor`；`INV-UI-2` 的 `panel-live-refresh` 是 missing；`INV-FLOW-3` 的 `topic-archive-undo` 是 seam reproduction（V5）。V7 不修复 `src/**`。

## 冻结的边界

### inScope

- `tests/browser/support/checks.mjs`（新增 check ledger）
- `tests/browser/manifest.json`（新增场景注册）
- `tests/browser/scenarios.mjs` 拆分为按旅程组织的场景模块（例如 `tests/browser/scenarios/*.mjs`）与静态注册表
- `tests/browser/fixtures.mjs`（仅新场景需要的 fixture/route 拦截）
- `tests/browser/faults.mjs`（新增 browser fault 注册表）
- `scripts/evidence/browser-panel.mjs`（命名 check、`--scenario`/`--fault`/`--json`/`--list`、耗时样本）
- `scripts/evidence/browser-evidence.mjs`、`scripts/evidence/client-coverage.mjs`、`scripts/evidence/coverage-layered.mjs`（仅证据/输出需要的接线）
- `scripts/evidence/verification-report.mjs`（browser lane 证据行）
- `scripts/evidence/negative-controls.mjs`（browser fault runner）
- `tests/acceptance/reproductions/index.mjs`（browser reproduction runner）
- `tests/acceptance/invariants.json`（browser checks/reproductions 与状态）
- `tests/acceptance/evidence/release.json`（最终 HEAD 重新生成）
- `tests/acceptance/journeys.json`（仅 J-PANEL 与 `ui` 旅程的 steps/outcomes 描述）
- `tools/invariant-checks.mjs`（`browser:` 引用解析、browser fault 注册表、browser reproduction）
- `tools/invariant-catalog.mjs`、`tools/invariant-catalog-selftest.mjs`、`tools/invariant-rules.mjs`、`tools/invariant-evidence.mjs`（仅 browser 证据需要的规则）
- `tests/guards/invariants.test.mjs`、`tests/guards/e2e-coverage.test.mjs`、`tests/guards/evidence-gate.test.mjs`、`tests/browser/*.test.mjs`
- `tools/workflow.json`（browser surface 的命令/文件）
- `scripts/evidence/dsh-host-session.mjs`、`tests/e2e/support/scripted-model.mjs`（仅在 browser 场景需要的 harness 接线）
- `docs/testing.md`、`docs/plan/v0.3/handoff/VERIFICATION_V7_RESULT.md`、`docs/plan/README.md`、`docs/README.md`
- 本交接（仅修正链接）

### outOfScope

- 所有 `src/**` 产品行为：R10（任意会话处理收件箱）、R11（面板自动刷新）、R4（归档确认/撤销）的修复不在 V7。
- V6 的恢复/并发场景与 V8 的 live/budget 目标；共享文件只改自己需要的行。
- 新增、删除或重命名不变量；改变任何 `statement`；重命名旅程 id。
- 改变 browser lane 的覆盖门槛（`tools/coverage-browser-floors.json`）；V7 只加证据，不降门槛。
- 固定截图矩阵或 UI 复刻历史。
- 把任何 reproduction 改成 passing，除非对应产品修复在同一 PR（V7 不包含）。

## 执行顺序

### 1. 命名 check 与场景注册

1. 新增 `tests/browser/support/checks.mjs`：`check(name, condition, detail)` 记录稳定名；重复名、非字面量名直接红；提供 `scenarioCheckNames(source)` 供 `npm run check` 静态校验。
2. 把 `tests/browser/scenarios.mjs` 的断言改成命名 check，按旅程拆成模块（至少 `panel-inbox`、`panel-refresh`、`topic-archive`、`panel-layout`、`panel-recovery`；work-item 场景可保留在一个模块），保留一个静态注册表。
3. 新增 `tests/browser/manifest.json`：场景 id、`env: browser`、`journeys`、`summary`、`covers`；`scripts/evidence/browser-panel.mjs` 读取它并支持 `--list`/`--scenario`。
4. `browser-panel.mjs` 输出 `browser-<run>.json`（场景、check name/passed/detail、页面错误、网络错误、耗时样本、覆盖摘要），并在 `--json <path>` 写同一结构；命名 check 不在静态 ledger 或没有执行时 lane 红。

### 2. 浏览器旅程

1. **收件箱（`INV-UI-1`，L3）**：在另一个活动会话的主区打开收件箱卡片并通过/回答；当前失败路径登记 browser reproduction `inbox-actor-browser`（片段来自页面错误或请求失败状态），退出条件 R10。master 主区的四类请求保留为 passing browser 检查。
2. **自动刷新（`INV-UI-2`，L7）**：另一个会话写主题/收件箱变化，等待当前主区无需手动刷新出现；能观察到则 passing `panel-live-refresh` 并记录 `refreshMs`；观察不到则 browser reproduction（片段来自 DOM 或接口状态）。
3. **归档/恢复（`INV-FLOW-3`，H11）**：点击归档带未合并工作项的主题；当前直接归档、无确认/撤销，登记 browser reproduction `topic-archive-undo-browser`（片段 `no confirmation`）；恢复入口回到活动主题的行为登记 passing check。
4. **布局/键盘/错误**：宽窄侧栏（620px 边界）、Tab/Enter/Escape、焦点保持、overview/inbox 500/缺失数据/竞态的错误提示与回滚；每条一个命名 check，按真实观察登记 passing 或 reproduction/blocked。
5. **刷新/重连**：页面刷新、SSE 断线重连、会话切换后的状态恢复；等待选择器/响应，不使用固定 sleep。

### 3. 负向控制

1. 新增 `tests/browser/faults.mjs`：只在页面网络/宿主边界注入（overview 500、inbox 缺数据、并发写竞态、按键/焦点错误），不改 `src/**`。
2. `browser-panel.mjs --fault <id>` 只跑注册的场景，命名的 check 必须失败并打印 `EXPECTED-FAILURE <scenario>:`；`negative-controls.mjs` 增加 browser runner。
3. 每个新增 passing browser check 在目录中声明 `kind: fault` 的 `negativeControl`，`expectedFailure` 等于 fault 的 check 名；`tools/invariant-checks.mjs` 用 browser 注册表校验。

### 4. 证据管道

1. `tools/invariant-checks.mjs`：`browser:<scenario>#<check>` 解析到浏览器 check ledger；`env` 必须等于 manifest 的 `browser`；fault 用 browser 注册表；reproduction 支持 `lane: browser`。
2. `tests/acceptance/reproductions/index.mjs`：新增 browser runner，复用一次 browser run 的 check 结果并匹配 `expectedFailure`。
3. `scripts/evidence/verification-report.mjs`：运行 browser lane（或复用 layered 的同一 artifact 记录），把命名 check 写入 `release.json`；`verify:evidence` 结构与新鲜度规则不变。
4. `tests/acceptance/invariants.json`：`INV-UI-1`、`INV-UI-2`、`INV-FLOW-3` 增加 browser checks/reproductions；`ui` reach 的每个不变量至少一条 `browser:` 证据；状态由证据重算。
5. 把 `overviewMs`、`inboxMs`、`refreshMs` 样本写入 browser 证据；target/负控归 V8，V7 不定义第二套预算。

### 5. 证据、文档与收口

1. `npm run evidence:record` 在最终代码 HEAD 重录 `release.json`；状态由证据重算。
2. 写 `docs/plan/v0.3/handoff/VERIFICATION_V7_RESULT.md`：实际改动、命令与结果、未运行项、browser check/reproduction 覆盖、页面错误与耗时样本、对 V8/V9 的影响、回滚、范围增量。
3. 在 `docs/plan/README.md` 与 `docs/README.md` 登记 V7；把 V7 提案移入 `implemented/testing/` 并按 implemented 骨架改写。
4. 由独立 reviewer 在最终 HEAD 评审；V7 触碰 `tests/browser/**`、`scripts/evidence/**`、`tools/**`、`tests/acceptance/**`，按高敏感规则处理：检查全绿后停下等待用户批准，不自动合并。

## 并行与合并协议

- V6、V7、V8 各自一个分支、一个 PR；实现可并行，审查与合并串行。
- 共享文件（`tests/acceptance/invariants.json`、`evidence/release.json`、`tests/e2e/manifest.json`、`tools/invariant-*.mjs`、`tools/workflow.json`、`scripts/evidence/verification-report.mjs`、`docs/plan/README.md`、`docs/README.md`）只改自己需要的行。
- 后合并者在最新 main 上 rebase，重跑受影响 lane，用最终代码 HEAD 重录 `release.json`；浏览器 lane 必须在新 HEAD 重跑并保留页面错误为 0 的证据。
- V8 的刷新预算依赖 V7 的 `refreshMs` 样本；如果 V8 先合并，V7 合并后要触发 V8 的 blocked 预算检查重评（或由 V8 owner 更新 exit condition）。

## 验收映射

- 提案 A1：check ledger、manifest、静态守卫与 browser run JSON。
- 提案 A2：inbox/refresh/archive 三条 browser 证据（passing 或 reproduction）。
- 提案 A3：布局/键盘/错误/刷新/重连的命名 check。
- 提案 A4：browser fault 与负控、`verify:negative`。
- 提案 A5：`ui` reach 不变量证据、release browser 行、`verify:evidence`。
- 提案 A6：页面错误/缺依赖/未命名 check 红、strict 无 skip。
- 提案 A7：build、test:browser、layered 通过、页面错误 0。
- 提案 A8：结果文档、决策迁移、索引更新、独立评审。

## 检查

至少运行并记录：

```sh
npm run change-scope -- --base a687cda
npm run check
npm run check:self-test
npm test
npm run test:coverage
npm run test:browser
npm run test:coverage:layered -- --base a687cda
npm run check:clean
npm run verify:negative
npm run reproduce
npm run test:e2e
npm run transcripts:check
npm run evidence:record
npm run verify:evidence
npm run typecheck
npm run build
npm run test:host-smoke
npm run fallow:health
npm run fallow:audit -- --base a687cda
```

本步骤改到 `tests/browser/**`、`scripts/evidence/**`、`tools/**`、`tests/acceptance/**` 与 `docs/**`；PR 的 heavy lane 还会运行 browser、layered coverage 与 host-bash。缺 `dsh`/Chromium 或页面错误非零时按停点处理，不通过重试或 skip 变绿。

## 停点

- 缺 `dsh` 或 Chromium：登记 blocked + 退出条件，不 skip；先修宿主或执行 `npx playwright install chromium`。
- 浏览器检查必须修改 `src/client/**` 才能通过：停下登记 reproduction/KI，产品修复留给 R10/R11/R4，不在 V7 改产品。
- 某些交互（焦点、竞态、错误回滚）无法稳定构造：保留已稳定的命名检查，其余登记 blocked + 理由，不伪造；最多 2–3 轮修复，避免 flake 循环。
- `browser:` 引用需要新增 schema/跨目录数据，导致 V4–V6 的既有规则大面积改动：停下汇报，先改提案再扩大范围。
- 页面错误、未命名 check、重复 check 名无法消除：lane 红，不降低门槛或删除断言。
- 与 V6/V8 共享文件的冲突需要改它们的规则/证据：停下协调，不静默改写。
- 门禁在如实证据下无法通过，或需要改动 `src/` 才能过：停下汇报，不绕过。

## 交付

1. 结果文档与决策记录迁移，按 V1–V6 的同一流程。
2. 独立 reviewer 在最终 HEAD 评审；实现者不自行终审。
3. PR 描述按 [pr-description](../../../../.agents/skills/pr-description/SKILL.md) 写清浏览器/旅程/检查覆盖、页面错误与耗时样本、负控与 reproduction、release 接入与未运行项。
4. V7 属高敏感步骤：检查全绿后停下等待用户批准，不自动合并。
