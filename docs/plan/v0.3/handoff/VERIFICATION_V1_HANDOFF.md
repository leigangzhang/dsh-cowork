# V1 验证契约与旧计划退场交接

- 日期：2026-12-01
- 上级计划：[PLAN-V0.3](../PLAN.md)
- 决策记录：[2026-12-01-verification-contract](../../../../.agents/notes/implemented/testing/2026-12-01-verification-contract.md)
- 分支：`agent/verification-v1-contract`
- 基线：`main` `dd5eb4f`
- 产出：V1 代码与文档改动、`docs/plan/v0.3/handoff/VERIFICATION_V1_RESULT.md`、迁移到 `implemented/testing/` 的 V1 决策记录

本文件只拥有 V1 的执行顺序、文件边界、停点和检查；承诺与验收以 [决策记录](../../../../.agents/notes/implemented/testing/2026-12-01-verification-contract.md) 为准，程序目标以 [PLAN-V0.3](../PLAN.md) 为准。

## 开始前

1. 确认当前分支是 `agent/verification-v1-contract`，工作区干净；如果不在该分支，从已提交的 V1 脚手架提交创建工作分支，不要回到 `main` 重做。
2. 阅读 [PLAN-V0.3](../PLAN.md)、[V1 决策记录](../../../../.agents/notes/implemented/testing/2026-12-01-verification-contract.md)、[当前不变量目录](../../../../tests/acceptance/invariants.json)、[当前守卫](../../../../tests/guards/invariants.test.mjs)、[testing.md](../../../testing.md)、[REDESIGN_HANDOFF.md](./REDESIGN_HANDOFF.md) 和 [KNOWN_ISSUES.md](../../../KNOWN_ISSUES.md)。
3. 运行 `npm run change-scope -- --base <verified-base>`，确认脚手架提交只在文档、决策记录和目录元数据内。
4. 本步骤不修改 `src/` 产品行为；发现需要改产品代码才能让某项检查通过时，登记 reproduction 或 KI，不要顺手修复。

## 冻结的边界

### inScope

- `tests/acceptance/invariants.json`
- 新增 `tests/acceptance/journeys.json`
- 新增 `tools/invariant-catalog.mjs`
- 新增 `tools/verify-invariants.mjs`
- `tools/workflow.json`（仅为新工具和目录声明 surface）
- `tests/guards/invariants.test.mjs`
- `.agents/notes/proposed/TEMPLATE.md`
- `.agents/notes/implemented/TEMPLATE.md`
- `.agents/notes/implemented/testing/2026-12-01-verification-contract.md`（由提案改写后移入）
- `docs/testing.md`
- `docs/README.md`
- `docs/AGENTS.md`
- `tools/publish.json`
- `tools/kinds.json`
- `docs/plan/README.md`
- `docs/plan/v0.3/handoff/REDESIGN_HANDOFF.md`
- `docs/plan/v0.3/handoff/VERIFICATION_V1_RESULT.md`

### outOfScope

- 所有 `src/**` 产品行为。
- V2–V9 的环境、证据、negative controls、browser、live、budget 和 release gate。
- 旧 F/R1 提案正文的复杂重写；只加 superseded 指针。
- 旧分支、draft 或 cherry-pick 的合并。

## 执行顺序

### 1. 契约和旅程

1. 把 `tests/acceptance/invariants.json` 升为 `formatVersion: 2`，保留现有 14 个 ID。
2. 为每条不变量补：
   - `severity`
   - `owner`（负责人必须是 `R<n>` 或 `V<n>`，不能用笼统的 `KI`）
   - `decisions`
   - `journeys`
   - `reach`
   - `reproductions`
3. 建立 `tests/acceptance/journeys.json` 初版。每条旅程至少包含：
   - `id`
   - `title`
   - `actors`
   - `preconditions`
   - `steps`
   - `outcomes`
   - `invariants`
   - `paths`（覆盖现有 `src/**` 的显式 glob）
   - `requiredEnvs`
   - `source`
4. 修正当前矛盾：
   - `INV-SAFE-1` 不再以 `holds` 携带 `missing` 的 `merge-cross-process`；优先改为 `unverified`，并把 `KI-26` 作为后续动作。
   - `INV-PERF-1` 的 `owner` 改为 `V8`，`KI-76` 只作为 `sources`/known issue。
   - `route-last-route-fallback`、`merge-main-refused` 等当前行为断言从 `checks` 移入 `reproductions`；删除 `failing-expected`。
   - 旧的 `e2e:<scenario>` 场景级引用可以暂留，但必须在迁移清单中标记 `legacy`；V3 前清零。
5. 不要为了让目录变绿而编造 `passing` 证据；没有证据就保留 `missing` 并写 owner/后续动作。

### 2. 静态守卫与决策接入

