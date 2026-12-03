# E3 结果：拆分通道命令

- 日期：2026-12-03
- 交接：[ENGINEERING_E3_HANDOFF.md](ENGINEERING_E3_HANDOFF.md)
- 决策：[2026-12-03-lane-command-split](../../.agents/notes/implemented/testing/2026-12-03-lane-command-split.md)
- 上级计划：[PLAN-V0.4](../PLAN-V0.4.md) §4.3 / §4.6 / §7 E3
- 分支：`agent/eng-e3-lane-split`（独立 worktree，base `origin/main` `abe2c9b`）

本文件只记录实际改动、实际运行的命令与结果、未运行项。最终 `release.json` 不在本步录制；
compose 的完整路径由合成 lane fixture 在最终提交 HEAD 上验证，不覆盖 committed evidence。

## 实际改动

- 新增 `scripts/evidence/lane-result.mjs`：`DSH_GATE_RUN`/生成 runId、`.dsh-cowork/lanes/<runId>/<gate-id>.json`、identity（HEAD、`lib/` 构建产物、binary diff）、输入摘要、tmp+rename 幂等写入、失败拒写。
- 新增 `scripts/evidence/coverage-merge.mjs`：只读四个已有覆盖率报告，校验两 lane 身份后跑 layered gate 并写 `coverage/layered.json`。
- 新增 `scripts/evidence/evidence-compose.mjs`：读一个 run 的必需通道结果，拒绝缺失/失败/身份不一致，重建与旧 `record()` 结构一致的 `release.json`，写盘前做 structure 校验。
- `scripts/evidence/test-coverage.mjs`：异步 worker 池（`--jobs` / `COVERAGE_JOBS`，默认 `min(cpus - 1, 6)`），按路径排序合并；每个测试文件仍独立进程；TAP 边车证明被引用测试名；成功写 `unit-coverage` lane 结果。
- `scripts/evidence/coverage-layered.mjs`：保留 build + unit + browser，成功后调用 merge；外部输出不变。
- `scripts/evidence/verification-report.mjs`：`--record` 生成 runId、按原顺序串行跑通道、每步继承 `DSH_GATE_RUN`、最后调用 compose；`--verify` 不变。
- `scripts/evidence/negative-controls.mjs`：`--shard <i>/<n>` 稳定分片；成功写本进程跑过的控制行；`--check`/`--list`/`--json` 保留。
- `scripts/evidence/e2e.mjs`（`e2e`/`live`）、`browser-panel.mjs`（`browser`）、`transcripts.mjs`（`transcripts`）、`tests/acceptance/reproductions/index.mjs`（`reproduction`）：成功运行写 lane 结果；fault、单 scenario、诊断运行不写。
- `scripts/evidence/git-state.mjs`：HEAD/porcelain/diff/artifact 身份与 `sha256` 的单一实现；`scripts/evidence/lane-result.mjs` 拥有 `tapStatuses`。共享的 `scripts/evidence/cli-support.mjs` 不属于本步文件所有权，已恢复为 base 内容（净 diff 为 0）。
- `negative-controls.mjs` 自带 CLI 解析（共享的 `tests/acceptance/support/cli.mjs` 未改），只有它接受 `--shard`。
- `package.json`：新增 `coverage:merge`、`evidence:compose`。
- 守卫测试：`tests/guards/{coverage-policy,evidence-compose,lane-result,negative-controls}.test.mjs`；`docs/testing.md` Commands 与 coverage/evidence 段落。

未改：`src/**`、`scripts/evidence/budget.mjs`（E8 所有）、`tests/acceptance/evidence/release.json`、
`tools/**`、`.github/**`、`tests/acceptance/invariants.json`。

## 验证命令与结果

最终代码验证 HEAD：`b58f5c1a16d15d25ac8dc04bdfd8d581a65d27ba`（negative-control 本地 CLI
解析修正）。layered/merge 在上一提交 `74a9975` 通过（其后只改 negative-controls 的 CLI
解析与记录文档，不触碰 `src/` 覆盖率路径）；`npm test`/`check`/`check:self-test` 与
`evidence:compose` 在 `b58f5c1` 上重跑通过。之后的提交只改本文件与交接记录，
属 evidence-only 路径。

