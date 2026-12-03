# E3 结果：拆分通道命令

- 日期：2026-12-03
- 交接：[ENGINEERING_E3_HANDOFF.md](ENGINEERING_E3_HANDOFF.md)
- 决策：[2026-12-03-lane-command-split](../../.agents/notes/implemented/testing/2026-12-03-lane-command-split.md)
- 上级计划：[PLAN-V0.4](../PLAN-V0.4.md) §4.3 / §4.6 / §7 E3
- 分支：`agent/eng-e3-lane-split`（独立 worktree，base `origin/main` `abe2c9b`）
- 最终代码 HEAD：`8a7cd2491bd9732ad60db5bab9ba3ffb72c125ac`；release 证据提交：`7a21548e0515003b347a48893ff85e4129928e4d`

本文件只记录实际改动、实际运行的命令与结果、未运行项。最终 `release.json` 已在
t24 用新管线（runId + 串行 lane + `evidence:compose`）重录并提交；recorded head 为
`8a7cd24`，其后只有本文件这类 evidence-only 修改。

## 实际改动

- 新增 `scripts/evidence/lane-result.mjs`：`DSH_GATE_RUN`/生成 runId、`.dsh-cowork/lanes/<runId>/<gate-id>.json`、identity（HEAD、`lib/` 构建产物、binary diff）、输入摘要、tmp+rename 幂等写入、失败拒写。
- 新增 `scripts/evidence/coverage-merge.mjs`：只读四个已有覆盖率报告，校验两 lane 身份后跑 layered gate 并写 `coverage/layered.json`。
- 新增 `scripts/evidence/evidence-compose.mjs`：读一个 run 的必需通道结果，拒绝缺失/失败/身份不一致，重建与旧 `record()` 结构一致的 `release.json`，写盘前做 structure 与 blocking-lane 校验。
- `scripts/evidence/test-coverage.mjs`：异步 worker 池（`--jobs` / `COVERAGE_JOBS`，默认 `min(cpus - 1, 6)`），按路径排序合并；每个测试文件仍独立进程；TAP 边车证明被引用测试名；成功写 `unit-coverage` lane 结果。
- `scripts/evidence/coverage-layered.mjs`：保留 build + unit + browser，成功后调用 merge；外部输出不变。
- `scripts/evidence/verification-report.mjs`：`--record` 生成 runId、按原顺序串行跑通道、每步继承 `DSH_GATE_RUN`、最后调用 compose；`--verify` 不变。
- `scripts/evidence/negative-controls.mjs`：`--shard <i>/<n>` 稳定分片；成功写本进程跑过的控制行；`--check`/`--list`/`--json` 保留。
- `scripts/evidence/e2e.mjs`（`e2e`/`live`）、`browser-panel.mjs`（`browser`）、`transcripts.mjs`（`transcripts`）、`tests/acceptance/reproductions/index.mjs`（`reproduction`）：成功运行写 lane 结果；fault、单 scenario、诊断运行不写。
- `scripts/evidence/git-state.mjs`：HEAD/porcelain/diff/artifact 身份与 `sha256` 的单一实现；`scripts/evidence/lane-result.mjs` 拥有 `tapStatuses`。共享的 `scripts/evidence/cli-support.mjs` 不属于本步文件所有权，已恢复为 base 内容（净 diff 为 0）。
- `negative-controls.mjs` 自带 CLI 解析（共享的 `tests/acceptance/support/cli.mjs` 未改），只有它接受 `--shard`。
- `package.json`：新增 `coverage:merge`、`evidence:compose`。
- 守卫测试：`tests/guards/{coverage-policy,evidence-compose,lane-result,negative-controls}.test.mjs`；`docs/testing.md` Commands 与 coverage/evidence 段落。
- code-health 修复（`9f36cee`）：删除无消费者的 `readLaneResult`，把 6 个高复杂度函数拆成小函数/谓词表；不改对外行为、不改基线/阈值。
- 命令完整性修复（`8a7cd24`）：`commandsOfLane` 在 `results.commands` 缺失/空时回退 lane 顶层 `command`；transcripts 只在 `requiredLanes(catalog)` 需要时计入；compose 写盘前加 `laneCoverage` 守卫。
- `tests/acceptance/evidence/release.json`：t24 在 `8a7cd24` 重录并提交；`git status` 干净。

未改：`src/**`、`scripts/evidence/budget.mjs`（E8 所有）、`tools/**`、`.github/**`、
`tests/acceptance/invariants.json`。

## 验证命令与结果

最终代码 HEAD：`8a7cd24`；release 证据在 `8a7cd24` 录制并提交为 `7a21548`。

