# E2 评审标记生成与诊断交接

- 日期：2026-12-03
- 上级计划：[PLAN-V0.4](../PLAN.md) §7 E2
- 分支：`agent/eng-e2-review-marker`，从 `main` `54ca460` 创建
- 前置：E1 已合并（#113）；R0 已完成（`MERGE_POLICY_MODE=report`、`CODE_HEALTH=off`、Heavy/Heavy Comment/Live evaluation 禁用）；W2 期间不切换任何仓库开关
- 产出：`scripts/review/verdict-marker.mjs`、`npm run review:marker`、解析器三类具名错误、`code-review` 技能改为用命令生成标记；结果文件在评审后写入 `docs/plan/v0.4/handoff/ENGINEERING_E2_RESULT.md`

本文件只拥有 E2 的执行边界与合并顺序；标记格式由 [docs/github-workflow.md §4.6](../../../github-workflow.md) 拥有，解析器与派生 gate 的契约由 `scripts/ci/review-verdict.mjs`、`scripts/ci/publish-gate.mjs` 拥有。

## 冻结的边界

### inScope

- `scripts/review/verdict-marker.mjs`（新增）
- `scripts/ci/review-verdict.mjs`
- `scripts/ci/publish-gate.mjs`（只改评审错误的上报路径：解析器的具名错误成为 `gate-artifact` 的失败原因）
- `.agents/skills/code-review/SKILL.md`
- `tests/guards/verdict-marker.test.mjs`（新增）、`tests/guards/review-gate.test.mjs`、`tests/guards/publish-gate.test.mjs`
- `package.json`（只新增 `review:marker`）
- `docs/plan/v0.4/handoff/ENGINEERING_E2_HANDOFF.md`、`docs/plan/v0.4/handoff/ENGINEERING_E2_RESULT.md`
- `docs/plan/README.md`（V0.4 索引追加）

### outOfScope

- `tools/**`：E4 的写域
- `.github/workflows/**`、`scripts/lib/heavy-contract.mjs`、`tools/release-gate.mjs`：E5 的写域
- `src/**` 与产品 API、运行时 wire、持久化格式
- `docs/agent-teams.md`：工作树里有一处用户未提交的改动，不提交、不还原
- 仓库开关（Heavy、`HEAVY_AUTO`、`MERGE_POLICY_MODE`、`CODE_HEALTH`）
- 合并：本步停在可合并，等待用户批准

## 并行与合并顺序

- **波次**：W2（[PLAN-V0.4 §6.2](../PLAN.md#62-波次与合并顺序)），E2 ‖ E4，从同一个 `main` HEAD `54ca460` 开工，各自独立 worktree。
- **并行步骤**：E4 门禁图与调度器；两实现的写域互斥，唯一共享登记文件是 `package.json` 的 `scripts` 与 `docs/plan/README.md`，允许并行追加。
- **合并顺序**：E2 → E4。E2 先合并；E4 在 E2 合并后 rebase 到新 `main`，跑一次 `pr`，再做唯一一次 `record`（降载期按 §6.4）；rebase 前已评审的，只对新差异做 delta 评审。
- **后合并者**：E4 是后合并者，负责解决 `package.json`、`docs/plan/README.md` 的追加冲突，并按 §6.4 在 R1/R2 补跑暂停集。
- **停点**：本步改 `.agents/skills/**` 与 `tests/guards/**`，属于高敏感路径；本会话只推进到可合并并停下，不自行合并。两个 PR 都创建、`gate-artifact` 在 report 模式通过后再汇报。

## 执行顺序

1. 新增 `verdict-marker.mjs`：拒绝脏工作区（含未跟踪文件）；解析 `--base` 后取其与 HEAD 的 merge-base；复用 `publish-gate.mjs` 的 `binaryDiffSha` 计算 diff SHA-256；默认 `reviewer=agentteam`；stdout 只输出一整行 v2 标记，不含其他文字。
2. 解析器把失败分成三类具名错误：`no review-verdict marker`、`unknown marker field: <name>`、`malformed marker field: <name>`；三类都仍判为无评审，v1/v2 与 `requireV2` 语义不变。
3. `publish-gate.mjs` 把具名解析错误作为评审阻塞原因上报，使 `gate-artifact` 的失败原因包含该文本（例如 `effort=high` → `unknown marker field: effort`）。
4. `code-review` 技能第 7 步改为先用 `npm run review:marker -- --base <verified-base> --verdict <verdict> --model <model>` 生成标记，再把输出行原样粘到 review 正文首行；不再手算 diff。
5. 测试覆盖往返、三类错误、脏工作区、与 `binaryDiffSha` 的一致性和 gate 失败原因文本。
6. 报完成前跑轻量集，命令与 exitCode 写进任务输出；工作树保持干净并记录 HEAD。

## 检查与反例

- 往返：生成的标记被 `parseReviewMarker` 解析出相同 head、base、diffSha、verdict、model。
- `effort=high` 的标记得到 `unknown marker field: effort`，`decideLegacyGate`/`decideGate` 的 reasons 包含该文本。
- 脏工作区（staged、unstaged、untracked 各一个夹具）非零退出，stdout 不出现标记。
- 同一夹具上生成器与 `publish-gate.mjs` 的 `binaryDiffSha` 相等。
- 轻量集：`npm run check`、`npm run check:self-test`、`COVERAGE_JOBS=6 npm run test:coverage`、`npm run invariant-delta -- --base <merge-base>`。

## 停点

- 不合并、不切换仓库开关、不推送其他分支。
- 不在 `docs/agent-teams.md` 上提交或还原任何内容。
- 完成标准无法诚实地满足时停下并说明，不放宽断言或删除测试。
