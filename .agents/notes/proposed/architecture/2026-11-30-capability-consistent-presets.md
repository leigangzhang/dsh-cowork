# Proposal: 预设提示词由能力清单生成，master 每轮看到权威状态

Status: proposed
Date: 2026-11-30
Class: architecture

## Problem

三个预设的提示词（[src/platform/presets.ts](../../../../src/platform/presets.ts)）是手写的英文句子，与插件和宿主实际具备的能力之间没有任何机制保持一致。真实使用中出现了四类后果（[侦察记录](../../../../docs/plan/v0.3/handoff/REDESIGN_R1_HOMEPAGE_RECON.md)）：

- **承诺做不到的事（H3、L9）。** master 两次对用户说「结果回来后我再同步给你」「等它的 handoff 再决定」。但当前宿主没有通知通道：`NoopTopicNoticePort` 让所有通知停在 `pending`，master 不会被唤醒。而 `MASTER_PERSONA` 写着「Review verdicts still arrive as messages」，并要求用 `cowork_notices` 读取报告，让模型以为自己会被通知。
- **叙述与事实不符（L9）。** master 说「那 4 个 topic 各自在跑」，实际只有 1 个；把用户手动归档说成「验收后被标记 resolved」。master 的上下文里没有权威的项目状态，只能凭记忆和推测。
- **自相矛盾的要求造成噪音（H9、L10）。** `TOPIC_PERSONA` 同时要求「用 `cowork_topic_report` 报告进度」和「完成或阻塞时必须调用 `cowork_handoff`」。两者都会写 `topic-reported`，所以每次交付产生两条几乎相同的记录。
- **描述过时的规则。** `MASTER_PERSONA` 写着「never merges into main」，`TOPIC_PERSONA` 写着「自己请求独立评审」；R4、R9 落地后，这些句子会直接误导模型。现在没有任何检查能发现这类过时。

对应的不变量是 `INV-COMM-1`（系统不承诺它做不到的事）和 `INV-NOISE-1`（一次交付只产生一条进度记录），见[验证框架](../../implemented/testing/2026-12-01-verification-contract.md)。

## Proposal

1. **能力清单。** 新增 `src/platform/capabilities.ts`，在 `apply` 时根据宿主端口和配置计算一份只读清单，例如：
   - `noticeChannel`：宿主能否主动通知会话；
   - `mergeToMain`：R9 之后为真；
   - `modelReviewer`：`"manual"`；
   - `queuedPromptCancel`：`true`（R0 P7 实测 `session/updateQueue` 的 `remove` 可撤回尚未开始处理的消息）。
   
   清单是这些事实的唯一归宿，预设、工具描述和面板文案都从它读取。
2. **预设按清单生成。**
   - 把预设拆成带条件的语句表：每条语句声明它依赖哪些能力，以及能力取什么值时才出现。
   - 例如 `noticeChannel` 为假时，master 预设中出现的语句是：「主题完成或阻塞时你不会自动收到消息；告诉用户结果会出现在主题会话和 Cowork 面板中，不要承诺稍后回来同步」；为真时才出现「完成时你会收到通知」一类的语句。
   - 预设的语言：语句本身保持英文，但要求模型使用用户的语言回答（现状不变）。
3. **承诺守卫。** 测试在每一种能力组合下渲染三个预设和全部工具描述，然后断言：
   - 能力为假时，与该能力绑定的承诺短语一律不出现。短语表与能力清单放在一起，覆盖中英文常见说法，例如「会通知你」「稍后同步」「report back」。
   - 预设中点名的每个工具，都确实挂载在该角色上（与 `INV-COST-1` 互相印证）。
   - 同一个事件不由两条语句分别要求上报。
4. **master 每轮看到权威状态。** 仿照 [memory-prompt.ts](../../../../src/platform/memory-prompt.ts) 的方式，为 master 注册一个每轮重新计算的提示段 `cowork:status`。内容是有上限的项目快照：
   - 各状态的主题数量和标题；
   - 待处理的收件箱数量；
   - 已验收但未合并的分支；
   - 最近 5 条活动。
   
   预设要求 master 只依据这一段来陈述数量和状态。快照未变时内容保持不变，以利于缓存命中。
5. **上报只有一个入口。**
   - topic 预设改为：阶段性进展用 `cowork_topic_report`，完成或阻塞用 `cowork_handoff`，同一件事不同时调用两者。
   - 插件侧去重：同一主题 30 秒内由 report 和 handoff 写入的、摘要相同的两条记录，合并为一条活动，以 handoff 为准。
6. **工具结果中说明用户接下来会看到什么。** `cowork_route` 等工具的结果增加一个由能力清单生成的 `next` 字段，例如「主题会在自己的会话中回复；结果不会自动回到 master」。这样模型转述的内容有事实依据。

## Alternatives considered

**只改写现有的预设句子。** 这能修掉今天这几处过时和错误的说法，但下一次能力变化（例如 R9 开始允许合并到 `main`）时，同样的过时会再次发生，而且没有检查能发现。

**在模型输出后做过滤，拦截承诺类的说法。** 改写模型的回复不透明，误伤难以预料；也解决不了状态叙述与事实不符的问题。

**让 master 每次回答前调用 `cowork_project_status`。** 每轮多一次工具调用和一次返回，而且模型并不总会照做。注入提示段是确定性的，并且可以缓存。

## Acceptance criteria

- [A1] `capabilities.ts` 是能力事实的唯一归宿；预设和工具描述中不再手写依赖能力的句子 — `source`
- [A2] 在每一种能力组合下，承诺守卫断言：能力为假时绑定短语不出现；预设点名的工具都挂载在对应角色上；没有一个事件被两条语句同时要求上报。每条规则都有一个合成反例证明守卫会失败 — `tests`
- [A3] master 的 `cowork:status` 提示段内容与夹具项目的实际状态一致；快照未变时，提示段内容在两轮之间逐字节相同 — `tests`
- [A4] 一次交付只产生一条 `topic-reported` 活动：先 report、后 handoff 摘要相同时，两者被合并 — `tests`
- [A5] [不变量目录](../../implemented/testing/2026-12-01-verification-contract.md)中的 `INV-COMM-1` 和 `INV-NOISE-1` 由 `violated` 转为 `holds`；`INV-COMM-1` 的 live 回放观察（master 不承诺回头同步、数量陈述与状态段一致）记入发版记录 — `tests`

## Risks

- **短语表不可能穷尽模型的所有说法。** 守卫只能约束我们自己写的提示词，约束不了模型的自由发挥。所以第 4、6 点给模型提供事实，比禁止更重要；live 回放负责观察剩余的偏差。
- **每轮注入的状态段会增加上下文。** 设置上限（例如 1500 字符），并以内容不变来保证缓存命中。
- 当宿主提供通知通道时，只需翻转 `noticeChannel`，预设和工具描述随之改变，不需要逐句修改。