| 命令 | exitCode | 结果 |
|---|---|---|
| `npm run check` | 0 | `check-invariants: ok`、`verify-invariants: ok`（文档、决策记录、release-evidence、coverage-contract） |
| `npm run check:self-test` | 0 | 10 check kinds + project-rules 45 + invariant 124 + recon 16 + release-gate 8 条合成反例 |
| `npm test` | 0 | `# tests 2018 / pass 2018 / fail 0` |
| `node --test tests/guards/{coverage-policy,evidence-compose,lane-result,negative-controls}.test.mjs` | 0 | 47 tests pass |
| `COVERAGE_JOBS=1 npm run test:coverage` | 0 | 见「交付度量」 |
| `COVERAGE_JOBS=6 npm run test:coverage` | 0 | 见「交付度量」 |
| `npm run test:coverage:layered -- --base abe2c9b` | 0 | 163s @dec9943、274s @74a9975；两次 `coverage/layered.json` 均 `ok:true`、`failures:[]`、140 counted files、line 99.71%（43882/44011）、browser floors `reviewed` |
| `npm run coverage:merge` | 0 | 两次（`dec9943` 与 `74a9975` 的 layered 报告）只读合并；两 lane gateArtifact 深相等 |
| `npm run evidence:compose -- --run fixture --out .dsh-cowork/lanes/fixture/release.json` | 0 | 合成 lane run：28 checks / 22 reproductions；structure 校验通过；`laneCoverage` 8 条阻塞 lane 全部 `problems: []` |
| `npm run evidence:record`（t24） | 0 | 549s；`RECORDED`；recorded head `8a7cd24`；28 checks / 22 reproductions；commands 13 条；`laneCoverage.problems=[]` |
| `npm run verify:evidence`（release 提交后） | 0 | `PASS verify:evidence: tests/acceptance/evidence/release.json is current at 7a21548`；28 checks / 22 reproductions |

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
- layered 两次（`dec9943` 163s；`74a9975` 274s，均 jobs=6）生成的 `coverage/unit.lcov` sha256 仍是 `9af1280…`，与独立运行字节相同。
- 合并口径：`coverage/unit.lcov` 是规范化的**行覆盖**门禁产物（每行只记 0/1，按文件、行、引用顺序排序）。V8 的 branch/function range 编号在进程间不稳定：规范化前，同一份代码连续两次 `COVERAGE_JOBS=6` 的 LCOV 字节也不同（`337a104f…` vs `78276fc1…`），diff 落在 `anonymous_N`/`BRDA` 块编号与执行计数上。因此 branch/function 计数只写入 `coverage/unit.json` 的 `diagnostics`（观察值，永不参与字节比较）。

### 最终真实录制（t24）

- 代码 HEAD `8a7cd24`（干净树，porcelain `[]`）；主 checkout `.env` 注入真实 provider；录制前确认无 `coverage-layered|browser-panel|e2e.mjs|evidence:record` 进程。
- `npm run evidence:record` exit 0，耗时 **549s（9m09s）**，时间窗 2026-12-03 06:11–06:20（America/Los_Angeles）。
- runId `run-1796307086-8577a44f`，9 个 lane 文件：build / unit / e2e / live / browser / transcripts / budget / negative / reproduction；compose 写盘前 `laneCoverage` 守卫通过。
- `release.json`：commands **13** 条（build×2、unit×5、keyless E2E、browser、live、budget、negative、reproduction、release build），8 条阻塞 lane 全有命令且 `laneCoverage.problems=[]`；28 checks / 22 reproductions；summary `{holds:1, violated:11, unverified:2}`；identity recorded head `8a7cd24`、base `abe2c9b`、diffSha256 为空 diff（`e3b0c44…`）、porcelain `[]`、artifactSha256 `6d7c1fb3…`。
- live：9/9 trials 通过，3 条 live check 全 met；model `deepseek-flash`/effort `high`。
- budget：targets overview 1000ms / inbox 1500ms（E3 分支 base 早于 E8 的 30/15 收紧；E8 合并后重录会自动采用新 target），实测 p95 overview **2.67ms** / inbox **2.39ms**，20 samples，result pass。
- 尝试次数：全通道录制共 **2 次**。第 1 次（t22，head `9f36cee`，521s）exit 0 但 compose 只产出 8 条 commands、丢 5 条阻塞 lane 命令（lane 顶层 command 未被读），未提交；`8a7cd24` 修复并加 `laneCoverage` 守卫后第 2 次（t24）成功。
- 结构对比（与 base 的旧 `release.json`）：顶层字段集合、check/reproduction 行字段集合与 id 顺序（28/22）、`summary` 均相同；commands 同为 13 条，差异仅在临时输出文件名（`e2e.json`/`browser.json` vs `run.json`）；顶层值差异仅 `generatedAt`、`headSha`、`baseSha`、`artifactSha256`（时间戳/身份类）；`diffSha256`/`catalogSha256`/`porcelain` 相同。

### heavy 浏览器 flake 事实

- PR #115 的 heavy run `47115744236`（head `9f36cee`）中，`tests/browser/scenarios/work-item-edit.mjs` 的 `已合并模型修改并保存` toast 等待 10s 超时，属负载敏感的既有 flake；该场景文件不在 E3 的 21 个改动路径内，E3 对 `browser-panel.mjs` 只新增成功后的 `writeFullLaneResult`，不触碰 scenario 执行与 toast 计时。
- 同一 run 的 `coverage-gaps` 重跑 layered 通过；最终 HEAD `8a7cd24`（及其后的 evidence-only 提交）仍需重跑一次 heavy 才能作为可合并证据。

## 未验证项 / 风险

- `npm run verify:release`、`npm run verify:negative`、`npm run reproduce`、`npm run transcripts:check`、`npm run test:host-smoke` 未在本步运行（重负载/需宿主，留给评审或合并前重跑）。
- heavy 浏览器通道需在最终 HEAD 重跑（见上一节 flake 事实）。
- `unit.json` 的 branch/function 诊断仍会随机波动；任何下游若要按 branch/function 做棘轮，必须先解决 V8 range 不稳定性，不能直接把 `diagnostics` 当基线。
- 本文件与交接记录的最后提交发生在证据运行之后；只改 `docs/handoff/`（evidence-only 路径），不改变被测代码树内容。`scripts/evidence/cli-support.mjs` 的净 diff 为 0，文件所有权与 t2 revision 1 一致。
