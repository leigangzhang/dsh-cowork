# E14 结果：重负载锁与预算通道稳健性

- 日期：2026-12-03
- 交接：[ENGINEERING_E14_HANDOFF.md](ENGINEERING_E14_HANDOFF.md)
- 上级计划：[PLAN-V0.4](../PLAN-V0.4.md) §7 E14
- 分支：`agent/v04-e13-e14`
- 基线：`main` `237bd51`（R0 合并后，E13 在同一分支先提交）

本文件只记录实际改动、实际命令与结果；锁契约在脚本 JSDoc，预算指标仍由 `tests/acceptance/invariants.json` 拥有。

## 实际改动

- `scripts/dev/heavy-lock.mjs`：固定锁路径、pid/command/token 写入、死 pid 与过期 malformed 锁接管、嵌套直跑、退出码透传、SIGINT/SIGTERM/SIGHUP 转发与释放。
- `package.json`：`test:browser`、`test:coverage:layered`、`test:e2e*`、`test:budget`、`verify:negative`、`reproduce`、`transcripts:check`、`evidence:record` 改为经 `heavy-lock` 运行。
- `scripts/evidence/budget.mjs`：脚本化模型后立即进入清理范围；`startDshHost` 失败也会关闭模型和 metric 临时目录；测量前增加 `BUDGET_MAX_LOAD` 预检，超限 exitCode 3、`BLOCKED-ENV`、不写结果。
- `.github/workflows/heavy.yml`：`workflow_run` 自动路径增加 `vars.HEAVY_AUTO != 'false'`；手动 dispatch 与 `heavy` label 路径不变。
- `tests/guards/heavy-lock.test.mjs`：并发串行、陈旧锁、嵌套、退出码、信号、重负载脚本接线。
- `tests/guards/budget-lane.test.mjs`：负载阈值、exitCode 3 无结果行、宿主启动失败 10 秒内退出与临时目录清理。
- `tests/guards/heavy-workflow.test.mjs`：断言 `HEAVY_AUTO` 只在自动路径。
- `docs/KNOWN_ISSUES.md`：新增 KI-80，记录 W1 的 11 分钟挂起与 E14 修复。

## 命令与结果

| 命令 | exitCode | 结果 |
|---|---|---|
| `node --test tests/guards/heavy-lock.test.mjs` | 0 | 8/8 pass：并发 `start,end,start,end`、陈旧锁、嵌套、退出码 7、SIGTERM 后释放锁、脚本接线 |
| `node --test tests/guards/budget-lane.test.mjs` | 0 | 6/6 pass：负载阈值为 1 时 blocked，exitCode 3 且无结果，启动失败 1.9 s 内退出并清理 metric 临时目录 |
| `node --test tests/guards/heavy-workflow.test.mjs` | 0 | 6/6 pass，含 `HEAVY_AUTO` 自动路径断言 |
| `node --test tests/guards/workflow.test.mjs` | 0 | 20/20 pass，文档/技能/workflow surface 未被破坏 |

## 交付度量

- 待最终轻量集、锁内 `test:budget` 和 Heavy 验证窗口完成后补录：命令、exitCode、耗时、Heavy run URL 与分支 HEAD。
- 本轮 E13/E14 会话的 `session:cost` 数值在最终提交前写入。

## 未运行项

- `test:coverage`、`check`、`check:self-test`、`invariant-delta`、`test:budget` 与 Heavy：将在最终验证段运行，结果补入本节。
- `test:browser`、`test:e2e`、`test:coverage:layered`、`verify:negative`、`reproduce`、`transcripts:check`、`typecheck`、`build`、host smoke、`verify:release`：降载期（PLAN-V0.4 §6.4）暂停；E14 只验证重负载脚本接线和预算通道本身。
- 失败或负载 blocked 的证据不删除；若空载窗口不可用，结果会明确记录而未完成项。
