# Decision: 通道结果文件与证据组装分离

Status: implemented
Date: 2026-12-03
Class: testing

## Problem

一次完整交付把「运行通道」和「组装发布证据」绑在同一个 `record()` 里：每个通道的
结果只存在于当次进程的内存和临时文件里，组装逻辑也与运行逻辑混在
`scripts/evidence/verification-report.mjs` 中，导致三个问题。

- 同一份通道结果无法被后续步骤复用；要重新得到一份 `release.json`，只能把全部通道
  再跑一遍，而 live、browser、budget 是分钟级的真实宿主通道。
- 逐文件覆盖率用 `spawnSync` 串行执行 170+ 个测试进程，机器空转；提高并发又会改变
  测试调度，无法证明合并结果与并发度无关。
- layered 覆盖率把「运行」和「合并」写死在一个命令里，已有报告无法在不重跑的情况下
  被复查；负向控制也无法分片到多个 CI 任务。

## Decision

通道结果与证据组装现在是两个契约，由 `scripts/evidence/lane-result.mjs` 和
`scripts/evidence/evidence-compose.mjs` 分别拥有。

### 1. 通道结果文件

每个成功通道写 `.dsh-cowork/lanes/<runId>/<gate-id>.json`，字段为
`formatVersion`、`gateId`、`runId`、`identity`、`command`、`results`、
`inputsSha256`。`runId` 取 `DSH_GATE_RUN`，缺省生成安全目录名；`identity` 绑定
HEAD、`lib/` 构建产物 SHA-256 与 `git diff --no-ext-diff --no-textconv --binary HEAD`
的 SHA-256；写入使用临时文件加 rename，同一 payload 幂等重写，`exitCode` 非 0 时
拒绝写入。写入者：各通道 runner 自己写该通道的 lane（`e2e`/`live` 由 `e2e.mjs`，`browser` 由 `browser-panel.mjs`，`transcripts` 由 `transcripts.mjs`，`negative` 由 `negative-controls.mjs`，`reproduction` 由 `tests/acceptance/reproductions/index.mjs`，`unit-coverage` 由 `test-coverage.mjs`）。`build`、`unit`、`budget` 在 `gates -- record` 中由 [tools/gates/record-lanes.mjs](../../../../tools/gates/record-lanes.mjs) 从已完成 gate 与 `unit-coverage` lane 派生，不重跑通道；`verification-report --record` 的旧串行路径仍写同样的通道结果。fault、单 scenario 与诊断运行不写，避免覆盖完整通道结果。

### 2. 证据组装

`npm run evidence:compose -- --run <runId>` 读取该 run 的必需通道结果；必需集合是
`tools/release-gate.mjs` 的阻塞通道（build、unit、keyless E2E、browser、live、budget、
negative、reproduction），catalog 出现 passing transcript 检查时追加 transcripts；E10
之后 `record` 还要求 `host-smoke-floor`/`e2e-floor` 两个宿主角色。
缺失、失败命令、身份不一致、脏工作区均非零退出。行映射（unit 引用、E2E/browser/live
检查、budget 指标、负控、复现）只存在于 compose；写盘前用
`tools/invariant-evidence.mjs` 的 structure 模式校验。

`scripts/evidence/verification-report.mjs --record` 仍是保留的串行录制入口：生成
`runId`，导出给所有子通道，串行运行 build、unit 证据、keyless E2E、transcripts、
browser、live、budget、negative、reproduce、release build，最后调用 compose。
`npm run evidence:record` 现在映射到 heavy 锁包装的 `gates -- record`（`node
scripts/dev/heavy-lock.mjs -- node tools/gates/cli.mjs record`），通道顺序与 compose
归属不变。

### 3. 覆盖率 worker 池与合并命令

