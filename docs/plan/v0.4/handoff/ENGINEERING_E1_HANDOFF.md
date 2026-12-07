# E1 交付协议 v2 交接

- 日期：2026-12-03
- 上级计划：[PLAN-V0.4](../PLAN.md) §7 E1
- 决策记录：[2026-12-03-delivery-protocol-v2](../../../../.agents/notes/implemented/process/2026-12-03-delivery-protocol-v2.md)
- 起始分支：`agent/eng-e1-delivery-protocol`，从 `main` `abe2c9b` 创建
- 产出：[结果](./ENGINEERING_E1_RESULT.md)、`docs/github-workflow.md` §4.0、V0.4 必填小节检查、`pre-push-checks` 技能与 `AGENTS.md` 指针
- 并行关系：W1，与 E8 数字棘轮、E3 拆分通道命令并行

本文件只拥有 E1 的执行边界与合并顺序；交付顺序、并行、等待和秘密卫生的规则住在 [docs/github-workflow.md](../../../github-workflow.md) §4.0。

## 冻结的边界

### inScope

- `docs/github-workflow.md`（新增 §4.0）
- `docs/plan/README.md`（V0.4 记录索引）
- `docs/plan/v0.4/handoff/ENGINEERING_E1_HANDOFF.md`、`docs/plan/v0.4/handoff/ENGINEERING_E1_RESULT.md`（本交接与结果）
- `tools/workflow.json`（只新增 `ENGINEERING_E*` 的两个 `required-sections` 检查）
- `tools/doc-gate-engine.mjs`（两类合成反例）
- `.agents/skills/pre-push-checks/SKILL.md`
- `AGENTS.md`（只加一行指针）
- `.agents/notes/implemented/process/2026-12-03-delivery-protocol-v2.md`

### outOfScope

- `src/**`、`scripts/**`、`tests/**`、`.github/**`：E1 不改产品行为，也不改检查的实现。
- `docs/plan/v0.4/PLAN.md`：计划由队长维护，本步只引用。
- `.dsh-cowork/**`：本地运行时数据，不入库。
- E8、E3 的文件：并行步骤各自持有，本步不写、不代提交。

## 并行与合并顺序

- **波次**：W1（[PLAN-V0.4 §6.2](../PLAN.md#62-波次与合并顺序)）。E1、E8、E3 从同一个 `main` HEAD（`abe2c9b`）开工，各用独立 worktree `.dsh-cowork/wt/e{1,8,3}` 与独立分支。
- **并行步骤**：E8 数字棘轮、E3 拆分通道命令。E1 与两者的主要路径不相交；同一文件（如 `docs/plan/README.md`、`tools/workflow.json`）的并行追加由后合并者在 rebase 时解决。
- **文件所有权**：
  - E1：本文件上方 `inScope` 的九个路径。
  - E8：`tools/invariant-rules.mjs`、`tests/acceptance/invariants.json`（预算字段）、`scripts/evidence/budget.mjs`、`tools/coverage-browser-floors.json`、新增 `tools/coverage-browser-floor-debt.json`。
  - E3：`scripts/evidence/{test-coverage,coverage-layered,verification-report,negative-controls}.mjs`、各通道 runner 的结果写出点、新增 `scripts/evidence/{coverage-merge,evidence-compose}.mjs`。
  - 完整所有权表以 [PLAN-V0.4 §6.3](../PLAN.md#63-文件所有权) 为准，这里不复制。
- **合并顺序**：E1 → E8 → E3。顺序在开工前写入本文件，不临时改变；改变需要用户确认。E3 的录制最贵，最后合并，一次录制同时覆盖 E8 的目录变化。
- **后合并者**：E8 在 E1 合并后 rebase，E3 在 E8 合并后 rebase；每次 rebase 后运行 `npm run change-scope -- --base <verified-base>`、受影响检查与 `npm run invariant-delta -- --base <verified-base>`，再做本波次唯一一次 `npm run evidence:record`。后合并者推迟录制，直到前一个合并完成。
- **本执行会话不合并**：E1 触碰 `tools/**` 与 `.agents/skills/**`，属于 [PLAN-V0.4 §1](../PLAN.md#1-决策与优先级) 的高敏感范围；合并由用户批准后由队长执行。本 worktree 只提交，不 push、不建 PR。
- **评审与 delta**：评审在 rebase 前完成的，只对 rebase 引入的差异做 delta 评审；证据提交改变 HEAD 后，按 §4.0 的 delta 确认在新 HEAD 上重新记录 `review-verdict:v2`。

## 执行顺序

1. `docs/github-workflow.md` 新增 §4.0：唯一交付顺序、并行前置条件、等待规则、秘密卫生；波次表链接 PLAN-V0.4，不复制。
2. `docs/plan/README.md` 增加「V0.4 工程步骤（E1–E12）」索引段，写明 HANDOFF/RESULT 的必含小节及其强制检查。
3. 新增本交接与 [结果](./ENGINEERING_E1_RESULT.md)。
4. `tools/workflow.json` 增加两个 `required-sections` 检查：`docs/plan/*/handoff/ENGINEERING_E*_HANDOFF.md` → `## 并行与合并顺序`；`docs/plan/*/handoff/ENGINEERING_E*_RESULT.md` → `## 交付度量`。
5. `tools/doc-gate-engine.mjs` 的自测加两类合成反例（合成路径使用 `docs/plan/v0.4/handoff/ENGINEERING_E1_HANDOFF.md` 与 `..._RESULT.md`）。
6. `.agents/skills/pre-push-checks/SKILL.md` 写入静态检查先于通道、证据最后录、等待不轮询、秘密卫生与并行前置条件，只链接 §4.0。
7. `AGENTS.md` 只加一行指向 §4.0 的指针。
8. 决策记录落到 `.agents/notes/implemented/process/`。

## 检查与反例

- `npm run check`：两个新检查只匹配 `ENGINEERING_E*`，V0.3 及更早的记录不受影响。
- `npm run check:self-test`：两类合成反例必须分别让「缺 `## 并行与合并顺序` 的 handoff」与「缺 `## 交付度量` 的 result」变红，完整记录必须被接受。
- `npm run check:clean`：干净树（无 `.dsh-cowork/`、`lib/`）上同样通过。
- `npm test`：文档、技能与 workflow 守卫仍绿。

## 停点

- 任一检查失败时先修规则或文档，不放宽 `minBodyLines`、不删反例、不给模式加例外。
- 需要改动 `inScope` 之外的文件时，先停下并向队长报告，不擅自扩大范围。
- 证据录制不在本步执行：它属于 W1 合并后的唯一一次交付录制，由队长在最后一个合并步骤完成后触发。
