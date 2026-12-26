# Decision: 降载期只关开关、不改标准，R2 恢复

Status: implemented
Archived: 2026-12-25
Date: 2026-12-03
Class: process

## Problem

V0.4 要先建门禁图、通道复用、风险分层和机器锁，再让这些机制接管交付。如果每一笔改动仍付完整的 heavy 代价，建设期本身会被等待拖长：W1 三步共 326.7M token（约 109M/步），heavy 和录制在每次交付中重复运行。可是直接删掉 `code-health` 或放宽阈值，又会把“临时降载”变成永久降低标准，恢复时无法证明原来要求的行为还在。需要一套可逆的仓库开关，让降载期只改变运行的通道，不改变任何检查的定义。

## Decision

- R0 先切仓库状态：`MERGE_POLICY_MODE=report`、`CODE_HEALTH=off`，并禁用 Heavy、Heavy Comment、Live evaluation。R0 小 PR #116 只改 [.github/workflows/ci.yml](../../../../.github/workflows/ci.yml) 与其守卫：`code-health` job 的 `if` 追加 `vars.CODE_HEALTH != 'off'`，`pr-gate` 的 “Require code health for source changes” 追加同一条件；“Reject unexpected code health lane on docs-only changes” 保持原样，因此 docs-only 的 `skipped` 语义不会被开关破坏。
- 降载期从 R0 到 R2。每个 PR 只跑轻量集：`npm run check`、`npm run check:self-test`、`COVERAGE_JOBS=6 npm run test:coverage`（含全部单元测试）、`npm run invariant-delta -- --base <ref>`。暂停集包括 `fallow:audit`、`fallow-gate`、`fallow:health`、`evidence:record`、`test:coverage:layered`、`test:browser`、`test:e2e*`、`test:budget`、`verify:negative`、`reproduce`、`transcripts:check`、`typecheck`、`build`、host smoke、`verify:release`；PR 的 `Not run` 固定写“降载期（PLAN-V0.4 §6.4）：未运行 …；在 R1/R2 于 main 上补跑”。
- R1 的恢复顺序是启用 Heavy（先不设 `HEAVY_AUTO`，保持自动触发）→ 在 `main` 上只跑一次 `gates record` → 用 evidence-only PR #128 提交证据 → 通过后设 `HEAVY_AUTO=false`。R1 的 `gates record` 7m42s，`gates pr` 4m38s；旧清单对照 5m33s。R1 同时合并过程修订 #126（R1 起不再按步写交接/结果对）与预算预检修复 #127。
- R2 先做 code-health 结算，再切开关。结算 PR #137 以 R0 的提交 `237bd51` 为 base 跑 `fallow:audit` 与 `fallow:health`，把降载期引入或恶化的项修掉：introduced complexity 28 → 0、worsened 2 → 0、introduced dead code 5 → 0、introduced duplication 5 → 0、baseline health findings 31 → 0；`tools/fallow-health-baseline.json` 与阈值均未改。
- 结算合并后切回：`HEAVY_AUTO=true`、`MERGE_POLICY_MODE=block`、`gh variable delete CODE_HEALTH`、`gh workflow enable "Live evaluation"`。随后在 `main` 上 `gates record` 一次（274,410 ms）、heavy 手动与 workflow_run 各运行、`verify:release` 的 9 个 blocker 与 V9 一致；#138 提交 R2 证据，#139 收尾。最终 `gh variable list` 只剩 `HEAVY_AUTO=true`、`MERGE_POLICY_MODE=block`，`CODE_HEALTH` 不存在；`gh workflow list --all` 中 9 个 workflow 全 active。
- 降载期不改任何标准：不降低覆盖率、不改不变量 target、不改 heavy 的阻塞通道、不删除 `code-health` 定义。开关只决定某条通道是否运行；开关切换都要用户批准，命令与输出写进[交付台账](../../../../docs/plan/v0.4/handoff/ENGINEERING_REDUCED_LOAD_HANDOFF.md)。
- 度量：R0/W1b 90.4M（同一会话），R1 58.8M（主会话 47.4M + 3 个评审子代理 11.4M），R2 208.1M；降载期完整录制 0 次，R1/R2 各 1 次。来源：[交付台账](../../../../docs/plan/v0.4/handoff/ENGINEERING_REDUCED_LOAD_HANDOFF.md)、PR #116、#126、#137、#138、#139。

## Invariant impact

不改变产品承诺。[tests/acceptance/invariants.json](../../../../tests/acceptance/invariants.json) 的 statement、severity、journeys、reach 与检查状态在降载期和恢复后都不变；`CODE_HEALTH=off` 只跳过 `code-health` job，不改变源码检查的定义，docs-only 的“不得错跑 code-health”反向断言也保留。R1/R2 在 `main` 上补录的 `release.json` 仍走同一证据契约，`verify:release` 的 9 个 blocker 与 V9 一致。

