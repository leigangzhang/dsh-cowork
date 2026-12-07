# V9 发布报告、回流与强制交接

- 日期：2026-12-02
- 上级计划：[PLAN-V0.3](../PLAN.md)
- 决策提案：[2026-12-02-release-report-and-enforcement](../../../../.agents/notes/implemented/process/2026-12-02-release-report-and-enforcement.md)
- 上一阶段：[V8 结果](./VERIFICATION_V8_RESULT.md) · [V8 决策](../../../../.agents/notes/implemented/testing/2026-12-02-live-model-and-budgets.md)
- 起始分支：`agent/verify-v9-release-gate`（从 `main` `f991f38` 创建，即 V7 的 PR #111 合并后）
- 产出：V9 代码与文档改动、`docs/plan/v0.3/handoff/VERIFICATION_V9_RESULT.md`、迁移到 `implemented/process/` 的 V9 决策记录
- 并行关系：V9 是最后一个 V 步骤，依赖 V1–V8 已合并；不与其他 V 步骤并行

本文件只拥有 V9 的执行顺序、文件边界、停点和检查；承诺与验收以[决策提案](../../../../.agents/notes/implemented/process/2026-12-02-release-report-and-enforcement.md)为准，程序目标以 [PLAN-V0.3](../PLAN.md) V9 为准。

## 开始前

1. 确认 `main` 已包含 V1–V8（PR #104–#111），且起点只多了 V6/V7/V8 的提案与交接提交；从 `main` 创建本分支。
2. 阅读 [PLAN-V0.3](../PLAN.md) 的 V9、§3（G6/G7/G8）、§4.6（严重度规则）、[V9 提案](../../../../.agents/notes/implemented/process/2026-12-02-release-report-and-enforcement.md)、[V8 结果](./VERIFICATION_V8_RESULT.md)、[testing.md](../../../testing.md)、[不变量目录](../../../../tests/acceptance/invariants.json)、[release.json](../../../../tests/acceptance/evidence/release.json)、[证据契约](../../../../tools/invariant-evidence.mjs)、[证据生成器](../../../../scripts/evidence/verification-report.mjs)、[workflow 命令表](../../../../tools/workflow.json)、[release workflow](../../../../.github/workflows/release.yml)、[ci workflow](../../../../.github/workflows/ci.yml)、[heavy 合约](../../../../scripts/ci/heavy-contract.mjs)、[KNOWN_ISSUES](../../../KNOWN_ISSUES.md)。
3. 运行 `npm run change-scope -- --base f991f38` 与 `npm run gate-artifact -- --base f991f38`，确认起点只有 V7 合并后的内容。
4. **先做 preflight**：`dsh --version`、Chromium、`DEEPSEEK_API_KEY`（`.env` 只在本地 source，不入库不回显）。缺任一项时 `evidence:record` 无法产生 honest 证据，按停点登记 blocked，绝不把 skip 当绿。
5. 建立基线：`npm run check`、`npm run test:coverage`、`npm run test:e2e`；记录当前 `release.json` summary（1 holds / 11 violated / 2 unverified）与 critical/high 行。

## 冻结的边界

### inScope

- `.agents/notes/implemented/process/2026-12-02-release-report-and-enforcement.md`（执行后迁移到这里）
- `.agents/skills/pre-push-checks/SKILL.md`、`.agents/skills/code-review/SKILL.md`、`.agents/skills/pr-description/SKILL.md`
- `tools/recon-guard.mjs`（新增）、`tools/release-gate.mjs`（新增）、`tools/verify-invariants.mjs`、`tools/invariant-catalog.mjs`、`tools/invariant-catalog-selftest.mjs`、`tools/workflow.json`
- `scripts/evidence/release-gate.mjs`（新增）、`scripts/ci/invariant-delta.mjs`（新增）
- `tests/acceptance/dispositions.json`（新增）
- `tests/acceptance/invariants.json`（仅 `INV-FLOW-1.sources` 增 H10；不改 state/statement/severity）
- `tests/acceptance/evidence/release.json`（最终 HEAD 重录）
- `tests/guards/**`（新增 recon/release-gate/invariant-delta 守卫与 workflow 断言）
- `.github/workflows/ci.yml`、`.github/workflows/heavy.yml`、`.github/workflows/release.yml`
- `package.json`（`verify:release`、`invariant-delta` 脚本）
- `docs/testing.md`、`AGENTS.md`、`docs/README.md`、`docs/plan/README.md`、`docs/plan/v0.3/handoff/REDESIGN_CONFORMANCE_HANDOFF.md`（新增）、`docs/plan/v0.3/handoff/VERIFICATION_V9_HANDOFF.md`、`docs/plan/v0.3/handoff/VERIFICATION_V9_RESULT.md`、`docs/KNOWN_ISSUES.md`（KI-78）
- 本交接（仅修正链接）

### outOfScope

