# Decision: 重负载机器锁与预算通道的负载预检

Status: implemented
Date: 2026-12-03
Class: testing

## Problem

V0.4 的重负载命令共用一台 Mac：heavy 聚合、分层覆盖率、browser、keyless E2E、budget、negative、reproduce 和 evidence 录制可以同时启动，互相争抢宿主、端口和 Chromium，账本里的耗时与 p95 因此不可比较。budget 通道在 W1 还出现过一次约 11 分钟的挂起：故障注入启动的脚本化模型没有在失败路径关闭，metric 临时目录也没有清理。R1 在 `main` 上第二次 `gates record` 又在 `negative` 处失败：两个预算故障控制以 `BLOCKED-ENV` 退出 3，而不是打印各自的 `EXPECTED-FAILURE`。PLAN-V0.4 §7 E14 要求同机重负载串行、死锁可接管、预算测量在负载超限时明确拒绝而不是给出不可信的数字。

## Decision

- [scripts/dev/heavy-lock.mjs](../../../../scripts/dev/heavy-lock.mjs) 是唯一的机器锁：固定路径 `/tmp/dsh-cowork-heavy.lock`（`DSH_HEAVY_LOCK` 可覆盖），锁文件写 `pid`、`startedAt`、`token` 与 `command`；持有者不存在时接管，malformed 锁超过 1 秒宽限后接管；子进程继承 `DSH_HEAVY_LOCK_HELD=1`，嵌套包装直接执行，避免自锁；退出码和 SIGINT/SIGTERM/SIGHUP 透传，退出前释放锁。
- [package.json](../../../../package.json) 的 `test:browser`、`test:coverage:layered`、`test:e2e`、`test:e2e:live`、`test:e2e:bash`、`test:budget`、`verify:negative`、`reproduce`、`transcripts:check`、`evidence:record` 都经 `node scripts/dev/heavy-lock.mjs -- <command>` 运行。`evidence:record` 现在是 heavy 锁包装的 `gates -- record`，不再直接调 `verification-report.mjs --record`。
- [.github/workflows/heavy.yml](../../../../.github/workflows/heavy.yml) 的 `workflow_run` 自动路径增加 `vars.HEAVY_AUTO != 'false'`；手动 dispatch 与 `heavy` label 路径不变。这样 R1 之后可以在保留 Heavy 的同时关闭自动触发。
- [scripts/evidence/budget.mjs](../../../../scripts/evidence/budget.mjs) 的正常测量先做负载预检：`BUDGET_MAX_LOAD` 默认 0.7，超过时最长等待 180 秒、每 15 秒复查一次；负载降到阈值以下才开始测量，超时以退出码 3 打印 `BLOCKED-ENV`，不启动宿主、不写结果行。`BUDGET_LOADAVG` 与 `BUDGET_LOAD_WAIT_MS` 只供确定性测试使用，后者只允许 0–180000。
- `--fault <id>` 跳过负载预检，直接运行故障夹具，并且只测量被故障的指标（`panel-api-latency` 或 `tool-schema-bytes`），不为一次故障启动无关宿主。故障结论与负载无关；负载只影响正常测量的 p95。
- `startDshHost` 失败时，脚本化模型与 metric 临时目录立即进入清理范围；这是 W1 挂起的修复。KI-89 的空 `BUDGET_LOAD_WAIT_MS` 按未设置处理（空串或空白不再抛错），由 E6 一并落地。
- [tests/guards/heavy-lock.test.mjs](../../../../tests/guards/heavy-lock.test.mjs) 证明并发事件是 `start,end,start,end`、死 pid 接管、malformed 锁接管、嵌套直跑、退出码 7 透传、SIGTERM 后锁消失；测试夹具显式清除继承的 `DSH_HEAVY_LOCK_HELD`，在 heavy 包装器内仍验证真实锁路径。#123 把信号用例的内联子进程改为先注册 `SIGTERM`、再输出 `ready`，因为旧顺序在慢 runner 上会先被默认信号终止（actual 143）；本地循环 40 次 fails=0。
- 度量：E14 最终 heavy run `47154318157` 在 head `86d2543` 成功，3m57s，`typecheck`/`build`/`host-smoke`/`coverage-layered`/`e2e-keyless`/`invariant-delta`/`transcripts` 全部 exit 0；锁内 `test:budget` 9 s，overview p95 4.6 ms、inbox p95 4.3 ms；R1 的 `gates record` 在修复后 7m42s 通过。来源：PR #117、#123、#127，[E14 RESULT](../../../../docs/plan/v0.4/handoff/ENGINEERING_E14_RESULT.md)。

