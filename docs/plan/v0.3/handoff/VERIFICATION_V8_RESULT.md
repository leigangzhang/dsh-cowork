# V8 结果：live 模型与预算

- 日期：2026-12-02
- 交接：[VERIFICATION_V8_HANDOFF.md](./VERIFICATION_V8_HANDOFF.md)
- 决策：[2026-12-02-live-model-and-budgets](../../../../.agents/notes/implemented/testing/2026-12-02-live-model-and-budgets.md)
- 上级计划：[PLAN-V0.3](../PLAN.md) V8
- 分支：`agent/verification-v8-live-budget`（从 `agent/verification-v6-v8-scaffold` `bb2fe31` 创建；评审前 rebase 到 `main` `d66534f`，即 V6 的 PR #109 合并后）
- 证据 HEAD：`d6e4a0c`（`release.json` 记录 HEAD；之后只允许证据类路径变化）

## 实际改动

- live 评测：`tests/e2e/manifest.json` 的三个 live 场景（`live-route-unrelated`、`live-master-claims`、`live-artifact-reply`）声明 trials、模型/档位来源、turn 预算、prompt/tool 版本来源；场景模块在 `tests/e2e/scenarios/live-*.mjs`，keyless 控制在 `tests/e2e/scenarios/live-eval-controls.mjs`。
- runner：`scripts/evidence/e2e.mjs` 增加 strict preflight、trial ledger、provider token/延迟/成本、pass-rate 阈值与失败轨迹；`tests/e2e/support/context.mjs` 从 session projection 读 token/模型/回复，`turns.mjs` 记录 turn 耗时。
- 证据：`tools/invariant-checks.mjs` 解析 `live:`/`budget:` 引用；`scripts/evidence/verification-report.mjs` 生成 `live`/`budgets` 段；`tools/invariant-evidence.mjs` 校验两段并把 `notRun` 限定为真正未跑的 lane。
- 预算：新增 `scripts/evidence/budget.mjs` 与 `npm run test:budget`；`tests/acceptance/environments.json` 的 `budget` 环境登记 default fixture；`scripts/evidence/negative-controls.mjs` 增加 `budget-fixture` runner。
- CI：新增 `.github/workflows/live.yml`（workflow_dispatch / nightly / `live-eval` label；secret 只在该 workflow；缺 secret preflight 失败；非 PR 阻塞）。
- 目录/文档：`tests/acceptance/invariants.json` 增补 live/budget 检查与目标；`docs/testing.md`、`docs/KNOWN_ISSUES.md`（KI-36/KI-49/KI-76/KI-77）、`docs/plan/README.md`、`docs/README.md`。
- rebase 集成：V6 的 26 条 check/19 条 reproduction 与 V8 的 live/budget 行合并；`release.json` 在 rebase 后重录，`npm run check` 覆盖两边。

`src/**` 未改动。

## 命令与结果

最终 HEAD `d6e4a0c`（rebase + 重录后）：

| 命令 | 结果 |
|---|---|
| `npm run check` | pass（invariant catalog + release evidence 结构） |
| `npm run check:self-test` | pass（116 个合成反例） |
| `npm test` | pass（1960 个测试） |
| `npm run test:coverage` | pass（102 个 owner 文件，行覆盖 37356/37356 = 100%） |
| `npm run test:e2e` | pass（14 个 keyless 场景、238 个 checks） |
| `npm run test:e2e:live` | pass：3 场景 × 3 trials = 9/9，模型 `deepseek-flash`/`high` |
| `npm run test:budget` | pass：overview p95 14.2 ms、inbox p95 2.5 ms、tool schema 19308/19308 B；progress 2 行（missing，target 1）；refresh blocked |
| `npm run verify:negative` | pass（`evidence:record` 内执行；含 3 个 live keyless 控制与 2 个 budget-fixture 控制） |
| `npm run reproduce` | pass（19 条 reproduction，`evidence:record` 内执行） |
| `npm run transcripts:check` | pass（3 presets 与快照一致） |
| `npm run evidence:record` | pass：`release.json` head `d6e4a0c`，26 checks / 19 reproductions |
| `npm run verify:evidence` | pass（提交证据后） |
| `npm run typecheck` | pass |
| `npm run build` | pass（`DSH_COWORK_SOURCEMAP=0`，`evidence:record` 内执行） |
| `npm run test:host-smoke` | pass（5/5 checks） |
| `npm run fallow:health` | pass（0 new findings；143 above threshold，较基线下降） |
| `npm run fallow:audit -- --base d66534f` | pass（0 introduced / 0 worsened） |
| `npm run check:clean` | pass |
| `npm run change-scope -- --base d66534f` / `npm run gate-artifact -- --base d66534f` | 见 PR Evidence；无 `src/**` |

## live 评测

