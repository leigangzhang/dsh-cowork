# Decision: heavy 按风险分层，core-only 豁免与每晚/发版兜底

Status: implemented
Date: 2026-11-30
Class: process

## Problem

提案原文记录：2026-11-04 到 11-30 的 1,015 次提交（含 merge commit）里，`docs` 前缀 291 次，`feat` 98 次，97 次提交说明提到 evidence 或录制；K8 未重算这组计数，沿用提案原文。流程开销集中在 heavy 门禁。block mode 下，所有非 docs PR 都必须消费同一 head 的 `heavy-gate`（typecheck、build、host smoke、分层覆盖率、keyless E2E、host-bash），heavy 跑在一台自托管的本机 runner 上。只改 `src/domains/` 纯函数的 PR 和改 `src/app/apply.ts` 宿主接线的 PR 要付同样的等待；runner 一离线，所有非 docs PR 都被阻塞。提案最初的另一半——E2E 证据与插件版本号绑定——已由 V0.3 V3 用 `release.json` 解决，不在本记录范围内。

## Decision

- [scripts/ci/classify-change.mjs](../../../../scripts/ci/classify-change.mjs) 增加 `core-only` 类别：只改 `src/domains/**`、`src/store/**`、`tests/domains/**`、`tests/store/**`、`docs/**`、`README.md`、`.agents/**` 的 diff 为 core-only；`src/app/**`、`src/client/**`、`src/dev/**`、`src/panel/**`、`src/platform/**`、`src/tools/**`、`src/index.ts` 仍是宿主接线。diff 里出现 `package.json`、`package-lock.json`、`cordis.patch.yml` 任一项，或 diff 为空、core 与宿主路径混合时，都不返回 core-only。CLI 与 Actions 输出 `core_only`，与 `docs_only` 并列；分类器在可信 main 上运行。
- [scripts/ci/publish-gate.mjs](../../../../scripts/ci/publish-gate.mjs) 接受 `coreOnly` 与 `coreOnlyError`：core-only PR 与 docs-only 一样不要求 `heavy-gate`；非 core-only 仍要求；分类失败直接阻塞，不把“无法分类”当成豁免。
- [.github/workflows/heavy-nightly.yml](../../../../.github/workflows/heavy-nightly.yml) 在 `main` 上每晚 09:27 UTC 运行 `npm run gates -- heavy --base origin/main`，也支持 `workflow_dispatch`；失败时创建或更新带 `heavy-nightly` 标签的 issue，恢复时评论并关闭该 issue。
- [.github/workflows/release.yml](../../../../.github/workflows/release.yml) 在发布前查询被发布 SHA 的 commit status：没有 `heavy-gate` success 就失败，不打包。
- [.github/workflows/heavy.yml](../../../../.github/workflows/heavy.yml) 的 checkout 先 clone 本地 runner 检出，再从真实 `origin` 以只读 token 取 `HEAD_SHA`，使只存在于 `refs/remotes/origin/*` 的 PR 头也能被检出（KI-88）。同一文件修正 `cancel-in-progress` 表达式，使 `HEAVY_AUTO=false` 时产生的 skipped `workflow_run` 不再取消同一 head 上正在运行的 label run。
- 现状必须分清：`publish-gate` 的 core-only 豁免、`heavy-nightly` 和发版 heavy 要求都已落地；但 [.github/workflows/heavy.yml](../../../../.github/workflows/heavy.yml) 尚未消费 `core_only`。R2 之后 `HEAVY_AUTO=true`，core-only PR 仍会自动跑完整 heavy，只是不再被要求 `heavy-gate`。这是 KI-91，消费在 V0.5 C3，本记录不写成已完成。
- 前后度量使用同一口径：`t_push` 是最终 head 首条 CI `pull_request` run 的 `created_at`，`t_green` 是最后一条 `gate-artifact` success 的 `created_at`。落地前样本：docs-only #129 16m43s、docs/tooling #126 3m17s、host 接线 #91 10m22s、full-lane #128 8m02s、core-only #96 17m35s；其中 #91/#96 是 block 模式，#126/#128/#129 是 report 模式。落地后 V0.4 没有 core-only 样本（KI-94，R2 补测），因此“core-only 是否缩短”**未核实**，不补推测。

## Invariant impact

不改变产品承诺。[tests/acceptance/invariants.json](../../../../tests/acceptance/invariants.json) 的 statement、severity、journeys、reach 和检查状态不变；分类与豁免只改变 heavy 在哪些 PR 上被要求，不改变不变量计算、证据语义或发布门禁的严重度规则。`invariant-delta` 仍在 `pr-gate`/`ci-unit`/`record` 中运行；KI-83 决定不把它加进 `MODES.heavy`，因为同一 head 的 `pr-gate` 已执行。

