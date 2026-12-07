# Decision: 数字棘轮 — 预算 3× 上限与 browser floor debt

Status: implemented
Date: 2026-12-03
Class: testing

## Problem

V0.3 的 `INV-PERF-1` 把 overview/inbox 的 p95 目标定在 1000/1500 ms，而实测基线只有 10/5 ms：目标比基线宽 100–300 倍，L12 观测到的近 1 秒响应可以重新进入而不触发任何门禁。浏览器覆盖率下限同样只有“只向上 ratchet”的文字规则：PR #77–#86 中多次下调（`panel.tsx` L98.59→95.16、`index.tsx` F75→F73.68 等）没有被记成可审计的事实，reviewer 只看到一个更低的百分比，看不到它接受的是宿主边界、测量噪声还是测试遗漏。两者都需要机械上限，而不是更长的评审清单。

## Decision

- `tools/invariant-rules.mjs` 导出 `BUDGET_RATCHET = 3`。`tools/invariant-checks.mjs` 对每个 latency 预算 key 拒绝 `targetMs[k] > baselineMs[k] × BUDGET_RATCHET`，消息点名 check id、key、baseline、target 和上限。`INV-PERF-1` 的 `targetMs` 收紧为 `{overview: 30, inbox: 15}`，`baselineMs` 保持 `{overview: 10, inbox: 5}`。
- `scripts/evidence/budget.mjs` 的 `panel-api-latency-over-budget` fault 给每个 target key 注入 `BUDGET_RATCHET + 0.1 = 3.1×` 声明基线的固定延迟（overview≈31 ms、inbox≈15.5 ms）；运行时以非零退出并打印 `EXPECTED-FAILURE panel-api-latency:`，是 `INV-PERF-1` 的 `negativeControl`。
- 新增 `tools/coverage-browser-floor-debt.json`（`formatVersion: 1`，`entries` 数组）与 `tools/coverage-floors.mjs`。`--check` 校验每个条目的 `file`/`key`/`floor`/`kind`/`scope`/`reason`/`exitWhen`：`kind` 只允许 `host-boundary` 或 `measurement-noise`，`floor` 必须等于当前 floors 值且低于 100，源文件必须存在，禁止重复与 stale 条目。`--diff --base <ref>` 比较 base 与 worktree 的 `tools/coverage-browser-floors.json`，输出 added/raised/lowered/removed：上调允许；下调既有 floor 或新增低于 100 的 floor 必须有同值 debt；删除仍存在的源文件的 floor 变红。
- `tools/check-invariants.mjs` 在 project rules 中调用 `coverageFloorDebtProblems(root)`，debt 违规让 `npm run check` 变红；新工具由该 import 与 `tests/guards/coverage-floors.test.mjs` 认领。`tools/workflow.json` 的 `coverage-policy` surface 至今未登记 `tools/coverage-browser-floor-debt.json` 与 `tools/coverage-floors.mjs`（E5 没有补），静态检查只由 project rules 承载。
- 既有低于 100 的 floor 不追溯补债；只有下一次修改该文件 floor 时才进入规则。

## Invariant impact

收紧 `INV-PERF-1` 的 `targetMs`（overview 1000→30 ms、inbox 1500→15 ms，即 baseline × 3）；不变量 statement、severity（low）、journeys、reach 与 state（holds）不变，仍由重录的 release 证据计算。预算负控改为注入 3.1× 基线。browser floor debt 是流程门禁，不新增产品不变量。

## Alternatives considered

**保留 100–300× 目标。** 否决：目标对基线没有机械约束，L12 的近 1 秒响应可以再次通过；V0.4 §4.7 要求 `targetMs ≤ baselineMs × 3`。

**在 `scripts/evidence/budget.mjs` 里单独实现 3× 检查。** 否决：目录已经拥有 target 数字，evidence 行也按目录校验；第二个家会漂移。

**只靠 reviewer 判断 floor 下调。** 否决：PR #81/#86 证明文字规则没有执行成可审计事实；结构化 debt（kind、scope、reason、exitWhen）才能让下一个 agent 判断该补测试、删代码还是等待宿主能力。

**给所有既有低于 100 的 floor 追溯补债。** 否决：会为了补历史而伪造原因或退出条件；规则只约束下一次修改。

**把 debt 文件做成 workflow surface。** 本步不改 `tools/workflow.json`（E5 的写域）；静态检查直接挂在 project rules 上，diff 检查由 reviewer/heavy 调用，surface 登记留给 E5。

## Consequences

- 任何 latency target 超过 baseline × 3 的目录改动都变红，直到新决策记录附三次同环境测量后提高上限；baseline 下调同样需要三次测量。
- browser floor 的下调或新增低 floor 现在必须有匹配的 debt 条目和退出条件；只有源文件删除才能删除 floor。`npm run check` 在每个改动上执行静态 half，diff half 供 review 与 heavy lane 使用。
- browser floor 的 A1/A2 由本决策落地，来源是 [coverage-floor-ratchet 提案](../../proposed/testing/2026-11-24-coverage-floor-ratchet.md)；A3–A5（`coverage:gaps` 口径 fixture、workflow/docs 登记、heavy lane 与 PR 证据模板）未落地，提案在 `proposed/` 只保留剩余范围，[E8 RESULT](../../../../docs/plan/v0.4/handoff/ENGINEERING_E8_RESULT.md) 列明原始核对。
- 当实测 p95 接近新目标，或宿主补上某个 `host-boundary` 条目所指的能力时，重估本决策并删除对应 debt。

## Testing

- [A1] 下调既有 floor 且无匹配 debt 时 `node tools/coverage-floors.mjs --diff --base <ref>` 非零退出，消息点名 file、key、base 与 head 值 — `coverage-policy`
- [A2] stale debt、非法 `kind`、缺 `reason`/`exitWhen`、缺源文件、重复条目让 `node tools/coverage-floors.mjs --check` 非零退出；合法 host-boundary 条目通过 — `coverage-policy`
- [A3] `targetMs[k] > baselineMs[k] × 3` 判红，100× 合成 target 由 `npm run check:self-test` 证明 — `tests`
- [A4] 预算 fault 注入 3.1× 基线并使 `EXPECTED-FAILURE panel-api-latency` 负控通过 — `release-evidence`
- [A5] `npm run check` 的 project rules 执行 debt 静态检查 — `workflow`
