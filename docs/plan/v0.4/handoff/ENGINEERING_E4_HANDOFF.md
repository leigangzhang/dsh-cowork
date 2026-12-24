# E4 门禁图与调度器交接

- 日期：2026-12-03
- 上级计划：[PLAN-V0.4](../PLAN.md) §7 E4
- 分支：`agent/eng-e4-gate-graph`，从 `main` `54ca460` 创建
- 前置：E3 已合并（#115，bypass）；E14 的重负载锁可用；R0 已完成（`MERGE_POLICY_MODE=report`、`CODE_HEALTH=off`、Heavy/Heavy Comment/Live evaluation 禁用）；W2 期间不切换任何仓库开关
- 产出：`tools/gates/{graph,runner,cli}.mjs`、`npm run gates`、账本、图校验与自测；本步只新增入口，不改 workflow；结果文件在评审后写入 `docs/plan/v0.4/handoff/ENGINEERING_E4_RESULT.md`

本文件只拥有 E4 的执行边界与合并顺序；图与账本契约由 [PLAN-V0.4 §4.1–§4.2](../PLAN.md#41-门禁图) 拥有，机器锁由 [scripts/dev/heavy-lock.mjs](../../../../scripts/dev/heavy-lock.mjs) 拥有。

## 冻结的边界

### inScope

- `tools/gates/**`（新增：`graph.mjs`、`runner.mjs`、`cli.mjs`，必要时 `ledger.mjs`、`self-test.mjs`）
- `tests/guards/gates*.test.mjs`（新增）
- `tools/invariant-catalog-selftest.mjs` 或 `tools/verify-invariants.mjs`：只有在把四个图反例接进 `npm run check:self-test` 需要时二选一，改动最小
- `package.json`（新增 `gates`；必要时把图自测接进 `check:self-test`）
- `docs/plan/v0.4/handoff/ENGINEERING_E4_HANDOFF.md`、`docs/plan/v0.4/handoff/ENGINEERING_E4_RESULT.md`
- `docs/plan/README.md`（V0.4 索引追加）

### outOfScope

- `.github/workflows/**`、`scripts/lib/heavy-contract.mjs`、`tools/release-gate.mjs`、`tools/workflow.json`、`docs/testing.md`、`.agents/skills/pre-push-checks/**`：E5 的写域
- `scripts/review/verdict-marker.mjs`、`scripts/ci/review-verdict.mjs`、`scripts/ci/publish-gate.mjs`、`.agents/skills/code-review/**`：E2 的写域
- `src/**` 与产品 API、运行时 wire、持久化格式
- `docs/agent-teams.md`：工作树里有一处用户未提交的改动，不提交、不还原
- 仓库开关（Heavy、`HEAVY_AUTO`、`MERGE_POLICY_MODE`、`CODE_HEALTH`）
- `tests/acceptance/evidence/release.json`：不提交录制产物；`gates record` 的 release.json 在临时克隆中生成并校验
- 合并：本步停在可合并，等待用户批准

## 并行与合并顺序

- **波次**：W2（[PLAN-V0.4 §6.2](../PLAN.md#62-波次与合并顺序)），E2 ‖ E4，从同一个 `main` HEAD `54ca460` 开工，各自独立 worktree。
- **并行步骤**：E2 评审标记；两实现的写域互斥，唯一共享登记文件是 `package.json` 的 `scripts` 与 `docs/plan/README.md`，允许并行追加。
- **合并顺序**：E2 → E4。E2 先合并；E4 在 E2 合并后 rebase 到新 `main`，跑一次 `pr`，再做唯一一次 `record`（降载期按 §6.4）；rebase 前已评审的，只对新差异做 delta 评审。
- **后合并者**：E4 是后合并者，负责解决 `package.json`、`docs/plan/README.md` 的追加冲突，并按 §6.4 在 R1/R2 补跑暂停集。
- **停点**：本步改 `tools/**`，属于高敏感路径；本会话只推进到可合并并停下，不自行合并。两个 PR 都创建、`gate-artifact` 在 report 模式通过后再汇报。

## 执行顺序

1. `graph.mjs`：声明 `GATES`、`MODES`（`quick`、`pr`、`record`、`ci-unit`、`pre-merge`、`heavy`）、`RESOURCES`（`host: 1`、`live: 1`）、`releaseLane`；每条 gate 的 command/args/env 原则上是一个现有 npm script，不复制检查逻辑。
2. `runner.mjs`：按声明顺序挑选就绪 gate，受 `--max`（默认 `min(cpu, 6)`）与资源上限约束；`exclusive` 等所有运行中 gate 结束后单独运行；`needs` 失败或跳过则下游记为 skipped 并写明原因；`after` 只排序、不传播失败；`allowFailure` 照常报告但不让聚合失败；fail-fast 用独立进程组并在第一个阻断失败后终止整个进程组，未开始的记 skipped（fail-fast）；`quick` 默认关闭 fail-fast，CI 聚合默认开启。
3. `cli.mjs` 与 `npm run gates`：`--base`、`--affected`、`--no-fail-fast`、`--max`、`--skip`、`--dry-run`；运行前校验图（id 唯一、`needs`/`after` 引用存在、无环并报出环路径、资源已声明、`retries` 只用于带 `retryReason` 的非测试 gate）；`--dry-run` 打印选中的 gate 与层次。
4. 账本 `.dsh-cowork/gates/<runId>.json` 按 §4.2 写出；identity 复用 gate-artifact/change-scope 的 HEAD、base、binary diff SHA-256、porcelain；gate 项记录 state、exitCode、起止时间、skipReason、reusedFrom 与排队时长；`report --since <ref>` 汇总账本。
5. `--affected` 复用 `change-scope`、`invariant-journeys`、`invariant-rules` 的现有函数，不复制规则；未被选中的 gate 记 `not-selected`，不显示为通过。
6. `host` 资源与 `exclusive` gate 经 `scripts/dev/heavy-lock.mjs` 取机器锁，使门禁、独立命令和 heavy 在机器层面排队；`DSH_HEAVY_LOCK_HELD=1` 时直接运行，避免自锁。
7. 调度器测试覆盖就绪顺序、`needs` 跳过传播、`after` 不传递失败、`allowFailure`、资源上限、`exclusive`、fail-fast 终止孙进程（夹具中的子进程再派生一个进程）、四类图校验错误、`--skip`、账本与排队时长；调度器在 100% 行覆盖内。
8. 四个合成反例（依赖名拼错、环、未知资源、测试 gate 设了 `retries`）接进 `npm run check:self-test`，并证明走的是运行前的同一图校验。
9. 报完成前跑轻量集，命令与 exitCode 写进任务输出；工作树保持干净并记录 HEAD。重负载对比与录制由 verifier 在 heavy 锁内、空载时各跑一次（§6.4 例外），实现任务不跑。

## 检查与反例

- 调度器单元测试：就绪顺序、`needs` 跳过传播、`after` 不传递失败、`allowFailure`、资源上限、`exclusive`、fail-fast 终止孙进程、图校验四类错误。
- `npm run check:self-test` 与 `node --test tests/guards/gates*.test.mjs` 含四个图反例。
- 两个并发 `gates` 在机器层面串行，账本记录排队时长（守卫测试）。
- `--skip` 跳过的 gate 记为 skipped（用户跳过），整体结论注明跳过项，不显示为通过。
- 对比运行（§6.4 例外，heavy 锁内、空载时一次）：`d9882f5` 与分支 HEAD 的旧清单结论，对照 HEAD 的 `gates pr`、`gates record`，每个 gate 结论一致；结果文档记录两种方式耗时。
- `gates record` 的 release.json 在临时克隆中通过 `npm run verify:evidence`；`npm run verify:release` 按当前产品状态预期为红，阻塞项与 V9 一致。
- 轻量集：`npm run check`、`npm run check:self-test`、`COVERAGE_JOBS=6 npm run test:coverage`、`npm run invariant-delta -- --base <merge-base>`。

## 停点

- 不改 workflow、不切换仓库开关、不合并、不推送其他分支。
- 不在 `docs/agent-teams.md` 上提交或还原任何内容；不提交 release.json 或 `.dsh-cowork` 产物。
- 重负载对比只在 heavy 锁内、空载时跑一次；负载超过阈值时记录 `BLOCKED-ENV`，不绕过预检、不伪造结论。