1. 把目录校验逻辑从 `tests/guards/invariants.test.mjs` 抽到 `tools/invariant-catalog.mjs`。保持纯函数、无 IO；I/O 和退出码放到 CLI。
2. 新增 `tools/verify-invariants.mjs`，检查：
   - 目录/旅程 JSON 形状和唯一 ID。
   - 每个 `journeys`/`invariants` 引用双向存在。
   - `paths` 展开后覆盖所有 `src/**` 产品源文件。
   - `status` 与 checks/reproductions 的计算结果一致。
   - `holds` 不得有 missing/blocked check 或 active reproduction。
   - `missing`/`unverified` 必须有 owner 和 KI/后续动作。
   - `failing-expected` 不再出现。
   - `seam` 检查的 producer/consumer 文件存在。
   - `negativeControl` 形状合法（V1 不要求全部执行，V3 执行）。
   - 决策记录引用的不变量 ID 存在；新增 `## Invariant impact` 的行为提案必须列 ID 或明确不改变承诺。
3. `npm run check` 接入 `node tools/verify-invariants.mjs`；`npm run check:self-test` 必须覆盖每条规则的反例。
4. `tests/guards/invariants.test.mjs` 改为测试 `tools/invariant-catalog.mjs` 的纯函数，并对真实目录跑一次绿灯。
5. 更新 `tools/workflow.json`，让新工具被对应 surface 和证据命令覆盖，不留无主工具。

### 3. 决策模板与文档

1. 在 proposed/implemented 模板加入 `## Invariant impact`，放在 `## Proposal`/`## Decision` 之后、`## Alternatives considered` 之前。
2. 更新 `docs/testing.md`：说明不变量目录、旅程、reach 推导、静态守卫和 V1 的边界。
3. 更新 `docs/README.md`、`docs/AGENTS.md`、`tools/publish.json`、`tools/kinds.json`，让 `docs/plan/v0.3/PLAN.md` 被发现、分类和发布归类。
4. 更新 `docs/plan/README.md`，新增 V0.3 验证框架区块和 V1 交接入口。
5. 更新 `docs/plan/v0.3/handoff/REDESIGN_HANDOFF.md`：在顶部加一条明确的 superseded 指针，说明 F/R1 不再执行、R2–R13 暂停到按 PLAN-V0.3 重新基线化；不要重写旧表格和旧提案正文。
6. 运行文档检查，确认所有 Markdown 链接、kind 和 publication 分类恰好一次。

## 验收映射

- 提案 A1：目录 v2 字段、14 个 ID、每条不变量有 journeys/reach。
- 提案 A2：journeys 文件存在、双向引用、`src/**` 全覆盖。
- 提案 A3：无 `failing-expected`；`INV-SAFE-1` 和 `INV-PERF-1` 语义修正。
- 提案 A4：新守卫工具、`npm run check`、`check:self-test`。
- 提案 A5：两个模板有 `## Invariant impact`，坏 ID 会红。
- 提案 A6：REDESIGN_HANDOFF superseded，handoff index 更新。
- 提案 A7：PLAN-V0.3 的发现、分类和发布入口完成。
- 提案 A8：所有检查通过且没有 `src/` 行为改动。

## 检查

至少运行并记录：

```sh
npm run change-scope -- --base <verified-base>
npm run check
npm run check:self-test
npm test
npm run test:coverage
npm run check:clean
```

如果实现中改到 `tools/**` 之外的脚本或测试结构，再按 [AGENTS.md](../../../../AGENTS.md) 的 “Run relevant checks locally” 和 [tools/workflow.json](../../../../tools/workflow.json) 增加对应检查。不得用跳过、放宽或删除检查来过关。

## 停点

- 无法把某个 `src/**` 路径归入任何现有产品旅程，且不能通过只改测试契约解决：停下，记录在结果文档和提案中，等待用户决定是否新增旅程。
- 发现现有不变量的 statement 本身不成立，或需要产品行为决策才能拆分/合并：停下，不要自行改产品语义。
- `INV-SAFE-1` 的 `merge-cross-process` 是否拆成独立不变量有歧义：优先选择“不拆，改 `unverified` + KI-26”；如需拆分，先说明并对齐。
- 旧 F/R1 或其他 draft 与新契约冲突：以 PLAN-V0.3 为准；只加 superseded 指针，不做复杂合并。
- 门禁在如实证据下无法通过、或需要改动 `src/` 才能过：停下汇报，不绕过。

## 交付

1. 把 V1 提案从 `proposed/testing/` 移到 `implemented/testing/`，改写为 Decision 骨架，保留 A1–A8 到 `## Testing`。
2. 写 `docs/plan/v0.3/handoff/VERIFICATION_V1_RESULT.md`：
   - 实际改动面；
   - 实际运行的命令、exitCode、结果；
   - 未运行项和原因；
   - 新增/保留的 legacy 引用清单；
   - 对 V2–V9 的影响；
   - 回滚方式。
3. 在 `docs/plan/README.md` 登记结果文档。
4. 由独立 reviewer 在当前 HEAD 评审；不自行终审。
5. 本步骤是流程/门禁改动，按高敏感步骤处理：完成检查后停下等待用户批准，不自动合并。
