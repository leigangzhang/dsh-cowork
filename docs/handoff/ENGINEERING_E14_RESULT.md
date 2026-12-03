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
- `tests/guards/heavy-lock.test.mjs`：并发串行、陈旧锁、嵌套、退出码、信号、重负载脚本接线；测试夹具显式清除继承的 `DSH_HEAVY_LOCK_HELD`，避免 `coverage-layered` 在 heavy 包装器下运行时让所有夹具绕过锁。
- `tests/guards/budget-lane.test.mjs`：负载阈值、exitCode 3 无结果行、宿主启动失败 10 秒内退出与临时目录清理。
- `tests/guards/heavy-workflow.test.mjs`：断言 `HEAVY_AUTO` 只在自动路径。
- `docs/KNOWN_ISSUES.md`：新增 KI-80，记录 W1 的 11 分钟挂起与 E14 修复。

## 命令与结果

| 命令 | exitCode | 结果 |
|---|---|---|
| `node --test tests/guards/heavy-lock.test.mjs` | 0 | 8/8 pass：并发 `start,end,start,end`、陈旧锁、嵌套、退出码 7、SIGTERM 后释放锁、脚本接线 |
| `DSH_HEAVY_LOCK_HELD=1 node --test tests/guards/heavy-lock.test.mjs` | 0 | 8/8 pass：清除继承锁环境后，在 heavy 包装器内仍验证真实并发/陈旧锁路径 |
| `node --test tests/guards/budget-lane.test.mjs` | 0 | 6/6 pass：负载阈值为 1 时 blocked，exitCode 3 且无结果，启动失败 1.9 s 内退出并清理 metric 临时目录 |
| `node --test tests/guards/heavy-workflow.test.mjs` | 0 | 6/6 pass，含 `HEAVY_AUTO` 自动路径断言 |
| `node --test tests/guards/workflow.test.mjs` | 0 | 20/20 pass，文档/技能/workflow surface 未被破坏 |
| `npm run --silent test:budget -- --list` | 0 | 包装器透传 `--list`；退出后 `/tmp/dsh-cowork-heavy.lock` 不存在 |
| `npm run test:budget`（锁内，load1=6.21/10） | 0 | overview p95 4.6ms（target 30）、inbox p95 4.3ms（target 15）；schema 19,308 B；9 s |
| `npm run check` | 0 | conventions、docs、guards 全绿 |
| `npm run check:self-test` | 0 | 10 种检查与全部合成反例通过 |
| `DSH_HEAVY_LOCK_HELD=1 COVERAGE_JOBS=6 npm run test:coverage` | 0 | 176/176 test files，owner-map line 100.00%（37356/37356） |
| `npm run invariant-delta -- --base 237bd51` | 0 | 0 affected invariants，无通过证据丢失 |

预算通道在空载窗口前有两次受本机负载影响的运行，均未写成通过：

- 第一次 load ratio 0.742：exitCode 3，`BLOCKED-ENV`，未启动宿主、未写结果行。
- 第二次 load ratio 0.660：inbox p95 32.8ms，exitCode 1；同一时刻 overview p95 9.4ms。最终通过运行把 load ratio 降到约 0.62，p95 恢复到 4.3ms。

### Heavy 验证窗口

| 尝试 | run | 结果 |
|---|---|---|
| 第一次手动 dispatch | [47150111325](https://github.com/leigangzhang/dsh-cowork/actions/runs/47150111325) attempt 1 | 被启用 Heavy 时释放的更高优先级自动 run 取消；执行到 Install Chromium，未产生 heavy 结果 |
| 修复前重跑 | 47150111325 attempt 2 | job 完成，但 `heavy-result` 为 fail：`coverage-layered` exit 1，原因是 heavy-lock 测试夹具继承了 `DSH_HEAVY_LOCK_HELD=1`，并发/陈旧锁用例直接执行、未使用锁；其余阻塞 lane exit 0 |
| 修复后最终 | [47154318157](https://github.com/leigangzhang/dsh-cowork/actions/runs/47154318157) | success，3m57s；head `86d2543`，base `237bd51`，diff SHA-256 `5305f86169111f6d91c33c3be06785e5adb575cb2ffdcfb616dc13ce65a4e9ae`；typecheck/build/host-smoke/coverage-layered/e2e-keyless/invariant-delta/transcripts 全部 exitCode 0，heavy result `pass`，reasons=[] |

验证窗口收口：`HEAVY_AUTO=false` 临时变量已删除；`Heavy` 已立即 `disabled_manually`；只保留 R0 的 `MERGE_POLICY_MODE=report` 与 `CODE_HEALTH=off`。

## 交付度量

- 完整 Heavy 运行次数：3 次尝试，1 次自动 run 取消、1 次测试隔离缺陷暴露、1 次通过；没有 `evidence:record`。
- 等待方式：一次后台 `gh run watch <id> --exit-status` 加事件通知，没有 sleep 轮询。
- 评审轮次：本文件写入前 0 轮；PR 打开后的独立评审单独记录，不复用本文件的结论。
- 锁内 `test:budget`：9 s；Heavy 最终 run：3m57s。
- 本轮 E13/E14 单会话成本：

```text
session=session-3e4b2dcc-7580-4114-b4c1-51881957530f tokens=75076065 steps=229 avgContextTokens=327843 contextPressureTokens=492699
total tokens=75076065 steps=229 avgContextTokens=327843 missing=0
```

## 未运行项

- `fallow:audit`、`fallow:health`、`evidence:record`、`verify:negative`、`reproduce`、`verify:release`、`test:e2e:live`：降载期（PLAN-V0.4 §6.4）暂停；真实 Heavy 已覆盖 typecheck、build、host smoke、layered coverage、keyless E2E、invariant-delta、transcripts 与 host-bash E2E。
- `tests/e2e/**` 的 live provider 评测没有密钥模式，未运行；不能把 keyless Heavy 当作 live 证据。
- 失败或负载 blocked 的证据没有删除；Heavy 第一次取消和第二次测试隔离失败均保留在上表。
