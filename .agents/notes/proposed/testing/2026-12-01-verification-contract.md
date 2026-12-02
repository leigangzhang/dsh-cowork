# Proposal: 建立可执行的不变量验证契约

Status: proposed
Date: 2026-12-01
Class: testing

## Problem

仓库已经有 [不变量目录](../../../../tests/acceptance/invariants.json) 和 [目录守卫](../../../../tests/guards/invariants.test.mjs)，但它们仍是一个结构性文档和一个测试文件，而不是后续验证工作的执行契约：

- `npm run check` 不运行不变量目录守卫；文档或决策记录改动可以在目录不一致时通过 `check`。
- 目录没有 `severity`、`decisions`、`journeys` 和 `reach`；无法从承诺推导必测 lane，也无法从产品路径反查受影响的不变量。
- 当前状态有自相矛盾：`INV-SAFE-1` 是 `holds`，但同一不变量下 `merge-cross-process` 仍是 `missing`；`INV-PERF-1` 的 owner 是 `KI`，没有负责提案和数字目标。
- `failing-expected` 同时被当作“当前行为”和“承诺证据”，无法区分“检查证明承诺成立”和“检查复现承诺被违反”。
- 决策记录模板没有不变量影响字段；一个行为提案可以不说明它新增、改变或移除了哪条产品承诺。
- E2E 证据目前只引用场景 id，不能证明某个具体断言真的执行过；这部分由后续证据生命周期步骤解决，但 V1 必须先把目录升级为能承载精确检查的结构。

如果继续把目录当静态文档，后续 V2–V9 会重新落入“测试很多、承诺与证据没有一一对应”的旧问题。

## Proposal

把 [PLAN-V0.3](../../../../docs/PLAN-V0.3.md) 的 V1 落成可执行的验证契约。本提案只改变验证数据、守卫和文档结构，不改变产品行为，也不修复任何现有缺陷。

1. **升级目录格式为 v2。**
   - 每条不变量增加 `severity`、`decisions`、`journeys`、`reach`、`reproductions`。
   - `reach` 取 `state | external-boundary | user-flow | cross-process | ui | model | nonfunctional` 的组合；守卫据此推导必测 lane。
   - `checks[].state` 只允许 `passing | missing | blocked`；删除 `failing-expected`。
   - 现有 14 个不变量 ID 保持稳定，不重命名、不合并。
2. **新增用户旅程目录 `tests/acceptance/journeys.json`。**
   - 每条旅程记录 `id`、`title`、`actors`、`preconditions`、`steps`、`outcomes`、`invariants`、`paths`、`requiredEnvs`、`source`。
   - `paths` 使用明确 glob 覆盖现有 `src/**` 产品区域；守卫展开后拒绝任何没有旅程归属的源文件。
   - 旅程只描述可验证路径，不复制 PLAN 的产品范围定义。
3. **抽取静态守卫。**
   - 新增 `tools/invariant-catalog.mjs`，提供纯校验函数。
   - 新增 `tools/verify-invariants.mjs`，执行目录、旅程、决策影响、finding 引用和状态一致性检查。
   - `npm run check` 运行静态守卫；`npm run check:self-test` 为每条规则提供合成分反例。
   - 现有 `tests/guards/invariants.test.mjs` 改为测试这些纯函数，不再自己维护一套独立规则。
4. **修复当前契约矛盾。**
   - `INV-SAFE-1` 不得以 `holds` 携带 `missing` 的 `merge-cross-process`；将其状态改为 `unverified`，或把跨进程合并拆成独立不变量并保留 `KI-26`。
   - `INV-PERF-1` 的 owner 改为负责预算步骤的 `V8`，`KI-76` 作为已知问题来源保留。
   - `route-last-route-fallback`、`merge-main-refused` 等“当前错误行为”迁移为 `reproductions`；`failing-expected` 不再出现在 `checks`。
   - 旧 E2E 场景级引用暂时登记为 legacy，并生成 V3 迁移清单；不得新增 legacy 引用。
5. **把决策记录接入契约。**
   - `proposed/TEMPLATE.md` 与 `implemented/TEMPLATE.md` 增加 `## Invariant impact`。
   - 行为变更提案必须列出新增、修改、移除或不涉及的不变量；implemented 记录在 `## Testing` 中引用检查 id 和真实命令。
   - 守卫校验决策记录中引用的不变量 id 存在；纯内部或文档改动必须写明“不改变产品承诺”的理由。
6. **更新执行交接。**
   - `docs/handoff/REDESIGN_HANDOFF.md` 只增加 superseded 指针：F/R1 不再执行，R2–R13 暂停到重新基线化；不重写旧提案正文。
   - `docs/handoff/README.md` 登记 PLAN-V0.3 和 V1 交接。
   - `docs/testing.md`、`docs/README.md`、`docs/AGENTS.md`、`docs/publish.json`、`docs/kinds.json` 同步新 plan 和契约入口。
