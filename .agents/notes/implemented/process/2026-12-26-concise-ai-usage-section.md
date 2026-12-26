# Decision: PR 描述增加精简版 AI 参与度一节

Status: implemented
Date: 2026-12-26
Class: process

## Problem

[2026-11-13 review/PR/skill 工作流](2026-11-13-review-pr-and-skill-workflow.md) 删除了 `pr-description` 的完整 AI Usage 内容（五阶段百分比、徽章和完整 disclosure 表），理由是本仓库没有评分基础设施。现在需要恢复一节精简的 AI 参与度说明：读者要能看到哪些步骤由 AI 做、哪些由人做、哪些结论没有人核实过，但不需要百分比、评分或徽章。

## Decision

- [.agents/skills/pr-description/SKILL.md](../../../../.agents/skills/pr-description/SKILL.md) 的 PR 骨架在 `## Evidence` 后增加第五节 `## AI usage`；正文说明哪些步骤由 AI 做、哪些步骤由人做（决策、修改、审查），以及哪些结论没有人核实过，不写百分比、评分、等级或徽章。
- 这一节随工作和审查状态更新；已有打开的 PR 不追溯补写。
- [docs/github-workflow.md](../../../../docs/github-workflow.md) 的 PR 创建说明、流程图和合并前清单同步列出第五个标题及上述限制。
- [tests/guards/workflow.test.mjs](../../../../tests/guards/workflow.test.mjs) 要求技能声明 `## AI usage` 及精简内容的四个关键约束。
- 已删除的 PR 元数据校验脚本不重建，不新增 PR 正文自动校验，`.github` 下的 workflow 不变；原计划中同步该元数据脚本的步骤因此不适用，PR 描述里写明这一点。
- 本记录只取代 [2026-11-13 review/PR/skill 工作流](2026-11-13-review-pr-and-skill-workflow.md) Deltas 表中 `pr-description` 删除 AI Usage 的那一条；该记录其余决定不变，并在该行所在表下回链本记录。

## Invariant impact

本变更不改变任何产品承诺；它只调整 PR 描述流程、相关文档和技能守卫。

## Alternatives considered

**继续不写 AI 参与度。** 否决：用户明确要求恢复这一节，精简格式不需要评分基础设施，也能让审查者看到未核实的部分。

**照搬参考仓库的五阶段百分比、AI-DECLARATION 徽章和完整 disclosure 表。** 否决：用户明确不要百分比、评分或徽章；本仓库也没有对应级别表和评分流程，照搬会增加无法由现有证据支撑的精度。

**重新引入 PR 正文自动校验脚本并接入 CI。** 否决：已删除的脚本没有当前消费方，PR 正文当前没有自动校验；恢复它会扩大改动面到 CI workflow，并与「不重建校验脚本」的决定冲突。真实性仍由作者和审查者负责。

## Consequences

- 新建或更新 PR 描述时多一个简短的 `## AI usage` 章节；旧 PR 保持原样。
- 没有机器校验 PR 正文；守卫只证明技能和文档声明了这一结构及禁止项，审查者判断实际填写是否准确。
- 若以后需要量化或自动校验 AI 参与度，应另写决策记录并先确认评分依据和消费方。

## Testing

- [A1] `pr-description` 声明 `## AI usage`，并要求写出 AI 步骤、人工步骤和未核实结论，禁止百分比、评分、等级和徽章 — `agent-skills`
- [A2] `docs/github-workflow.md` 的 PR 创建说明、流程图和合并前清单都列出第五个标题 — `plan-docs`
- [A3] `tests/guards/workflow.test.mjs` 要求五个标题和 AI usage 的四个关键约束 — `tests`
