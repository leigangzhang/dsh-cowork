# E4 结果：门禁图与调度器

- 日期：2026-12-03
- 交接：[ENGINEERING_E4_HANDOFF.md](./ENGINEERING_E4_HANDOFF.md)
- 上级计划：[PLAN-V0.4](../PLAN.md) §7 E4
- 分支：`agent/eng-e4-gate-graph`（PR [#119](https://github.com/leigangzhang/dsh-cowork/pull/119)）
- 基线：`origin/main` `0acaa1e`（E2 合并后；实现从 `54ca460` 开工，`c1a8ffc` 合入 main 后的新基线）

本文件只记录实际改动、实际命令与结果；图与账本的契约由 [PLAN-V0.4 §4.1–§4.2](../PLAN.md#41-门禁图) 拥有，机器锁由 `scripts/dev/heavy-lock.mjs` 拥有。

## 实际改动

- `tools/gates/graph.mjs`（新增）：声明 `GATES`、`MODES`、`RESOURCES`（`host: 1`、`live: 1`）与 `releaseLane`。`record` 聚合 = `pr` 全部（含 `layered`）+ `negative`、`reproduce`、`live`、`budget`、`release-build`，止于 `compose`；`verify` 移入 `STANDALONE_GATES`，按 R1 的 `record` → 提交 evidence-only → 独立 `verify:evidence` 顺序执行。
- `tools/gates/runner.mjs`（新增）：运行前图校验；按声明顺序的就绪调度（`--max`、资源上限、`exclusive` 窗口）；`needs` 跳过传播、`after` 只排序；fail-fast 以独立进程组终止并覆盖孙进程；账本写 `.dsh-cowork/gates/<runId>.json`（identity 复用 gate-artifact/change-scope）；`--skip` 记 `skipped`、`--affected` 未选中记 `not-selected`；`host` 资源与 `exclusive` gate 经机器锁排队并记录排队时长；compose 启动前派生 record 必需 lane。
- `tools/gates/cli.mjs`（新增）：`npm run gates -- <mode> [--base <ref>] [--affected] [--no-fail-fast] [--max <n>] [--skip <id,...>] [--dry-run]` 与 `report --since <ref>`。
- `tools/gates/record-lanes.mjs`（第一轮修复新增）：用已完成 gate 的命令记录派生 build/unit/budget 三条 compose 必需 lane（build 取 build+release-build 命令记录；unit 取 `unit-coverage` lane 的 `results.testFiles` 并标 `derivedFrom`；budget 读 gate 的 `--json` 报告），缺任一必需 lane 时 compose 以具名原因失败。
- `tools/gates/self-test.mjs`（新增）：四个合成图反例（依赖名拼错、环、未知资源、测试 gate 设 `retries`），经 `tools/verify-invariants.mjs` 接入 `npm run check:self-test`，走与调度器相同的 `validateGraph`。
- `package.json`：新增 `gates` 脚本（队长接线 `d78454a`）。
- `tests/guards/gates-{graph,runner,cli,record}.test.mjs`（新增）：调度器、图校验、CLI/账本、record 聚合与 lane 派生。
- `docs/plan/v0.4/handoff/ENGINEERING_E4_HANDOFF.md`（队长 `0dad56a`）。
- 两轮修复：`3c97dff` 补 record 必需 lane；`bc80154` 让 record 止于 compose、verify 独立。`c1a8ffc` 把 `origin/main`（`0acaa1e`）merge 进分支，未改写已推送历史。

## 命令与结果

| 命令 | exitCode | 结果 |
|---|---|---|
| `node --test tests/guards/gates-{graph,runner,cli,record}.test.mjs` | 0 | 64 pass（t25/t26 在 `bc80154` 实跑；t23 为 61 pass 的中间态） |
| `node --test --experimental-test-coverage tests/guards/gates-runner.test.mjs` | 0 | `runner.mjs` line 100.00% |
| `npm run check` | 0 | conventions、docs、guards 全绿（`bc80154`） |
| `npm run check:self-test` | 0 | 含 `gate-graph` 4 个反例；`validateGraph` 与调度器同一实现 |
| `COVERAGE_JOBS=6 npm run test:coverage` | 0 | 181 test files；owner map line 100.00% |
| `npm run invariant-delta -- --base origin/main` | 0 | 0 affected invariants |
| `npm run gates -- pr --dry-run` | 0 | 11 selected，layer 0：check/self-test/invariant-delta/typecheck/build；layer 1：unit-coverage/host-smoke/e2e/transcripts/browser；layer 2：layered |
| `npm run gates -- record --dry-run` | 0 | 17 selected，layer 2：layered、release-build；layer 3：compose；无 verify |
| `npm run gates -- quick`（实现期真实运行） | 0 | 4 gate passed（check 9.4 s、self-test 2.1 s、invariant-delta 0.5 s、typecheck 10.7 s；t3 记录墙钟 10.8 s），账本 `2026-12-03T17-59-19-610Z-8530852a` |
| `npm run --silent gate-artifact -- --base origin/main` | 0 | `bc80154`，base=mergeBase=`0acaa1e`，diff.sha256=`c8efb043…`（154074 B），porcelain=[] |
| `gh pr checks 119`（t12 记录） | — | `pr-gate` pass 13 s；`unit` 首跑因 `tests/guards/heavy-lock.test.mjs:170` 信号用例 143 !== 0 红，`gh run rerun --failed` 一次后 pass；`pre-merge`、`pre-merge-test`、`classify`、`docs-check`、`policy-gate` pass；`code-health` skipping（`CODE_HEALTH=off`） |
| `gh pr review 119 --comment`（t14） | — | 发布一条 `review-verdict:v2`：评论 6176248718，head `bc80154`，verdict=pass，reviewer=agentteam |

## 未运行项

- 降载期（PLAN-V0.4 §6.4）暂停集：`fallow:audit`、`fallow-gate`、`fallow:health`、`evidence:record`、`test:coverage:layered`、`test:browser`、`test:e2e*`、`test:budget`、`verify:negative`、`reproduce`、`transcripts:check`、`typecheck`（`quick` 已跑一次）、`build`、host smoke、`verify:release`。R1/R2 在 `main` 上补跑。
- §6.4 例外的新旧清单对比与 `gates record` + `verify:evidence` 端到端：**BLOCKED-ENV，未完成**。
  - t10：一次性 heavy 窗口完成 4 步（base-old 的 check/self-test/invariant-delta/typecheck，全 exit 0）后被会话生命周期中断；`steps.tsv` 停在 epoch 1796321560，`results.json` 不存在，无对照结论。
  - t27：复检三次负载采样 `loadavg[0]/availableParallelism` = 1.040 / 0.860 / 0.798，均 >0.7，未启动任何 heavy；现场为 7 个占用进程（RunnerService、4×cowork-browser host、next start）。
  - 证据：`.dsh-cowork/heavy-e4/summary.md`（gitignored）与 `logs/`、`steps.tsv`。
  - R1 重跑命令（持久载体，不在会话内前台跑）：资产就绪 `/tmp/t10-run.sh`、`/tmp/t10-base`（`d9882f5`）、`/tmp/t10-head`（`bc80154`）；前置 `loadavg[0]/availableParallelism ≤ 0.7` 且 `/tmp/dsh-cowork-heavy.lock` 不存在；`nohup /tmp/t10-run.sh > /tmp/t10-stdout.log 2>&1 &`；完成看 `T10 DONE`，结果在 `.dsh-cowork/heavy-e4/results.json`。
- `verify:release` 未跑（同上 BLOCKED-ENV；按当前产品状态预期为红，阻塞项与 V9 一致）。

## 回滚方式

- 逻辑回滚：`git revert bc80154 3c97dff`（以及本结果提交），再 `git revert e6cf8ed` 移除入口；两轮修复与主入口都是增量，回滚不触及 workflow。
- 只停用入口：删除 `package.json` 的 `gates` 行与 `tools/gates/**`；同时移除 `tools/verify-invariants.mjs` 中 `gate-graph` 自测套件的 import 与注册（否则 `npm run check:self-test` 会因缺模块变红）。
- 账本 `.dsh-cowork/gates/` 是 gitignored 运行时数据，删除不影响仓库；无迁移、无持久化格式变化。

## 交付度量

### session:cost

规定的 `npm run session:cost -- --team v04-w2` exitCode 1，原始输出：

```text
FAIL session-cost: invalid session id: 
```

原因是 `.agent-teams/v04-w2/team.json` 里 `visual-checker` 与 `reviewer-2` 两个成员的 `id` 为空串（tombstone），`scripts/dev/session-cost.mjs` 的 `safeSessionId` 拒绝空值；两者都不在 E4 写域。

用 §4.8 允许的 `--session` 模式取同口径数值（测量时刻 2026-12-03T18:48:21Z，captain + 已创建成员）：

```text
session=session-5543a1be-e6a9-40c2-baf1-a2322aefc650 tokens=49090650 steps=161 avgContextTokens=304911 contextPressureTokens=521874
session=0cae7381-c52e-470d-ab4a-e3ddfe38751e tokens=22617498 steps=125 avgContextTokens=180940 contextPressureTokens=342300
session=9313906e-006f-4349-b74a-438bfb876ef0 tokens=56634502 steps=201 avgContextTokens=281764 contextPressureTokens=476719
session=dcef34bb-6b69-43d8-b62d-59d62eed4ee6 tokens=50959113 steps=191 avgContextTokens=266802 contextPressureTokens=497362
session=8414095e-fb15-4b11-9520-ee54a00062a9 tokens=4872699 steps=48 avgContextTokens=101515 contextPressureTokens=173496
session=d9eec8a0-7567-4875-8c3f-90c539ac8f4f tokens=4776133 steps=51 avgContextTokens=93650 contextPressureTokens=123014
total tokens=188950595 steps=777 avgContextTokens=243180 missing=0
```

另用过滤掉空 id 成员的 `team.json` 副本（`/tmp/t16-agent-teams`，丢弃 `visual-checker`、`reviewer-2`）跑同一 reader 的 team 解析路径，得到 `--team` 同格式输出（同一时刻、同一数值）：

```text
session=session-5543a1be-e6a9-40c2-baf1-a2322aefc650 tokens=49090650 steps=161 avgContextTokens=304911 contextPressureTokens=521874
session=0cae7381-c52e-470d-ab4a-e3ddfe38751e tokens=22617498 steps=125 avgContextTokens=180940 contextPressureTokens=342300
session=9313906e-006f-4349-b74a-438bfb876ef0 tokens=56634502 steps=201 avgContextTokens=281764 contextPressureTokens=476719
session=dcef34bb-6b69-43d8-b62d-59d62eed4ee6 tokens=50959113 steps=191 avgContextTokens=266802 contextPressureTokens=497362
session=8414095e-fb15-4b11-9520-ee54a00062a9 tokens=4872699 steps=48 avgContextTokens=101515 contextPressureTokens=173496
session=d9eec8a0-7567-4875-8c3f-90c539ac8f4f tokens=4776133 steps=51 avgContextTokens=93650 contextPressureTokens=123014
total tokens=188950595 steps=777 avgContextTokens=243180 missing=0
```

- 团队窗口合计 188,950,595 tokens / 777 steps / 平均 243,180 tokens/step / missing=0；涵盖 E2（已合并）、E4、验证与评审，无法从会话记录里拆分单步。

### 账本摘要

- 4 条账本（`.dsh-cowork/gates/`，gitignored）：
  - `2026-12-03T17-59-19-610Z-8530852a`：`quick`，HEAD `d78454a`（实现中，脏工作树），4 gate passed——check 9.4 s、self-test 2.1 s、invariant-delta 0.5 s、typecheck 10.7 s；t3 记录墙钟 10.8 s。
  - `2026-12-03T18-04-58-263Z-8194429f`、`2026-12-03T18-05-07-776Z-3c1085c1`（`quick`）与 `2026-12-03T18-06-50-688Z-85a2bd58`（`pr`）：`--skip`/`--affected` 语义验证，全部 `skipped`（user skip）或 `not-selected`，identity 绑定 `e6cf8ed`；证明跳过与未选中不显示为通过。
- dry-run：`pr` 11 selected / 3 层；`record` 17 selected / 4 层（layer3 = compose，无 verify）。

### 录制与 heavy

- 完整录制（`evidence:record`）0 次：§6.4 暂停集 + BLOCKED-ENV。
- heavy 新旧对比：1 次尝试未完成（t10 会话中断，15 步中完成 4 步），1 次环境预检 BLOCKED（t27 三次负载 >0.7）；**无对照结论**。
- `gates record` 与 `verify:evidence` 端到端未运行；`release.json` 未生成、未校验。

### 等待方式

- 每个 PR 只开一个后台 `gh pr checks --watch`，无轮询式模型调用；实现、验证、评审靠任务终态与消息事件推进。
- CI 首跑红后按“同一证据只重试一次”执行一次 `gh run rerun --failed`，之后未再重跑。

### 评审轮次

- r1：t14 pass（评论 6176248718，head `bc80154`），无 blocker。未决保留：O1 low（`record-lanes.mjs` 的 budget lane 命令 provenance 缺 `derivedFrom`）、计划文档偏差。
- delta r2：本文件是 docs-only 提交，提交后由 t19 重发 `review-verdict:v2` 并重算 `gate-artifact`；本文件不声称 r2 已通过。

### 可合并到合并时长

- 待用户批准合并后补录。可合并状态以本文件提交后的 PR head 为准（t21 收口确认）。

### 与 §2.1 基线对比

| 指标 | §2.1 基线 → 目标 | 本步实测 | 结论 |
|---|---|---|---|
| 评审前本地检查耗时 | PR #112 约 43 分钟（估算）→ `gates pr` ≤8 分钟 | 只跑过 `gates pr --dry-run`（11 selected）；真实 `gates pr` 属 BLOCKED-ENV 的对比通道 | 未测（blocked） |
| 一次完整录制耗时 | 11–20 分钟 → `gates record` ≤12 分钟 | `gates record` 未运行 | blocked |
| 可合并前“测试 + 证据”总耗时 | V9 109 分钟 → ≤30 分钟 | 未测；轻量集单轮约 1 分钟（check ~10 s、test:coverage ~35 s） | 只测到轻量集，未形成总耗时 |
| 每次交付的完整录制次数 | V8 4 / V9 3 → ≤2 | 0（暂停集） | 达标（非完整交付口径） |
| 同一 HEAD 上同一通道的重复运行 | V9：浏览器 8、负控 5、live 4 → ≤1 | 1 次 `gh run rerun --failed`（`unit` 因 heavy-lock 夹具偶发红），其余通道 0 次重复 | 达标（含 1 次 CI rerun） |
| 等待期间的轮询式模型调用 | V7 约 50 步 / V8 约 40 步 → 0 | 每 PR 1 次后台 watch，无轮询 | 达标 |
| 评审标记格式导致的门禁误报 | V7 1 次 → 0 | r1 的 marker 一次发布即被 `parseReviewMarker` 接受 | 达标（r2 复算见 t21） |
| heavy 对 core-only PR | 必需 → 不必需 | 本步未跑 heavy；切换属 E5 | 不适用 |
| `INV-PERF-1` 目标 / 基线 | 100–300 倍 → ≤3 倍 | 不涉及性能路径 | 不适用 |
| 每步 token（全部会话） | W1 约 109M/步 → ≤40M | 团队窗口 188.95M（E2+E4+验证/评审，未拆分） | 无法拆分单步；按两步均摊约 94.5M/步（估算），高于目标 |
| 成员平均每步上下文 | W1 最高约 40 万 → ≤20 万 | captain 304,911；implementer-b 281,764；verifier 266,802；implementer 180,940；reviewer 101,515；implementer-c 93,650 | **未达标**：3 个会话 >20 万 |
| 成员报完成后 CI `code-health` 变红（R2 后计） | W1 2 次 → 0 | `code-health` 在降载期 skipping，未计入 | 未适用 |
| 验证者在同一 HEAD 重跑重负载 | W1 约 34 分钟 → 0 | t9/t23/t26 未重跑重负载；重负载对比 BLOCKED-ENV | 达标（未跑） |

### 计划偏差

- `docs/plan/v0.4/PLAN.md:141` 仍写 `record` … `compose` → `verify`，与实现（record 止于 compose，verify 独立）不一致；本步不改计划文档，记为 open item，建议后续维护 PR 同步。

### 历史问题

- `3c97dff` 与 `c1a8ffc` 的提交作者是 `t10 <t10@example.invalid>`：临时 worktree `/tmp/t10-*` 的共享 git config 被写成该身份。配置已恢复，未改写历史（两提交保留原样）。