## Alternatives considered

**把 heavy 改为全部 nightly，PR 上不跑。** 否决：宿主接线（apply、presets、panel 注册、client bundle）的问题只有真实宿主能发现；合并后由 nightly 才发现，修复成本更高。core-only 豁免的前提正是宿主接线 PR 仍跑 heavy。

**降低逐文件 100% 覆盖率门禁，换取更短的 PR 门禁。** 否决：覆盖率门禁跑在 GitHub runner 上，不是瓶颈；core-only 豁免以覆盖率门禁和 R1 矩阵为前提，降低覆盖率会动摇这个前提。

**保留按版本命名的 E2E 证据，在发版脚本中自动重录。** 否决：重录需要本机宿主和干净工作区，不能在 GitHub runner 上完成；自动化后仍是一次完整 E2E，只是转移了等待。该点已由 V0.3 V3 的 `release.json` 解决。

**瘦身 `ci-unit` 来抵消 core-only 的收益。** 否决：R1 实测 `ci-unit` 中位 86 s 对 70.5 s（+22%），没有达到 50% 的触发条件；KI-84 按“无测量依据不改”关闭，避免为了账面缩短而改动无收益的 lane。

**把 nightly 失败只记日志，不建 issue。** 否决：nightly 在 `main` 上跑，失败没有 PR 评论可承载；必须有带标签的 issue 才能有人跟进和关闭，否则主分支的红会长期累积。

## Consequences

- core-only PR 不再被要求 heavy，但 `HEAVY_AUTO=true` 时仍会自动触发 heavy（KI-91）；真正的“跳过 heavy 运行”要等 V0.5 C3 让 `heavy.yml` 消费分类结果。在那之前，本决策只减少 `heavy-gate` 的阻塞，不减少机器时间。
- 分类器有反例保护：空 diff、只改 `package.json` 的 `version`、core 与宿主路径混合、只改 `tests/domains/**` 都有明确结果；混合或无法分类时走完整 heavy，不静默豁免。
- 每晚 heavy 和发版 heavy 是兜底：core-only 合并后若在 nightly 变红，说明路径集合过宽；连续两次出现“core-only 合并后 nightly 红、根因在宿主集成”时，重新评估路径集合。
- 发版不再允许没有 heavy 状态的 tag；发布流程多一次 commit status 查询，失败信息点名 SHA 和缺失的状态。
- 回退：若 R2 的同类度量没有优于 #96 的 17m35s，回退 `publish-gate` 的 core-only 豁免，保留 nightly 和发版 heavy 要求。度量的样本模式必须一致（`MERGE_POLICY_MODE`、`HEAVY_AUTO` 一起记录），否则不能把变化归因于豁免。
- KI-94（后测无样本）和 KI-91（heavy 未消费分类）都归 V0.5/R2；本记录不声称它们已解决。

## Testing

- [A1] 分类器对只改 `src/domains/**` 返回 core-only；对混合 `src/domains/**` + `src/app/**`、只改 `package.json` 的 `version`、`package-lock.json`、`cordis.patch.yml`、空 diff 不返回 — `tests/guards/classify-change.test.mjs` — `tests`
- [A2] `decideGate` 在 block 模式对 core-only 不要求 `heavy-gate`，对其他非 docs PR 仍要求；分类错误阻塞 — `tests/guards/publish-gate.test.mjs` — `tests`
- [A3] `heavy-nightly.yml` 在失败时创建/更新 `heavy-nightly` issue，恢复时评论并关闭；用替身 `gh` 驱动 — `tests/guards/heavy-nightly.test.mjs` — `ci-workflow`
- [A4] 没有 `heavy-gate` success 的 tag 发布失败；状态查询失败路径也被覆盖 — `tests/guards/release-workflow.test.mjs` — `ci-workflow`
- [A5] 只存在于 `origin` 的 PR 头能被 heavy 检出；旧的 clone-only 检出在夹具中失败 — `tests/guards/heavy-workflow.test.mjs` — `ci-workflow`
- [A6] skipped `workflow_run` 不再取消正在运行的 label run；新旧表达式都在守卫中求值 — `tests/guards/heavy-workflow.test.mjs` — `ci-workflow`
- [A7] 落地前后三类 PR 的 `t_push`→`t_green` 对比：前测样本见上；后测在 V0.4 无 core-only 样本，**未核实**（KI-94，R2） — `docs/plan/v0.4/handoff/ENGINEERING_REDUCED_LOAD_HANDOFF.md` — `plan-docs`
