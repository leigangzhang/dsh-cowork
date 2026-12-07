# E14 重负载锁与预算通道稳健性交接

- 日期：2026-12-03
- 上级计划：[PLAN-V0.4](../PLAN.md) §7 E14
- 分支：`agent/v04-e13-e14`，从 `main` `237bd51` 创建；接在 E13 之后，同一个 PR
- 前置：E13 已完成；R0 已合并，Heavy 当前被手动禁用；用户已批准一次 E14 Heavy 验证窗口

本文件只拥有 E14 的执行边界与合并顺序；锁的文件格式和命令契约由 [scripts/dev/heavy-lock.mjs](../../../../scripts/dev/heavy-lock.mjs) 拥有，预算 lane 的既有指标由 [scripts/evidence/budget.mjs](../../../../scripts/evidence/budget.mjs) 拥有。

## 冻结的边界

### inScope

- `scripts/dev/heavy-lock.mjs`
- `scripts/evidence/budget.mjs`
- `.github/workflows/heavy.yml`（只加 `HEAVY_AUTO` 自动触发条件）
- `package.json`（重负载脚本加锁）
- `tests/guards/heavy-lock.test.mjs`、`tests/guards/budget-lane.test.mjs`、`tests/guards/heavy-workflow.test.mjs`
- `docs/KNOWN_ISSUES.md`（KI-80）
- `docs/plan/v0.4/handoff/ENGINEERING_E14_HANDOFF.md`、`docs/plan/v0.4/handoff/ENGINEERING_E14_RESULT.md`
- `docs/plan/README.md`（V0.4 索引追加）

### outOfScope

- `src/**`、产品 API、面板 wire 与 store schema
- 修改现有预算 target、样本数或断言来让测量变绿
- 自动合并、发布或改变仓库变量（`HEAVY_AUTO` 由 R1 正式设置）
- 其他步骤的 `tools/gates/**`、workflow 聚合和证据复用：E14 只提供锁与预算预检

## 并行与合并顺序

- **波次**：W1b，接在 E13 后；不新建团队、不另开分支。
- **并行步骤**：无。E14 是 W1b 的第二个也是最后一个步骤。
- **文件所有权**：E14 独占上方 `inScope`；E13 的 `scripts/dev/session-cost.mjs`、`docs/agent-teams.md`、`docs/plan/*/handoff/ENGINEERING_E13_*` 不被 E14 修改。共享索引文件 `docs/plan/README.md` 由 E13 → E14 串行追加。
- **合并顺序**：E13 的提交先落下，E14 的提交后落下；同一个分支和 PR，不创建 stack。合并是高敏感人工动作，本会话只推进到可 Merge。
- **后合并者**：本步是 W1b 最后一项；不等待其他并行分支。Heavy 验证窗口可临时启用，验证后必须立即禁用，并把 run URL 写入结果。

## 执行顺序

1. `heavy-lock` 使用固定 `/tmp/dsh-cowork-heavy.lock`（`DSH_HEAVY_LOCK` 可覆盖）；`open(..., 'wx')` 持有，写入 pid/command/token；死 pid 或过期 malformed 文件可接管。
2. 子进程继承 `DSH_HEAVY_LOCK_HELD=1`；嵌套包装直接执行；wrapper 透传退出码，转发 SIGINT/SIGTERM/SIGHUP，退出前释放自己的锁。
3. 将 PLAN-V0.4 列出的重负载 npm 脚本改为 `node scripts/dev/heavy-lock.mjs -- <原命令>`；未列出的快速脚本保持原命令。
4. `budget.mjs` 在启动脚本化模型后立即进入 `try/finally`；`startDshHost` 抛错时仍关闭模型和临时目录。
5. 测量前检查 `loadavg[0] / availableParallelism()`；超过 `BUDGET_MAX_LOAD`（默认 0.7）时输出 `BLOCKED-ENV`、exitCode 3、不写结果行。`BUDGET_LOADAVG` 仅用于确定性守卫夹具。
6. `heavy.yml` 的 `workflow_run` 自动路径要求 `vars.HEAVY_AUTO != 'false'`；手动 `workflow_dispatch` 与 `heavy` label 路径不变。
7. 在 `main`/分支的空载窗口运行锁内 `test:budget`，再在用户批准的窗口启用 Heavy、dispatch 本分支一次、watch 结果并立即禁用。

## 检查与反例

- 并发两个 wrapper 的事件顺序必须是 `start,end,start,end`；陈旧锁被接管；嵌套直跑不删除外层锁；exitCode 7 透传；SIGTERM 后锁释放。
- 预算负载夹具：`BUDGET_LOADAVG` 抬高时 exitCode 3，无 `panel-api-latency`/`PASS budget` 行，不写 `--json` 文件。
- 宿主启动失败夹具：`DSH_BIN` 指向不存在路径，10 秒内非零退出，metric 临时目录不存在。
- workflow 守卫断言 `HEAVY_AUTO` 只出现在自动路径。

## 停点

- 负载高于阈值时不得绕过预检；记录 `BLOCKED-ENV`，在空载窗口重跑。
- Heavy 验证窗口只开一次；不把临时启用变成默认状态，不触发其他 `agent/**` 分支的 heavy。
- 若 Heavy 或锁验证失败，先登记失败并修复，不推进到可 Merge；不删除失败证据或放宽断言。
