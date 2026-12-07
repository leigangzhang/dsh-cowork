# Decision: 发布报告、回流与强制

Status: implemented
Date: 2026-12-02
Class: process

## Problem

V1–V8 已经建立不变量目录、真实默认环境、证据生命周期、接缝与 transcript、核心与恢复旅程、浏览器旅程、live 评测与预算。还差最后一层：证据存在，但没有一个地方把它变成“能不能发版”的决定。

- **发布不阻断。** `npm run verify:evidence` 只证明证据绑定当前 HEAD、catalog 和 tarball，不读 severity。当前 `tests/acceptance/evidence/release.json` 的 summary 是 1 holds / 11 violated / 2 unverified，critical 与 high 无一 holds；`npm publish` 仍会继续，带病发版只靠人记住。
- **PR 不比较 base。** `npm run check` 只看 HEAD 的目录自洽。一个 PR 可以把一条 passing check 删掉、改成 missing，或删掉整条不变量，而所有本地门禁仍然绿。计划要求普通 PR 不因未受影响的既有红色阻塞，但“新增失败或缺失证据”必须被拦截。
- **Recon 发现没有机械回流。** `docs/plan/v0.3/handoff/REDESIGN_R1_HOMEPAGE_RECON.md` 的 H1–H11、L1–L14 只有一部分进入不变量 `sources`；H6（评审成本）、H10（空树 base 被拒）、L13（已解决主题命中）、L14（宿主目录选择器）没有归属。finding 与 KI 的引用也没有守卫，删除一条 source 不会被发现。
- **决策记录可以没有影响声明。** 模板有 `## Invariant impact`，但守卫只在它存在时校验内容，缺整节不会红；新记录可以在不说明改变哪条承诺的情况下合并。
- **R2–R13 没有裁决清单。** 旧提案仍以 2026-11-30 契约散落在 `proposed/`，没有一处说明它们已暂停、未来要按哪套契约重新基线化。
- **skills 不要求发布视角。** pre-push-checks、code-review、pr-description 只要求选 lane 和写证据，不要求说明不变量影响、受影响旅程、负向控制、未运行 lane 和 release report。
- **release workflow 不读 gate。** `.github/workflows/release.yml` 在 publish 前只运行 `verify:evidence`；没有 severity 判定。

## Decision

V9 只加强制层和回流，不修复产品行为（`src/**` 不动），不改任何 `statement`。

### 1. 发布门禁 `npm run verify:release`

新增 `scripts/evidence/release-gate.mjs` 与 `tools/release-gate.mjs`：

- 先以子进程运行 `node scripts/evidence/verification-report.mjs --verify`，复用唯一一份 freshness/structure 实现；证据缺失、过期或 artifact/catalog 不匹配就在这里失败。
- 再按 severity 判定：`critical` 必须 holds；`high` 必须 holds（本轮不实现“用户批准的 KI 例外”，比计划更严格，登记 KI-78）；`medium` 非 holds 必须有 owner 和 `nextAction` 或 KI；`low` 只进报告。
- 检查证据 `commands[]` 覆盖 build、unit、keyless-e2e、browser、live、budget、negative、reproduction（8 条）；缺一条阻塞 lane 即 blocker。transcript 没有 passing check，其 claim 以 reproduction 行进入证据，因此不在 release lane 列表。
- 打印可读摘要：HEAD/artifact 身份、按 severity 的 holds/violated/unverified、每条 blocker（id、severity、status、owner、reproduction、nextAction）、medium/low 的未证明行。可选 `--json <path>` 输出同一决定的机器可读行。
- `release.json` 仍由 `npm run evidence:record` 生成；`verify:release` 消费并判定，不重跑 live/browser。release CI 没有 provider key 和 Chromium，重跑会把发布门禁变成重测。
- `.github/workflows/release.yml` 在 `verify:evidence` 之后、`npm publish` 之前运行 `npm run verify:release`。

### 2. PR 比较 `npm run invariant-delta -- --base <sha>`

新增 `scripts/ci/invariant-delta.mjs`：

- 以 merge-base 的 catalog 为 base，head 的 catalog 为 head；受影响不变量 = 目录记录发生变化、或改动路径命中其旅程 `paths`、或命中其 `tests/**` 证据文件。
- 对受影响不变量：base 的 passing check 在 head 必须仍 passing 且证据引用不减少；base 为 holds 的不得降级；不变量不得删除。
- 未受影响的既有 violated/unverified 只进报告，不阻塞普通 PR。
- `pr-gate` 与 heavy 都用 merge-base 运行；release 门禁不看 delta，绝对阻塞。

