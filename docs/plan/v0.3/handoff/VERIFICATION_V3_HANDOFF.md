# V3 证据生命周期与失败证明交接

- 日期：2026-12-01
- 上级计划：[PLAN-V0.3](../PLAN.md)
- 决策提案：[2026-12-01-evidence-lifecycle-and-failure-proof](../../../../.agents/notes/implemented/testing/2026-12-01-evidence-lifecycle-and-failure-proof.md)
- 上一阶段：[V2 结果](./VERIFICATION_V2_RESULT.md) · [V2 决策](../../../../.agents/notes/implemented/testing/2026-12-01-real-environments-and-restart.md)
- 分支：`agent/verification-v3-evidence`
- 基线：`main` `f3b6bd2`（PR #105 合并后）
- 产出：V3 代码与文档改动、`docs/plan/v0.3/handoff/VERIFICATION_V3_RESULT.md`、迁移到 `implemented/testing/` 的 V3 决策记录

本文件只拥有 V3 的执行顺序、文件边界、停点和检查；承诺与验收以[决策提案](../../../../.agents/notes/implemented/testing/2026-12-01-evidence-lifecycle-and-failure-proof.md)为准，程序目标以 [PLAN-V0.3](../PLAN.md) V3 为准。

## 开始前

1. 确认当前分支是 `agent/verification-v3-evidence`，工作区干净；如果不在该分支，从 `main` 最新的 V2 合并提交创建工作分支，不要回到旧分支重做。
2. 阅读 [PLAN-V0.3](../PLAN.md) 的 V3 与 §4（契约设计）、[V3 提案](../../../../.agents/notes/implemented/testing/2026-12-01-evidence-lifecycle-and-failure-proof.md)、[V2 结果](./VERIFICATION_V2_RESULT.md)、[V2 决策](../../../../.agents/notes/implemented/testing/2026-12-01-real-environments-and-restart.md)、[当前不变量目录](../../../../tests/acceptance/invariants.json)、[当前发布证据](../../../../tests/acceptance/evidence/release.json)、[证据规则](../../../../tools/invariant-checks.mjs)、[目录编排](../../../../tools/invariant-catalog.mjs)、[契约入口](../../../../tools/verify-invariants.mjs)、[约定检查](../../../../tools/check-invariants.mjs)、[E2E 目录校验](../../../../tools/e2e-coverage.mjs)、[E2E runner](../../../../scripts/evidence/e2e.mjs)、[场景上下文](../../../../tests/e2e/support/context.mjs)、[浏览器 lane](../../../../scripts/evidence/browser-panel.mjs)、[发布 workflow](../../../../.github/workflows/release.yml)、[package.json](../../../../package.json)、[workflow surfaces](../../../../tools/workflow.json)、[testing.md](../../../testing.md)、[KNOWN_ISSUES.md](../../../KNOWN_ISSUES.md)。
3. 运行 `npm run change-scope -- --base <verified-base>`，确认脚手架提交只在文档、决策记录和索引内。
4. 本步骤不修改 `src/**` 产品行为；发现必须改产品代码才能完成某项检查时，停下并记录 reproduction 或 KI，不要顺手修复。
5. 本步骤会改动 `tests/e2e/**`、新增 `tests/acceptance/{negative,evidence,reproductions}/` 并删除 `tests/e2e/evidence/*.json`，最终必须在代码 HEAD 重新生成证据。

## 冻结的边界

### inScope

- `tests/acceptance/invariants.json`（精确证据、env 对齐、`negativeControl`、reproduction 片段）
- 新增 `tests/acceptance/negative/`（每个 `passing` 检查一个变异元测试）
- 新增 `tests/acceptance/reproductions/index.mjs`（reproduction runner）
- 新增 `tests/acceptance/evidence/release.json`（生成物）
- 删除 `tests/e2e/evidence/*.json`（迁移完成后）
- `tests/guards/invariants.test.mjs`
- `tests/guards/e2e-coverage.test.mjs`
- `tests/guards/evidence-gate.test.mjs`（新增，若结构校验需要）
- `tools/invariant-checks.mjs`
- `tools/invariant-catalog.mjs`
- `tools/invariant-catalog-selftest.mjs`
- `tools/invariant-journeys.mjs`（仅 fixture 锚点路径绑定与新增自测）
- `tools/invariant-rules.mjs`
- `tools/verify-invariants.mjs`
- `tools/check-invariants.mjs`
- `tools/e2e-coverage.mjs`（迁移证据规则，保留 catalog 校验）
- `tools/workflow.json`（新命令的 surface）
- `scripts/evidence/e2e.mjs`
- `scripts/evidence/negative-controls.mjs`（新增）
- `scripts/evidence/verification-report.mjs`（新增）
- `tests/e2e/manifest.json`
- `tests/e2e/support/context.mjs`
- `tests/e2e/support/faults.mjs`（新增）
- `tests/e2e/support/host-client.mjs`（仅当 fault 注入需要）
- `tests/e2e/scenarios/*.mjs`
- `tests/e2e/scenarios/index.mjs`
- `package.json`（新命令）
- `.github/workflows/release.yml`（发布前 `verify:evidence`）
- `docs/testing.md`
- `docs/plan/v0.3/handoff/VERIFICATION_V3_RESULT.md`
- `docs/plan/README.md`
- `docs/README.md`
- `.agents/notes/proposed/testing/2026-12-01-evidence-lifecycle-and-failure-proof.md`（落地时改写并移入 implemented）

