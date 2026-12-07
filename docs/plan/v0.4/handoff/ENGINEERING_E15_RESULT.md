# E15 结果：W2 复盘修订

- 日期：2026-12-03
- 交接：[ENGINEERING_E15_HANDOFF.md](./ENGINEERING_E15_HANDOFF.md)
- 上级计划：[PLAN-V0.4](../PLAN.md) §7 E15
- 分支：`agent/eng-e15-w2-retro`
- 基线：`main` `a4d02ac`（PR #119 合并后）

本文件只记录实际改动、实际命令与结果；规则以 [docs/agent-teams.md](../../../agent-teams.md) 和计划为准。

## 实际改动

- `scripts/dev/session-cost.mjs`：`--team` 读取成员时跳过没有会话 id 的行（已移除或从未启动的成员），按 `not-started <name>` 输出，不计入合计、不报错；`readTeamSessions` 同时返回 `ids` 与 `notStarted`，`resolveSessionIds`、`summarizeCosts`、`formatCostReport` 相应透传。`missing`（有 id 但投影文件缺失）与 `not-started` 仍是两种状态。
- `tests/guards/session-cost.test.mjs`：归档团队夹具加入 `{ name: 'visual-checker', id: '' }`，覆盖跳过与输出；断言 `not-started` 不进合计。
- `docs/agent-teams.md`：提交工作区已有的 `## Visual review` 小节；`## Member sessions and context` 增加轮换硬约束（verifier 每 2 个任务轮换、delta 评审/修复/重录交给新成员、每个任务后跑 `session:cost`，任一成员 `avgContextTokens` 或 `contextPressureTokens` 超过 30 万即轮换）；`## Heavy commands` 增加临时 worktree 不得写共享 git 身份、推送前核对作者的约束。
- `docs/plan/v0.4/PLAN.md`：提交工作区已有的 E15 与波次修订（E1–E15、E15 → W3、E4 对比移到 R1、E4/E2 标记已合并）。
- `docs/plan/README.md`：V0.4 索引改为 E1–E15，追加本步记录行。
- 仓库外 AgentTeams profile：`~/dsh-playgroud/dsh-config/agent-teams.patch.yml` 中 `impl-review-parallel`、`impl-review-triangle` 的队长 protocol 改为轮换硬约束（折叠空白后 238 字，≤240），verifier role 改为“验证（2 个任务后由队长轮换）”；`~/.dsh/profiles/web/cordis.patch.yml` 由 apply 脚本同步，同步前备份为 `cordis.patch.yml.bak-sync-20261203-112148`，模板备份为 `agent-teams.patch.yml.bak-e15-20261203-112048`。为压到 240 字，protocol 省掉了 `reviewedTaskId=实现` 与“最终”等词；该契约仍由 [docs/agent-teams.md](../../../agent-teams.md) 的 DAG 小节与工具本身约束。

## 命令与结果

| 命令 | exitCode | 结果 |
|---|---|---|
| `node --test tests/guards/session-cost.test.mjs` | 0 | 4/4 pass；空 id 成员进入 `not-started`，合计仍为 400 tokens |
| `npm run --silent session:cost -- --team v04-w2` | 0 | 7 个会话合计 199,121,348 tokens、822 steps、平均 242,240 tokens/step；`not-started visual-checker` |
| `npm run check` | 0 | 全部检查通过（含 docs 预算、publish-manifest、markdown-links、required-sections） |
| `npm run check:self-test` | 0 | 10 类检查 + 空语料 + 合成反例全部通过 |
| `COVERAGE_JOBS=6 npm run test:coverage` | 0 | 181 个测试文件，6 worker，39.1s；owner map 100.00%（37,356/37,356） |
| `npm run invariant-delta -- --base a4d02ac` | 0 | 0 个受影响不变量；13 个未变的红色项仅报告 |
| `python3 dsh-config/verify-agent-teams-config.py agent-teams.patch.yml` | 0 | 9 个模板，0 处违规，0 条提醒 |
| `python3 dsh-config/apply-agent-teams.py web` | 0 | 已同步；`agent-teams×1`，顶层条目 19，行数变化 +3，生成 profile 备份 |
| `python3 dsh-config/apply-agent-teams.py --check web` | 0 | `✅ web: 语义一致` |
| `dsh --profile web --dump-config` | 0 | 77,807 bytes；stderr 无 error/invalid/unknown/failed |

首次 `dsh --profile web --dump-config` 因沙箱 EPERM 无法写 `~/.dsh/profiles/web/cordis.yml` 而失败；以用户批准的写权限重跑后 exitCode 0。这是环境权限问题，不是配置错误。

## 交付度量