- 所有 `src/**` 产品行为：critical/high 的修复属于 R2–R13，V9 只让它们阻断发布。
- 修改任何不变量的 `statement`、`severity`、`owner`、`journeys`、`reach`；新增或删除不变量。
- 重跑或替换 `evidence:record` 的 lane 定义；live/budget 的 schema 仍由 V8 拥有。
- 实现 high 的“已批准 KI 例外”：本轮更严格（KI-78 登记退出条件）。
- 放宽任何既有阈值、跳过检查或删除断言。

## 执行顺序

### 1. 回流规则

1. 新增 `tests/acceptance/dispositions.json`：`H6`（deferred → R4）、`L13`（no-defect）、`L14`（host-boundary）；每条带理由。
2. 新增 `tools/recon-guard.mjs`：解析 `docs/plan/*/handoff/*_RECON.md` 的 H/L 行、KNOWN_ISSUES 的 KI 行、dispositions 与 catalog `sources`，实现提案 §3 的双向规则与自检。
3. `tools/verify-invariants.mjs` 接入 recon 守卫；`tools/invariant-catalog.mjs` 要求 2026-12-01 起的新记录有 `## Invariant impact`；两处都补合成反例。
4. `tests/acceptance/invariants.json` 的 `INV-FLOW-1.sources` 增 `H10`。

### 2. 发布门禁

1. 新增 `tools/release-gate.mjs`：纯 severity 规则 + lane 覆盖检查 + 可读行；自检覆盖 critical 未 holds、high 未 holds、medium 缺 owner/退出条件、summary 不一致、缺 lane。
2. 新增 `scripts/evidence/release-gate.mjs`：先跑 `verification-report --verify`，再判定并打印摘要；`--json` 可选；非零退出。
3. `package.json` 加 `verify:release`；`release.yml` 在 `verify:evidence` 后、publish 前运行。

### 3. PR 强制

1. 新增 `scripts/ci/invariant-delta.mjs`：merge-base catalog 比较、受影响判定、回归规则、`--json`；只读，不写文件。
2. `package.json` 加 `invariant-delta`；`ci.yml` 的 pr-gate 用 `git merge-base origin/$base_ref $head` 运行；`heavy.yml` 用已解析的 `steps.base.outputs.sha` 运行，并把命令加进 `scripts/ci/heavy-contract.mjs` 的 blocking 集合。
3. `tests/guards/invariant-delta.test.mjs` 覆盖每类回归与“未受影响既有红色不阻塞”。

### 4. 文档与技能

1. 三个 skill 增加不变量影响、受影响旅程、lane、负控、未运行 lane、release report 要求；`pr-description` 骨架加 `### Invariant impact`。
2. 更新 `docs/testing.md`（tier、契约、命令、blocking、evidence per change）、`AGENTS.md`（命令与指针）、`tools/workflow.json`（surface 与 evidence）、`docs/README.md`、`docs/plan/README.md`。
3. 新增 `docs/plan/v0.3/handoff/REDESIGN_CONFORMANCE_HANDOFF.md`：R2–R13 逐条“需按 V2 契约 rebaseline”，不改提案正文。
4. `docs/KNOWN_ISSUES.md` 增加 KI-78（high 例外未实现，更严格）及其退出条件。

### 5. 证据与交付

1. 跑 `npm run verify:release`，确认它红并逐条列出 critical/high blocker；这是预期。
2. 干净 HEAD 上运行 `npm run evidence:record` 重录 `release.json`；再运行 `npm run verify:evidence` 与 `npm run verify:release`。
3. 运行最终检查集（§检查），写 RESULT，提交、push、开 PR，启动独立评审（`deepseek-v4-pro`，effort high）；高敏感，合并前等用户批准。

## 停点

- 证据 lane 在缺失 key/Chromium/宿主时无法如实运行：登记 blocked，不把 skip 当绿，停下汇报。
- `verify:release` 在应绿时红（例如合成全 holds 仍失败），或 delta 对未受影响既有红色误红：停下修门禁本身，不跳过。
- 发现提案前提不成立（例如 release workflow 无法在没有 key 的情况下消费证据）：先改提案，停下说明。
- 任何需要修改 `src/**` 才能让门禁变绿的情况：V9 不做，登记 owner。

## 检查

按 [AGENTS.md](../../../../AGENTS.md)「Run relevant checks locally」选择，至少：

```sh
npm run check
npm run check:self-test
npm test
npm run test:coverage
npm run typecheck
npm run build
npm run test:host-smoke
npm run test:e2e
npm run test:browser
npm run test:coverage:layered -- --base f991f38
npm run test:e2e:live
npm run test:budget
npm run verify:negative
npm run reproduce
npm run transcripts:check
npm run verify:evidence
npm run verify:release
npm run invariant-delta -- --base <merge-base with main>
npm run fallow:health
npm run fallow:audit -- --base f991f38
npm run change-scope -- --base f991f38
npm run gate-artifact -- --base f991f38
```

未运行项必须写进 RESULT；本机无法运行的 lane 标 blocked。
