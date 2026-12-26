# Decision: 调度会话 + 执行会话的交付方式

Status: implemented
Archived: 2026-12-25
Date: 2026-12-05
Class: process

## Problem

R2–W5 是跨天的多阶段交付：code-health 结算、开关切换、证据重录、宿主矩阵和收尾各自需要读不同的文档、拿不同的授权，并共用一台 Mac 的 heavy 锁。一个长会话会在阶段之间累积上下文，把前一阶段的细节带进后一阶段；每个阶段都手动建会话又需要人在场，无法在阶段结束时自动推进。AgentTeam 不适合这种形状：阶段严格串行，没有互不重叠的并行写域，成员和队长还要反复重新建立同一份计划上下文。

## Decision

- 交付拆成两种会话。**调度会话**拥有计划、用户对话、授权和下一阶段的决定；它不写代码，不改仓库文件，不跑会改变状态的 git/gh 命令，不跑重负载命令，不建 AgentTeam。**执行会话**只完成一个阶段，拿阶段模板、上一阶段的交接和报告格式，完成后停下等下一阶段。
- 执行会话通过 DSH web 宿主的 `sessionController` 创建：`sc.create` 建普通顶层会话（委派深度 0，用户可在 GUI 中直接打开），`sc.prompt` 投递任务正文，`sc.inspect` 读状态；工具脚本是仓库外的 `dsh-orch.mjs`，通过宿主的 Node 调试端口连接。不使用 fork 或 subagent 充当执行会话：它们不是用户可打开的顶层会话，且会继承创建者的模型与上下文。
- 每个执行会话的任务正文按固定结构组装：一行阶段说明；要读的文档与当前起点 `main`；通用规则全文；本阶段对应小节；停止条件；上一阶段报告里的“下一阶段输入”原文；报告格式。阶段模板里的预授权只属于该阶段，不把其他阶段的授权带过去。
- 执行会话只按固定格式报告：`阶段 / 状态 / main / PR / 证据 / 开关 / KI / 成本 / 待决 / 下一阶段输入`。报告是证据，不是事实；调度会话在进入下一阶段前用只读命令核对：`git fetch origin` 后 `git log --oneline -5 origin/main`、`gh pr view <号> --json state,mergedAt,mergeCommit`、`gh run list --branch main --limit 5`，S1 之后加 `heavy-nightly`，S2 之后加 `gh variable list` 与 `gh workflow list --all`。
- 监控以事件为主、定时为辅：主要靠执行会话的回合结束和消息推进；V0.4 用 `schedule_create({ every_seconds: 600 })` 每 600 秒做一次只读巡检，规则是审批挂起超过 3 分钟通知用户、回合进行中 20 分钟无新事件询问、发现 `sleep N; gh …` 提醒改用后台作业、同一失败命令连续两次让执行会话停下、上下文到上限让它在 PR 边界停下。V0.5 K4 已用事件驱动/插件调度取代这套定时巡检，本记录保留 V0.4 的做法作为历史。
- 执行会话的上下文上限是 60 万。到上限时在 PR 边界停下，用普通消息报告；调度会话新建一个续跑会话，任务正文沿用阶段模板，把“上一阶段交接”换成原报告的“下一阶段输入”，并加一句“从 <PR 或步骤> 继续，不重做已合并的部分”。同一阶段最多换一次续跑会话。
- 实际运行：调度 `session-ee194f02-806a-4fe5-ad0f-382459498f7b`；执行 A `session-b08bd292-5d81-4333-a26d-eaa1c7a41479`（S0–S3）、A 的续跑 A2 `session-a4e31b22-fe24-4eed-97cc-f15854e3ab20`、B `session-464aa10f-a776-42e5-83a4-177e31ba3de4`（S4–S5 E10）、C `session-01103c34-e2bf-4512-ab8a-40351350927d`（S5 收尾与台账）。S3/S5 写台账前，调度会话把自己的 id 和当时的 `session:cost` 发给执行会话，使台账 token 包含调度会话和全部执行会话。
- V0.5 K3 已把会话上限统一为 30 万交接、40 万硬停，并在 [docs/agent-teams.md](../../../../docs/agent-teams.md) 的 `## Dispatcher and execution sessions` 写明“调度会话拥有计划与授权、每个阶段由新执行会话完成、验证报告后把交接交给下一阶段”。本记录的 60 万和 600 秒只描述 V0.4 的实际做法。

## Invariant impact

不改变产品承诺。[tests/acceptance/invariants.json](../../../../tests/acceptance/invariants.json) 的 statement、severity、journeys、reach 与检查状态不变；调度与执行会话只改变谁在什么时候执行阶段任务，不改变任何检查、证据字段或发布门禁。

