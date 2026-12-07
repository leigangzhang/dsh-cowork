# Decision: 三种运行模式与统一的上下文上限

Status: implemented
Date: 2026-12-07
Class: process

## Problem

V0.4 之前只有一种隐含的交付形态：一个会话从开工干到 PR，需要分工时由人临时决定建 AgentTeams，超过上下文时靠人记得换会话。R2–W5 暴露出四类成本：

- 长会话每步重读 37–57 万上下文（A2），收尾还要用这些数字解释成本。
- V0.4 的越权与违规（A3）——第三次重跑、把一次授权当重跑授权、超限继续、`sleep` 等待——当时只写在文字里。
- 按上下文轮换的阈值同时写在部署 profile 和 [docs/agent-teams.md](../../../../docs/agent-teams.md) 两处，V0.4 结束时两处数值不同（KI-87）。
- [docs/agent-teams.md](../../../../docs/agent-teams.md) 把队长每次都要用的 DAG、轮换和只在 UI 验证时才用的浏览器/夹具细则混在一页，2,894 词（D6）；调度会话、执行会话与 AgentTeam 三者的分工没有一处写清（D1、A1）。

## Decision

[docs/agent-teams.md](../../../../docs/agent-teams.md) 改为回答一个问题：这件事由谁执行、怎么调度。结构是「怎么选 → 共同规则 → 三种模式 → 失败时怎么办」，并由 `agent-teams-structure` 钉住：

- **单会话**：一个 PR、几小时结束、人一直在场；不接预计超过一次上下文窗口的工作。
- **调度会话 + 执行会话**：多个阶段串行、跨半天以上。调度会话拥有计划、用户对话与授权，不写代码、不读完整记录；每个阶段在一个新执行会话里运行，输入、预先授权的动作、完成检查和报告格式由阶段模板给出。
- **AgentTeam**：至少两条互不共享可变状态的写或审线。队长拆 DAG，成员执行，独立评审裁决；profile 提供阵容、模型、effort、工具策略和短协议。

共同规则只留三种模式都适用的部分：完成定义（门禁聚合，`pre-push-checks` 选证据）、唯一交付顺序、交接内容、停止与等待、数字来源、并行前置条件。原 [docs/github-workflow.md](../../../../docs/github-workflow.md) §4.0 的交付顺序与等待规则并入这里，§4.0 只留指针；PR 在 GitHub 上怎么走仍归该文件。命令卫生（不打印完整进程命令行）上升为 [AGENTS.md](../../../../AGENTS.md) 的硬规则，因为它对所有命令都成立，不只在交付时。

**上下文上限只有一组数：30 万换对象、40 万硬停。** 适用于单会话、阶段执行会话、AgentTeam 成员和队长。到 30 万写交接、换会话或换成员；到 40 万不得再推送、开 PR、派评审。这一组数的唯一规则写处是本页；K5 的运行时上下文段与上限 hook 读同一份配置。本记录取代 [N4-7](./2026-11-08-agentteam-rules-layering-and-gates.md) 里的轮换阈值。

## Invariant impact

不改变任何产品承诺：本步只改文档的归属与检查注册表（`docs/`、`tools/workflow.json`、`tools/kinds.json`、`tools/publish.json` 的说明文字），不修改 `tests/acceptance/invariants.json`、检查状态、严重度规则、negative control 与 reproduction；两个新增检查在 `npm run check` 内运行，不进入 release evidence 通道。

## Alternatives considered

**保留 50 万 / 80 万。** 否决：W4 的 11 个会话里已有 8 个超过 20 万、最高 45.3 万，50 万线到不了拦截效果。

**给三种模式各设一组上限。** 否决：三个数就是三处漂移源，hook 只能读一个阈值；模式差异只影响「换什么对象」，不影响上限本身。

**把三种模式拆成三份文档。** 否决：读者要先决定读哪一份，而「怎么选」本身需要并排比较；一页 2,000 词内能同时给出选择表与共同规则。

**把浏览器与夹具细则留在 `agent-teams.md`。** 否决：它们只在做面板验证时用，篇幅却和队长每次都要用的 DAG、轮换等同。页内只保留一段采集预算（health 先查、复用会话、≤10 次浏览器调用、fixture apply/restore），UI 判断标准仍归 [client-ui-review](../../../skills/client-ui-review/SKILL.md)。

**为运行模式新增插件工具。** 否决：模式是调度约定，不是新能力；K4–K6 用阶段模板、运行时上下文段和 hook 落实，不扩张工具面。

**现在就删掉 `github-workflow.md` §4.0 这个编号。** 否决：V0.4 与 E1 的交接记录按 `§4.0` 引用它；保留编号、换成指针，历史链接仍然落在正确的位置。

## Consequences

收益：读一页就能判断该用哪种模式；上限、轮换、停止条件各只有一处；`github-workflow.md` 只讲一次改动在 GitHub 上怎么走。`docs/agent-teams.md` 从 2,894 词降到 1,983 词。

代价：三种模式共享 2,000 词预算，面板采集与收口细节被压缩成摘要；页的结构由 `agent-teams-structure` 固定，下一版改结构要同时改检查；profile 名单在页内与部署配置各出现一次，K4 的 `orchestration-lint` 只能检查已安装 profile 与源文件一致，不能约束这页的表格。

未落地：30 万提示与 40 万拦截要等 K5 与 K6 的 hook；在此之前它是规则，不是执行点。

## Testing

- [A1] `docs/agent-teams.md` 有六个必需小节，缺一节 `npm run check` 变红 — `plan-docs`、`agent-teams-structure`
- [A2] `docs/agent-teams.md` 1,983 词，预算 2,000；`agent-teams-budget` 在 `tools/workflow.json` 生效 — `workflow`、`plan-docs`
- [A3] `github-workflow.md` §4.0 只剩指针，没有交付顺序的第二份副本；`pre-push-checks` 的两个等待链接改指 `agent-teams.md` — `markdown-links`、`plan-docs`
- [A4] `docs/agent-teams.md` 是这组上限的唯一规则写处；PLAN 与合同只在计划与契约里引用，`docs/KNOWN_ISSUES.md` 的 KI-87 行使用同一组数；部署 profile 里的 50 万/80 万由 K4 一并改写 — `decisions`（部署配置在仓库外，本记录保存一次性比对结论，CI 覆盖标 unpinned）
- [A5] `npm run check` 与 `npm run check:self-test` 均 exit 0；`tools/kinds.json` 的 `agent-teams-structure` 骨架检查通过 kind-manifest — `workflow`
