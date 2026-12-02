# V8 结果：live 模型与预算

- 日期：2026-12-02
- 交接：[VERIFICATION_V8_HANDOFF.md](VERIFICATION_V8_HANDOFF.md)
- 决策：[2026-12-02-live-model-and-budgets](../../.agents/notes/implemented/testing/2026-12-02-live-model-and-budgets.md)
- 上级计划：[PLAN-V0.3](../PLAN-V0.3.md) V8
- 分支：`agent/verification-v8-live-budget`（从 `agent/verification-v6-v8-scaffold` `bb2fe31` 创建）

## 实际改动

- live 评测：`tests/e2e/manifest.json` 的三个 live 场景（`live-route-unrelated`、`live-master-claims`、`live-artifact-reply`）声明 trials、模型/档位来源、turn 预算、prompt/tool 版本来源；场景模块在 `tests/e2e/scenarios/live-*.mjs`，keyless 控制在 `tests/e2e/scenarios/live-eval-controls.mjs`。
- runner：`scripts/evidence/e2e.mjs` 增加 strict preflight、trial ledger、provider token/延迟/成本、pass-rate 阈值与失败轨迹；`tests/e2e/support/context.mjs` 从 session projection 读 token/模型/回复，`turns.mjs` 记录 turn 耗时。
- 证据：`tools/invariant-checks.mjs` 解析 `live:`/`budget:` 引用；`scripts/evidence/verification-report.mjs` 生成 `live`/`budgets` 段；`tools/invariant-evidence.mjs` 校验两段并把 `notRun` 限定为真正未跑的 lane。
- 预算：新增 `scripts/evidence/budget.mjs` 与 `npm run test:budget`；`tests/acceptance/environments.json` 的 `budget` 环境登记 default fixture；`scripts/evidence/negative-controls.mjs` 增加 `budget-fixture` runner。
- CI：新增 `.github/workflows/live.yml`（workflow_dispatch / nightly / `live-eval` label；secret 只在该 workflow；缺 secret preflight 失败；非 PR 阻塞）。
- 目录/文档：`tests/acceptance/invariants.json` 增补 live/budget 检查与目标；`docs/testing.md`、`docs/KNOWN_ISSUES.md`（KI-36/KI-49/KI-76/KI-77）、`docs/handoff/README.md`、`docs/README.md`。

`src/**` 未改动。

## 命令与结果

（填入最终记录：命令、exit code、关键输出。）

## live 评测

（填入最终 HEAD 的 live 段：模型/effort、trials、pass rate、token、延迟、成本、每个 check 的 trial 通过数、失败轨迹。）

## 预算

（填入最终 HEAD 的 budgets 段：overview/inbox p50/p95、样本数、baseline/target、tool schema bytes、进度记录条数、refresh blocked。）

## 未运行项

（列出确实未运行的 lane 与原因。）

## 对 V9 的影响

（live/budgets 已进入 release 证据；V9 的 `verify:release` 可以直接消费，不需要重新定义 schema。）

## 回滚

（回滚该 PR 即恢复 `live`/`budgets` 为 null 与旧观测性 live；不涉及数据迁移。）

## 范围增量

（`change-scope` 路径组与超出 inScope 的项。）