## Alternatives considered

**用一个长会话完成 R2–W5 的全部阶段。** 否决：60 万上下文上限会在阶段中间触发，且会把前一阶段的授权和细节带进后一阶段；阶段之间的“报告是证据、不是事实”的复核也会消失。

**用 AgentTeam 承载 R2–W5。** 否决：阶段严格串行，没有互不重叠的并行写域；重负载共用一台 Mac 的锁，团队并行没有收益，反而增加建队、成员轮换和队长协议的成本。

**每个阶段都手动建执行会话。** 否决：阶段之间需要人盯着才能推进，与“用户不常在”的前提冲突；调度会话通过调试端口自动 `create`/`prompt`，才可能在阶段结束后继续。

**用 fork 或 subagent 当执行会话。** 否决：需求是用户能在 GUI 里打开并查看每个执行会话；fork/subagent 不是顶层可打开会话，且会继承创建者的 prompt、模型与上下文，无法保证“新阶段从交接开始”而不是从旧上下文开始。

**每个阶段都新建一个全新会话，不复用。** 最初的任务模板是这么写的，但实际执行改成 A 做 S0–S3、B 做 S4–S5：每个阶段重新建会话会重复读同一份阶段模板和仓库文档，而 heavy 锁又让阶段无法真正并行；按阶段边界报告、在 60 万时续跑，已经能隔离授权和上下文。

**把 600 秒定时巡检当成主推进机制。** 否决：巡检是只读兜底，真正推进靠执行会话的回合结束和消息；V0.5 K4 进一步把定时巡检换成事件驱动，减少调度步数和 token。V0.4 的 600 秒规则保留在台账里作为历史，不再是当前做法。

## Consequences

- 调度会话成为独立角色：它读报告、核对仓库事实、把用户原话转给执行会话，但不写代码、不替用户批准、不授予开关或合并。执行会话的报告是 bounded summary，不是完整转录。
- 自动建会话依赖 DSH web 宿主暴露 `sessionController` 的调试端口；宿主重启后 WebSocket 地址会变，需要重新发现端口和 `where`/`list` 确认。这是 V0.4 的运维成本，不隐藏。
- 60 万上限和 600 秒巡检在 V0.4 有效；V0.5 K3 改为 30 万交接/40 万硬停，K4 改为事件驱动。历史记录（台账、阶段报告）里的“60 万”“600 秒”不能再当作当前规则。
- 台账的 token 合计包含调度会话与全部执行会话；V0.4 收尾的 480.0M 是包含调度、A/A2/B/C 与 12 个评审子代理的全量口径，不能与单阶段数字相加。
- 续跑会话让同一阶段在 60 万后继续，但“同一阶段最多换一次”限制了无限续跑；第二次仍然 blocked 时调度会话停下报告用户。

## Testing

- [A1] 调度会话 `session-ee194f02-806a-4fe5-ad0f-382459498f7b` 与执行 A/A2/B/C 的 id 和 token 出现在[交付台账](../../../../docs/plan/v0.4/handoff/ENGINEERING_REDUCED_LOAD_HANDOFF.md) 的 R2、W5、V0.4 收尾行；`session:cost` 能复算 — `docs/plan/v0.4/handoff/ENGINEERING_REDUCED_LOAD_HANDOFF.md` — `plan-docs`
- [A2] 每个阶段报告使用固定十项格式；调度会话在进入下一阶段前用 `git log`、`gh pr view`、`gh run list` 只读核对 — `docs/plan/v0.4/handoff/ENGINEERING_REDUCED_LOAD_HANDOFF.md` — `plan-docs`
- [A3] 执行 A 到 60 万后由 A2 续跑，任务正文包含原报告的“下一阶段输入”和“从 PR/步骤继续，不重做已合并部分” — `session-b08bd292-5d81-4333-a26d-eaa1c7a41479`, `session-a4e31b22-fe24-4eed-97cc-f15854e3ab20` — `plan-docs`
- [A4] 调度会话通过 `dsh-orch.mjs` 的 `create`/`prompt` 自动建会话；探测会话确认 cwd、`agentPreset`、权限与 `subagent` 可用后才建正式会话 — `session-ee194f02-806a-4fe5-ad0f-382459498f7b` — `decisions`
- [A5] V0.5 K3 之后 [docs/agent-teams.md](../../../../docs/agent-teams.md) 的 `## Dispatcher and execution sessions` 写 30 万/40 万与事件驱动等待；旧的 60 万/600 秒只留在历史记录 — `docs/agent-teams.md`, `npm run check` — `plan-docs`
