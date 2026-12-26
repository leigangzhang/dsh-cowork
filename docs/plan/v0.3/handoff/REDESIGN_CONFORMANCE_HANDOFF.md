# R2–R13 conformance to the V2 verification contract

> 2026-12-09 superseded：本表已由 V0.6 T1 的裁决取代，见 [R 系列去留与不变量归属](../../../../.agents/notes/implemented/process/2026-12-09-redesign-series-disposition.md)。下表保留当时的 disposition 与指向提案的链接，不再作为执行入口。

- 日期：2026-12-02
- 上级计划：[PLAN-V0.3](../PLAN.md)
- 输入：[REDESIGN_HANDOFF](./REDESIGN_HANDOFF.md)（2026-12-01 superseded）、[R1 侦察](./REDESIGN_R1_HOMEPAGE_RECON.md)、各步骤提案
- 范围：只登记 disposition，不重写提案正文，不修改任何提案的验收条目

## 怎么用

PLAN-V0.3 取代了旧 F/R1 的验证安排，并暂停 R2–R13，直到各自按 V2 契约重新基线化。本表是那次重新基线化的唯一入口：执行某一步时，先在该步骤的提案中补 `## Invariant impact`、受影响旅程、适用 lane 与 negative control，再把本表对应行的状态改为“已 rebaseline”；不要在本文件里写产品决定。

| 步骤 | 提案 | 当前 disposition | rebaseline 时要补 |
|---|---|---|---|
| R2 | [事件日志作为事实来源](../../../../.agents/notes/implemented/process/2026-12-09-redesign-series-disposition.md) | 需按 V2 契约 rebaseline | `## Invariant impact`、`INV-STATE-1`/`INV-FLOW-3` 的受影响 check 与 reproduction、状态重算规则 |
| R3 | [宿主无关核心、宿主端口、CLI](../../../../.agents/notes/implemented/process/2026-12-09-redesign-series-disposition.md) | 需按 V2 契约 rebaseline | `## Invariant impact`、`INV-COST-1` 的 lane 与负控、跨进程旅程声明 |
| R4 | [用户验收门禁与手动 AI 复核](../../../../.agents/notes/implemented/process/2026-12-09-redesign-series-disposition.md) | 需按 V2 契约 rebaseline | `## Invariant impact`、`INV-FLOW-2`/`INV-SAFE-1` 的 review 生命周期 check、reviewer 只读边界 |
| R5 | [跨进程合并锁](../../../../.agents/notes/implemented/architecture/2026-11-30-cross-process-merge-queue.md) | 需按 V2 契约 rebaseline | `## Invariant impact`、`INV-SAFE-1` 的 `merge-cross-process` 从 blocked 转 passing 的退出条件 |
| R6 | [证据与版本号解绑、heavy 收窄](../../../../.agents/notes/implemented/process/2026-11-30-risk-tiered-gates.md) | 需按 V2 契约 rebaseline | `## Invariant impact`、release 层级与 `verify:release` 的兼容说明、不得放宽既有阻塞 lane |
| R7 | [client bundle 压缩与按需加载](../../../../.agents/notes/implemented/process/2026-12-09-redesign-series-disposition.md) | 需按 V2 契约 rebaseline | `## Invariant impact`、`INV-PERF-1`/`INV-UI-2` 的 budget 指标与样本 |
| R8 | [路由先判断后投递](../../../../.agents/notes/implemented/architecture/2026-11-30-routing-delivery-rules.md) | 需按 V2 契约 rebaseline | `## Invariant impact`、`INV-ROUTE-1`/`INV-ROUTE-2` 的 live/keyless 证据更新、reproduction 退出条件 |
| R9 | [主题独立分支与合并到 main](../../../../.agents/notes/implemented/architecture/2026-11-30-topic-branch-merge-to-main.md) | 需按 V2 契约 rebaseline | `## Invariant impact`、`INV-FLOW-1` 的 default 合并旅程、冲突/初始提交 repro 的退出条件 |
| R10 | [面板操作以用户身份执行](../../../../.agents/notes/implemented/process/2026-12-09-redesign-series-disposition.md) | 需按 V2 契约 rebaseline | `## Invariant impact`、`INV-UI-1` 的 browser check 与负控 |
| R11 | [面板主题与收件箱自动更新](../../../../.agents/notes/implemented/process/2026-12-09-redesign-series-disposition.md) | 需按 V2 契约 rebaseline | `## Invariant impact`、`INV-UI-2` 的 `panel-live-refresh` 恢复与 `refreshMs` budget 样本 |
| R12 | [预设由能力清单生成](../../../../.agents/notes/implemented/architecture/2026-11-30-capability-consistent-presets.md) | 需按 V2 契约 rebaseline | `## Invariant impact`、`INV-COMM-1`/`INV-NOISE-1` 的 transcript 与 budget 证据 |
| R13 | [用户输入投递契约](../../../../.agents/notes/implemented/bug-fix/2026-11-30-user-input-delivery-contract.md) | 需按 V2 契约 rebaseline | `## Invariant impact`、`INV-COMM-2` 的 seam/live reproduction 退出条件 |

## 已离开本表的步骤

- F、R1 不再执行：R1 侦察的 H/L 发现已经进入不变量 `sources` 或 [dispositions](../../../../tests/acceptance/dispositions.json)，由 `npm run check` 的 recon 守卫检查。
- R0 已交付，结论在 [REDESIGN_R0_PROBE_RESULT](./REDESIGN_R0_PROBE_RESULT.md)。

## 不变的前提

- 本表不授权任何修复，也不改变 PLAN-V0.3 的严重度规则；R2–R13 的提案在 rebaseline 之前保持 proposed 状态。
- 旧分支和 draft 不合并；rebased 提案必须保留自己的验收 ID，并按 `tools/invariant-catalog.mjs` 的规则引用真实不变量与检查。