`test-coverage.mjs` 用异步 worker 池（`--jobs` 或 `COVERAGE_JOBS`，默认
`min(availableParallelism() - 1, 6)`）运行每个测试文件，按测试路径排序后合并 LCOV；
每个文件仍是独立进程，合并结果与并发度无关。合并产物 `coverage/unit.lcov` 只保留
稳定的行覆盖（每行 0/1、按文件与行排序）：同一份代码连续运行会得到不同的 V8
branch/function range 编号与执行计数，无法逐字节比较；branch/function 计数因此写入
`coverage/unit.json.diagnostics` 作为观察值，不进入门禁产物。子进程额外写 TAP 边车，使
compose 能证明被引用的测试名确实执行。`coverage:merge` 只读
`coverage/unit.lcov`、`coverage/unit.json`、`coverage/client.json`、
`coverage/browser.lcov`，校验两个 lane 的 artifact 身份后合并并写
`coverage/layered.json`；`test:coverage:layered` 是「运行 + merge」。

### 4. 负向控制分片

`negative-controls.mjs --shard <i>/<n>`（1-based）按排序后的控制 id 轮转分片；各分片
两两不相交、并集等于全集，行保持 catalog 顺序。`--check`、`--list`、`--json` 保留。

## Invariant impact

不改变任何产品承诺：本步只改证据生成路径（worker 池、通道结果文件、compose、分片），
不修改 `tests/acceptance/invariants.json`、检查状态、严重度规则、negative control 和
reproduction 的语义；`release.json` 结构保持与旧 `record()` 一致，因此
`npm run check` 的 release-evidence 规则与 `verify:evidence` 的 freshness 规则不变。

## Alternatives considered

**保留单进程 record()，只把函数拆小。** 这样改动最小，但通道结果仍不可复用，E4/E6
的门禁账本与结果复用没有输入，重复录制的成本不变。放弃。

**各通道直接写 release.json 片段，compose 只做拼接。** 通道会各自承担行映射，等于把
同一张 catalog 映射复制到 9 个 runner，且部分通道（fault、单 scenario）会写出不完整
片段。放弃。

**`coverage:merge` 在缺报告时回退到运行 lane。** 这会让「只合并」命令偷偷变成重跑，
CI 的耗时不可预测，也让身份不一致被掩盖。放弃：缺报告直接非零退出。

**负向控制按 catalog 顺序取模分片。** 顺序会随 catalog 编辑变化，同一条控制的归属
不稳定，分片缓存与日志无法对齐。放弃，改用排序 id 后的稳定轮转。

## Consequences

- `evidence:record` 现在是编排器；`release.json` 由 lane 结果重建，旧命令名与结构不变。
- 通道结果只在成功时存在；失败通道由 compose 报告缺失或从 `command.exitCode` 拒绝。
- 通道身份绑定 `lib/` 构建产物，但 `release.json` 的 `artifactSha256` 仍是发布 tarball
  的摘要；发布构建在通道之后运行，因此 lane 身份快照在 measurement build 之后、
  release build 之前取得。
- 覆盖率门禁产物只含行覆盖；branch/function 只能作为观察值。若未来要按 branch/function
  做棘轮，必须先解决 V8 range 编号不可复现的问题，不能把 `diagnostics` 当成基线。
- 本步不录制最终证据：生产者的 record 任务在合并后的 HEAD 上运行一次；在那之前
  `evidence:compose` 的完整路径由合成 lane fixture 守卫测试证明。
- 若后续步骤要让通道结果被复用（E6），应扩展 `inputsSha256` 的输入集合，而不是放宽
  compose 的身份校验。

## Testing

- [E3-1] worker 池在 1 与 6 个 worker 下生成字节相同的 `coverage/unit.lcov`，且每个测试文件仍在独立进程中运行 — `tests`
- [E3-2] 通道结果的 runId 来源、路径、identity 字段、幂等重写与失败拒写 — `tests`
- [E3-3] compose 从完整 lane fixture 重建结构合法的 `release.json`，并拒绝缺失通道与身份不一致 — `tests`
- [E3-4] `coverage:merge` 拒绝身份不一致与缺失报告，成功时写 `coverage/layered.json` — `tests`
- [E3-5] 负向控制分片的并集、互斥与稳定顺序，以及 `--list` 仍可用 — `tests`
- [E3-6] `npm run evidence:record` 现在是 heavy 锁包装的 `gates -- record`；`verification-report --record` 保留串行编排，两者都以 compose 结束 — `source`
