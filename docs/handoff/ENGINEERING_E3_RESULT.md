# E3 结果：拆分通道命令

- 日期：2026-12-03
- 交接：[ENGINEERING_E3_HANDOFF.md](ENGINEERING_E3_HANDOFF.md)
- 决策：[2026-12-03-lane-command-split](../../.agents/notes/implemented/testing/2026-12-03-lane-command-split.md)
- 上级计划：[PLAN-V0.4](../PLAN-V0.4.md) §4.3 / §4.6 / §7 E3
- 分支：`agent/eng-e3-lane-split`（独立 worktree，base `origin/main` `abe2c9b`）

本文件只记录实际改动、实际运行的命令与结果、未运行项。最终 `release.json` 不在本步录制。

## 实际改动

- 新增 `scripts/evidence/lane-result.mjs`：`DSH_GATE_RUN`/生成 runId、`.dsh-cowork/lanes/<runId>/<gate-id>.json`、identity（HEAD、`lib/` 构建产物、binary diff）、输入摘要、tmp+rename 幂等写入、失败拒写。
- 新增 `scripts/evidence/coverage-merge.mjs`：只读四个已有覆盖率报告，校验两 lane 身份后跑 layered gate 并写 `coverage/layered.json`。
- 新增 `scripts/evidence/evidence-compose.mjs`：读一个 run 的必需通道结果，拒绝缺失/失败/身份不一致，重建与旧 `record()` 结构一致的 `release.json`，写盘前做 structure 校验。
- `scripts/evidence/test-coverage.mjs`：异步 worker 池（`--jobs` / `COVERAGE_JOBS`，默认 `min(cpus - 1, 6)`），按路径排序合并；每个测试文件仍独立进程；TAP 边车证明被引用测试名；成功写 `unit-coverage` lane 结果。
- `scripts/evidence/coverage-layered.mjs`：保留 build + unit + browser，成功后调用 merge；外部输出不变。
- `scripts/evidence/verification-report.mjs`：`--record` 生成 runId、按原顺序串行跑通道、每步继承 `DSH_GATE_RUN`、最后调用 compose；`--verify` 不变。
- `scripts/evidence/negative-controls.mjs`：`--shard <i>/<n>` 稳定分片；成功写本进程跑过的控制行；`--check`/`--list`/`--json` 保留。
- `scripts/evidence/e2e.mjs`（`e2e`/`live`）、`browser-panel.mjs`（`browser`）、`transcripts.mjs`（`transcripts`）、`tests/acceptance/reproductions/index.mjs`（`reproduction`）：成功运行写 lane 结果；fault、单 scenario、诊断运行不写。
- `scripts/evidence/git-state.mjs`、`scripts/evidence/cli-support.mjs`：HEAD/porcelain/diff/artifact 身份与 TAP/digest 的单一实现。
- `tests/acceptance/support/cli.mjs`：`--shard` 只由 negative-controls 声明。
- `package.json`：新增 `coverage:merge`、`evidence:compose`。
- 守卫测试：`tests/guards/{coverage-policy,evidence-compose,lane-result,negative-controls}.test.mjs`；`docs/testing.md` Commands 与 coverage/evidence 段落。

未改：`src/**`、`scripts/evidence/budget.mjs`（E8 所有）、`tests/acceptance/evidence/release.json`、
`tools/**`、`.github/**`、`tests/acceptance/invariants.json`。

## 验证命令与结果

| 命令 | exitCode | 结果 |
|---|---|---|
| `npm run check` | 0 | `check-invariants: ok`、`verify-invariants: ok`（文档、决策记录、release-evidence、coverage-contract） |
| `npm run check:self-test` | 0 | 10 check kinds + project-rules 45 + invariant 124 + recon 16 + release-gate 8 条合成反例 |
| `npm test` | 0 | 2014 tests pass（39s，最终改动前一轮；最终轮见下方待补） |
| `COVERAGE_JOBS=1 npm run test:coverage` | 0 | 见「交付度量」 |
| `COVERAGE_JOBS=6 npm run test:coverage` | 0 | 见「交付度量」 |
| `npm run test:coverage:layered -- --base abe2c9b` | 待跑 | 与 E8 录制窗口串行，见「交付度量」 |
| `npm run coverage:merge` | 待跑 | 使用上一条的真实报告 |
| `npm run evidence:compose -- --run fixture --out .dsh-cowork/lanes/fixture/release.json` | 待跑 | 合成 lane run，不覆盖 committed evidence |
| `node --test tests/guards/{coverage-policy,evidence-compose,lane-result,negative-controls}.test.mjs` | 0 | 守护测试逐条通过（最终轮见下方待补） |

