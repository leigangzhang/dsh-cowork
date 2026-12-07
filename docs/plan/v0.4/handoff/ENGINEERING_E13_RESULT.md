# E13 结果：AgentTeam 交付经济性

- 日期：2026-12-03
- 交接：[ENGINEERING_E13_HANDOFF.md](./ENGINEERING_E13_HANDOFF.md)
- 上级计划：[PLAN-V0.4](../PLAN.md) §7 E13
- 分支：`agent/v04-e13-e14`
- 基线：`main` `237bd51`（R0 合并后）

本文件只记录实际改动、实际命令与结果；规则以 [docs/agent-teams.md](../../../agent-teams.md) 和计划为准。

## 实际改动

- `scripts/dev/session-cost.mjs`：新增 `--team` / `--session` 读取器；按 team 的 captain 与 members 去重会话 id，读 `record.rows.tokenUsage.val.totals`、`sessionStats.val.steps`、`contextPressure.val.pressureTokens`；缺文件输出 `missing` 且不计为 0；拒绝路径穿越 id；支持 `DSH_PROJCACHE_DIR`。
- `package.json`：新增 `npm run session:cost`。
- `tests/guards/session-cost.test.mjs`：覆盖归档团队、合计/平均值、缺文件、只含 id/数值的输出、非法 id、互斥模式和缓存目录覆盖。
- `docs/agent-teams.md`：新增 `When to use a team`、`Member sessions and context`、`Implementer done definition`、`Verifier scope`、`Captain discipline`、`Heavy commands`；同时保留并提交已有的 `Team creation and approval`。
- 仓库外 AgentTeams profile：`~/dsh-playgroud/dsh-config/agent-teams.patch.yml` 先对齐 live `agent-teams` 条目，再叠加两条成员硬规则、`visual-review` 策略和两个并行 profile 的队长 protocol；`~/.dsh/profiles/web/cordis.patch.yml` 由 apply 脚本同步，原文件备份为 `cordis.patch.yml.bak-sync-20261203-080329`。

## 命令与结果

| 命令 | exitCode | 结果 |
|---|---|---|
| `node --test tests/guards/session-cost.test.mjs` | 0 | 4/4 pass：合计 400 tokens / 6 steps / 平均 67；缺文件仍为 `missing`；输出不含标题或路径 |
| `npm run --silent session:cost -- --team v04-w1` | 0 | 6 个会话合计 326,684,476 tokens、1165 steps、平均 280,416 tokens/step、missing=0 |
| `python3 dsh-config/apply-agent-teams.py web` | 0 | `agent-teams×1`，顶层条目 19，行数变化 -5，生成 profile 备份 |
| `python3 dsh-config/apply-agent-teams.py --check web` | 0 | `✅ web: 语义一致` |
| `dsh --profile web --dump-config` | 0 | 输出 75,780 bytes，stderr 无 error/invalid/unknown/failed 标记 |
| 临时团队 `e13-visual-review-smoke` | — | `visual-review` 策略被接受；成员 `smoke` 完成任务，output=`OK`；随后归档并删除团队 |

## 交付度量

W1 的 `session-cost` 原始输出（可直接粘贴）：

```text
session=session-b7ac9c48-091f-4feb-b76e-9c96abbc8110 tokens=65073258 steps=200 avgContextTokens=325366 contextPressureTokens=475033
session=841af22a-e373-4695-bb6f-e8608f2d7039 tokens=22593332 steps=127 avgContextTokens=177900 contextPressureTokens=273616
session=f4ffdcc7-5cc9-4e89-95d5-429fb6458632 tokens=56391419 steps=240 avgContextTokens=234964 contextPressureTokens=375205
session=c7aa5002-ec40-40f6-9e54-5aeac0f52036 tokens=125425497 steps=315 avgContextTokens=398176 contextPressureTokens=633789
session=4b7a41b4-3a5b-427e-b3a6-664f97e808ca tokens=32603974 steps=164 avgContextTokens=198805 contextPressureTokens=343157
session=edf8324a-f111-46ae-b900-7920d36feeac tokens=24596996 steps=119 avgContextTokens=206697 contextPressureTokens=326181
total tokens=326684476 steps=1165 avgContextTokens=280416 missing=0
```

- 与 §2.2 的 326.7M 对照：差额 15,524 tokens，约 0.005%，在 1% 内。
- 最高成员平均每步上下文：398,176（E3 implementer-c），仍高于 §2.1 的 200k 目标；E13 的轮换规则是后续控制该项的入口，不声称本步已降低 W1 历史值。
- 本次 E13/E14 单会话的成本（最终测量）：

```text
session=session-3e4b2dcc-7580-4114-b4c1-51881957530f tokens=75076065 steps=229 avgContextTokens=327843 contextPressureTokens=492699
total tokens=75076065 steps=229 avgContextTokens=327843 missing=0
```

该会话同时承担 E13、E14、profile 同步、Heavy 验证和 PR 交付，平均每步上下文高于 §2.1 的 200k 目标；这是单会话执行两个步骤的可观测成本，不能当作轮换后的成员成本。

## 未运行项

- `fallow:audit`、`fallow:health`、`test:coverage:layered`、`test:browser`、`test:e2e*`、`test:budget`、`verify:negative`、`verify:release`：降载期（PLAN-V0.4 §6.4）暂停；本步未改产品运行路径。
- 真实多成员团队交付：E13 只创建一个成员的策略冒烟团队，不重跑完整 AgentTeams DAG；完整团队规则要到 W2 才有下一条实际使用记录。
- `~/.agents/AGENTS.md` 的 P18 建议未应用；需要用户单独同意。