### outOfScope

- 所有 `src/**` 产品行为，包括 R9 的 merge-to-main 修复。
- V4 的 seam/transcript/状态模型；V5 的核心旅程；V6 的恢复与并发；V7 的浏览器旅程重写；V8 的 live/budget runner 与评测；V9 的严重度发布门槛与 release 报告分级。
- 新增或删除不变量/旅程；改变任何 `statement`。
- 重写浏览器 lane 的既有场景集合（V3 只让现有断言可命名，V7 再重写旅程）。

## 执行顺序

### 1. V2 遗留与精确引用

1. 修 V2 的 fixture 锚点缺口：`tools/invariant-journeys.mjs` 要求带锚点的 `fixture` 路径解析到拥有 `FIXTURE_FACTORIES` 的模块，锚点必须在导出表；`tools/invariant-catalog-selftest.mjs` 加错路径/未知锚点反例；同步 `tests/guards/invariants.test.mjs`。
2. `tests/e2e/support/context.mjs` 把 `ctx.check` 名称作为稳定证据 ID：场景内重名失败，runner 记录名称、是否通过和失败细节。
3. `tests/e2e/manifest.json` 与场景模块确认稳定的 check 名称；`scripts/evidence/e2e.mjs` 在记录里保留完整 ledger。
4. `tools/invariant-checks.mjs`：`e2e:` 只接受 `e2e:<scenario>#<check>`，场景必须在 manifest 中且为 keyless，check 名必须在场景 ledger 中恰好出现一次；`checks[].env` 必须等于 manifest 场景的 `env`。
5. 迁移 `tests/acceptance/invariants.json`：5 条场景级引用换成精确 check；`route-new-e2e`、`review-needs-revision`、`review-reject`、`inbox-four-kinds` 的 `env` 改为 `default`（`review-pass` 保持 `e2e-work`）。
6. `tools/verify-invariants.mjs` 删除 legacy 打印；`tests/guards/invariants.test.mjs` 的 legacy 断言改为空；`check:self-test` 增加旧形式/未知 check/错 env 的反例。

### 2. 负向控制

1. `tools/invariant-checks.mjs` 要求每个 `passing` 检查有 `negativeControl`；`tests/acceptance/invariants.json` 为 13 条补声明。
2. `scripts/evidence/negative-controls.mjs` + `npm run verify:negative`：unit 在临时副本注入文档化变异运行目标测试；keyless-e2e 用 `--fault <id>`；判定非零退出且匹配 `expectedFailure` 片段。
3. `tests/e2e/support/faults.mjs` 登记 fault，场景模块声明支持的 fault；`scripts/evidence/e2e.mjs` 接受 `--fault` 并把目标 check 的失败作为预期结果。
4. 新增 `tests/acceptance/negative/` 的 8 个 unit 元测试与 5 条 e2e 的 fault 注入；browser/live/budget 的契约入口先落地（当前无此类 passing 检查，V7/V8 补实例）。
5. `tools/workflow.json` 登记 `verify:negative`；`npm run check` 校验结构（每个 passing 有负控、fault 文件/名称存在）。

### 3. Reproduction runner

1. 新增 `tests/acceptance/reproductions/index.mjs` + `npm run reproduce`：执行每条 active reproduction 的证据，要求通过；`expectedFailure` 必须是捕获到的失败细节的字面片段。
2. 迁移三条既有 reproduction 的 `expectedFailure` 到可匹配片段；runner 在证据开始失败时红，并提示删除 reproduction、恢复同名 passing 检查。
3. `tests/guards/evidence-gate.test.mjs` 或 catalogue self-test 增加"reproduction 不再复现即红"的反例。

### 4. Release 证据与 freshness

