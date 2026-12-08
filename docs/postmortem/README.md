# 复盘记录（postmortem）

这里收一次已经发生的失败：什么坏了、为什么每条防线都没拦住、事后加了哪条护栏。本页只做索引与入口；文档规则由 [docs/AGENTS.md](../AGENTS.md) 拥有，检查登记在 [tools/workflow.json](../../tools/workflow.json)。

## 什么时候写一条

三个条件同时成立才值得写；缺一条就只是普通修复：

- **隐蔽**：机制不直观，认真的人也要重新推导一遍才能看懂。
- **系统性**：它逃过检查的原因是测试、工具或约定上的缺口，不是一次笔误。
- **重新发现代价高**：当时花了真实调试时间，下次还会再花。

一次性的环境抖动、已被 [KNOWN_ISSUES](../KNOWN_ISSUES.md) 覆盖的问题、以及没有留下护栏的“教训总结”都不写。先按 [failure-triage](../../.agents/skills/failure-triage/SKILL.md) 冻结证据并归入八类之一；分类结论指向系统性缺口时，再写复盘。

## 和别处怎么分工

| 要记的东西 | 去哪里 | 不写在这里 |
|---|---|---|
| 为什么这样选、放弃了什么 | [决策记录](../../.agents/notes/README.md) | 失败的机制与护栏 |
| 不修但要让后续看见的问题 | [KNOWN_ISSUES](../KNOWN_ISSUES.md) | 完整时间线 |
| 一次交付的交接与验收 | [handoff 索引](../plan/README.md) | 复盘记录 |
| 一次失败的机制、护栏与教训 | 本目录 | 当前规则（写回上表各处） |

## 怎么新增一条

1. 按 [failure-triage](../../.agents/skills/failure-triage/SKILL.md) 得到分类结论与最小复现，或明确写出复现限制。
2. 复制 [TEMPLATE.md](TEMPLATE.md) 为 `NNNN-<kebab-title>.md`，四位编号按现有记录递增；保留七个小节标题并填入真实内容，`postmortem-template` 检查（见 [tools/workflow.json](../../tools/workflow.json)）要求每节正文非空。
3. 在 [tools/kinds.json](../../tools/kinds.json) 为 `docs/postmortem/*.md` 增加 `record` 登记（排除本页与模板），并把本条记录加入下表。
4. 在同一个改动里加上它要求的护栏：测试、检查、规则条目或链接。

## 记录

| # | 标题 | 状态 |
|---|---|---|
| 0001 | [heavy 准备阶段下载 action 归档超时（S2）](0001-heavy-action-download-timeout.md) | resolved |