- 模型/effort：`deepseek-official/deepseek-flash`，`reasoningEffort: high`（来自 gitignored `.env` 的 `DEEPSEEK_MODE`/`DEEPSEEK_MODE_LEVEL`；runner 只读取环境，不读取文件）。
- 3 个场景 × 3 trials，通过率 100%（9/9）；`live-route-unrelated`、`live-master-claims`、`live-artifact-reply` 各 3/3 满足各自断言。
- token：input 18,606（uncached）、cache read 809,344、output 11,510；延迟 `llmMs` 132,865、`ttftMs` 75,426；估算成本 $0.012125（2026-12-02 官方峰谷价，本轮 off-peak）。
- **诚实说明**：`live-artifact-reply` 的 3 个 trial 都通过“批次以 `failed` 结束且可重试”这一允许路径，不是 `replied` 成功路径；这正对应 H1/L4 的现状 —— 模型在讨论串回复里拿不到可用 id，批次失败但恢复路径存在。`INV-COMM-2` 仍由 seam reproduction `artifact-reply-in-thread` 判为 violated，live 行不改变结论。
- 失败轨迹：本轮 9/9 通过，`live.failures` 为空；此前 830d124 的 record 中 3 个 artifact trial 失败，轨迹保留在对应 run 的 `.dsh-cowork/e2e/`（gitignored）。

## 预算

- 环境：`budget`（default fidelity，`tests/e2e/support/fixture.mjs#createDefaultFixture`），真实宿主，warmup 3 + 20 samples。
- `INV-PERF-1` `panel-api-latency`：overview p50 3.7 ms / p95 14.2 ms（target 1000），inbox p50 2.0 ms / p95 2.5 ms（target 1500）；本轮 overview p95 受同机并行 heavy 任务影响，仍远低于 target。baseline `{overview:10, inbox:5}` 取 2026-12-02 一次 20 样本运行的实测 p95（9.8/4.9 向上取整），每次运行自己的 p95 见 `release.json`（本次 14.2/2.5），baseline 不随运行漂移；target 是 L12 之上的明确余量。
- `INV-COST-1` `tool-schema-bytes`：19308 B / 19308 B，数字由 `tests/guards/tool-schema-budget.test.mjs` 拥有；budget runner 拒绝目录与守卫不一致。
- `INV-NOISE-1` `progress-rows-per-delivery`：真实宿主上一次 report→handoff 写 2 条 `topic-reported`，target 1；check 保持 `missing`，修复归 R12。
- `INV-UI-2` `panel-refresh-budget`：target p95 ≤ 2000 ms，样本必须来自 V7 的 `refreshMs`；V7 未合并，保持 `blocked` + KI-77，不用 API 延迟冒充。

`release.json` summary：`holds:1 violated:10 unverified:3`（INV-PERF-1 是唯一 holds；V8 没有把任何 reproduction 改成绿）。

## 未运行项

- `npm run test:browser`、`npm run test:coverage:layered`、`npm run test:e2e:bash`：需要在本地 heavy lane / 真实 Chromium / 可用 bash 沙箱运行；V8 不改 `src/client/**` 或 `src/**`，这些 lane 留给 PR 的 heavy lane。`test:e2e:bash` 本来就是 observational。
- `.github/workflows/live.yml`：本机没有仓库 secrets，workflow 本身未在 GitHub 上触发；本地等价路径由 `npm run test:e2e:live` + preflight 测试覆盖。
- 真实 CI `pr-gate` / `pre-merge` / `heavy`：推送后由 GitHub 运行，本地不冒充。

## 对 V9 的影响

`release.json` 的 `live`/`budgets` 段已经是生成器写出的非空行，且由 `verify:evidence` 绑定 HEAD。V9 的 `verify:release` 只需消费这两段与既有 summary，不需要重新定义 schema；仍待 V9 决定的是“live/budget 失败是否阻塞发布”的门禁规则，V8 没有伪造 release gate。

## 回滚

回滚该 PR 即恢复：live 回到 observational smoke、`release.json` 的 `live`/`budgets` 回到 null、`test:budget` 与 `live.yml` 移除、`INV-PERF-1` 回到 unverified。无数据迁移、无持久化格式变化；`release.json` 可由 `npm run evidence:record` 重建。

## 范围增量

- 新增 `tests/guards/{budget-lane,live-assertions,live-preflight,live-workflow}.test.mjs`（在交接的 `tests/guards/**` inScope 内）。
- 新增 `scripts/evidence/budget.mjs`、`.github/workflows/live.yml`、`docs/plan/v0.3/handoff/VERIFICATION_V8_RESULT.md`、迁移后的决策记录。
- `.gitignore` 增加 `.env`（用户要求；`.env` 不入库、不读取、不回显）。
- 无 `src/**`、`presets/**` 或构建配置改动。
