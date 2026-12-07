# V4 接缝、transcript 与状态模型交接

- 日期：2026-12-01
- 上级计划：[PLAN-V0.3](../PLAN.md)
- 决策记录：[2026-12-01-seams-transcripts-state-models](../../../../.agents/notes/implemented/testing/2026-12-01-seams-transcripts-state-models.md)
- 上一阶段：[V3 结果](./VERIFICATION_V3_RESULT.md) · [V3 决策](../../../../.agents/notes/implemented/testing/2026-12-01-evidence-lifecycle-and-failure-proof.md)
- 分支：`agent/verification-v4-seams`
- 基线：`main` `619cbfb`（PR #106 合并后）
- 产出：V4 代码与文档改动、`docs/plan/v0.3/handoff/VERIFICATION_V4_RESULT.md`、迁移到 `implemented/testing/` 的 V4 决策记录

本文件只拥有 V4 的执行顺序、文件边界、停点和检查；承诺与验收以[决策记录](../../../../.agents/notes/implemented/testing/2026-12-01-seams-transcripts-state-models.md)为准，程序目标以 [PLAN-V0.3](../PLAN.md) V4 为准。

## 开始前

1. 确认当前分支是 `agent/verification-v4-seams`，工作区干净；如果不在该分支，从 `main` 最新的 V3 合并提交创建工作分支，不要回到旧分支重做。
2. 阅读 [PLAN-V0.3](../PLAN.md) 的 V4 与 §4（契约设计）、[V4 决策](../../../../.agents/notes/implemented/testing/2026-12-01-seams-transcripts-state-models.md)、[V3 结果](./VERIFICATION_V3_RESULT.md)、[V3 决策](../../../../.agents/notes/implemented/testing/2026-12-01-evidence-lifecycle-and-failure-proof.md)、[当前不变量目录](../../../../tests/acceptance/invariants.json)、[旅程目录](../../../../tests/acceptance/journeys.json)、[环境登记](../../../../tests/acceptance/environments.json)、[证据规则](../../../../tools/invariant-checks.mjs)、[目录编排](../../../../tools/invariant-catalog.mjs)、[release 证据规则](../../../../tools/invariant-evidence.mjs)、[契约入口](../../../../tools/verify-invariants.mjs)、[约定检查](../../../../tools/check-invariants.mjs)、[E2E runner](../../../../scripts/evidence/e2e.mjs)、[negative controls](../../../../scripts/evidence/negative-controls.mjs)、[verification report](../../../../scripts/evidence/verification-report.mjs)、[E2E 场景上下文](../../../../tests/e2e/support/context.mjs)、[宿主管线](../../../../scripts/evidence/dsh-host-session.mjs)、[发布 workflow](../../../../.github/workflows/release.yml)、[package.json](../../../../package.json)、[workflow surfaces](../../../../tools/workflow.json)、[testing.md](../../../testing.md)、[KNOWN_ISSUES.md](../../../KNOWN_ISSUES.md)。
3. 运行 `npm run change-scope -- --base 619cbfb`，确认脚手架提交只在文档、决策记录和索引内。
4. 本步骤不修改 `src/**` 产品行为；发现必须改产品代码才能完成某项检查时，停下并记录 reproduction 或 KI，不要顺手修复。
5. 本步骤会改动 `tests/acceptance/**`、`tests/e2e/support/**`（仅 reproduction/证据辅助）、`scripts/evidence/**`、`tools/invariant-*.mjs`、`package.json`、`tools/workflow.json`、`docs/**`；`tests/e2e/evidence` 已不存在，release 证据必须在最终代码 HEAD 重录。

## 冻结的边界

### inScope

