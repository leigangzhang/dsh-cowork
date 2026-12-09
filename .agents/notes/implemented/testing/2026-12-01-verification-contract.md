# Decision: 建立可执行的不变量验证契约

Status: implemented
Date: 2026-12-01
Class: testing

## Problem

仓库已经有 [不变量目录](../../../../tests/acceptance/invariants.json) 和目录守卫，但它们仍是一个结构性文档和一个测试文件，而不是后续验证工作的执行契约：

- `npm run check` 不运行目录规则；文档或决策记录改动可以在目录不一致时通过 `check`。
- 目录没有 `severity`、`decisions`、`journeys` 和 `reach`；无法从承诺推导必测 lane，也无法从产品路径反查受影响的不变量。
- 当前状态有自相矛盾：`INV-SAFE-1` 是 `holds`，但同一不变量下 `merge-cross-process` 仍是 `missing`；`INV-PERF-1` 的 owner 是 `KI`，没有负责提案和数字目标。
- `failing-expected` 同时被当作“当前行为”和“承诺证据”，无法区分“检查证明承诺成立”和“检查复现承诺被违反”。
- 决策记录模板没有不变量影响字段；一个行为提案可以不说明它新增、改变或移除了哪条产品承诺。
- E2E 证据目前只引用场景 id，不能证明某个具体断言真的执行过；这部分由后续证据生命周期步骤解决，但契约必须先能承载精确检查。

## Decision

验证契约现在是可执行数据，由 `npm run check` 和 `npm run check:self-test` 运行。

### 1. 不变量目录 v2

[tests/acceptance/invariants.json](../../../../tests/acceptance/invariants.json) 是 `formatVersion: 2`，保留 14 个稳定 ID。每条不变量包含 `id`、`statement`、`rationale`、`severity`、`owner`、`decisions`、`sources`、`journeys`、`reach`、`status`、`checks`、`reproductions`；`unverified` 另有 `nextAction`。

- `severity` 取 `critical | high | medium | low`。
- `owner` 是 `R<n>` 或 `V<n>` 提案/工作项，不再允许笼统的 `KI`。
- `reach` 取 `state | external-boundary | user-flow | cross-process | ui | model | nonfunctional` 的组合，记录该承诺需要哪些证据通道。
- `checks[].state` 只允许 `passing | missing | blocked`；`passing` 必须带可解析证据，`missing`/`blocked` 不得带证据。
- `reproductions` 保存当前已知违反承诺的可复现证据，不属于 `passing` 检查；`merge-main-refused` 与 `route-last-route-fallback` 两个守护旧设计的既有用例登记在这里。
- `status` 与检查方向一致：`holds` 要求每条检查 `passing` 且没有 reproduction；存在 reproduction 必须 `violated`；每条检查都 `passing` 且无 reproduction 时必须 `holds`；`unverified` 必须给出 `nextAction` 和至少一条 `missing`/`blocked` 检查。
- `INV-SAFE-1` 改为 `unverified`，owner 为 R5/R9，`nextAction` 指向 KI-26 的跨进程检查；`INV-PERF-1` 的 owner 改为 `V8`，`KI-76` 只作为已知问题来源。

### 2. 用户旅程目录

[tests/acceptance/journeys.json](../../../../tests/acceptance/journeys.json) 是 `formatVersion: 2`。每条旅程记录 `id`、`title`、`actors`、`preconditions`、`steps`、`outcomes`、`invariants`、`paths`、`requiredEnvs`、`source`。`paths` 是 `src/` 下的显式 glob，禁止覆盖全部源码的 catch-all；展开后每个产品源文件至少属于一条旅程。旅程与不变量双向引用必须互相成立。

### 3. 静态守卫

[tools/invariant-catalog.mjs](../../../../tools/invariant-catalog.mjs) 保存入口和不变量/状态/记录规则；[tools/invariant-checks.mjs](../../../../tools/invariant-checks.mjs)、[tools/invariant-journeys.mjs](../../../../tools/invariant-journeys.mjs)、[tools/invariant-rules.mjs](../../../../tools/invariant-rules.mjs) 保存证据、旅程与共享纯规则，拆分使每个文件保持在单次读取上限内。[tools/verify-invariants.mjs](../../../../tools/verify-invariants.mjs) 负责读文件、打印 `PASS`/`FAIL`/`NOTE legacy-evidence` 和退出码。`npm run check` 在文档规则之后运行它；`npm run check:self-test` 为每条规则提供一个合成反例。旧的 `tests/guards/invariants.test.mjs` 改为测试这些纯函数，并对真实目录跑一次绿灯。

### 4. 决策记录接入

proposed/implemented 模板在 `## Proposal` / `## Decision` 之后、`## Alternatives considered` 之前要求 `## Invariant impact`。守卫解析 `.agents/notes/{proposed,implemented,rejected}/` 中所有 `INV-*` 引用，引用未定义的不变量即红；带该小节的记录必须列出不变量 ID，或用一句话说明不改变产品承诺。

### 5. 旧计划的边界

