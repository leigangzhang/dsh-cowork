# Decision: 交付协议 v2（V0.4 E1）

Status: implemented
Date: 2026-12-03
Class: process

## Problem

V7–V9 的交付数据说明，一次改动慢在写代码之外：

- **顺序错了。** 证据在评审和修复之前录制；每次修复都要重录。V8 一次交付完整录制 4 次，V9 3 次，而其中多数运行对应的只是同一份改动的不同 HEAD。
- **等待靠轮询。** V7 约 50 个、V8 约 40 个模型步花在 `sleep` 和状态查询上；跨进程等待没有事件来源。
- **并行没有前置条件。** V7/V8 并行开工带来两次 rebase、三次额外录制和约 3 小时的会话外对齐；合并不按固定顺序，证据因此反复过期。
- **规则没有唯一 home。** 交付顺序散在 `docs/github-workflow.md`、`pre-push-checks` 技能和会话习惯里，`AGENTS.md` 没有指针；秘密卫生只写在习惯里，没有写进交付协议。
- **V0.4 的记录没有形状。** 计划要求交接写明并行与合并顺序、结果写明交付度量，但没有机器检查，波次与合并在会话里漂移。

## Decision

1. 交付顺序现在由 [docs/agent-teams.md](../../../../docs/agent-teams.md) 的 `## Rules that hold in every mode` 拥有；[docs/github-workflow.md](../../../../docs/github-workflow.md) §4.0 只保留编号，供 V0.4 的交接记录按编号引用。顺序是：静态检查组（`check`、`check:self-test`、`fallow:health`、`fallow:audit`、`invariant-delta`）→ 受影响通道 → 开 PR → 独立评审 → 修复 → 唯一一次 `evidence:record` → delta 确认；E4/E5 之后，受影响通道与静态检查组由 `npm run gates -- pr --base <verified-base>` 聚合，规则语义不变。
2. 同一节写并行前置条件（默认串行；只在当前计划的波次内并行；开工即独立 worktree；合并顺序写入计划的 §6.2 或交接/任务契约，R1 起不再新增交接文件；后合并者推迟录制）、等待规则（超过 2 分钟不用 `sleep` 轮询；评审交给 AgentTeams 或 subagent 并结束本轮；CI 用一次后台 `gh run watch <id> --exit-status`）和秘密卫生（禁止无过滤的 `ps aux`、`ps -ef`、`pgrep -fl`、`pgrep -a`；查进程只取 PID 与可执行名；密钥只经 `.env` 与环境变量；疑似密钥输出立即停用并汇报）。
3. [docs/plan/README.md](../../../../docs/plan/README.md) 增加 V0.4 索引段：已存在的交接含 `## 并行与合并顺序`，结果含 `## 交付度量`；R1 起不再按步新增交接/结果对。
4. [tools/workflow.json](../../../../tools/workflow.json) 新增 `engineering-handoff-merge-order` 与 `engineering-result-metrics` 两个 `required-sections` 检查，只匹配 `docs/plan/*/handoff/ENGINEERING_E*` 文件，`minBodyLines` 为 1。[tools/doc-gate-engine.mjs](../../../../tools/doc-gate-engine.mjs) 的自测为两类缺失各提供一个合成反例。
5. [.agents/skills/pre-push-checks/SKILL.md](../../../skills/pre-push-checks/SKILL.md) 只保留证据选择的职责：顺序、等待与秘密卫生指向 [docs/agent-teams.md](../../../../docs/agent-teams.md) 的交付规则，不复制规则。[AGENTS.md](../../../../AGENTS.md) 只加一行指针。
6. V0.4 的 R1 前步骤写 `docs/plan/*/handoff/ENGINEERING_E<N>_HANDOFF.md` 与 `ENGINEERING_E<N>_RESULT.md`；R1 起不再按步写（PLAN-V0.4 §4.4），既有文件保留为历史；V0.3 及更早的记录不被回溯修改。

## Invariant impact

不改变产品承诺：`tests/acceptance/invariants.json` 的 `statement`、`severity`、`journeys`、`reach` 与检查状态均不变，`src/**` 未改动，`release.json` 的字段与判定语义未变。新增的两个 `required-sections` 检查只约束已存在的 V0.4 交接与结果文档（R1 前），不进入运行时或发布证据；`npm run check` 的结构规则增加一条，产品行为不变。

## Alternatives considered

**把顺序写进 `pre-push-checks` 技能。** 技能在 push 前加载，评审、修复和录制发生在其后；顺序住进技能会让下游步骤没有规则可依。技能只保留它负责的那一段（选择证据），顺序住在交付流程文档。

**在 E1 就实现 `quick`/`pr`/`record` 聚合命令。** 那是 E3/E4 的产物。E1 用现有命令表达同一顺序，聚合落地后只替换命令名，不改规则；先建聚合会把两个步骤耦合在一起，也违反 §6 的波次划分。

**允许同一波次内各步并行录制证据。** 证据必须绑定最终 HEAD；并行录制是 V7/V8 rebase 与重复录制的来源。只有最后合并者录制一次。

**只写文档，不加机器检查。** 「必含小节」如果只靠 review，波次越多越容易漏。required-sections 检查加合成反例让缺失在 `npm run check` 变红，而且反例证明检查真的会失败。

## Consequences

- 交付顺序、等待、秘密卫生、并行前置条件各只有一个 home（[docs/agent-teams.md](../../../../docs/agent-teams.md) 的 `## Rules that hold in every mode`）；`docs/github-workflow.md` §4.0 只保留编号，技能与 `AGENTS.md` 只有指针。
- 已存在的 V0.4 HANDOFF/RESULT（R1 前）缺必含小节即红；R1 起不再新增这类文件；V0.3 及更早的交接不受影响，检查只匹配 `ENGINEERING_E*`。
- E1 只改文档、技能和检查配置，可单独 revert；revert 后 V0.4 的必含小节不再被强制，交接回到纯 review 约束。
- 「只录一次」目前由协议和评审保证，不是机械门禁：录制仍由会话在合并前触发。E4 的门禁账本会让同一 HEAD 的重复录制可观测，届时再决定是否升级为阻断。
- delta 确认要求证据提交后在新 HEAD 上重新记录 `review-verdict:v2`；这条依赖现有的 marker 规则，不新增字段。

## Testing

- [A1] HANDOFF 缺 `## 并行与合并顺序` 或正文为空时 `npm run check` 变红；RESULT 同理缺 `## 交付度量` — `tools/workflow.json`, `workflow`
- [A2] `npm run check:self-test` 对两类缺失各有一个合成反例，缺节被拒绝、完整记录被接受 — `tools/doc-gate-engine.mjs`, `workflow`
- [A3] 触发式 description 仍被钉住，顺序、等待与秘密卫生只出现在交付流程文档；技能的「四个必填小节」部分已由 [2026-12-25 记录生命周期与技能规则](2026-12-25-record-lifecycle-and-skill-rules.md) 取代，其余决定不变 — `.agents/skills/pre-push-checks/SKILL.md`, `agent-skills`
- [A4] `AGENTS.md` 仍不超过 120 行，新增指针可达 — `AGENTS.md`, `context-rules`
- [A5] V0.4 索引段可读，两个新检查只命中 `ENGINEERING_E*` 文件 — `docs/plan/README.md`, `plan-docs`