| 命令 | exitCode | 结果 |
|---|---|---|
| `npm run check` | 0 | `check-invariants: ok`、`verify-invariants: ok`（文档、决策记录、release-evidence、coverage-contract） |
| `npm run check:self-test` | 0 | 10 check kinds + project-rules 45 + invariant 124 + recon 16 + release-gate 8 条合成反例 |
| `npm test` | 0 | `# tests 2015 / pass 2015 / fail 0`（heavy 轮 44s；helper 修正后 64s；本地 CLI 解析修正后复跑 2015 pass @b58f5c1） |
| `node --test tests/guards/{coverage-policy,evidence-compose,lane-result,negative-controls}.test.mjs` | 0 | 44 tests pass（2s；helper 移动后复跑仍 44 pass） |
| `COVERAGE_JOBS=1 npm run test:coverage` | 0 | 见「交付度量」 |
| `COVERAGE_JOBS=6 npm run test:coverage` | 0 | 见「交付度量」 |
| `npm run test:coverage:layered -- --base abe2c9b` | 0 | 首轮 163s @dec9943，helper 移动后 274s @74a9975（机器负载差异）；两次 `coverage/layered.json` 均 `ok:true`、`failures:[]`、140 counted files、line 99.71%（43882/44011）、browser floors `reviewed`；b58f5c1 只改 negative-controls 的 CLI 解析 |
| `npm run coverage:merge` | 0 | 两次（`dec9943` 与 `74a9975` 的 layered 报告）均只读合并；两 lane gateArtifact 深相等（复跑 head `74a9975`、base `abe2c9b`、diff `05705c86…`） |
| `npm run evidence:compose -- --run fixture --out .dsh-cowork/lanes/fixture/release.json` | 0 | 2s @b58f5c1；`28 checks, 22 reproductions`；structure 校验通过；`laneCoverage` 8 条阻塞 lane 全部 `problems: []` |

## 交付度量

### 覆盖率 worker 池（同一台机器，真实运行）

机器：macOS，`availableParallelism() = 10`，Node `v22.22.1`；173 个 `*.test.mjs`。测量窗口：
2026-12-03 04:03–04:06（America/Los_Angeles），连续执行，未并发其他 heavy lane；
E8 的成功录制在 04:18–04:46，外部 heavy runner 的空闲窗口在 04:51 之后。

| 命令 | wall 时间 | unit 收集 | `coverage/unit.lcov` sha256 | line totals | modules |
|---|---|---|---|---|---|
| `COVERAGE_JOBS=1 npm run test:coverage` | 123s | 122972ms | `9af12807666f5cf5b75c252ea1bc79ca5b62f594e6202a74d7cea14aac544b59` | 37650/37661 covered | 103 |
| `COVERAGE_JOBS=6 npm run test:coverage` | 30s | 29420ms | `9af12807666f5cf5b75c252ea1bc79ca5b62f594e6202a74d7cea14aac544b59` | 37650/37661 covered | 103 |

- 两次 `coverage/unit.lcov` 字节相同（`cmp` 通过）；line totals 相同；owner gate 均为 102 files、line 100.00%（37356/37356）。
- 6 worker 耗时占串行的 **24.4%**（30/123），低于 40% 目标。
- layered 两次（`dec9943` 163s；helper 移动后 `74a9975` 274s，均 jobs=6）生成的 `coverage/unit.lcov` sha256 仍是 `9af1280…`，与独立运行字节相同；脚本 helper 的位置变化不影响 src 行覆盖产物。
- 合并口径：`coverage/unit.lcov` 是规范化的**行覆盖**门禁产物（每行只记 0/1，按文件、行、引用顺序排序）。V8 的 branch/function range 编号在进程间不稳定：规范化前，同一份代码连续两次 `COVERAGE_JOBS=6` 的 LCOV 字节也不同（`337a104f…` vs `78276fc1…`），diff 落在 `anonymous_N`/`BRDA` 块编号与执行计数上。因此 branch/function 计数只写入 `coverage/unit.json` 的 `diagnostics`（观察值，永不参与字节比较）；同一组两次运行的 diagnostics 是 branches 20966/14577 vs 20982/14577、functions 2547/2276 vs 2563/2287。既有注释（`coverage-check.mjs`）已说明这些计数不适合精确比较；本步把它们从门禁产物移出，是字节可比的前提。