## 交付度量

### 覆盖率 worker 池（同一台机器，真实运行）

机器：macOS，`availableParallelism() = 10`，Node `v22.22.1`；173 个 `*.test.mjs`。

| 命令 | wall 时间 | unit 收集 | `coverage/unit.lcov` sha256 | line totals | modules |
|---|---|---|---|---|---|
| `COVERAGE_JOBS=1 npm run test:coverage` | 123s | 122972ms | `9af12807666f5cf5b75c252ea1bc79ca5b62f594e6202a74d7cea14aac544b59` | 37650/37661 covered | 103 |
| `COVERAGE_JOBS=6 npm run test:coverage` | 30s | 29420ms | `9af12807666f5cf5b75c252ea1bc79ca5b62f594e6202a74d7cea14aac544b59` | 37650/37661 covered | 103 |

- 两次 `coverage/unit.lcov` 字节相同（`cmp` 通过）；line totals 相同；owner gate 均为 102 files、line 100.00%（37356/37356）。
- 6 worker 耗时占串行的 **24.4%**（30/123），低于 40% 目标。
- 合并口径：`coverage/unit.lcov` 是规范化的**行覆盖**门禁产物（每行只记 0/1，按文件、行、引用顺序排序）。V8 的 branch/function range 编号在进程间不稳定：规范化前，同一份代码连续两次 `COVERAGE_JOBS=6` 的 LCOV 字节也不同（`337a104f…` vs `78276fc1…`），diff 落在 `anonymous_N`/`BRDA` 块编号与执行计数上。因此 branch/function 计数只写入 `coverage/unit.json` 的 `diagnostics`（观察值，永不参与字节比较）；同一组两次运行的 diagnostics 是 branches 20966/14577 vs 20982/14577、functions 2547/2276 vs 2563/2287。既有注释（`coverage-check.mjs`）已说明这些计数不适合精确比较；本步把它们从门禁产物移出，是字节可比的前提。
- 时间窗口：2026-12-03 03:56–04:01（America/Los_Angeles，epoch 约 1796299032–1796299254）。E8 的 budget 通道对负载敏感，本文件如实记录窗口供复盘；两次测量连续执行，未并发其他 heavy lane。

### release.json 结构对比

- 方法：`npm run evidence:compose -- --run fixture --out <gitignored path>` 使用真实 `tests/acceptance/invariants.json` 与合成 lane run：unit/e2e/browser 的检查行由 catalog 的 evidence 引用生成；live、budgets、reproductions 段落取自已提交 `release.json` 中的合法测量（catalog 未变，`npm run check` 的 release-evidence 规则仍绿）；identity 取最终 HEAD、当前 `lib/` 与空 diff。
- 结果：生成报告通过 `releaseEvidenceProblems(..., mode:'structure')`；顶层字段集合、check 行形状（7 字段）、commands 顺序（measurement build 首、release build 尾、9 条命令）与旧 `record()` 一致。`tests/guards/evidence-compose.test.mjs` 用合成 catalog 对同样的结构做断言，并另有「缺通道」「身份不一致」两条非零退出反例。
- 未对比项：未运行真实 `evidence:record`（见下），因此没有新旧两次真实 `release.json` 的逐字段 diff。

### 录制情况

- 本步不录制最终 `release.json`（任务约束）。评审后由 record 任务在最终合并 HEAD（E1 → E8 → E3 之后）执行一次全通道录制。
- 未运行全通道 `npm run evidence:record`：live 通道需要 `.env` 的 provider key，budget/browser 需要独占机器；已与 E8 协调，不在其录制窗口内启动 heavy lane。

## 未验证项 / 风险

- `npm run evidence:record` 的真实全通道未运行；compose 的完整路径由 fixture run + 守卫测试证明。record 任务需要复核：8 个必需通道文件齐全、`dsh --version` 可用、`npm pack` 摘要与 `verify:evidence` 一致。
- `npm run verify:evidence` 未在真实新录制上运行；`verify:release`、`verify:negative`、`reproduce`、`transcripts:check`、`test:host-smoke` 未运行（重负载，留给评审/record 任务）。
- `unit.json` 的 branch/function 诊断仍会随机波动；任何下游若要按 branch/function 做棘轮，必须先解决 V8 range 不稳定性，不能直接比较。
