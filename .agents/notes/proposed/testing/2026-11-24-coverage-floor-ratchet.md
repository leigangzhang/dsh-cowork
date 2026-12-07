# Proposal: browser coverage floor 的剩余部分——gap 口径、heavy 接线与 PR 证据

Status: proposed
Date: 2026-11-24
Class: testing

> 2026-12-07 K8 注：本提案的 A1（下调无债变红）与 A2（debt 静态检查）已由 V0.4 E8 落地，记录见 [ratchet-rules](../../implemented/testing/2026-12-03-ratchet-rules.md)；本文件只保留未落地的 A3–A5，避免与已实现记录重复。实现命令是 `node tools/coverage-floors.mjs --check` 与 `node tools/coverage-floors.mjs --diff --base <ref>`，不是提案初稿里的 `npm run coverage:floors:*`。

## Problem

[browser coverage floors 决策](../../implemented/testing/2026-11-15-browser-coverage-floors.md) 已规定 floor “只向上 ratchet”，E8 又补上了 `tools/coverage-browser-floor-debt.json` 与静态/diff 检查。但还有两件事没有落地：

- [coverage-gaps.mjs](../../../../tools/coverage-gaps.mjs) 的 `changedFileGaps` 仍把 unit 与 browser 两份记录取并集，并按变更文件列出所有未覆盖行。PR #86 的评论因此列出 197 行：127 行是变更文件里的存量未覆盖行，70 行在新增行上，而真正属于 owner lane 的新增缺口只有 40 行。同一类“无覆盖”无法区分测试遗漏、不可达代码、当前 lane 不可执行的宿主边界和测量噪声。
- floor 变化 PR 没有固定的证据格式，`coverage-floors.mjs --diff` 也没有登记进 heavy 的阻塞命令集或 [tools/workflow.json](../../../../tools/workflow.json) 的 `coverage-policy` surface。reviewer 仍可能只看到一个更低的百分比，就通过了 floor 下调。

## Proposal

1. **先分类未覆盖行，再改 floor。** 任何 floor 变化 PR 必须附 `npm run coverage:gaps -- --base <verified-base>` 的输出，并对新增未覆盖行逐项分类：可测试 → 补 browser/unit 测试；不可达 → 删除代码或移除分支；宿主边界 → 写入 floor debt（`host-boundary`，带 DSH 能力名、KI 与 `exitWhen`）；测量噪声 → 先修测量，再按同一 clean head 三次运行的最低值设 floor。既有低于 100 的 floor 仍不追溯补债。
2. **修正 coverage gap 报告口径。** [coverage-gaps.mjs](../../../../tools/coverage-gaps.mjs) 的 `changedFileGaps` 改为按 owner map 只取该文件的 owner lane；同时输出两组事实：`new uncovered lines`（变更文件的新增/修改行中未覆盖的行）与 `file residual uncovered lines`（该文件全部未覆盖行，只供了解存量）。跨 lane 记录保留为诊断信息，不混入主缺口列表。`tests/guards/coverage-gaps.test.mjs` 增加两个 fixture：unit owner 100% 而 browser 记录为 0 时不得报缺口；存量未覆盖行不得出现在 `new` 列表。
3. **把 diff 检查接到 heavy 与 workflow surface。** `node tools/coverage-floors.mjs --diff --base <ref>` 加入 heavy 的阻塞命令集；[tools/workflow.json](../../../../tools/workflow.json) 的 `coverage-policy` surface 增加 `tools/coverage-browser-floor-debt.json` 与 `tools/coverage-floors.mjs` 的 `gates:record`/heavy 证据；[docs/testing.md](../../../../docs/testing.md) 写清 debt 与 diff 检查的口径。
4. **PR 证据格式。** floor 变化的 PR 描述必须包含一张表：文件、key、base → head、最终实测、分类（testable/dead-code/host-boundary/measurement-noise）、测试增量或 debt 条目。分类为 `host-boundary` 或 `measurement-noise` 时，表内链接 debt 条目和退出条件；reviewer 检查 floor 变化、`coverage:gaps` 输出、debt 条目和测试增量四者一致。

