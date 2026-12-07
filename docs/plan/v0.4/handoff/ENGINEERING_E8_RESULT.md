# E8 数字棘轮结果

- 日期：2026-12-03
- 上级计划：[PLAN-V0.4](../PLAN.md) §4.7、§7 E8
- 交接：[ENGINEERING_E8_HANDOFF.md](./ENGINEERING_E8_HANDOFF.md)
- 决策记录：[2026-12-03-ratchet-rules](../../../../.agents/notes/implemented/testing/2026-12-03-ratchet-rules.md)
- 分支：`agent/eng-e8-ratchet`，base `abe2c9b`，实现提交 `9a519cf`，code-health 修复 `81f08f5`，最终证据提交 `216597e`
- 结果：E8 实现、证据与守卫完成；未 push、未合并、未建 PR（合并顺序 E1 → E8 → E3）

## 交付度量

- **完整录制：3 次尝试，1 次中止，2 次成功；最终证据绑定 head `81f08f5`。**
  - 第一次：2026-12-03 04:08:00 开始。同机外部 E1 PR #113 的 GitHub Actions heavy lane（run 47102878481，`coverage-layered`）把 load average 推到 25–28；budget 通道在该负载下必然越过 30/15 ms，约 3 分钟后中止。`release.json` 未写入，工作树保持干净。
  - 第二次：04:18:09–04:46:05（1676 s），成功，记录 head `9a519cf`。之后 t14 的 code-health 修复改了两个非证据文件（`tools/coverage-floors.mjs`、`tools/check-invariants.mjs`，HEAD `81f08f5`），使该证据 stale，因此重录。
  - 第三次（最终）：05:44:58–05:53:20（502 s ≈ 8 分 22 秒），exit 0，记录 head `81f08f5`；录制窗口空载（1 分钟 load 5–6，无其他 heavy lane）。
- **记录身份（最终）**：head `81f08f54299dcd9897e4d7e3eed6d0371684d012`；base `abe2c9b`；`diffSha256 e3b0c442…b855`（空 diff）；`porcelain []`；`catalogSha256 3990dffc…ecbff`；`artifactSha256 ce8512de…50947`；28 checks / 22 reproductions，summary `{holds:1, violated:11, unverified:2}`（与重录前一致）。
- **通道耗时（最终录制账本）**：build 5.2 s；unit 5 个文件 11.5 s；keyless e2e 31.7 s；browser 89.7 s；live 196.4 s；budget 8.9 s；negative controls 86.2 s；reproductions 65.5 s；release build 5.8 s（命令合计 500.9 s）。
- **budget（最终）**：target `{overview:30, inbox:15}` = baseline `{overview:10, inbox:5}` × 3；实测 p95 overview **4.70 ms** / inbox **4.32 ms**，`result: pass`。
- **负控（最终）**：`panel-api-latency-over-budget` 以每个 key 3.1× 声明基线的延迟注入（overview≈31 ms、inbox≈15.5 ms）；negative lane 记录 `EXPECTED-FAILURE panel-api-latency: p95 overview 35.5ms / inbox 19.6ms over target {"overview":30,"inbox":15} (exit 1)`，`negativeControl.passed: true`。
- **基线与目标对比**：overview 1000 → 30 ms（收紧约 33×），inbox 1500 → 15 ms（收紧 100×），上限由 `BUDGET_RATCHET = 3` 机械约束。

## 交付内容

- `tools/invariant-rules.mjs`：导出 `BUDGET_RATCHET = 3`。
- `tools/invariant-checks.mjs`：逐 key 拒绝 `targetMs[k] > baselineMs[k] × 3`，消息含 check id、key、baseline、target 与上限；scalar target 按最严 baseline 检查。
- `tools/invariant-catalog-selftest.mjs`：合成反例 `targetMs = baseline × 100` 必须红（`npm run check:self-test` 的 125 个反例之一）。
- `tests/acceptance/invariants.json`：`INV-PERF-1` target 收紧到 `{overview:30, inbox:15}`，描述改为 `target = baseline × BUDGET_RATCHET`；statement、severity、state 未改；决策记录加入 `decisions`。
- `scripts/evidence/budget.mjs`：fault 改为逐 key 注入 3.1× 基线（derive 自 `BUDGET_RATCHET + 0.1`），仍以 `EXPECTED-FAILURE panel-api-latency:` 非零退出。fault id 沿用既有 `panel-api-latency-over-budget`，因为 `tests/guards/budget-lane.test.mjs` 固定了 registry 的 id 集合且不在本步写域。
- 新增 `tools/coverage-floors.mjs` 与 `tools/coverage-browser-floor-debt.json`（`formatVersion: 1`，`entries: []`）：`--check` 校验 kind/scope/reason/exitWhen、floor 与 floors 一致、源文件存在、重复与 stale；`--diff --base <ref>` 输出 added/raised/lowered/removed，下调或新增低于 100 必须有同值 debt，删除仍存在的源文件的 floor 变红，上调允许。
- `tools/check-invariants.mjs`：project rules 调用 `coverageFloorDebtProblems(root)`，debt 违规让 `npm run check` 变红（本步用临时非法条目实测 project-rules 变红后还原）；`--self-test` 增加对应反例。
- `tests/guards/coverage-floors.test.mjs`：12 个 fixture，覆盖合法 host-boundary、非法 kind、缺 reason/exitWhen、stale、重复、源文件删除、下调/新增无债、删除仍存在文件、上调允许，以及临时 git 仓库上的 `--diff`。
- 决策记录按 implemented 骨架落地，`## Invariant impact` 写明收紧 `INV-PERF-1` 的 target。

