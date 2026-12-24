# E12 复盘与失败分类交接

- 日期：2026-12-03
- 上级计划：[PLAN-V0.4](../PLAN.md) §7 E12
- 分支：`agent/eng-e12-postmortem`，从 `main` `d09d3e2`（E15 / PR #120 合并后）创建
- 前置：E15 已合并；处于降载期（§6.4），`MERGE_POLICY_MODE=report`，不切换任何仓库开关
- 产出：[结果](./ENGINEERING_E12_RESULT.md)、`docs/postmortem/` 家族（[索引](../../../postmortem/README.md)、[模板](../../../postmortem/TEMPLATE.md)）、[failure-triage 技能](../../../../.agents/skills/failure-triage/SKILL.md)、[KI-79](../../../KNOWN_ISSUES.md) 的首个分类

本文件只拥有 E12 的执行边界与合并顺序；复盘记录的写作规则见 [docs/AGENTS.md](../../../AGENTS.md) 与 [docs/postmortem/README.md](../../../postmortem/README.md)，失败分类的判定规则见 [failure-triage](../../../../.agents/skills/failure-triage/SKILL.md)。

## 冻结的边界

### inScope

- `docs/postmortem/README.md`、`docs/postmortem/TEMPLATE.md`
- `.agents/skills/failure-triage/SKILL.md`
- `tools/kinds.json`、`tools/publish.json`
- `docs/AGENTS.md`（目录表一行；同批压缩到 1850 词预算内）
- `docs/KNOWN_ISSUES.md`（只改 KI-79 行）
- `tools/workflow.json`（只改 `checks` 区段，追加 `postmortem-template`）
- `tools/doc-gate-engine.mjs`（新检查的负向控制探针）
- `docs/plan/v0.4/handoff/ENGINEERING_E12_HANDOFF.md`、`docs/plan/v0.4/handoff/ENGINEERING_E12_RESULT.md`
- `docs/plan/README.md`（V0.4 表追加一行）

### outOfScope

- E5 与 E9 的文件：`.github/workflows/`、`scripts/lib/heavy-contract.mjs`、`tools/release-gate.mjs`、`docs/testing.md`、`.agents/skills/pre-push-checks/`、`.githooks/`、`scripts/dev/hooks-install.mjs`
- `tools/workflow.json` 的 `surfaces[].evidence` 区段（E5 拥有）；本步只在 `checks` 末尾追加，不重排
- 真实的 `docs/postmortem/000N-*.md` 记录：本步只登记家族与模板，第一条记录在首个系统性失败时写
- `docs/README.md` 与 `.agents/skills/README.md` 的索引行：不在本步 inScope，见结果文档的遗留项
- `package.json`、锁文件、`src/**`、依赖
- PR 合并与推送：本步停在可合并状态

## 并行与合并顺序

- **波次**：W3（[PLAN-V0.4 §6.2](../PLAN.md#62-波次与合并顺序)）。E15 已在主会话串行完成并合并，本步与 E5、E9 同时开工。
- **并行步骤**：E5（门禁分层与 heavy 接线）、E9（worktree git 钩子）、E12（本步）。三者写域按 §6.3 互斥：E5 写 workflows、heavy 契约、release gate、`docs/testing.md`、`pre-push-checks` 与 `tools/workflow.json` 的代码类 surface；E9 写 `.githooks/**` 与 `scripts/dev/hooks-install.mjs`；E12 写复盘家族、failure-triage 与 `tools/workflow.json` 的 `checks`。
- **文件所有权**：共享登记文件 `docs/plan/README.md`、`docs/KNOWN_ISSUES.md` 允许并行追加；后合并者在 rebase 时解决冲突，不覆盖对方行。`tools/workflow.json` 由 E5 与 E12 各改不同区段，合并时保留双方改动、不重排。
- **合并顺序**：E15 → **E12** → E9 → E5（计划固定，不得临时改变）。E12 从 `d09d3e2` 开工；合并后轮到 E9，再到 E5。
- **后合并者**：E9 与 E5 在各自合并前 `git merge origin/main`（或 rebase 到最新 `origin/main`），重跑轻量集并把自己的命令、exitCode 与 HEAD 重录进各自结果文档；E12 合并后不复用 E12 的检查结果，因为 base 已变。本步的 `core.hooksPath` 与 worktree 行为不受 E9 影响。
- **验证**：本步的验证者在 E12 HEAD 上跑轻量集与模板删节反例；E5、E9 的验证各自绑定自己的 HEAD，不跨步复用。

## 执行顺序

1. 先登记家族：`docs/postmortem/README.md` 写触发条件、与决策记录/KI 的分工、新增记录步骤；`TEMPLATE.md` 写七个必填小节。
2. 在 `tools/kinds.json` 为索引与模板各登记一次；在 `tools/publish.json` 登记 `docs/postmortem/*` 为 internal；在 `docs/AGENTS.md` 目录表加一行并同批压缩预算。
3. 在 `tools/workflow.json` 追加 `postmortem-template` 检查，在 `tools/doc-gate-engine.mjs` 加缺节/完整两套夹具，`npm run check:self-test` 必须覆盖它。
4. 用 KI-79 做第一个分类：按八类写主因与机制、下一步测量动作、收窄后的重估触发条件；未核实内容显式标注。
5. 跑轻量集与专项反例，写结果，提交。

## 检查与反例

- `npm run check`：新增的 `postmortem-template` 出现在输出中且整体通过；kind-manifest、publish-manifest、docs 预算同时覆盖本步的登记。
- `npm run check:self-test`：`required-sections-postmortem-template: missing section rejected; complete record accepted`。
- 专项反例：临时副本删除 `TEMPLATE.md` 的 `## Root cause` 后 `node tools/check-invariants.mjs` 非零退出并报 `missing section`；同一命令在原树 exitCode 0。
- 轻量集：`npm run check`、`npm run check:self-test`、`COVERAGE_JOBS=6 npm run test:coverage`、`npm run invariant-delta -- --base "$(git merge-base origin/main HEAD)"`。

## 停点

- 不新增真实复盘记录，不改 E5/E9 的文件，不重排 `tools/workflow.json`。
- 不升级任何预算数字；`docs/AGENTS.md` 只做等量压缩。
- 不推送、不开 PR、不合并；报完成后由队长推送。