### 3. Recon/KI 守卫

新增 `tools/recon-guard.mjs` 与 `tests/acceptance/dispositions.json`：

- 解析 `docs/plan/*/handoff/*_RECON.md` 中首列为 `H<n>`/`L<n>` 的表格行；每个 finding 必须满足其一：出现在某条不变量 `sources`，或在 dispositions 里恰好一条。
- disposition kind 限定 `known-issue`（必须指向 `docs/KNOWN_ISSUES.md` 存在的 KI）、`deferred`（必须指向 `R<n>` 步骤）、`no-defect`、`host-boundary`；后两者必须写理由。禁止一个 finding 同时有 source 和 disposition，禁止悬空 finding、KI 或重复。
- 反向检查：`sources` 里的 finding 必须在 recon 表里存在，KI 必须在 KNOWN_ISSUES 里存在。
- `npm run check` 运行；`npm run check:self-test` 提供每类合成反例。

### 4. 决策记录影响声明

`tools/invariant-catalog.mjs` 对文件名日期不早于 `2026-12-01` 的 proposed/implemented 记录要求 `## Invariant impact`；更早的记录豁免，R2–R13 在 rebaseline 时补。

### 5. skills 与文档

- `pre-push-checks`：选择证据前先列受影响不变量/旅程与 `reach` 要求的 lane，未运行的 lane 必须具名；涉及发布证据时运行 `verify:release`。
- `code-review`：审查必须核对不变量影响、负向控制、未运行 lane 和 release report；critical/high 未 holds 是阻断。
- `pr-description`：新增 `### Invariant impact` 小节，要求受影响不变量/旅程或“不改变产品承诺”的理由、lane、未运行项与 release report。
- 更新 `docs/testing.md`、`AGENTS.md` 指针、`tools/workflow.json`、`docs/README.md`、`docs/plan/README.md`。

### 6. R2–R13 conformance 清单

新增 `docs/plan/v0.3/handoff/REDESIGN_CONFORMANCE_HANDOFF.md`，逐条列出 R2–R13 与其提案，标记“需按 V2 契约 rebaseline”，只记 disposition，不改正文；确认 F/R1 不执行。

## Invariant impact

不新增、删除、重命名任何不变量；不改变任何 `statement`、`severity`、`owner`、`journeys`、`reach`。

- `INV-FLOW-1` 的 `sources` 增加 `H10`：空树 base 的 reproduction（`review-initial-commit`）已经存在，补上来源。
- 给 `INV-ROUTE-2`、`INV-UI-2`、`INV-COST-1` 补 `nextAction`（Owner/退出条件），使 medium/low 的未证明行满足 G6 的报告要求；不改变状态、检查或断言。
- `H6`、`L13`、`L14` 进入 dispositions（`deferred` 到 R4 / `no-defect` / `host-boundary`），不新增产品承诺。
- 不改任何检查的 state；重录证据后 summary 仍应为 1 holds / 11 violated / 2 unverified。
- 新门禁对全部 14 条不变量生效。`INV-FLOW-1`、`INV-SAFE-1`（critical）和 7 条 high 当前未 holds，`verify:release` 必须红；这是 V9 的验收结果，不是要修复的缺陷。

## Alternatives considered

**把 severity 判定并进 `verify:evidence`。** `verify:evidence` 同时服务 PR 和 release，结构模式被 `npm run check` 使用；把“发版是否允许”混进去会让普通 PR 因既有 violated 变红，违反计划里“未受影响的既有红色不阻塞普通 PR”。发布决定必须住在 release 专用命令。

**`verify:release` 重跑所有 lane 再判定。** release CI 没有 `DEEPSEEK_API_KEY`、Chromium 和本地宿主，重跑无法产生 honest 证据；V8 已把 live/budget 行写进 `release.json` 并由 `verify:evidence` 绑定 HEAD。发布门禁消费已记录证据，重测属于 `evidence:record`。

**PR 门禁绝对阻塞所有既有红色。** 当前有 11 条 violated；绝对阻塞会让 V9 之后任何普通 PR 都无法合并，也把产品修复与流程改动混在一起。改为只阻塞受影响不变量新增失败/缺失证据，release 绝对阻塞。

**给 H6/L13/L14 硬造不变量。** 不变量是用户承诺；把评审成本、预期的 resolved-match 行为和宿主目录选择器写成承诺，会让目录失去“用户会遭遇什么”的含义。用显式 disposition，并由守卫要求理由和指向。

