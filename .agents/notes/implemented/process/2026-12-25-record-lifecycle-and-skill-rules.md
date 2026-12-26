# Decision: 记录生命周期与技能正文规则按参考仓库收敛

Status: implemented
Date: 2026-12-25
Class: process

## Problem

本仓库的 `.agents/notes/README.md` 只有 300 词的最小流程：没有归档目录与冻结清单，没有要求新记录先做取代检查，也没有写清小改动可直接删除、哪些已落地记录应保留。技能方面，`docs/AGENTS.md`、`tools/workflow.json` 与 `tests/guards/workflow.test.mjs` 把「四节式」固定成每条 skill 的强制骨架，导致新增流程技能必须补齐与内容无关的小节，而真正需要约束的「技能只写流程、事实和规则，不引用会冻结的计划路径」没有检查。

参考仓库已经用 `archived/`、只追加的 SHA-256 清单、每份记录一个文件的归档流程和按未来决策价值分类的规则解决这些问题；本仓库需要按同样结构收敛，同时保留单语言仓库和现有三份模板的事实。

## Decision

- [.agents/notes/README.md](../../README.md) 按参考仓库章节重写为 Layout and naming、Classification、Archiving and deletion、When to write one、The file format；明确只记小界面调整或纯机械改动的记录删除，已完成但仍有历史价值的归档，仍约束安全、存储格式或架构边界的保留，`proposed/` 不归档；已并入计划或被取代的提案在裁决记录写清去向后直接删除，不进入 `rejected/`；没有警示作用的 `rejected/` 删除。
- 归档保留单个文件，路径为 `archived/{class}/yyyy-mm-dd-topic-title.md`，正文不改，只在 `Status: implemented` 下加一行 `Archived: YYYY-MM-DD`；`archived/manifest.json` 记录每个归档文件的 SHA-256 且只能追加，`tools/archived-notes.mjs` 负责校验和 `--write` 追加。面向 Markdown 的文档检查跳过 `.agents/notes/archived/**`，包括其中的向外链接。
- 每份新 Agent Note 先做取代检查；已落地的记录只就地更新事实，改变决定要新写一份并与旧记录互相链接。同一规则写在 [AGENTS.md](../../../../AGENTS.md)、[.agents/notes/README.md](../../README.md)、[implemented/AGENTS.md](../AGENTS.md) 和 [implemented/TEMPLATE.md](../TEMPLATE.md)，删除「不可修改」的旧说法。本记录取代 [2026-11-13 文档管理与撰写标准](2026-11-13-documentation-and-writing-standard.md) 中「三个 skill 固定四节」的部分、[2026-11-13 review/PR/skill 工作流](2026-11-13-review-pr-and-skill-workflow.md) 测试 A2 的四段式技能骨架部分，以及 [2026-12-03 交付协议 v2](2026-12-03-delivery-protocol-v2.md) 测试 A3 的四个必填小节部分；这些记录的其他决定保持不变，并已互相链接。
- 技能只写流程、事实和规则；固定四节要求及 `skill-record` 检查删除，保留 `skill-trigger`；新增检查禁止技能引用 `docs/plan/` 下的文件。`write-docs` 不再写预算上限数值或所在文件。契约技能 `write-docs`、`prose-standard`、`trim-cot-leakage`、`code-review`、`pre-push-checks`、`pr-description`、`find-simplifications` 仍必须存在，名单只在 `tools/index-coverage.mjs` 的 `REQUIRED_SKILL_NAMES` 导出一次，由 `check-invariants` 与 guard 共用，双向目录检查保留。
- 没有 `.git` 的副本中，冻结检查只核对当前清单哈希；`--write` 直接失败。GitHub 的 `pull_request` 事件用 `HEAD^1` 作基线，显式环境变量优先，其他情况用 `HEAD`。

## Invariant impact

本变更不改变产品承诺；它只调整文档记录规则与仓库检查。

## Alternatives considered

**照搬参考仓库的双语 sidecar 与三份文件三元组。** 否决：本仓库每份记录只有一个文件，原有清单和检查也按单文件维护；引入 sidecar 会制造没有消费者的额外校验面。

**保留固定四节式技能骨架。** 否决：四节要求迫使每个新技能补齐与流程无关的小节，而真正会腐烂的是技能里指向冻结计划路径和可变数值的引用；用触发式 description、非空正文和禁止计划路径检查替代，约束更贴近事实。

**新规则只写进 README，不新写记录也不链接旧记录。** 否决：新规则改变了旧记录写下的四节式决定；按「只更新事实、决定变更另写并互链」的规则，必须让旧记录指向新记录，读者才不会把旧说法当成现行规则。

## Consequences

- 归档文件一旦封存不可修改；需要更正事实时使用活动记录或当前文档。
- 技能不再需要固定四节，但 description 仍必须以加载条件开头，且任何技能 Markdown 都不能引用 `docs/plan/`。
- 没有 `.git` 的干净副本只能验证当前清单自洽，无法对照历史基线；需要历史基线的检查在 CI 或本地 git 工作树中执行。

## Testing

- [A1] 记录结构检查拒绝 `INDEX.md`、未知顶层目录、错误深度、未知 class、坏文件名和非法归档日期，并接受空归档目录 — `decisions`
- [A2] 冻结检查拒绝修改、移动或删除已封存归档文件，以及删除或改写清单已有条目；`--write` 只追加新条目 — `decisions`
- [A3] 没有 `.git` 时只核对当前清单哈希并通过；`--write` 失败 — `decisions`
- [A4] 四份规则首页保持一致的事实/决定边界，删除旧「不可修改」说法 — `decisions`
- [A5] 无四节技能可通过检查，缺少触发式 description 仍报错，技能引用 `docs/plan/` 被拒绝 — `agent-skills`

## Related

- Supersedes: [2026-11-13 documentation and writing standard](2026-11-13-documentation-and-writing-standard.md), [2026-11-13 review/PR/skill workflow](2026-11-13-review-pr-and-skill-workflow.md) (A2 four-section skill skeleton only), and [2026-12-03 delivery protocol v2](2026-12-03-delivery-protocol-v2.md) (A3 four required sections only).