- `tests/acceptance/invariants.json`（seam/transcript/property 检查与 reproduction）
- 新增 `tests/acceptance/seams/`（H1/L3 等接缝测试）
- 新增 `tests/acceptance/transcripts/`（suites/claims、faults、snapshots、guard 输入）
- 新增 `tests/acceptance/properties/`（topic/work-item/review/inbox/store 确定性枚举）
- 新增 `tests/acceptance/negative/<check id>.test.mjs`（新 passing 检查的 mutation 元测试）
- `tests/acceptance/negative/support.mjs`（`unit-mutation` → `mutation` 迁移）
- `tests/acceptance/reproductions/index.mjs`（seam/transcript reproduction 支持）
- `tests/acceptance/evidence/release.json`（最终 HEAD 重新生成）
- `tests/guards/{invariants,evidence-gate,e2e-coverage,transcripts}.test.mjs`
- `tools/invariant-{rules,checks,catalog,journeys,evidence}.mjs`、`tools/invariant-catalog-selftest.mjs`、`tools/verify-invariants.mjs`、`tools/check-invariants.mjs`
- `tools/workflow.json`（transcript 命令与 surface）
- `scripts/evidence/transcripts.mjs`（新增）；`scripts/evidence/{negative-controls,verification-report}.mjs`、`scripts/evidence/e2e.mjs`（仅 lane/报告接线）
- `package.json`（`transcripts:check`、`transcripts:record`）
- `.github/workflows/heavy.yml` 或 `release.yml`（仅在需要接入 transcript 检查时）
- `docs/testing.md`、`docs/plan/v0.3/handoff/VERIFICATION_V4_RESULT.md`、`docs/plan/README.md`、`docs/README.md`
- `.agents/notes/implemented/testing/2026-12-01-seams-transcripts-state-models.md`（落地时改写并移入 implemented）

### outOfScope

- 所有 `src/**` 产品行为：H1/L3/L5/L6/H2/H4 的修复属于 R10/R13/R2/R3/R4/R9，不在 V4。
- `reach` → 必测 lane 的自动推导（留给 V9）、live/budget lane（V8）、浏览器旅程重写（V7）、核心旅程补全（V5）、恢复/并发（V6）。
- 新增或删除不变量；改变任何 `statement`。
- 为 transcript 引入第三方快照库或新依赖；复用现有宿主与 `scripts/evidence/dsh-host-session.mjs`。
- 把任何 reproduction 改成 passing，除非对应产品修复在同一 PR（V4 不包含）。

## 执行顺序

### 1. lane 与负向控制管道

1. `tools/invariant-rules.mjs`：`LANES` 加 `transcript`；`CONTROL_KINDS` 加 `mutation`；`CONTROL_KIND_BY_LANE` 改为 unit/seam → `mutation`，keyless-e2e/browser/live/transcript → `fault`，budget → `budget-fixture`。
2. `tools/invariant-checks.mjs`：`seam` 的 `passing` 检查必须声明 `mutation`；`transcript` 证据只接受 `transcript:<suite>#<claim>`，suite/claim 必须在 `tests/acceptance/transcripts/suites.mjs` 的静态注册表中恰好出现一次；`fault` 校验改为按 lane 的注册表（E2E 继续用 `tests/e2e/support/faults.mjs`，transcript 用 `tests/acceptance/transcripts/faults.mjs`）。
3. 把现有 8 条 `unit-mutation` 负控迁成 `mutation`（`tests/acceptance/invariants.json`、`tests/acceptance/negative/support.mjs` 与 8 个元测试），不留两套 kind。
4. `tools/invariant-catalog-selftest.mjs` 补反例：seam passing 缺 mutation、transcript 未知 suite/claim、fault 用错 lane 注册表、`mutation` 缺元测试文件。
5. `tools/invariant-evidence.mjs`、`scripts/evidence/verification-report.mjs`、`tests/acceptance/reproductions/index.mjs` 接受 seam/transcript lane；`npm run check` 结构部分先能接受新 lane。

### 2. 接缝检查（H1/L3）

1. 新增 `tests/acceptance/seams/inbox-actor.test.mjs`：真实 `src/panel/inbox-api.ts` + 真实 `src/client/api.ts` 请求形状 + 真实 store；主区会话不是卡片 topic 成员时断言 `403 inbox/not-member`。用 `unit-store` 环境（自建临时项目）。
2. 新增 `tests/acceptance/seams/artifact-reply.test.mjs`：真实 `src/platform/artifact-dispatch.ts` + 真实 `src/tools/artifact.ts`；批次放回复批注 id，断言 `artifact/reply-missing` 和 `failed` 状态。
3. `tests/acceptance/invariants.json`：`INV-UI-1` 新增 reproduction `inbox-actor`（expectedFailure `inbox/not-member`）；`INV-COMM-2` 新增 reproduction `artifact-reply-in-thread`（expectedFailure `artifact/reply-missing`）。同名 check 保持 `missing`，不标 `passing`。
4. `tests/acceptance/reproductions/index.mjs`：`seam` 走与 `unit` 相同的 node:test 路径；证据仍是 `<test file>#<test name>`；`expectedFailure` 匹配断言文本。
5. `tests/guards/invariants.test.mjs` 锁定两条 reproduction 的 evidence 形态；`scripts/evidence/verification-report.mjs` 的 reproduction 运行通过。