**自动合并 V9。** 本步骤触碰 `tools/**`、`tests/**`、`.github/**`、`docs/testing.md`、`.agents/skills/**`，按 PLAN-V0.3 与 REDESIGN_HANDOFF 的高敏感规则必须由用户明确批准后手动合并。

## Consequences

V9 只加门禁与回流，不改产品承诺，也不修复任何 critical/high 违反。副作用是发布被有意阻断：在当前目录上 `npm run verify:release` 必须非零退出并列出 blocker；`verify:release` 也不提供 high 的 KI 例外（KI-78）。PR 侧只阻塞受影响不变量的新回归，未受影响的既有红色只进报告，避免把产品修复绑定到每次普通改动。两个新命令都只读：`verify:release` 不重录证据，`invariant-delta` 不写文件。

## Testing

- [A1] `npm run verify:release` 在 critical/high 未 holds 时非零退出，逐条列出 blocker；在合成的全 holds 目录上零退出 — `tools/release-gate.mjs`、`tests/guards/release-gate.test.mjs` — `release-evidence`
- [A2] release workflow 在 `npm publish` 前运行 `verify:release`，且没有当前 HEAD 证据时先由 `verify:evidence` 失败 — `.github/workflows/release.yml`、`tests/guards/release-gate.test.mjs` — `ci-workflow`
- [A3] `npm run invariant-delta -- --base <ref>` 对 passing→missing、证据引用丢失、holds 降级、invariant 删除非零退出；对未受影响的既有红色零退出 — `tests/guards/invariant-delta.test.mjs`、`scripts/ci/invariant-delta.mjs` — `ci-workflow`
- [A4] 每个 RECON finding 有 `sources` 或 disposition；悬空 finding/KI、重复映射、无理由 disposition、source+disposition 重复都红 — `tools/recon-guard.mjs`、`tests/acceptance/dispositions.json`、`tests/guards/recon-guard.test.mjs` — `workflow`
- [A5] 2026-12-01 起的新决策记录缺 `## Invariant impact` 即红 — `tools/invariant-catalog.mjs`、`tools/invariant-catalog-selftest.mjs` — `workflow`
- [A6] 三个 skill 有 A1–A5 对应要求；`npm run check` 的 skill 骨架与触发描述仍绿 — `.agents/skills/pre-push-checks/SKILL.md`、`.agents/skills/code-review/SKILL.md`、`.agents/skills/pr-description/SKILL.md` — `agent-skills`
- [A7] R2–R13 在 conformance 文档逐条标记 rebaseline，`docs/README.md` 与 `docs/plan/README.md` 可达 — `docs/plan/v0.3/handoff/REDESIGN_CONFORMANCE_HANDOFF.md`、`docs/README.md` — `plan-docs`
- [A8] 全量最终检查与证据重录通过，未运行项写进 RESULT — `docs/plan/v0.3/handoff/VERIFICATION_V9_RESULT.md`、`tests/acceptance/evidence/release.json` — `release-evidence`

## Risks

- **发布长期红。** critical/high 现在全部未 holds，`verify:release` 会一直失败到产品修复。这是计划 G6 的预期；退出条件是 R2–R13 rebaseline 后逐条转 holds，或用户批准 high 例外（KI-78）。
- **delta 误红。** 改测试文件或旅程路径会把对应不变量标成受影响，重构 PR 必须同步更新证据。这是有意的“证据随产物绑定”；若反复误红，再收窄受影响定义并写决策。
- **disposition 变垃圾桶。** 只允许四种 kind，`known-issue`/`deferred` 必须指向真实 KI 或 R 步骤；review 仍需判断理由是否成立。
- **heavy 合约增加 blocking 命令。** 合并前 heavy 使用默认分支的旧 workflow 与 publisher，不会写出新命令；合并后两侧一致。publisher 遇到未登记命令名直接报错（fail-safe），不会静默丢检查。runner 缺完整 git 历史时该命令红，必须修 runner 而不是跳过。
- **`verify:release` 不重跑 lane。** 它只需要 `npm pack` 和 git 历史，不需要 `dsh`、provider key 或 Chromium；live/browser 证据必须已经由 `evidence:record` 记录。
- **回滚。** 单 PR revert；`release.json` 可由 `evidence:record` 重建；无产品数据迁移。
- **重估触发。** 门禁本身误红/误绿，或普通 PR 反复被 delta 阻塞且无法通过诚实改动解除时，先写新决策再调整。
