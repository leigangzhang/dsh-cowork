# E1 结果：交付协议 v2

- 日期：2026-12-03
- 交接：[ENGINEERING_E1_HANDOFF.md](./ENGINEERING_E1_HANDOFF.md)
- 决策：[2026-12-03-delivery-protocol-v2](../../../../.agents/notes/implemented/process/2026-12-03-delivery-protocol-v2.md)
- 上级计划：[PLAN-V0.4](../PLAN.md) §7 E1
- 分支：`agent/eng-e1-delivery-protocol`（从 `main` `abe2c9b` 创建）
- 基线：`abe2c9b`；本文件记录提交前的最终工作树

本文件只记录实际改动、实际运行的命令和结果，以及未运行项；规则与承诺以决策记录为准，执行边界与合并顺序以交接为准。

## 实际改动

- `docs/github-workflow.md` 新增 §4.0「唯一交付顺序（V0.4）」：静态检查组（`check`、`check:self-test`、`fallow:health`、`fallow:audit -- --base <verified-base>`、`invariant-delta`）→ 受影响通道 → 开 PR → 独立评审 → 修复 → 唯一一次 `evidence:record` → delta 确认；并行前置条件、等待规则、秘密卫生；波次表链接 PLAN-V0.4 §6.2，不复制。
- `docs/plan/README.md` 增加「V0.4 工程步骤（E1–E12）」索引段：登记 W1 的 E1/E8/E3，写明 HANDOFF 必含 `## 并行与合并顺序`、RESULT 必含 `## 交付度量`，并指向 `tools/workflow.json` 的强制检查。
- `docs/plan/v0.4/handoff/ENGINEERING_E1_HANDOFF.md`：冻结边界、并行与合并顺序（W1；E8/E3 并行；E1 → E8 → E3；后合并者 rebase 后录一次证据；本执行会话不合并）、执行顺序与停点。
- `tools/workflow.json`：新增 `engineering-handoff-merge-order` 与 `engineering-result-metrics` 两个 `required-sections` 检查，模式只匹配 `docs/plan/*/handoff/ENGINEERING_E*`，`minBodyLines` 为 1。
- `tools/doc-gate-engine.mjs`：自测新增两类合成反例（`docs/plan/v0.4/handoff/ENGINEERING_E1_HANDOFF.md` 缺 `## 并行与合并顺序`；`..._RESULT.md` 缺 `## 交付度量`），并保留「完整记录被接受」的正例；探针数据与判定抽到 `requiredSectionProbeFailures()`，`selfTest` 的复杂度保持在基线内（见下方 `fallow:audit` 记录）。
- `.agents/skills/pre-push-checks/SKILL.md`：How 增加「按交付协议排序」与「证据最后只录一次」，Verification 增加三条检查，Anti-patterns 增加四条；顺序、等待阈值与秘密卫生的具体规则链接 §4.0，不复制。
- `AGENTS.md`：Read first 增加一行指向 §4.0 的指针。
- `.agents/notes/implemented/process/2026-12-03-delivery-protocol-v2.md`：决策记录，`## Invariant impact` 声明不改变产品承诺。

`src/**`、`scripts/**`、`tests/**`、`.github/**` 未改动。

## 命令与结果

| 命令 | exitCode | 耗时（墙钟） | 结果 |
|---|---|---|---|
| `npm run check` | 0 | 4 s | conventions、project-rules、两个新 required-sections 检查全绿，`check-invariants: ok`、`verify-invariants: ok` |
| `npm run check:self-test` | 0 | 1 s | `PASS required-sections-handoff-merge-order`、`PASS required-sections-result-metrics`，`kind-coverage` 覆盖全部 10 种检查 |
| `npm run check:clean` | 0 | 5 s | 730 个文件的无 `.dsh-cowork/`、`lib/` 副本上同样通过 |
| `npm test` | 0 | 38 s | 1995 tests pass / 0 fail / 0 skipped |
| `npm run fallow:health` | 0 | 2 s | 基线内无新增：143 项 above-threshold（含基线）· maintainability 90.9 |
| `npm run fallow:audit -- --base origin/main` | 0 | 1 s | `✓ No issues in 9 changed files`；12 项 inherited findings 仍在基线外 |