## 检查

| 命令 | exitCode | 证据 |
|---|---|---|
| `npm run check` | 0 | 重录后 `check-invariants: ok`、`verify-invariants: ok`、`PASS release-evidence` |
| `npm run check:self-test` | 0 | `PASS invariant-rules: 125 synthetic counterexamples`、`PASS project-rules: 46 negative controls` |
| `npm test` | 0 | 2007 tests / 0 fail / 35 s |
| `npm run test:budget` | 0 | p95 overview 5.6 ms / inbox 5.1 ms（target 30/15） |
| `node tools/coverage-floors.mjs --check` | 0 | `PASS coverage-floors:check: 0 debt entries match …` |
| `node tools/coverage-floors.mjs --diff --base origin/main` | 0 | `0 floor change(s)`（本分支未改 floor 值） |
| `npm run evidence:record` | 0 | 2026-12-03 05:44:58–05:53:20，502 s，记录 head 81f08f5（最终） |
| `npm run verify:evidence` | 0 | 本 RESULT 提交后的最终 HEAD 上 `is current at …`；28 checks / 22 reproductions（仅 docs 差异在记录 head 之后） |
| `node scripts/evidence/budget.mjs --fault panel-api-latency-over-budget` | 1（预期） | `EXPECTED-FAILURE panel-api-latency: … over target {"overview":30,"inbox":15}` |

## coverage-floor-ratchet 提案核对（A1–A5）

- **A1（下调无债红）**：已落地。`--diff --base` 对 lowered 无匹配 debt 非零退出并点名 file/key/base/head；fixture `tests/guards/coverage-floors.test.mjs`。
- **A2（静态检查）**：已落地。非法 kind、缺 reason/exitWhen、stale、重复、源文件缺失均红；合法 host-boundary 通过；`--check` 已接入 `npm run check`。
- **A3（coverage-gaps 口径 fixture）**：**未落地**。`tools/coverage-gaps.mjs` 与 `tests/guards/coverage-gaps.test.mjs` 不在 E8 写域（E3/E4 的通道与证据工作）。
- **A4（workflow/docs/PR 评论口径一致）**：**未落地**。`tools/workflow.json` 与 `docs/testing.md` 是 E5 写域；本步按任务要求未碰。
- **A5（floor 变化 PR 附 layered/gaps/floors diff 证据）**：**未落地**。属于 PR 模板与 heavy blocking 命令集（E5/E6 的门禁图与 workflow surface）。
- 因此提案 `.agents/notes/proposed/testing/2026-11-24-coverage-floor-ratchet.md` 保留在 `proposed/`，未迁 `implemented/`；`--diff` 也尚未登记进 heavy blocking 命令集。

## 并行与合并

- 本步属于 W1，与 E1、E3 并行；写域互斥（未改 `package.json`、`tools/workflow.json`、`docs/testing.md`、`src/**`、E3 的 evidence 脚本）。
- 合并顺序：E1 → E8 → E3；本会话不合并、不 push。E8 的 `release.json` 只绑定本分支 HEAD；E3 合并后由 E3 的唯一一次录制覆盖最终 main，届时本文件的录制数字不再代表 main。
- E1 的 `tools/workflow.json` required-sections 合并后，本结果文件的 `## 交付度量` 与交接文件的 `## 并行与合并顺序` 已按计划小节名写好。

## 未运行与未核实

- `npm run test:coverage` / `npm run coverage:check` / `npm run test:coverage:layered`：未运行。新增的 debt 文件不参与覆盖率计算（只被 ratchet 守卫读取），且 E3 正在改覆盖率通道；本机 coverage 报告不在本 worktree。
- `npm run verify:release`、`npm run invariant-delta`：未在 E8 分支运行；发布/合并门禁由队长与 E3 的录制后流程负责。`npm run change-scope` 已在 t5/t15 冻结任务运行（13 路径全在 t3/t14 inScope）。
- CI 的 `pr-gate` / `pre-merge` / heavy 对新增 `tools/coverage-floors.mjs` 的判定未在本机触发；`tools/workflow.json` surface 登记留给 E5。
- 未在本机独立复验非 E8 的 11 个 violated / 2 个 unverified 不变量（沿用重录证据）。