- 完整录制：0 次。降载期（§6.4）不跑 `evidence:record`；本步只改开发脚本、文档与仓库外 profile，没有需要录制的产品通道。
- 运行账本：0 次。本步未使用 `gates`；降载期轻量集按 §6.4 执行。
- 等待方式：无轮询；配置同步与检查均为串行前台执行，没有后台 watch。
- 评审：PR 后由独立 reviewer 在目标 HEAD 出具 `review-verdict:v2`，评审结论与轮次以 PR 评论为准；本记录不预写结论。
- 可合并到合并时长：待用户批准合并后补录。
- 与 §2.1 对比：本步目标是修复 W2 复盘发现的流程缺口，不承诺耗时改善。`--team v04-w2` 的合计 199,121,348 与 [PLAN-V0.4 §7 E15](../PLAN.md) 记录的 W2 实测 199.1M 一致（差 21,348，约 0.0107%，远低于 1% 验收）；[E2](./ENGINEERING_E2_RESULT.md) 的 78.99M 与 [E4](./ENGINEERING_E4_RESULT.md) 的 188.95M 是更早时刻的快照，不是同一口径。本步还首次把 `not-started` 成员与失败区分开。
- `session:cost --team v04-w2` 原始输出（2026-12-03T19:25Z 快照，可直接粘贴）：

```text
session=session-5543a1be-e6a9-40c2-baf1-a2322aefc650 tokens=53921572 steps=170 avgContextTokens=317186 contextPressureTokens=543547
session=0cae7381-c52e-470d-ab4a-e3ddfe38751e tokens=26928547 steps=138 avgContextTokens=195134 contextPressureTokens=371286
session=9313906e-006f-4349-b74a-438bfb876ef0 tokens=56634502 steps=201 avgContextTokens=281764 contextPressureTokens=476719
session=dcef34bb-6b69-43d8-b62d-59d62eed4ee6 tokens=50959113 steps=191 avgContextTokens=266802 contextPressureTokens=497362
session=8414095e-fb15-4b11-9520-ee54a00062a9 tokens=4872699 steps=48 avgContextTokens=101515 contextPressureTokens=173496
session=ae83af09-35ab-4f34-9e98-a4c1f4ac258b tokens=1028782 steps=23 avgContextTokens=44730 contextPressureTokens=59025
session=d9eec8a0-7567-4875-8c3f-90c539ac8f4f tokens=4776133 steps=51 avgContextTokens=93650 contextPressureTokens=123014
not-started visual-checker
total tokens=199121348 steps=822 avgContextTokens=242240 missing=0
```

- 本会话成本快照（提交前复测，2026-12-03T19:26Z）：

```text
session=session-90aac30f-0a02-4045-b8ce-ac0a58e7b71b tokens=17868529 steps=102 avgContextTokens=175182 contextPressureTokens=260910
total tokens=17868529 steps=102 avgContextTokens=175182 missing=0
```

- 成员平均每步上下文：本会话 175,182，低于 §2.1 的 20 万目标；本步不建团队，没有成员会话可对照。

## 未运行项

- `fallow:audit`、`fallow:gate`、`fallow:health`、`evidence:record`、`test:coverage:layered`、`test:browser`、`test:e2e*`、`test:budget`、`verify:negative`、`reproduce`、`transcripts:check`、`typecheck`、`build`、host smoke、`verify:release`：降载期（PLAN-V0.4 §6.4）暂停集，本步未改产品运行路径。PR 的 `Not run` 按同一口径写明。
- 完整 AgentTeams 团队：按计划在主会话串行完成，不建团队；合并后才建 W3 团队。
- `desktop` profile 未同步：`apply-agent-teams.py --check` 显示 desktop 语义不一致，属既有状态，本步只允许同步 web。

## 回滚方式

- 代码与文档：`git revert <E15 合并提交>`；不影响 `src/**`。
- 仓库外 profile：用 `~/.dsh/profiles/web/cordis.patch.yml.bak-sync-20261203-112148` 覆盖 live 文件，或用 `agent-teams.patch.yml.bak-e15-20261203-112048` 恢复模板后重跑 `apply-agent-teams.py web`；重启或重载 dsh 后生效。

## 遗留风险与未核实项

- 队长 protocol 压到 238 字时删除了 `reviewedTaskId=实现` 的提醒；`review` 任务由工具契约强制该字段，规则本体仍在 `docs/agent-teams.md`。如果后续实测队长漏设，应把这条提醒放回并以其他内容换字数。
- 30 万阈值同时看 `avgContextTokens` 与 `contextPressureTokens`（取更严者）；E15 计划文字只说“超过 30 万”，这里的口径写在 `docs/agent-teams.md`，未单独征求确认。
- `desktop` profile 的语义不一致未处理，未核实它是否是有意为之。
