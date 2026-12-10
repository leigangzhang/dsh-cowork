# Decision: 预设提示词由能力清单生成，master 每轮看到权威状态

Status: implemented
Date: 2026-11-30
Class: architecture

## Problem

三个预设的提示词（[src/platform/presets.ts](../../../../src/platform/presets.ts)）曾是手写的英文句子，与插件和宿主实际具备的能力之间没有任何机制保持一致。真实使用中出现了四类后果（[侦察记录](../../../../docs/plan/v0.3/handoff/REDESIGN_R1_HOMEPAGE_RECON.md)）：

- **承诺做不到的事（H3、L9）。** master 两次对用户说「结果回来后我再同步给你」「等它的 handoff 再决定」。但当前宿主没有通知通道：`NoopTopicNoticePort` 让所有通知停在 `pending`，master 不会被唤醒。而 `MASTER_PERSONA` 写着「Review verdicts still arrive as messages」，并要求用 `cowork_notices` 读取报告，让模型以为自己会被通知。
- **叙述与事实不符（L9）。** master 说「那 4 个 topic 各自在跑」，实际只有 1 个；把用户手动归档说成「验收后被标记 resolved」。master 的上下文里没有权威的项目状态，只能凭记忆和推测。
- **自相矛盾的要求造成噪音（H9、L10）。** `TOPIC_PERSONA` 同时要求「用 `cowork_topic_report` 报告进度」和「完成或阻塞时必须调用 `cowork_handoff`」。两者都会写 `topic-reported`，所以每次交付产生两条几乎相同的记录。
- **描述过时的规则。** `MASTER_PERSONA` 写着「never merges into main」，`TOPIC_PERSONA` 写着「自己请求独立评审」；R4、R9 落地后，这些句子会直接误导模型。当时没有任何检查能发现这类过时。

对应的不变量是 `INV-COMM-1`（系统不承诺它做不到的事）和 `INV-NOISE-1`（一次交付只产生一条进度记录），见[验证框架](../testing/2026-12-01-verification-contract.md)。

## Decision

阶段 1a 已落地以下规则：

- **能力清单。** [src/platform/capabilities.ts](../../../../src/platform/capabilities.ts) 在加载时给出冻结的只读记录：`noticeChannel: false`（宿主还没有通知通道）、`mergeToMain: false`（T6 之前不允许合并到 `main`）、`modelReviewer: 'manual'`、`queuedPromptCancel: true`。清单是这个事实的唯一归宿；预设、`cowork_topic_report` 描述和面板文案都从它读取。
- **预设按清单生成。** 三个预设的人设拆成带条件的语句表：每条语句声明它依赖哪些能力、取什么值时出现。`noticeChannel` 为假时，master 看到的是「主题完成或阻塞时你不会自动收到消息；告诉用户结果会出现在主题会话和 Cowork 面板中，不要承诺稍后回来同步」，topic 看到的是「master 不会被你的上报唤醒」。`mergeToMain` 为假时保留「插件不会合并到 `main`」。语句保持英文，要求模型使用用户语言的句子不变。
- **承诺守卫。** [tests/platform/capabilities.test.mjs](../../../../tests/platform/capabilities.test.mjs) 在全部 16 种能力组合下渲染三个预设与 `cowork_topic_report` 描述，断言三件事：能力为假时绑定短语一律不出现（中英文短语表在 `CAPABILITY_PROMISES`）；预设点名的每个工具都已注册并对该角色开放；同一个事件不由两条语句分别要求上报。每条规则都有合成反例证明守卫会失败。注册的 29 个工具描述也按当前能力检查一遍。
- **master 每轮看到权威状态。** [src/platform/memory-prompt.ts](../../../../src/platform/memory-prompt.ts) 新增 `cowork:status` 段（`order=910`，只注册给 `cowork-master`），复用记忆段的每 agent 注册与 digest 缓存。内容由 [src/platform/project-status.ts](../../../../src/platform/project-status.ts) 每轮同步读取：各状态主题数量与标题、待处理收件箱数量、已验收但未合并的分支、最近 5 条活动。上限 1500 码点；快照不变时逐字节相同；读取或校验失败显示「status unavailable」，并要求 master 不要陈述数量、改用 `cowork_project_status`。
- **上报只有一个入口。** topic 预设改为：阶段性进展用 `cowork_topic_report`，完成或阻塞用 `cowork_handoff`，同一件事不同时调用两者。插件侧在 [src/store/activity.ts](../../../../src/store/activity.ts) 去重：同一主题 30 秒内由 report 和 handoff 写入的、`kind` 与截断摘要相同的两条记录合并为一条 `topic-reported`，保留较早的行；结果带 `noticed: false` 与 `duplicateOf`，store 格式不变。
- **`cowork:memory` 的读取移到 [src/platform/project-memory.ts](../../../../src/platform/project-memory.ts)，** 让 [src/app/apply.ts](../../../../src/app/apply.ts) 保持 30 KiB 装配预算以内；行为与缓存语义不变。