## Alternatives considered

**降载期直接删掉 `code-health` 和 fallow，恢复时再加回。** 否决：删除定义会让 R2 无法证明原来的要求还在，也容易把“暂时关闭”变成永久删除；仓库变量和 `vars.CODE_HEALTH` 条件保留了定义与守卫。

**每个 PR 自己决定跑不跑 heavy，不设仓库级开关。** 否决：CI 看不到本地开关；每个 PR 自选会让同一波次的证据不可比较，也无法在阶段切换时留下可审计的命令输出。

**用降低阈值或放宽断言来缩短门禁。** 否决：这正是降载期要避免的。R2 结算修的是代码（重复、复杂度、死代码），不是把 `fallow` 基线调高。

**把降载期延长到 R2 之后或 V0.5。** 否决：R2 的进入条件就是 E6/E7/E11 合并且 nightly 成功；继续降载会让发布证据长期停留在 R1，恢复成本更高。

**R1 不做 `main` 上的录制，继续沿用分支证据。** 否决：分支证据在合并后就不是 `main` 的当前树；R1 的录制和 evidence-only PR 是把证据重新绑定到 `main` 的唯一一次机会。

**R2 先切开关、再做 code-health 结算。** 否决：切回 block/`CODE_HEALTH` 删除后，`code-health` 会立刻变成必需检查；先结算再切，避免 main 在结算 PR 上变红。计划与交接都明确了这个顺序。

## Consequences

- 降载期让 V0.4 的建设步骤在轻量集下推进；代价是 `code-health` 不再拦截，降载期引入的 28 个复杂度、2 个恶化、5 个死代码和 5 个重复克隆组由 R2 的结算 PR 一次修掉，而不是由每个 PR 分担。
- R2 恢复后 `code-health` 重新成为源码改动的必需检查；`HEAVY_AUTO=true` 让同仓库 `agent/**` PR 自动触发 heavy，`MERGE_POLICY_MODE=block` 恢复 pre-merge 与 heavy 的阻塞语义。Live evaluation 重新启用，但仍只在专用 secret workflow 运行。
- `MERGE_POLICY_MODE=report` 期间 `gate-artifact` 不要求 pre-merge 与 heavy，合并前只人工看一次 Pre-Merge 结论；这是明确的临时放宽，不是新的常态。
- 降载期的 PR 都带固定的 `Not run` 说明；恢复后不应再用这句作为未跑通道的理由。若某个检查点之后出现无法解释的门禁失败，回退到上一个检查点并写复盘，不删除已录证据。
- R2 的 code-health 结算只修降载期引入或恶化的项；更早的基线债仍按原有维护 PR 处理，不混进结算。

## Testing

- [A1] `CODE_HEALTH=off` 且源码改动时 `code-health` 被跳过、`pr-gate` 不要求它；变量未设置时仍要求；docs-only 仍拒绝意外执行的 `code-health` — `tests/guards/ci-workflow.test.mjs` — `ci-workflow`
- [A2] R0 的开关命令与前后输出记录在 PR #116 描述；切换后 `gh variable list` 显示 `MERGE_POLICY_MODE=report`、`CODE_HEALTH=off`，Heavy/Heavy Comment/Live evaluation 为 disabled — `docs/plan/v0.4/handoff/ENGINEERING_REDUCED_LOAD_HANDOFF.md` — `plan-docs`
- [A3] R1 在 `main` 上只跑一次 `gates record`（7m42s），evidence-only PR #128 合并；之后 `HEAVY_AUTO=false` — `docs/plan/v0.4/handoff/ENGINEERING_REDUCED_LOAD_HANDOFF.md` — `plan-docs`
- [A4] R2 结算 PR #137 的 fallow 归因为 0（introduced/worsened complexity、introduced dead code、introduced duplication），baseline health findings 31 → 0，基线文件与阈值未改 — `tests/guards/*`, PR #137 — `source`
- [A5] R2 切换后 `gh variable list` 只剩 `HEAVY_AUTO=true`、`MERGE_POLICY_MODE=block`，`CODE_HEALTH` 不存在；`verify:release` 的 9 个 blocker 与 V9 一致 — `docs/plan/v0.4/handoff/ENGINEERING_REDUCED_LOAD_HANDOFF.md` — `plan-docs`
- [A6] 恢复后第一个 PR 在 block 模式下 `gate-artifact` 变绿，heavy 手动与 workflow_run 都成功 — PR #139、#140 — `plan-docs`
