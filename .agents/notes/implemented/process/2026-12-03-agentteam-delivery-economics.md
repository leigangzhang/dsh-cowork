# Decision: AgentTeam 交付经济性——角色、并行门槛与按上下文轮换

Status: implemented
Date: 2026-12-03
Class: process

## Problem

W1 的三步交付花了 326.7M token（约 109M/步），最高成员的每步平均上下文 398,176；团队在只需要一条实现线时也启动了完整 DAG，成员在同一个 HEAD 上重复跑 heavy，低风险 finding 被拆成单条 repair 任务。队长没有按上下文轮换成员的机械依据，`verifier` 被固定为“做满 2 个任务就换人”，而不是按剩余上下文和任务连续性判断。PLAN-V0.4 §7 E13、E15、E16 要求把“什么时候建队、成员何时换、验证者做什么”写成可执行的规则，并提供读取成本的工具。本记录与 [2026-11-08 的规则分层记录](2026-11-08-agentteam-rules-layering-and-gates.md) 互相链接：那条记录拥有 DAG 与门禁的分层，本记录拥有团队使用的经济性规则。

## Decision

- [docs/agent-teams.md](../../../../docs/agent-teams.md) 在 V0.4 的 `## When to use a team` 规定：一个代码步骤，或主要改文档/配置且预计 diff < 400 行时，不建团队，主会话串行完成并用独立 reviewer 子代理；一个波次有 ≥ 2 个代码步骤且文件所有权不相交时，建团队，每步一个实现者、一个共享 verifier、一个共享 reviewer（pro）；空闲的 `visual-checker` 只在改动按 UI 证据规则属于“渲染不同”时启用。V0.5 K3 已把这批小节重写为 `## Who runs the work`、`## AgentTeam` 的 `### Rotate on context` / `### Evidence and review` 等，并把“< 400 行不建团队”的判据换成 `## Who runs the work` 的 “parallelism below two / smaller than one session”；本记录保留 V0.4 的分工决定，当前小节名以 K3 后的文档为准。
- 任何团队都不建独立的“冻结候选与 gate 身份”任务；实现者在同一任务输出里写 HEAD、干净工作树、`change-scope` 结果。实现者只做自己的第一个修复批，之后的修复、delta 评审和重录交给新成员。
- [scripts/dev/session-cost.mjs](../../../../scripts/dev/session-cost.mjs) 提供 `npm run session:cost -- --team <name>` 与 `-- --session <id> ...`：读投影缓存的 `tokenUsage.totals`、`sessionStats.steps`、`contextPressure.pressureTokens`，输出每个会话的 token、步数、平均每步上下文与合计；缺文件标 `missing`，从未启动的成员标 `not-started`，两者都不计为 0；只输出 id 与数值；`DSH_PROJCACHE_DIR` 可覆盖缓存目录。
- 每个任务后队长跑一次 `session:cost`，并把结果写进任务输出或交付台账。E15 最初的硬约束是 `verifier` 每 2 个任务轮换、delta 评审/修复/重录交给新成员、任一成员 `avgContextTokens` 或 `contextPressureTokens` 超过 30 万即轮换。
- E16 把轮换改为按上下文与连续性判断：同角色空闲成员上下文低于 15 万且下一任务读同一批文件时续用；到 15–20 万或换了对象时换新成员；30 万是硬上限。同一角色的角色说明、模型、推理强度与工具策略固定沿用 profile，任务细节只写在任务描述里，使同角色新会话共享提示前缀。
- 用户随后两次调整阈值：#135 改为 350k 继续/500k 硬停；#136 改为 500k 换对象、800k 硬停（理由是在 500k 硬停会中断正在跑的任务，重跑浪费 token）。V0.4 结束时 [docs/agent-teams.md](../../../../docs/agent-teams.md) 的有效规则是 500k/800k；**V0.5 K3 已把它统一为 30 万交接、40 万硬停**，本记录保留 V0.4 的决定与演变，不把 500k/800k 当作当前规则。
- `verifier` 的范围：同一 HEAD 已有通过结果的 heavy 通道不重跑，读 `.dsh-cowork/lanes/<runId>/<gate-id>.json` 的 exitCode，跑轻量集和一个针对被声称行为的反例；HEAD 改变使旧 lane 结果过期。无法执行验证时标为静态审查，不把别人的运行当作自己的证据。
- 队长纪律：每个 PR 只开一个后台 `gh pr checks --watch`；finding 一次批量修；评审最多 3 轮；不越过 profile 的角色与模型临时拼装成员；重负载命令经机器锁排队，推送避开其他成员的录制窗口。
- 度量：`npm run --silent session:cost -- --team v04-w1` 为 6 个会话 326,684,476 tokens、1,165 步、平均 280,416；`--team v04-w2` 为 199,121,348 tokens、822 步、平均 242,240，并输出 `not-started visual-checker`；E13/E14 单会话 75,076,065 tokens/229 步/平均 327,843；E15 单会话 17,868,529/102/175,182。来源：PR #117、#120、#125、#135、#136，[E13 RESULT](../../../../docs/plan/v0.4/handoff/ENGINEERING_E13_RESULT.md)、[E15 RESULT](../../../../docs/plan/v0.4/handoff/ENGINEERING_E15_RESULT.md)。

