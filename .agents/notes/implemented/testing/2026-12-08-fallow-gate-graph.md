# Decision: fallow 复杂度检查进入门禁图：本地报告、CI 阻断

Status: implemented
Date: 2026-12-08
Class: testing

## Problem

- fallow 只在 hosted CI 的 `code-health` job 里运行，`npm run gates -- pr` 从不执行同一份审计；开发时看不到阈值，合并前才被 remote gate 拦下（PLAN-V0.5 P2，High）。
- 阈值只存在于 fallow 的默认配置与旧记录里：cyclomatic 20、cognitive 15、CRAP 30、unit 60 行，既有函数增长 5 行即 worsened。`src/AGENTS.md` 只写「complexity is baselined」，评审技能没有可执行的「新增复杂度为 0」检查。
- [旧记录](../process/2026-11-21-fallow-health-ci-gate.md) 的结论是「CI 强制但不是门禁图成员」；C2 取代这条结论的相应部分，不否定 CI 阻断本身。

## Decision

- `tools/gates/graph.mjs` 新增 `code-health` gate，加入 `pr` 与 `record`：命令是 `npm run fallow:report -- --base {base}`，`allowFailure: true`，`reuse: 'never'`（结果依赖 base ref，复用键不带它）。
- `tools/code-health/fallow-report.mjs` 是本地的一半：读 `--audit` 报告或对 `--base` 运行 `fallow audit --format json`，打印 `complexity_introduced` 与 `complexity_worsened`，计数非零仍 exit 0；报告不可读才 exit 1，由图上的 `allowFailure` 保持聚合绿色并在 ledger 里留下失败 lane。
- CI 不变：`.github/workflows/ci.yml` 的 `code-health` 仍是 `pr-gate` 的必需 lane，`tools/code-health/fallow-gate.mjs` 仍断言两个计数为 0。两个脚本共享 `tools/code-health/fallow-script-support.mjs` 的读报告与入口调用。
- `tools/workflow.json` 增加 `code-health` surface，evidence 为 `gates:pr/code-health` 与 `npm run fallow:health`；`src/AGENTS.md` 写明阈值与命令；`code-review` 技能把「新增复杂度问题为 0」写成可执行检查。
- 落地 PR：<https://github.com/leigangzhang/dsh-cowork/pull/153>

## Invariant impact

不改变任何产品承诺。[tests/acceptance/invariants.json](../../../../tests/acceptance/invariants.json) 的 statement、severity、journeys、reach 与检查状态不变；本步只新增/调整门禁图的 `code-health` lane、CI 辅助脚本、文档与评审检查，不改变插件行为、证据字段、release channel 或发布门禁。hosted `code-health` job 仍是 `pr-gate` 的必需 lane。

## Alternatives considered

**本地也阻断。** 否决：基线冻结了 185 条存量 finding，本地只要新增一条就红会让无关改动的 `gates pr` 失败，直接违背 PLAN-V0.5 G5 的「本地只报告、CI 阻断」分层；报告型 lane 仍把计数写进命令输出，评审按计数判断。

**只加进 `heavy`。** 否决：heavy 需要自托管 runner 且只在 CI 之后触发，开发时仍然看不到阈值，P2 的「开发时看不到」没有被解决。

**gate 直接跑 `fallow:audit`，靠 allowFailure 吞退出码。** 否决：人类输出不保证给出两个 attribution 计数，评审和负向用例需要稳定的机器可读计数；单独脚本把「运行 + 计数」收在一处。

**让 CI workflow 改由门禁图驱动。** 否决：hosted runner 没有 DSH 检出与 Chromium，`pr` 聚合本身跑不起来；`code-health` 已经是最小且独立的阻断路径，本步只让门禁图与它一致。

**在 `src/AGENTS.md` 只写命令、不写阈值。** 否决：P2 的另一半就是「开发时看不到阈值」。

## Consequences

- 每次 `npm run gates -- pr` / `record` 多一次 fallow audit（本仓库空改动约 0.2 秒），计数进入命令输出；发现不会让聚合变红。
- 本地 lane 与 CI job 使用同一个 `.fallowrc.jsonc` 和 pinned CLI 3.43.0，两边计数可以互相对照。
- `allowFailure` 的代价是 fallow 二进制缺失或报告损坏时本地也不阻断；CI 的同一分析仍会红，且 ledger 记录失败的 lane。
- `tools/workflow.json` 多一个 surface，`src/AGENTS.md` 的 Verification 引用它；文档预算不变（`src/AGENTS.md` 600 词，`docs/testing.md` 1,900 词）。
- 旧记录是已落地决策，保持原文不动；本记录链接并取代它「不是门禁图成员」的结论。

## Testing

- [A1] `tests/guards/code-health-gate.test.mjs` 断言 gate 在 `pr`/`record`、`allowFailure`、`reuse: 'never'`，且 npm script 存在 — `code-health`、`tests`
- [A2] 同一 guard 用 `complexity_introduced: 2` / `complexity_worsened: 1` 的 fixture 证明本地报告脚本 exit 0 并打印两个计数，而 `tools/code-health/fallow-gate.mjs` exit 1 并逐条命名计数 — `tests`、`code-health`
- [A3] `npm run gates -- pr --base 942106b3265c199c28eed392796c22cb4dc7bd5a` 运行 `code-health` lane 并打印 `0 introduced, 0 worsened` — `code-health`
- [A4] `npm run check`、`npm run check:self-test`、`npm run typecheck`、`npm test` 全部通过；workflow 标记与预算检查覆盖本记录引用的 surface — `workflow`