## Invariant impact

不改变产品承诺。[tests/acceptance/invariants.json](../../../../tests/acceptance/invariants.json) 的状态、severity、journeys 与 reach 不变；本提案只改 gap 报告的呈现、heavy 的阻塞命令和 PR 证据模板，不改变覆盖率门禁的通过阈值，也不新增或删除不变量。

## Alternatives considered

**继续只靠 reviewer 人工判断 floor 变化。** 否决：#81 和 #86 已经证明文字规则没有被执行成可审计的事实；没有结构化分类和退出条件，下一个 reviewer 只能重复接受现状。

**让 `coverage:gaps` 变成 blocking 门禁。** 否决：它列出的是审计信号，包含存量行和跨 lane 数据；把噪声做成硬失败会迫使团队清历史，而不是阻止新的 floor 松动。门禁应针对 floor 变化本身（diff 检查），gap 报告仍是观测。

**给每个不可达分支加 coverage ignore 注释。** 否决：ignore 分散在源码里，无法集中审计退出条件，也容易从“当前 lane 不可达”滑向“懒得测”。

**只修 coverage-gaps 报告，不改 heavy 与 PR 模板。** 否决：报告变准确只能让缺口更可见，不能阻止下一次把可测试分支写进更低的 floor；需要 diff 检查与 PR 证据格式一起收口。

**继续沿用“下调必须单独 PR”的规则。** 否决：#81 和 #86 已证明它没有被执行；当 feature 代码本身导致覆盖率下降时，单独的 floor PR 也无法在 feature 合并前取得最终实测值，规则不可操作。

## Acceptance criteria

- [A3] `coverage:gaps` 的 fixture 证明 unit owner 100% 时 browser 的 0 记录不再出现在 owner gap 列表，存量未覆盖行不进入 `new uncovered lines` — `browser`
- [A4] `coverage:gaps` 的 PR 评论标题、[docs/testing.md](../../../../docs/testing.md) 的口径说明和 [tools/workflow.json](../../../../tools/workflow.json) 的 `coverage-policy` 证据引用一致；`coverage-browser-floor-debt.json` 与 `coverage-floors.mjs` 出现在该 surface 中 — `workflow`
- [A5] `node tools/coverage-floors.mjs --diff --base <ref>` 进入 heavy 阻塞命令集；任一 floor 变化 PR 都附 `npm run test:coverage:layered -- --base <verified-base>`、`npm run coverage:gaps -- --base <verified-base>` 和该 diff 的实际输出；缺一项 review 不得通过 — `browser`, `workflow`

## Risks

- debt 文件可能变成新的豁免垃圾桶；现有约束是只允许 `host-boundary`/`measurement-noise`，并要求 `scope`、KI/宿主能力和 `exitWhen`，reviewer 仍需拒绝“其他项目也这样”的理由。
- `coverage:gaps` 的新/存量拆分依赖 owner map 的准确性；owner map 本身由 `coverage-policy` 校验，但跨 lane 的边界情况仍需 fixture 覆盖。
- 把 diff 检查加入 heavy 会增加一次只读两个 JSON 的开销；若重跑频率过高，应缓存同一 base/head 的结果，而不是降级为 observational。
- 机械门禁只能检查结构，不能判断一个分支是否真的不可达；不可达性仍需代码阅读和测试负例。

## Delivery stages

1. **修正报告口径。** 改 `coverage-gaps.mjs` 的 owner-lane 与新/存量输出，补两个 fixture；用 PR #86 的数据验证 197 行报告会缩成 owner-lane 视角（A3）。
2. **接入 heavy 与 surface。** 把 `coverage-floors.mjs --diff` 加入 heavy 阻塞命令集，登记 `coverage-policy` surface 与 docs 口径（A4）。
3. **PR 证据格式。** 在 PR 模板/技能中加 floor 变化表，reviewer 按四者一致性检查（A5）。