本阶段不包含：工具结果的 `next` 字段（提案第 6 条）、live 回放（A5 的观察）。它们与 V0.7 L8 的新工具和 `TOOL_ACCESS` 一起由 V0.7 承接。

## Invariant impact

- `INV-COMM-1`（high）：删除 `master-no-unsolicited-followup` 复现；`preset-promises-match-tools` 恢复为 passing，并新增 `master-status-section` 单元检查。本 head 状态 `unverified`：两项单元检查通过，`master-claims-live` 保留 2026-12-05 的 live 录制（本机没有 `DEEPSEEK_API_KEY`，未重跑），`master-status-e2e` 因没有对应的 keyless e2e 场景保持 blocked；不写 holds。
- `INV-NOISE-1`（low）：`delivery-single-progress-record` 改为 passing；`progress-rows-per-delivery` 在 budget 通道重测为 1（target 1），改为 passing。本 head 状态 `unverified`，因为 record lane 未重录 release evidence。

## Alternatives considered

**只改写现有的预设句子。** 这能修掉今天这几处过时和错误的说法，但下一次能力变化（例如 T6 开始允许合并到 `main`）时，同样的过时会再次发生，而且没有检查能发现。

**在模型输出后做过滤，拦截承诺类的说法。** 改写模型的回复不透明，误伤难以预料；也解决不了状态叙述与事实不符的问题。

**让 master 每次回答前调用 `cowork_project_status`。** 每轮多一次工具调用和一次返回，而且模型并不总会照做。注入提示段是确定性的，并且可以缓存。

## Consequences

- 预设与工具描述不再手写依赖能力的句子。翻转 `noticeChannel` 或 `mergeToMain`，所有绑定语句随之改变，不需要逐句修改；忘记改的时候守卫会红。
- master 的计数与状态陈述有了唯一事实来源。状态段每轮重新计算，内容不变时保持逐字节一致，因此 prompt 缓存仍然命中；读不到项目时它明确说不可用，而不是给出可以自由填补的空段。
- 一次交付只留一条 `topic-reported`。report 与 handoff 仍然各自完成自己的工作（handoff 仍写审计文件、更新主题状态与 `lastDeliveryConfirmedAt`），只是第二条活动与通知不再追加。
- 短语表不可能穷尽模型的所有说法，守卫只能约束插件自己写的提示词，约束不了模型的自由发挥。所以状态段和语句表提供事实，比禁止更重要；live 回放负责观察剩余偏差，本 head 未跑。
- 每轮注入的状态段增加有上限的上下文（≤ 1500 码点）。工具 schema 增长按 KI-49 显式提高预算，见 `tests/guards/tool-schema-budget.test.mjs` 的 provenance 注释。
- `cowork:status` 是同步读取；项目文件损坏、请求目录不可读或活动流不可读时显示 unavailable，绝不返回半份快照。

## Testing

- [A1] `capabilities.ts` 是能力事实的唯一归宿；预设与工具描述中不再手写依赖能力的句子。能力记录的当前值与冻结性由 tests/platform/capabilities.test.mjs（the capability list records the current host facts）固定。 — `source`
- [A2] 全部 16 种能力组合下：能力为假时不出现绑定短语；预设点名的工具都已注册并对该角色开放；没有事件被两条语句要求上报。用例在 tests/platform/capabilities.test.mjs（preset and tool promises match the capability list in every combination、the registered tool descriptions make no promise the current capabilities cannot keep）；每条规则的反例在 each promise-guard rule rejects a synthetic counterexample。 — `tests`
- [A3] master 的 `cowork:status` 段内容与夹具项目一致，快照未变时逐字节相同，读不到时说明不可用。用例在 tests/app/apply.test.mjs（the master status section matches the fixture project and is stable between turns、an unreadable project status is stated as unavailable, never guessed、an activity stream or request directory that cannot be read makes the status unavailable、a status read skips damaged activity lines and damaged or foreign request files）与 tests/platform/memory-prompt.test.mjs 的 status 块。 — `tests`
- [A4] 一次交付只产生一条 `topic-reported`：先 report、后 handoff 摘要相同时合并，反序也保留较早行；窗口外、不同摘要、不同 kind 仍各自记录；活动流不可读时在写入前失败。用例在 tests/tools/topic.test.mjs（a report followed by a handoff with the same summary records one topic-reported event、a handoff followed by a report with the same summary keeps the handoff record、reports outside the window, with another summary, or another kind stay separate、an unreadable activity stream fails the report before any write）。 — `tests`
- [A5] live 回放（master 不承诺回头同步、数量陈述与状态段一致）本 head 未跑：缺 `DEEPSEEK_API_KEY`，`master-claims-live` 沿用上一次录制；`master-status-e2e` 仍 blocked，`INV-COMM-1` 保持 unverified。 — `tests`
- [A4-2] `progress-rows-per-delivery` 在 budget 通道实测为 1（target 1），见 `npm run test:budget` 输出与 `tests/acceptance/evidence/release.json` 的 budgets 段。 — `tests`
