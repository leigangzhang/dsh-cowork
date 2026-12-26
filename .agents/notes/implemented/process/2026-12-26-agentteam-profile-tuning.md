# Decision: AgentTeam profile 收敛、路由统一与配置注释清理

Status: implemented
Date: 2026-12-26
Class: process

## Problem

`.agents/skills/dispatcher-sessions/assets/profiles/agent-teams.patch.yml` 是仓库内 AgentTeam profile 的唯一源文件，但注释里混有三类问题：

- 历史实测记录与自相矛盾的数字留在配置里，例如 `maxMembers: 8` 旁边写着 `member cap (4)`；部分数字没有可查来源。
- 成员 provider 混用 `deepseek-official` 与 `deepseek-account`，fallback 又单独指向 `deepseek-account`，路由来源不统一。
- 三个带专职成员的模板已不再匹配当前工作形态，选择表与 profile 名单仍列出它们；`code` 工具策略的注释还引用了已删除模板的事故。

成员未写 fallback 时是否继承顶层 fallback、fallback 与主路由相同时如何处理，此前只凭注释判断，需要按已安装的 `@nanmicoder/dsh-agent-teams` 0.1.32 源码核对后再决定评审、裁决成员的 fallback 写法。

## Decision

本记录与 [2026-12-07 编排资产进仓库](2026-12-07-orchestration-assets-in-repo.md) 部分重叠：那条记录继续拥有资产位置、安装脚本和运行规则；本记录只调整 profile 名单、provider、fallback 与注释。

