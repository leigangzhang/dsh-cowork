# E3 交接：拆分通道命令

- 日期：2026-12-03
- 计划：[PLAN-V0.4](../PLAN.md) §4.3、§4.6、§7 E3
- 分支：`agent/eng-e3-lane-split`（独立 worktree，base `origin/main` `abe2c9b`）
- 结果：[ENGINEERING_E3_RESULT.md](./ENGINEERING_E3_RESULT.md)
- 决策：[2026-12-03-lane-command-split](../../../../.agents/notes/implemented/testing/2026-12-03-lane-command-split.md)

## 目标

把「一次完整录制」拆成两层：每个通道先写自己的机读结果，`evidence:compose`
再从这些结果组装 `tests/acceptance/evidence/release.json`。同时把逐文件覆盖率
收集改为有上限的异步 worker 池、把 layered 拆成「运行」与「只合并」，并给负向
控制加稳定分片。产品行为与 V0.3 的证据契约不变。

## 改动范围

新增：

- `scripts/evidence/lane-result.mjs`：通道结果 writer/reader、runId、identity、输入摘要。
- `scripts/evidence/coverage-merge.mjs`：只读已有报告，校验两个 lane 的身份后合并并写 `coverage/layered.json`。
- `scripts/evidence/evidence-compose.mjs`：读一个 run 的全部必需通道结果，重建 `release.json`。

修改：

- `scripts/evidence/test-coverage.mjs`：异步 worker 池（`--jobs` / `COVERAGE_JOBS`，默认 `min(cpus - 1, 6)`），按测试路径排序合并；保留逐个文件独立进程，新增 TAP 边车用于证明被引用的测试名确实执行；成功时写 `unit-coverage` lane 结果。合并产物只保留行覆盖（0/1），V8 不稳定的 branch/function 计数进 `unit.json.diagnostics`。
- `scripts/evidence/coverage-layered.mjs`：外部行为不变；运行 build + unit + browser 后调用 merge。
- `scripts/evidence/verification-report.mjs`：`--record` 生成 `runId` 并传给所有子进程，串行运行原有顺序的通道，最后调用 compose；`--verify` 不变。
- `scripts/evidence/negative-controls.mjs`：`--shard <i>/<n>`（1-based，按排序 id 稳定轮转）；成功时写本进程跑过的控制行。
- `scripts/evidence/e2e.mjs`、`browser-panel.mjs`、`transcripts.mjs`、`tests/acceptance/reproductions/index.mjs`：成功运行时写各自 lane 结果；fault、单 scenario、诊断运行不写。
- `scripts/evidence/git-state.mjs`、`scripts/evidence/cli-support.mjs`：HEAD/porcelain/diff/artifact 身份与 TAP/digest 的单一实现。
- `negative-controls.mjs` 自带 CLI 解析（共享的 `tests/acceptance/support/cli.mjs` 未改），只有它接受 `--shard`。
- `package.json`：新增 `coverage:merge`、`evidence:compose`。
- 守卫测试：`tests/guards/{coverage-policy,evidence-compose,lane-result,negative-controls}.test.mjs`；`docs/testing.md` Commands 与 coverage/evidence 段落。

未改：`src/**`、`scripts/evidence/budget.mjs`（E8 所有）、`tests/acceptance/evidence/release.json`、
`tools/**`、`.github/**`。

## 通道结果契约（§4.3）

- 路径：`.dsh-cowork/lanes/<runId>/<gate-id>.json`；`runId` 取 `DSH_GATE_RUN`，缺省生成安全目录名。
- 字段：`formatVersion`、`gateId`、`runId`、`identity`（`headSha`、`lib/` 构建产物 `artifactSha256`、`git diff --binary HEAD` 的 `diffSha256`）、`command`（命令/exitCode/起止时间）、`results`（该通道的机读摘要）、`inputsSha256`。
- 写入 tmp + rename；同一 payload 重写幂等；exitCode 非 0 时拒绝写（失败通道不留下「通过」结果）。
- 写入者：`build`、`unit`、`budget` 由 `verification-report --record` 写；`e2e`/`live` 由 `e2e.mjs`；`browser` 由 `browser-panel.mjs`；`transcripts` 由 `transcripts.mjs`；`negative` 由 `negative-controls.mjs`；`reproduction` 由 reproductions index；`unit-coverage` 由 `test-coverage.mjs`。
- compose 的必需通道 = `tools/release-gate.mjs` 的阻塞通道：`build`、`unit`、`e2e`、`browser`、`live`、`budget`、`negative`、`reproduction`；catalog 出现 passing transcript 检查时追加 `transcripts`。

## 命令

- `npm run test:coverage [-- --jobs N]`，或 `COVERAGE_JOBS=N`；输出与并发度无关。
- `npm run coverage:merge [-- --base <ref>]`：只读四个已有报告，不重跑 lane、不重建 `lib/`。
- `npm run evidence:compose -- --run <runId> [--out <path>]`：缺失通道、失败命令、身份不一致、脏工作区均非零退出。
- `npm run evidence:record`：名称与发布证据结构不变；内部是 runId + 串行通道 + compose。
- `node scripts/evidence/negative-controls.mjs --shard <i>/<n>`；`--check`、`--list`、`--json` 保留。

## 并行与合并顺序

- 本步属于 PLAN-V0.4 波次 W1；同波并行 E1（交付协议 v2）与 E8（数字棘轮）。
- 文件所有权互斥：E1 只改交付协议/技能/文档检查；E8 改 `budget.mjs`、`invariant-rules.mjs` 与棘轮数据；E3 只改上述 `scripts/evidence/*`、守卫测试、`docs/testing.md` 与本记录。
- 合并在队长处串行执行，顺序固定为 **E1 → E8 → E3**。后合并者在前者合并后 rebase，并在合并后的 HEAD 上重录证据。
- 本步不在任务内录制最终 `release.json`；评审后由 record 任务在最终合并 HEAD 上运行一次 `evidence:record`，同时覆盖 E8 的目录变化。

## 评审关注点

- `release.json` 结构是否与旧 `record()` 一致（字段、行形状、命令顺序）；compose 是否拒绝缺失/失败/身份不一致。
- worker 池的确定性（排序合并、1 与 6 worker 字节一致）与失败清理（不留下旧合并报告）。
- lane 结果的成功才写语义；fault / 单 scenario / 诊断运行不得覆盖完整 lane 结果。
- 分片并集 = 全集、两两不相交、顺序稳定。
- `coverage:merge` 拒绝缺失报告与身份不一致，且 `coverage-layered` 外部行为不变。

## 未运行项

见结果文档「交付度量」：真实 `evidence:record`（live key + 独占机器）、`verify:release`、
`verify:negative`、`reproduce`、`transcripts:check`、`test:host-smoke` 不在本步运行范围内。