1. 新增 `tests/acceptance/evidence/release.json` 与 `scripts/evidence/verification-report.mjs`（身份、命令、检查、负向控制、reproduction、summary；`live`/`budgets` 在 V8 前为 `null` + 原因）。
2. `npm run verify:evidence`：结构、精确引用、负向控制/reproduction 结果、HEAD/diff/artifact 绑定与 stale 规则；`npm run check` 跑结构部分，release 跑 freshness。
3. `.github/workflows/release.yml` 在 `npm publish` 前执行 `npm run verify:evidence`。
4. 迁移完成后删除 `tests/e2e/evidence/*.json` 与 `tools/e2e-coverage.mjs` 的重复证据规则；`tests/e2e` 目录哈希继续作为 catalog 身份。
5. `package.json`、`tools/workflow.json`、`docs/testing.md` 同步新命令与证据规则。

### 5. 状态重算与收口

1. `tools/verify-invariants.mjs` 依据报告重算状态并与目录比对；状态不一致在 `npm run check` 变红；`check:self-test` 有反例。
2. 在最终代码 HEAD 运行 evidence 生成命令并重录（见「检查」）；证据必须绑定该 HEAD 或其后仅 evidence-only 路径。
3. 写 `docs/plan/v0.3/handoff/VERIFICATION_V3_RESULT.md`：实际改动、命令与结果、未运行项、负向控制与 reproduction 覆盖、legacy 清零、对 V4–V9 的影响、回滚方式、范围增量。
4. 在 `docs/plan/README.md` 与 `docs/README.md` 登记 V3；把 V3 提案移入 `implemented/testing/` 并按 implemented 骨架改写（`## Proposal` → `## Decision`，验收条目保留在 `## Testing`）。
5. 由独立 reviewer 在最终 HEAD 评审；本步骤触碰 `tests/e2e/**`、`scripts/**`、`tools/**`、`tests/acceptance/**`、`.github/workflows/release.yml`，按高敏感规则处理：完成检查后停下等待用户批准，不自动合并。

## 验收映射

- 提案 A1/A2/A3：命名 ledger、精确引用、env 对齐。
- 提案 A4：negativeControl 结构与 runner。
- 提案 A5：reproduction runner 与片段匹配。
- 提案 A6/A7：release 证据、`verify:evidence`、freshness 与 stale 规则。
- 提案 A8：release workflow 接入。
- 提案 A9：状态重算。
- 提案 A10：V2 fixture 锚点缺口修复。
- 提案 A11：测试、覆盖率、check、self-test、负向控制、reproduction、证据校验、无 `src/` 改动。

## 检查

至少运行并记录：

```sh
npm run change-scope -- --base <verified-base>
npm run check
npm run check:self-test
npm test
npm run test:coverage
npm run check:clean
npm run verify:negative
npm run reproduce
npm run verify:evidence
npm run test:e2e -- --record
npm run fallow:health
npm run fallow:audit -- --base <verified-base>
```

本步骤改到 `scripts/**`、`tests/e2e/**`、`tests/acceptance/**` 与 release workflow，PR 的 heavy lane 还会运行 typecheck、build、host smoke、browser + layered coverage 与 host-bash；发布 freshness 只能在 heavy/release lane 或模拟 tag 下验证。本地不重复需要 DSH/Chromium 的步骤，在结果文档写明未运行项。不得用跳过、放宽或删除检查来过关。

## 停点

- 某条 `passing` 检查在不改产品代码时无法构造真实负向控制：登记 `blocked` + KI 并写退出条件，不伪造 fault、不把断言改成永假。
- 精确引用迁移暴露 check 名称与 catalog 语义不符（例如断言实际覆盖的承诺与描述不一致）：按实际断言修正 catalog，不把场景改成迁就目录。
- 删除旧证据会让中间态门禁红：必须先建 `release.json` 并接入 `verify:evidence`，再删旧文件；无法在单 PR 内保持绿时停下汇报。
- release freshness 无法在本地验证：如实记录为未运行，交给 heavy/release lane，不声称已验证发布路径。
- 状态重算暴露既有行没有可执行证据：登记 `blocked`/`unverified` + owner，不回退规则。
- 门禁在如实证据下无法通过，或需要改动 `src/` 才能过：停下汇报，不绕过。

## 交付

1. 结果文档与决策记录迁移，按 V1/V2 的同一流程。
2. 独立 reviewer 在最终 HEAD 评审；实现者不自行终审。
3. PR 描述按 [pr-description](../../../../.agents/skills/pr-description/SKILL.md) 写清证据迁移、负向控制覆盖、reproduction 结果、release 接入与未运行项。
4. V3 属高敏感步骤：检查全绿后停下等待用户批准，不自动合并。