## Invariant impact

不改变产品承诺。[tests/acceptance/invariants.json](../../../../tests/acceptance/invariants.json) 的 statement、severity、journeys、reach 与检查状态不变；本决策只约束团队如何分工、何时轮换和验证者读什么证据，不改变任何不变量或发布门禁的判定。

## Alternatives considered

**每个步骤都建团队，包括文档/配置改动。** 否决：一条实现线没有并行收益，团队只增加建队、评审和轮换成本；< 400 行的文档/配置改动由主会话串行完成，评审交给独立子代理即可。

**按固定任务数轮换（verifier 每 2 个任务换人）。** 否决：E15 的规则在 E16 被推翻。任务数不反映上下文占用；同一批文件上的第二个任务续用更省，换对象或上下文到阈值才应该换人。

**每次新任务都换新成员。** 否决：同角色、同一批文件、上下文仍低时，换人会让新会话重读相同的文件和规则，提示前缀也不共享；E16 的“按上下文与连续性”正是为了避免这种浪费。

**保持 30 万硬上限，到点即停。** 否决：#135/#136 的用户决定是硬停会中断正在跑的任务，重跑浪费 token；改为 500k 换对象、800k 硬停。后来 V0.5 K3 又统一为 30 万/40 万，说明阈值本身是可调参数，不是本决策的固定部分。

**不提供 `session:cost`，靠成员自报。** 否决：自报的数字无法回查，也无法在任务结束后比较；读取投影缓存是唯一能覆盖已结束会话的机械来源。

**让 verifier 在每个 HEAD 重跑完整 heavy。** 否决：同一 HEAD 的通过 lane 已经绑定身份和 exitCode；重跑只增加等待，不增加证据。verifier 读 lane 并向被声称行为打一个反例，才是独立验证。

**保留单独的冻结候选任务。** 否决：HEAD、干净工作树和 `change-scope` 可以直接写在实现任务的完成输出里；单独任务多一次往返，还会让“谁声明完成”与“谁冻结”分离。

## Consequences

- 团队只在有 ≥ 2 条互不重叠的写/评审线时出现；文档与配置改动回到串行，队长和成员的空闲成本下降。
- 成本从“感觉”变成可比较的数字：每个任务后能看到 token、步数、平均上下文和当前压力；`not-started` 与 `missing` 是两种状态，不会把没启动的成员算成 0。
- 轮换阈值在 V0.4 内改过三次（30 万 → 15–20 万 → 350k/500k → 500k/800k），最终被 V0.5 K3 统一为 30 万/40 万。历史记录保留各自时点的数字；读者不应把旧阈值当成当前规则。
- profile 复用让同角色新会话共享提示前缀，代价是新成员必须从任务输出、PR 和相关 KI 重新建立上下文，不能继承旧会话的隐含知识。
- verifier 的“读 lane、不重跑”依赖 lane 结果真实且与 HEAD 绑定；如果 lane 缺失或身份不一致，verifier 必须停下报告，而不是补跑后声称独立。
- 本决策没有改变 [2026-11-08 的规则分层记录](2026-11-08-agentteam-rules-layering-and-gates.md) 中的 DAG、gate artifact 和批量收口；它细化的是团队何时存在、成员何时换、成本从哪里读。

## Testing

- [A1] `session:cost` 对归档团队、合计/平均、缺文件 `missing`、未启动成员 `not-started`、非法 id、互斥模式和 `DSH_PROJCACHE_DIR` 覆盖都有夹具 — `tests/guards/session-cost.test.mjs` — `tests`
- [A2] `npm run --silent session:cost -- --team v04-w1` 输出 6 个会话 326,684,476 tokens、1,165 步、平均 280,416，missing=0 — `docs/plan/v0.4/handoff/ENGINEERING_E13_RESULT.md` — `plan-docs`
- [A3] `--team v04-w2` 输出 199,121,348 tokens、822 步、平均 242,240，并列出 `not-started visual-checker` — `docs/plan/v0.4/handoff/ENGINEERING_E15_RESULT.md` — `plan-docs`
- [A4] V0.4 的团队门槛与轮换规则已由 K3 后的 `docs/agent-teams.md` 承接：`## Who runs the work` 写三种运行模式与并行门槛，`## AgentTeam` 的 `### Rotate on context` 写上下文轮换；`npm run check` 通过 — `docs/agent-teams.md`, `npm run check` — `plan-docs`
- [A5] 两个并行 profile 的队长 protocol 在折叠空白后 ≤ 240 字，`apply-agent-teams.py --check web` 语义一致 — `docs/plan/v0.4/handoff/ENGINEERING_E16_RESULT.md` — `decisions`
- [A6] #135/#136 的阈值改动与 `docs/KNOWN_ISSUES.md` 的 KI-87 一致；旧阈值没有残留在活规则里 — `docs/agent-teams.md`, `docs/KNOWN_ISSUES.md` — `plan-docs`
