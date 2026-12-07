# E8 数字棘轮：预算 3× 上限与 browser floor debt

- 日期：2026-12-03
- 上级计划：[PLAN-V0.4](../PLAN.md) §4.7、§7 E8
- 决策记录：[2026-12-03-ratchet-rules](../../../../.agents/notes/implemented/testing/2026-12-03-ratchet-rules.md)
- 输入提案：[2026-11-24-coverage-floor-ratchet](../../../../.agents/notes/proposed/testing/2026-11-24-coverage-floor-ratchet.md)（本步落地 A1/A2，A3–A5 未落地，见结果文档）
- 起始分支：`agent/eng-e8-ratchet`，从 `main` `abe2c9b` 创建
- 产出：预算棘轮与 coverage floor 守卫的代码、测试、决策记录、本交接与结果文档

本文件只拥有 E8 的执行顺序、文件边界、停点和检查。承诺与验收以决策记录为准，程序目标以 PLAN-V0.4 为准。

## 并行与合并顺序

- 波次：W1（与 E1、E3 并行）。
- 并行步骤：E1（交付协议 v2）、E3（拆分通道命令）、E8（本步）。
- 文件所有权：本步只写 `tools/invariant-rules.mjs`、`tools/invariant-checks.mjs`、`tools/invariant-catalog-selftest.mjs`、`tools/check-invariants.mjs`、新增 `tools/coverage-floors.mjs` 与 `tools/coverage-browser-floor-debt.json`、`tools/coverage-browser-floors.json`、`scripts/evidence/budget.mjs`、`tests/acceptance/invariants.json`、`tests/acceptance/evidence/release.json`、新增/修改的 guard 测试、本交接与结果、决策记录；不碰 `package.json`（E3）、`tools/workflow.json`（E5）、`docs/testing.md`（E5）、`src/**`。
- 合并顺序：E1 → E8 → E3，开工前固定，不临时调整。
- 本会话不合并、不 push、不建 PR；队长独占合并。
- 后合并者在前一步合并后 rebase，跑 `gates pr`，再执行唯一一次 `record`；E3 最后合并，由它的一次录制同时覆盖 E3 与 E8 的目录变化。本步在自己分支上先录一次证据以满足独立验证，E3 合并后会再录一次。
- E1 会改 `tools/workflow.json` 的 `ENGINEERING_E*` required-sections；本文件已按计划要求的 `## 并行与合并顺序` 写好，rebase 后应直接满足。

## 实现边界

### inScope

- `tools/invariant-rules.mjs`、`tools/invariant-checks.mjs`、`tools/invariant-catalog-selftest.mjs`、`tools/check-invariants.mjs`
- 新增 `tools/coverage-floors.mjs`、`tools/coverage-browser-floor-debt.json`
- `tools/coverage-browser-floors.json`（本步不需要改内容；仅确认 debt 与它一致）
- `scripts/evidence/budget.mjs`
- `tests/acceptance/invariants.json`（仅 `INV-PERF-1` 的 target/description/negativeControl/decisions）
- `tests/acceptance/evidence/release.json`（最终 HEAD 重录）
- `tests/guards/coverage-floors.test.mjs`（新增）、`tests/guards/invariants.test.mjs`（仅在需要时）
- `.agents/notes/implemented/testing/2026-12-03-ratchet-rules.md`
- `docs/plan/v0.4/handoff/ENGINEERING_E8_HANDOFF.md`、`docs/plan/v0.4/handoff/ENGINEERING_E8_RESULT.md`

### outOfScope

- 所有 `src/**` 产品行为。
- `scripts/evidence/test-coverage.mjs`、`scripts/evidence/coverage-layered.mjs`、`scripts/evidence/verification-report.mjs`（E3 的写域）。
- `package.json`（E3）、`tools/workflow.json` 与 `docs/testing.md`（E5）、`.github/**`（E5/E7）。
- 修改任何不变量的 statement、severity、owner、journeys、reach；新增或删除不变量。
- 放宽既有阈值、跳过检查或删除断言。

## 执行顺序

1. 预算规则：`BUDGET_RATCHET = 3`；延迟预算逐 key 校验；合成反例 `targetMs = baseline × 100` 必须红。
2. 目录与负控：`INV-PERF-1` 收紧到 30/15；`panel-api-latency-over-budget` 改为逐 key 注入 3.1× 基线（overview≈31 ms、inbox≈15.5 ms）。fault id 沿用是因为 `tests/guards/budget-lane.test.mjs` 固定了 registry 的 id 集合且不在本步写域；注入方式与描述已经替换。
3. coverage floor：新增 debt 文件与 `tools/coverage-floors.mjs`；`--check` 接进 `tools/check-invariants.mjs` 的 project rules；`--diff --base <ref>` 供 review/heavy 调用；`tests/guards/coverage-floors.test.mjs` 用临时目录与临时 git 仓库证明每类违规。
4. 决策记录：implemented 骨架，`## Invariant impact` 写明收紧 `INV-PERF-1` 的 target，不改 statement/severity。逐条核对 coverage-floor-ratchet A1–A5：A1/A2 落地，A3–A5 分别在 `tools/coverage-gaps.mjs`、`tools/workflow.json`/`docs/testing.md`、heavy/PR 模板的写域内，本步不改，提案留在 `proposed/`。
5. 证据：先提交代码与文档，再在干净树 `set -a; . <main-checkout>/.env; set +a; npm run evidence:record`，提交 `release.json`，最后跑 `npm run verify:evidence`。

## 停点

- 录制要求干净树且 `dsh`、Chromium 可用；budget 通道对机器负载敏感，若因环境抖动失败，确认空载后重录一次并把事实写进结果文档。
- `npm run check` 在重录前必然红：`release-evidence` 会发现 `release.json` 的 `targetMs` 仍是 1000/1500。这是预期顺序，不是绕过门禁。
- 若 `tests/guards/budget-lane.test.mjs` 因 fault id 变化而红，说明本步越界改了 id；应恢复沿用 id，而不是修改写域外测试。

## 检查

```sh
npm run check
npm run check:self-test
npm test
npm run test:budget
npm run verify:negative
node tools/coverage-floors.mjs --check
node tools/coverage-floors.mjs --diff --base origin/main
npm run evidence:record
npm run verify:evidence
```