- **provider 统一为 `deepseek-account`。** 顶层 `memberLlmProvider` 与每个成员、每个 flow mapping 的 `provider` 都写 `deepseek-account`；模型与 `reasoning_effort` 保持不变。每个成员显式写 `provider`、`model`、`reasoning_effort`，由 `orchestration-lint` 检查，防止再次漂移到别的 provider 或漏写档位。
- **删除三个模板并同步选择表。** profile 现在保留 6 个模板：`impl-review`、`impl-review-parallel`、`impl-review-triangle`、`refactor-parallel`、`pair-review`、`ad-hoc`。只读调研、竞争假设调试和多脚本并行改造改用 `ad-hoc` 或调度会话（已写入 [agent-team.md](../../../../.agents/skills/dispatcher-sessions/references/agent-team.md#choose-the-profile)）。`orchestration-lint` 检查选择表与 profile 名单双向一致。
- **不配置 fallback，让成员失败时停下。** 0.1.32 源码依据：
  - `lib/members.js:101-105` 列出可回退失败码（含 `ACCOUNT_QUOTA`、`ACCOUNT_TOKEN_INVALID`、`ACCOUNT_SIGN_IN_REQUIRED`）。
  - `lib/members.js:110-115` 的 `selectFallbackRoute` 只检查是否已切换、fallback 是否存在和失败码，不比较 fallback 与主路由；即使两者相同也会返回 `retry: true` 并标记切换。
  - `lib/members.js:289-310` 的 `commitFallbackRoute` 写入 `activeProvider`、`activeModel` 和 `fallbackActive: true`；`lib/members.js:327-362` 在 `fallbackActive` 后丢弃原 `reasoningEffort`，所以同路由 fallback 仍会重试一次并改用默认档位。
  - `lib/members.js:729-737` 在 fallback 未配置时直接 `next()`，把失败交回宿主；因此移除 fallback 后成员遇到这些失败会报错停下。
  - `lib/tools.js:2507` 用 `template.fallback ?? profile.fallback ?? input.config.fallback` 解析成员 fallback，成员不写时会继承顶层 `deepseek-flash`；`lib/profiles.js:331-337` 只接受对象或省略，无法用 null 让单个成员退出继承。因此只删 pro 成员的 fallback 不足以阻止降级，必须同时去掉顶层 fallback 和所有成员 fallback。
  - 最终取舍：所有成员都不自动切换路由，评审、裁决成员不会静默降到 flash；代价是这些成员遇到配额/鉴权类失败时不再自动重试到 flash，而是失败上报。
  - `orchestration-lint` 在顶层 `config`、任一 profile、任一成员三层检查 `fallback`：出现该键即报错，并说明插件会切换路由、清空档位，评审成员可能静默降级。
- **注释只留约束，实测记录移到本记录。** `maxMembers` 的报错文案改为由配置值决定，依据 `lib/tools.js:1240-1241`。旧注释中的实测经验保留在这里，数字都没有可回查的来源，标「未核实」：
  - 每个成员起步约 2.7 万 tokens、首轮无缓存折扣、3 人合适且 4 人留余量 — 未核实（来源仅旧配置注释）。
  - 三轮实测中端到端缺失是复发率最高的一类缺陷 — 未核实（来源仅旧配置注释）。
  - 未显式写 effort 的成员思考占比 81%，高于显式 high 的 64%；低档 A/B 未见收益 — 未核实（来源仅旧配置注释）。
  - 旧注释称 `add_member` 传入的 effort 会被吞；0.1.32 源码中 `lib/tools.js:1243-1260` 与 `lib/members.js:391-480` 都把显式 `reasoning_effort` 纳入 selection 并写回成员，但未在真实宿主复测 — 未核实；配置不再保留该说法。
  - `deepseek-flash` 解码速度约比 pro 快一倍 — 未核实（来源仅旧配置注释），已从配置删除。
  - `code` 工具策略的历史踩坑细节已从配置移出；当前约束保留在配置与源码：owner 声明的 deny 名不会被宽容重试放宽（`lib/tool-policies.js:120-141`、`lib/harness-compat.js:652-671`），`allow` 列表会清空路由渐进披露所需工具。
- **配置注释修正。** 删除过期说法、自相矛盾数字、旧值对比和已删除模板的引用；`reasoning_effort` 注释只说明“不写会继承队长档位”，`default` 等于不指定档位；`ad-hoc` 模板说明固定执行/判断分工并把档位预先钉死。

## Invariant impact

不改变任何产品承诺，也不修改 `tests/acceptance/invariants.json`、证据状态、journey 或发布门禁；本次只调整 AgentTeam profile 源文件、编排 lint、技能目录索引、相关测试和决策记录。

## Alternatives considered

**保留顶层 `deepseek-flash` fallback，只给评审成员写同路由 pro fallback。** 否决：0.1.32 的 `selectFallbackRoute` 不比较路由是否相同，同路由 fallback 仍会重试一次并清空 `reasoningEffort`，不是失败停下；而成员漏写 fallback 时仍会继承顶层 flash，风险继续存在。

**删掉 pro 成员的 fallback 但保留顶层 flash fallback。** 否决：`lib/tools.js:2507` 的继承链会让未写 fallback 的 pro 成员直接降到 flash，正好违反目标。

**只修改配置注释，保留历史实测数字不标来源。** 否决：没有出处的数字与“member cap (4)”这类矛盾会让读者误以为仍然成立，统一移入决策记录并标「未核实」。

**继续在 profile 里保留三个专职模板。** 否决：它们与现在的调度方式重复且长期无人维护；`ad-hoc` 和调度会话能覆盖这些工作形态，保留只会增加名单漂移。

## Consequences

- profile 名单从 9 个收敛为 6 个；选择表与 profile 由 `orchestration-lint` 双向校验，新增或删除模板漏改一边会变红。
- 成员路由不再静默切换；配额/鉴权类失败会显式失败，需要队长或调度会话决定重试或换路由。
- 评审、裁决成员与执行成员使用同一 `deepseek-account` provider，模型和档位保持不变。
- 旧配置注释里的数字不再被当作当前事实；需要引用时以本记录的「未核实」标注为准，复测后再改写来源。
- `@nanmicoder/dsh-agent-teams` 的源码行号按 0.1.32 版本核对，升级插件后需要重新核对 fallback 与工具策略源码。

## Testing

- [A1] 每个成员缺少 `provider`、`model`、`reasoning_effort` 之一时 `orchestration-lint` 报错；成员 provider 或顶层 `memberLlmProvider` 不是 `deepseek-account` 时报错，引号、flow mapping、注释写法都不能绕过 — `workflow`、`tests`（`tests/guards/orchestration-lint.test.mjs`、`check-invariants.mjs --self-test`）
- [A2] `agent-team.md` 选择表与 profile 名单双向一致：表缺模板或表多出未声明模板都会报错；live profile 与 live 表通过检查 — `agent-skills`、`tests`
- [A3] profile 经 `apply-profile.mjs` 的 YAML 子集解析后，6 个模板的成员模型与 `reasoning_effort` 与改动前相同，provider 全部为 `deepseek-account`，没有 `fallback` 配置 — `source`、`tests`（`tests/orchestration/apply-profile.test.mjs`）
- [A4] 三个被删除模板的名字不再出现在当前仓库文件；`agent-team.md` 已写明对应工作改用 `ad-hoc` 或调度会话 — `agent-skills`、`decisions`
- [A5] 顶层 `config`、任一 profile、任一成员出现 `fallback` 时 `orchestration-lint` 报错并说明切路由/清档位原因；live profile 无 fallback 通过检查 — `workflow`、`tests`