## Invariant impact

不改变产品承诺。[tests/acceptance/invariants.json](../../../../tests/acceptance/invariants.json) 的预算 target、故障夹具、`verify:negative` 的 28 个控制和 `release.json` 的语义都不变；锁只影响命令何时运行，负载预检只影响测量是否在可信环境下开始。E14 的 `invariant-delta` 报告 0 个受影响不变量。

## Alternatives considered

**不加锁，依靠 `host: 1` 资源上限。** 否决：资源上限只约束 `gates` 调度器内部；本地脚本、verifier、成员和 CI runner 可以各自启动重负载进程，图看不见它们。锁必须在进程层。

**锁只写 PID，不写命令与 token。** 否决：死 PID 可以接管，但 malformed 锁、PID 复用和并发删除需要 token 才能安全判断；没有 command 字段也无法在等待消息里说明谁持有。

**遇到 `BLOCKED-ENV` 就重试，而不是等待。** 否决：重试会重复付录制时间，并在持续高负载下循环；E14/R1 的失败已经证明重试不是诊断。改为有界等待，超时才退出 3。

**提高 `BUDGET_MAX_LOAD` 让失败变绿。** 否决：阈值的作用是把负载导致的 p95 失真排除在证据之外；提高阈值只会让不可信的数字进入 `release.json`。R1 允许临时调到 0.95 是在明确的例外授权下，不改变默认值。

**让预算故障也走负载预检。** 否决：故障注入的预期是非零退出和 `EXPECTED-FAILURE`，与负载无关；把预检放在故障路径上会让两个故障控制在机器忙时被读成环境阻塞。

**预算正常测量完全跳过预检。** 否决：p95 是产品承诺，负载超限时测出的尾延迟不能作为通过或失败的证据；跳过预检等于把环境噪声写进不变量。

## Consequences

- 同一台机器上的重负载命令现在串行；等待时间进入锁的排队，不会表现为两个通道互相拖慢。锁的代价是一个长时间运行的通道会阻塞其他重负载命令，因此 `--wait` 和日志必须能说明持有者。
- 死 pid 和 malformed 锁可以接管，不会因为上一次进程崩溃而永久阻塞；但接管依赖 `pid` 与 `/proc` 或 `kill(pid, 0)` 的语义，跨用户或容器边界的误判不在本决策保证内。
- 预算通道在持续高负载下会等待最多 180 秒后 `BLOCKED-ENV`，而不是给出一个不可信的 p95；R1 的证据因此在负载回落后才录制。`--fault` 路径不受预检影响。
- `HEAVY_AUTO=false` 只关闭 `workflow_run` 自动触发，手动 dispatch 和 `heavy` label 仍可用；R1 用这个开关在不删除 Heavy 的情况下控制自动运行。
- 锁测试夹具必须清除继承的 `DSH_HEAVY_LOCK_HELD`，否则在 heavy 包装器内会绕过被测锁；这是 E14 第一次 heavy 失败的根因，已写进守卫。

## Testing

- [A1] 并发事件为 `start,end,start,end`；死 pid、malformed 锁被接管；嵌套包装直跑；退出码 7 透传；SIGTERM 后锁文件消失 — `tests/guards/heavy-lock.test.mjs` — `tests`
- [A2] 在 `DSH_HEAVY_LOCK_HELD=1` 的父环境中重跑同一组锁夹具仍验证真实锁路径 — `tests/guards/heavy-lock.test.mjs` — `tests`
- [A3] 负载高于阈值时等待；先高后低时开始测量；持续高负载在 180 秒后 exit 3、`BLOCKED-ENV`、不写结果行 — `tests/guards/budget-lane.test.mjs` — `tests`
- [A4] `--fault` 跳过负载预检，只测量被故障指标，并打印 `EXPECTED-FAILURE` 而不是 `BLOCKED-ENV` — `tests/guards/budget-lane.test.mjs` — `tests`
- [A5] `startDshHost` 失败时脚本化模型与 metric 临时目录被清理，10 秒内退出 — `tests/guards/budget-lane.test.mjs` — `tests`
- [A6] `HEAVY_AUTO != 'false'` 只出现在 `workflow_run` 自动路径，手动 dispatch 与 label 路径不变 — `tests/guards/heavy-workflow.test.mjs` — `ci-workflow`
- [A7] 信号用例先注册处理器再输出 `ready`；本地循环 40 次无失败 — `tests/guards/heavy-lock.test.mjs`, PR #123 — `tests`