### 3. transcript 快照（H3/H4/L9/L11）

1. 新增 `tests/acceptance/transcripts/suites.mjs`：静态 suite/claim（至少 `presets#role-tool-isolation`、`presets#master-no-unsolicited-followup`），每条 claim 有稳定 id 与描述。
2. 新增 `scripts/evidence/transcripts.mjs`：
   - `--check`：复用 `startDshHost`，为 `cowork-master`、`cowork-topic`、`cowork-reviewer` 各建会话，采集 system prompt（有界文本 + SHA-256）、可见工具名、每个工具 schema 的 SHA-256、角色；与 `tests/acceptance/transcripts/snapshots.json` 比较，漂移非零退出。
   - `--record --decision <path> --reason <text>`：更新快照，写入 `formatVersion`、`decision`、`reason`、`updatedAt`、每个 preset 的 prompt 哈希/长度、工具名与 schema 哈希。
   - `--fault <id>`：从 `tests/acceptance/transcripts/faults.mjs` 注入捕获层 fault；`--json <path>` 输出 claim 结果。
3. 新增 `tests/guards/transcripts.test.mjs`：快照 schema、decision 路径存在且提到 `INV-COST-1`/`INV-COMM-1`、suite/claim 与快照 preset 集合一致；用一个合成漂移证明比较函数能红。`npm run check:self-test` 覆盖这些反例。
4. `package.json`、`tools/workflow.json`：`transcripts:check`、`transcripts:record` 命令与 surface；`npm run check` 只校验快照结构，`transcripts:check` 在 heavy/release 与 `evidence:record` 运行。
5. `tests/acceptance/invariants.json`：`INV-COST-1` 新增 reproduction `role-tool-isolation`（expectedFailure 用 reviewer 可见的合并/路由工具名）；`INV-COMM-1` 新增 reproduction `master-no-unsolicited-followup`（expectedFailure 用 prompt 中的承诺片段）；`INV-COST-1/INV-COMM-1` 的 `tools-by-role`、`preset-promises-match-tools` 保持 `missing`，`master-claims-live` 保持 live `missing`。
6. `scripts/evidence/verification-report.mjs` 运行 transcripts `--json` 并在 `checks[]` 记录 transcript 行；`reproduce` 支持 transcript reproduction（匹配 claim detail）。

### 4. 状态机枚举与属性测试

1. 新增 `tests/acceptance/properties/topic-workitem.test.mjs`：topic 状态（active/idle/resolved）与 work-item 状态（active/reviewing/merged/abandoned）的合法转换、字段一致性、resolve/reopen 幂等；`abandoned` 没有公开 producer；用户验收不推进 work-item；主题可带着未合并工作项归档。后两条成为 reproduction `workitem-abandon-missing`、`acceptance-does-not-advance-workitem`（挂 `INV-FLOW-3`）。
2. 新增 `tests/acceptance/properties/review.test.mjs`：pending → pass/needs_revision/reject 的 reviewStatus/awaitingReview/blocked/work-item/收件箱投影；重复 verdict 幂等。通过的检查挂 `INV-FLOW-2`。
3. 新增 `tests/acceptance/properties/inbox.test.mjs`：resolve 动作的幂等性与状态字段一致；重复 resolve 不产生第二条记录。通过的检查挂 `INV-NOISE-1`/`INV-FLOW-2`。
4. 新增 `tests/acceptance/properties/store.test.mjs`：外部直接改写 `index.json` 后读取不到检测事件 → reproduction `external-edit-undetected`（挂 `INV-STATE-1`）。
5. 新增的 passing 检查在 `tests/acceptance/negative/` 配 `mutation` 元测试；reproduction 只声明 `expectedFailure`，不伪造负控。
6. `tests/acceptance/invariants.json` 更新状态：新增 reproduction 的不变量由证据重算为 `violated`；新增 passing 检查的不变量保持 `unverified`，直到 V8/V9 补足 required lane。