**反例验证（真实门禁，非自测夹具）。** 在 `docs/plan/` 放入合成文件 `ENGINEERING_E99_HANDOFF.md`（缺 `## 并行与合并顺序`）与 `ENGINEERING_E99_RESULT.md`（缺 `## 交付度量`），`npm run check` 退出 1，并分别报 `missing section '## 并行与合并顺序'` 与 `missing section '## 交付度量'`；删除两个合成文件后 `npm run check` 退出 0。两个反例文件在提交前已删除，`git status` 只剩本步的改动。

## 交付度量

**账本摘要。** E4 的门禁运行账本尚不存在，本步没有 `.dsh-cowork/gates/<runId>.json`；上表的命令、exitCode 与墙钟耗时是这一条的等价记录。耗时用 `date +%s` 在命令前后取整秒差测量。

**完整录制次数。** 0 次。原因：本步只改文档、技能与检查配置，不改产品行为、E2E 清单或版本，不产生需要重录的运行时证据；按 §6.2，W1 的唯一一次 `evidence:record` 由最后合并者（E3）在 E1、E8 合并后的最终 `main` 上执行，不是每个步骤各录一次。

**等待方式。** 没有 `sleep` 轮询，也没有重复的状态查询：六条命令各同步执行一次并直接返回结果。本步不 push、不建 PR，因此没有 CI 等待；按 §4.0 的等待阈值，CI 等待交给一个后台 `gh run watch <id> --exit-status`，评审等待交给 AgentTeams 消息唤醒。

**评审轮次。** 0 轮。本文件在首次独立评审之前写出；评审结论与 finding 记录在 review 任务与 PR，不写进本文件。

**可合并耗时。** 未发生。本执行会话不合并（E1 触碰 `tools/**` 与 `.agents/skills/**`，属高敏感范围），integration-ready → merge 的时长记为「未核实」，由队长在实际合并时记录。可比的替代数据：从会话开始（2026-12-03T03:38:37-08:00）到本文件写完约 10 分钟，其中四条 verify 命令合计 48 秒，`fallow:health` 与 `fallow:audit` 合计 3 秒。第一轮 `npm run fallow:audit` 退出 1，报 `tools/doc-gate-engine.mjs:578 selfTest` 复杂度上升（cyclomatic 13 → 16，cognitive 20 → 25，CRAP 49.5 → 71.3）；把反例数据与判定抽到 `requiredSectionProbeFailures()` 后，`npm run fallow:audit -- --base origin/main` 退出 0（`✓ No issues in 9 changed files`）。不带 `--base` 时该命令依赖自动探测的 base，在推送后的分支上可能只报 “0 changed files” 而不比较复杂度，因此这里和 §4.0 都以显式 `--base` 为准。这正是 §4.0 静态组要挡住的一类回归。

**与 PLAN-V0.4 §2.1 的对比。**

| 指标 | §2.1 基线 | §2.1 目标 | 本步观测 | 说明 |
|---|---|---|---|---|
| 评审前本地检查耗时 | PR #112 单遍约 43 分钟（估算） | `gates pr` ≤ 8 分钟 | 静态组约 8 秒（check、check:self-test、fallow:health、fallow:audit -- --base origin/main） | E1 是 docs/tools-only 改动，`invariant-delta` 未运行，不含构建与宿主通道，与基线不可直接比 |
| 每次交付的完整录制次数 | V8：4；V9：3 | ≤ 2；无代码返工为 1 | 0 | 本步不录制；录制推迟到 W1 合并且只做一次 |
| 等待期间的轮询式模型调用 | V7 约 50 步、V8 约 40 步 | 0 | 0 | 命令同步返回，无轮询 |
| 可合并前「测试 + 证据」总耗时 | V9：109 分钟 | ≤ 30 分钟 | 见上 | 本步无可比数据；E4 起由账本给出 |

## 未运行项

- `npm run test:coverage`、`npm run typecheck`、`npm run build`、`npm run test:host-smoke`、`test:browser`、`test:e2e`：本步不改 `src/**` 与客户端，未运行；按 [tools/workflow.json](../../../../tools/workflow.json) 的 surface 选择不需要。
- `npm run invariant-delta -- --base <verified-base>`：本步不改 `tests/acceptance/invariants.json` 与旅程，未运行；合并前由队长按 §4.0 执行。
- `npm run evidence:record`、`npm run verify:evidence`：见「完整录制次数」，由 W1 最后合并者执行。
- `npm run change-scope -- --base abe2c9b`：已运行，exit 0；committed 与 staged 为空，unstaged 6 个、untracked 3 个，全部落在本步 inScope。它只列范围，不产生证据。