### release.json 结构对比

- 方法：在最终代码 HEAD `b58f5c1`（干净树）上运行 `npm run evidence:compose -- --run fixture --out .dsh-cowork/lanes/fixture/release.json`。fixture lane run 使用真实 `tests/acceptance/invariants.json`：unit/e2e/browser 行由 catalog 的 evidence 引用生成，live/budgets/reproductions 段落取自已提交 `release.json` 中的合法测量（catalog 未变，`npm run check` 的 release-evidence 规则仍绿），identity 取当前 HEAD 与当前 `lib/`。
- 与已提交 `release.json` 的对比：

| 项 | 结果 |
|---|---|
| 顶层字段集合 | 相同 |
| check 行字段集合、check id 顺序（28 条） | 相同 |
| reproduction 行字段集合、id 顺序（22 条） | 相同 |
| `summary` / `notRun` | 相同 |
| commands 条数（13）与命令主体顺序 | 相同；差异只在临时输出文件名（新 `e2e.json`/`browser.json` vs 旧 `run.json`） |
| 顶层值差异 | 仅 `generatedAt`、`headSha`、`baseSha`、`artifactSha256`（时间戳/身份类） |
| `diffSha256` / `catalogSha256` / `porcelain` | 相同（干净树 + 未变 catalog） |

- 生成报告通过 `releaseEvidenceProblems(..., mode:'structure')`；用 `tools/release-gate.mjs` 的 `laneCoverage` 复核，build/unit/keyless-e2e/browser/live/budget/negative/reproduction 8 条阻塞 lane 全部 `passed`、`problems: []`。
- 守卫测试 `tests/guards/evidence-compose.test.mjs` 用合成 catalog 对同样的字段集合、行形状和命令顺序做断言，并另有「缺通道」「身份不一致」两条非零退出反例。

### 录制情况

- 本步不录制最终 `release.json`（任务约束）；`tests/acceptance/evidence/release.json` 未改动。
- 真实全通道 `npm run evidence:record` 未在本步运行（live key + budget/browser 独占机器）。E8 于 04:18–04:46 完成了它自己的 `evidence:record`（head `9a519cf`），与 E3 的 heavy 运行串行；E3 未在 E8 预算测量窗口内启动 heavy lane。
- `coverage:merge` 与 `evidence:compose` 都在本机真实执行（见上表），没有用单测替代命令级证据；helper 归属修正（`74a9975`）后重新跑了 layered、merge，本地 CLI 解析修正（`b58f5c1`）后重新跑了全量测试与 compose。

## 未验证项 / 风险

- 真实 `npm run evidence:record` 未在 E3 分支上运行；compose 的完整路径由 fixture run + 守卫测试证明。record 任务需要复核：8 个必需通道文件齐全、`dsh --version` 可用、`npm pack` 摘要与 `verify:evidence` 一致。
- `npm run verify:evidence` 未在真实新录制上运行；`verify:release`、`verify:negative`、`reproduce`、`transcripts:check`、`test:host-smoke` 未运行（重负载，留给评审/record 任务）。
- `unit.json` 的 branch/function 诊断仍会随机波动；任何下游若要按 branch/function 做棘轮，必须先解决 V8 range 不稳定性，不能直接把 `diagnostics` 当基线。
- 本文件与交接记录的最后提交发生在证据运行之后；只改 `docs/handoff/`（evidence-only 路径），不改变被测代码树内容。`scripts/evidence/cli-support.mjs` 的净 diff 为 0，文件所有权与 t2 revision 1 一致。