### 5. 证据、文档与收口

1. `scripts/evidence/verification-report.mjs`：seam 与 unit 按 test file 运行（checks 行按 lane 分开）；transcript 运行 capture；`commands[]` 记录 `npm run transcripts:check` 等；`release.json` 在最终代码 HEAD 重录。
2. `npm run check` / `check:self-test` 校验结构、负控、reproduction、snapshot decision；`verify:negative` 执行全部 mutation/fault 控制；`reproduce` 执行全部 reproduction；`verify:evidence` 校验 freshness。
3. 写 `docs/plan/v0.3/handoff/VERIFICATION_V4_RESULT.md`：实际改动、命令与结果、未运行项、seam/transcript/property 覆盖、legacy/reproduction 变化、对 V5–V9 的影响、回滚方式、范围增量。
4. 在 `docs/plan/README.md` 与 `docs/README.md` 登记 V4；把 V4 提案移入 `implemented/testing/` 并按 implemented 骨架改写（`## Proposal` → `## Decision`，验收条目保留在 `## Testing`）。
5. 由独立 reviewer 在最终 HEAD 评审；本步骤触碰 `tests/**`、`scripts/**`、`tools/**`、`package.json`、`.github/workflows/**`，按高敏感规则处理：完成检查后停下等待用户批准，不自动合并。

## 验收映射

- 提案 A1/A2：seam lane、H1/L3 reproduction、producer/consumer 真实模块。
- 提案 A3/A4：transcript 捕获、快照、decision guard、漂移检测。
- 提案 A5：INV-COST-1/INV-COMM-1 的 transcript reproduction 与 live 保持缺失。
- 提案 A6/A7：状态机属性测试与 L5/L6 reproduction。
- 提案 A8：`mutation` 负控迁移与新检查负控。
- 提案 A9：release 证据/状态重算接受新 lane。
- 提案 A10/A11：全套检查、无 `src/**` 改动、文档与索引。

## 检查

至少运行并记录：

```sh
npm run change-scope -- --base 619cbfb
npm run check
npm run check:self-test
npm test
npm run test:coverage
npm run check:clean
npm run verify:negative
npm run reproduce
npm run transcripts:check
npm run evidence:record
npm run verify:evidence
npm run test:e2e
npm run typecheck
npm run build
npm run test:host-smoke
npm run fallow:health
npm run fallow:audit -- --base 619cbfb
```

本步骤改到 `tests/**`、`scripts/**`、`tools/**` 与可能的 `.github/workflows/**`；PR 的 heavy lane 还会运行 browser、layered coverage 与 host-bash。transcript 与 seam/属性测试需要真实 DSH 宿主，本地跑不了时在结果文档写明未运行项，不用 skip 充当通过。不得用跳过、放宽或删除检查来过关。

## 停点

- 某条 seam/reproduction 在不改产品代码时无法构造真实测试：登记 `blocked` + KI 并写退出条件，不伪造 fault、不把断言改成永假。
- transcript 在当前宿主上无法稳定捕获（版本漂移、prompt 每次都变）：先固定可比的字段（工具名、schema 哈希、prompt 中稳定段落），仍不稳定就记录漂移并停下，不自动接受快照。
- 快照更新需要产品/normal 变更但没有 decision 引用：拒绝更新，先补决策记录。
- 新增 lane 让 `npm run check` 或 release 证据生成无法在单 PR 内保持绿：停下汇报，不删除/放宽规则。
- 状态重算暴露新行没有可执行证据：登记 `blocked`/`unverified` + owner，不回退规则。
- 门禁在如实证据下无法通过，或需要改动 `src/` 才能过：停下汇报，不绕过。

## 交付

1. 结果文档与决策记录迁移，按 V1–V3 的同一流程。
2. 独立 reviewer 在最终 HEAD 评审；实现者不自行终审。
3. PR 描述按 [pr-description](../../../../.agents/skills/pr-description/SKILL.md) 写清 seam/transcript/property 覆盖、负控与 reproduction 结果、release 接入与未运行项。
4. V4 属高敏感步骤：检查全绿后停下等待用户批准，不自动合并。