[docs/plan/v0.3/handoff/REDESIGN_HANDOFF.md](../../../../docs/plan/v0.3/handoff/REDESIGN_HANDOFF.md) 顶部保留 superseded 指针：F、R1 不再执行，R2–R13 暂停到按 [PLAN-V0.3](../../../../docs/plan/v0.3/PLAN.md) 重新基线化。旧提案正文和 draft 不合并且不重写。

## Invariant impact

本决策改变的是验证契约本身，不改变任何产品承诺。它新增 `severity`、`owner`、`decisions`、`journeys`、`reach`、`reproductions` 字段、状态一致性规则和决策记录的 `## Invariant impact` 要求；对 `INV-SAFE-1` 与 `INV-PERF-1` 只修正状态表达与 owner，不改变 statement，不新增、放宽或删除用户可见能力。

## Alternatives considered

**继续使用当前目录，只补文档说明。** 当前问题不是说明不足，而是 `check` 不执行目录规则、状态可以和检查矛盾、决策记录不引用不变量；再写一段说明不会让任何错误变红。

**现在就实现完整 V2–V9。** 会把环境、证据、negative controls、browser、live、release gate 和产品修复混进一个超大 PR，无法独立评审或回滚，也会让第一个步骤在没有证据 schema 的情况下猜测后续结构。

**新建运行时 invariant registry。** 本项目的约束应落在测试、工具和发布门禁；DSH 已删除运行时 invariant registry 的经验说明，额外运行时机制会增加产品面但没有增加产品证据。

**一次性重写所有旧提案。** 旧提案正文是历史输入，复杂合并会引入未经复核的事实；本步骤只标记 superseded，未来提案执行时再按新模板补影响。

**保留框架提案作为独立文件。** 该框架由 V1–V9 全部落地，[V3 证据生命周期](2026-12-01-evidence-lifecycle-and-failure-proof.md)、[V4 接缝与 transcript](2026-12-01-seams-transcripts-state-models.md)、[V8 live 与预算](2026-12-02-live-model-and-budgets.md)、[V9 发布报告](../process/2026-12-02-release-report-and-enforcement.md) 分别承接其证据、接缝、预算与回流部分；继续保留 `proposed/testing/2026-11-30-invariant-first-verification.md` 会让读者把它当成未决提案。提案在 V0.6 S1（2026-12-09）删除，落地轨迹以 V1–V9 的记录与 [PLAN-V0.3](../../../../docs/plan/v0.3/PLAN.md) 为准。

## Consequences

- 14 个不变量 ID 保持稳定；每条都有 severity、owner、sources、journeys、reach 和 checks。
- `holds` 必须是机械事实；已知违反项保留 `violated` 和来源发现，无法稳定复现时改为 `unverified` 并给出 owner 与 `nextAction`。
- `failing-expected` 不再存在；当前错误行为只能出现在 `reproductions`，由 expected-failure runner 在 V3 管理。
- 旧的 `e2e:<scenario>` 场景级证据引用暂时保留，`verify-invariants` 每次运行都打印迁移清单；V3 前必须清零，新引用不允许新增。
- 环境登记仍是 `formatVersion: 1`，`reach` 到必测 lane 的推导、精确证据引用、negative control 执行和 release gate 属于 V2–V9。V1 完成的标准是“契约可执行”，不是“所有承诺已证明”。
- 目录或旅程映射过宽会跑无关旅程，过窄会漏掉受影响路径；出现未被覆盖的产品源文件或连续两次映射错误时重估。
- 新行为提案多写一节 `## Invariant impact`；确实不影响产品承诺时允许一行说明原因。

## Testing

- [A1] 目录为 formatVersion 2，14 个 ID 全部保留，每条都有 severity、owner、decisions、sources、journeys、reach — `tests`
- [A2] `journeys.json` 存在；旅程与不变量双向解析；每个 `src/**` 产品源文件被至少一条旅程路径覆盖 — `tests`
- [A3] 目录中没有 `failing-expected`；`INV-SAFE-1` 不在 `holds` 下携带 missing 检查；`INV-PERF-1` 的 owner 是 `V8` — `tests`
- [A4] `tools/invariant-catalog.mjs` 与 `tools/verify-invariants.mjs` 存在；`npm run check` 运行契约守卫；`npm run check:self-test` 每条规则有合成反例 — `workflow`
- [A5] 两个决策模板包含 `## Invariant impact`；引用不存在的不变量 ID 时守卫变红 — `decisions`
- [A6] `REDESIGN_HANDOFF.md` 标记 F/R1 superseded、R2–R13 paused；handoff 索引登记 PLAN-V0.3、V1 交接与 V1 结果 — `plan-docs`
- [A7] `docs/testing.md` 描述 v2 契约与 `verify-invariants` 入口；PLAN-V0.3 可被发现、分类和发布 — `publication`
- [A8] `npm test`、`npm run test:coverage`、`npm run check`、`npm run check:self-test` 通过；没有 `src/` 行为改动 — `tests`