7. **明确非目标。**
   - 不修改 `src/` 产品行为。
   - 不实现 V2–V9 的环境、精确证据、negative controls、browser、live 或 release gate。
   - 不合并旧 F/R1 draft 或分支。

## Invariant impact

本提案改变的是验证契约本身，不改变任何产品承诺：

- Adds: 无产品不变量。
- Changes: 目录 v2 字段和 `INV-SAFE-1` / `INV-PERF-1` 的状态表达；这是证据和所有权的修正，不是产品行为变更。
- Removes: `checks[].state: failing-expected` 这一错误表示；相应行为转入 `reproductions`。
- None: 不新增、放宽或删除用户可见能力。

## Alternatives considered

**继续使用当前目录，只补文档说明。** 当前问题不是说明不足，而是 `check` 不执行目录规则、状态可以和检查矛盾、决策记录不引用不变量；再写一段说明不会让任何错误变红。

**现在就实现完整 V2–V9。** 会把环境、证据、negative controls、browser、live、release gate 和产品修复混进一个超大 PR，无法独立评审或回滚，也会让第一个步骤在没有证据 schema 的情况下猜测后续结构。

**新建运行时 invariant registry。** 本项目的约束应落在测试、工具和发布门禁；DSH 已删除运行时 invariant registry 的经验说明，额外运行时机制会增加产品面但没有增加产品证据。

**一次性重写所有旧提案。** 旧提案正文是历史输入，复杂合并会引入未经复核的事实；本步骤只标记 superseded，未来提案执行时再按新模板补影响。

## Acceptance criteria

- [A1] `tests/acceptance/invariants.json` 为 formatVersion 2，现有 14 个不变量 ID 全部保留，每条都有 `severity`、`owner`、`decisions`、`sources`、`journeys`、`reach` — `tests`
- [A2] `tests/acceptance/journeys.json` 存在；每条旅程引用存在的不变量，每个 `src/**` 产品源文件至少被一条旅程的 `paths` 覆盖 — `tests`
- [A3] 目录不再包含 `failing-expected`；`INV-SAFE-1` 不得在 `holds` 下携带 `missing` 检查；`INV-PERF-1` 的 owner 指向 `V8` 而不是 `KI` — `tests`
- [A4] `tools/invariant-catalog.mjs` 和 `tools/verify-invariants.mjs` 存在；`npm run check` 执行静态守卫；`npm run check:self-test` 对每条规则给出合成反例 — `workflow`
- [A5] `proposed/TEMPLATE.md` 和 `implemented/TEMPLATE.md` 包含 `## Invariant impact`；决策记录引用不存在的不变量 id 时守卫会红 — `decisions`
- [A6] `docs/handoff/REDESIGN_HANDOFF.md` 明确标记 F/R1 superseded、R2–R13 paused；旧提案和 draft 没有被合并；`docs/handoff/README.md` 登记 PLAN-V0.3 与 V1 交接 — `plan-docs`
- [A7] `docs/testing.md` 描述 v2 契约与 `verify-invariants` 入口；`docs/README.md`、`docs/AGENTS.md`、`docs/publish.json`、`docs/kinds.json` 能发现并分类 PLAN-V0.3 — `plan-docs`
- [A8] `npm test`、`npm run test:coverage`、`npm run check`、`npm run check:self-test` 通过；没有 `src/` 行为改动 — `tests`

## Risks

- **目录/旅程映射过宽或过窄。** `src/**` 的 path 归属需要一次性核对；映射过宽会让 PR 跑太多无关旅程，过窄会漏掉受影响路径。重估条件：出现未被任何旅程覆盖的产品源文件，或两个连续 PR 因映射错误漏跑。
- **状态语义迁移造成短期红色。** 把 `failing-expected` 改成 reproduction 后，现有已知缺陷仍会显示为红色；这是如实表达，不是门禁回归。重估条件：reproduction 不能稳定复现时，改为 `unverified` 并登记 KI，而不是删掉。
- **决策模板增加流程成本。** 每个行为提案都要写不变量影响；如果多数提案确实不影响产品承诺，允许用一行 `None` 和理由。
- **V1 只建立结构，完整保护要等 V2–V9。** 这是有意的分阶段边界；V1 的完成标准是“契约可执行”，不是“所有承诺已证明”。

## Delivery stages

1. **契约与旅程**：升级 `invariants.json` v2，建立 `journeys.json`，修正当前矛盾的 status/owner。
2. **守卫与决策接入**：抽取 `tools/invariant-catalog.mjs`，新增 `tools/verify-invariants.mjs`，接入 `npm run check` / `check:self-test`，更新决策模板。
3. **旧计划退场与文档**：更新 `REDESIGN_HANDOFF.md`、handoff 索引、PLAN-V0.3 的文档分类和入口；运行完整 V1 检查并写结果文档。

每一步都在同一个 V1 工作流内完成；不拆分提案，不并行开分支。
