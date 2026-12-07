# E16 结果：R1 前置修订

- 日期：2026-12-03
- 交接：[ENGINEERING_E16_HANDOFF.md](./ENGINEERING_E16_HANDOFF.md)
- 上级计划：[PLAN-V0.4](../PLAN.md) §7 E16
- 分支：`agent/eng-e16-r1-prereq`
- 基线：`main` `7de3ee8`（PR #124 合并后）

本文件只记录实际改动、实际命令与结果；规则以计划与 [docs/agent-teams.md](../../../agent-teams.md) 为准。

## 实际改动

- `tools/gates/graph.mjs`：`e2e-bash` 增加 `after: ['build']`；`coverage-gaps` 增加 `after: ['browser', 'layered']`。前者需要 `lib/`；后者既读 `coverage/layered.json`，又与 `layered` 争用 `coverage/unit.json`、`coverage/client.json` 的身份绑定，必须排在 `layered` 之后。首轮评审的 F1 指出了这条缺失的 `layered` 边。
- `tools/coverage-gaps.mjs`：新增 `emitCoverageGaps`，把渲染后的报告同时写到 stdout 与 `HEAVY_GAP_REPORT`；未设置或为空时只打印。`main` 改为调用该函数，退出码语义不变。
- `.github/workflows/heavy.yml`：重负载聚合步骤传入 `HEAVY_GAP_REPORT: ${{ runner.temp }}/coverage-gaps.txt`；publisher 已有的读取逻辑不变，Heavy Comment 恢复 gap 段。
- `tests/guards/gates-graph.test.mjs`：断言 `coverage-gaps` 的 `after` 含 `browser` 与 `layered`，`e2e-bash` 的 `after` 含 `build`。
- `tests/guards/gates-cli.test.mjs`：`gates heavy --dry-run` 的层顺序断言，含 `coverage-gaps` 在 `layered` 之后。
- `tests/guards/coverage-gaps.test.mjs`：`HEAVY_GAP_REPORT` 有值时文件内容等于 stdout；未设置或空值时注入的写入器不被调用。
- `tests/guards/heavy-workflow.test.mjs`：重负载聚合步骤必须带 `HEAVY_GAP_REPORT`。
- `tools/workflow.json`：`docs-budget` 的 `maxWords` 由 1850 改为 2000，`why` 记录 E12 目录表的余量；`docs/AGENTS.md` 的预算数字同步为 2000。
- `docs/README.md`：新增 `docs/postmortem/` 路由行；V0.4 步骤范围改为 E1–E16。`.agents/skills/README.md` 新增 `failure-triage` 行。
- `docs/agent-teams.md`：轮换改为按上下文与连续性判断，取消 verifier 的固定任务数轮换；同角色新会话沿用 profile 的角色说明、模型、推理强度与工具策略，任务细节只写任务描述；`When to use a team` 的对应句子同步到新规则。
- `docs/plan/v0.4/PLAN.md`、`docs/plan/v0.4/handoff/ENGINEERING_REDUCED_LOAD_HANDOFF.md`：提交工作区已有的 E16 与 R1 修订。
- `docs/plan/README.md`：V0.4 索引改为 E1–E16，追加本步一行。
- 仓库外 `~/dsh-playgroud/dsh-config/agent-teams.patch.yml`：`impl-review-parallel`、`impl-review-triangle` 的队长 protocol 改为按上下文轮换、新成员复用 profile 的角色与模型（折叠空白后 237 字，≤240）；verifier role 改为“验证（按上下文与连续性轮换）”。`~/.dsh/profiles/web/cordis.patch.yml` 由 apply 脚本同步，模板备份为 `agent-teams.patch.yml.bak-e16-20261203-194846`，profile 备份为 `cordis.patch.yml.bak-sync-20261203-194846`。diff 与批准文本见 PR 描述。

## 命令与结果

| 命令 | exitCode | 结果 |
|---|---|---|
| `node --test tests/guards/gates-graph.test.mjs tests/guards/gates-cli.test.mjs tests/guards/coverage-gaps.test.mjs` | 0 | 36/36 pass；两条 `after`（含 `layered`）与 heavy dry-run 层顺序覆盖 |
| `node --test tests/guards/heavy-workflow.test.mjs tests/guards/heavy-gate.test.mjs` | 0 | 24/24 pass；聚合步骤的 `HEAVY_GAP_REPORT` 断言通过 |
| `npm run --silent gates -- heavy --dry-run` | 0 | 9 个 gate；`layer 0: typecheck, build`；`layer 1: host-smoke, e2e, transcripts, browser, e2e-bash`；`layer 2: layered`；`layer 3: coverage-gaps` |
| `npm run check` | 0 | 全部检查通过；`docs-budget` 在 2000 处生效，索引与 skill 可达 |
| `npm run check:self-test` | 0 | 50 negative controls；125 invariant 反例、16 recon、8 release-gate、5 gate-graph |
| `COVERAGE_JOBS=6 npm run test:coverage` | 0 | 182/182 test files，6 worker，37005ms；owner map 100.00%（37,356/37,356）；all src line 99.97% |
| `npm run invariant-delta -- --base 7de3ee8` | 0 | 0 affected invariants；未变的红色项只报告 |
| `python3 dsh-config/verify-agent-teams-config.py agent-teams.patch.yml` | 0 | 9 个模板，0 处违规，0 条提醒 |
| `python3 dsh-config/apply-agent-teams.py web` | 0 | `agent-teams×1`，顶层条目 19，行数变化 +3，生成 profile 备份 |
| `python3 dsh-config/apply-agent-teams.py --check web` | 0 | `✅ web: 语义一致` |
| `npm run --silent session:cost -- --session session-352735e1-0485-47f5-b0cb-4f47e447195d` | 0 | 21,522,641 tokens、130 steps、平均 165,559 tokens/step、pressure 271,855（2026-12-03T19:49Z 快照） |

## 交付度量

- 完整录制：0 次。降载期（§6.4）不跑 `evidence:record`；本步只改观测 gate 顺序、报告路径、文档与仓库外 profile，没有产品通道需要录制。
- 运行账本：0 次。本步未使用 `gates record`；R1 才做第一次录制。
- 等待方式：无轮询；PR 阶段只保留一个后台 `gh pr checks --watch`。
- 评审：首轮独立 reviewer 给出 `needs_revision`，finding F1 为 `coverage-gaps` 缺 `layered` 顺序；修复后由同一 reviewer 在新 HEAD 复核。最终结论以 PR 评论为准，本记录不预写通过。
- 可合并到合并时长：待合并后补录。
- 与 §2.1 对比：本步是 R1 的前置修复，不承诺耗时改善。观测 gate 的并发缺陷（`e2e-bash` 与 `coverage-gaps` 在 fresh heavy 上必红或互相抢绑定）会直接导致 R1 的 Heavy Comment 核对失败；修复后 `e2e-bash` 在 `build` 后、`coverage-gaps` 在 `layered` 后，R1 才能把 gap 段与 gate 结果当证据。
- 本会话成本快照见上表；平均每步 165,559，低于 §2.1 的 20 万目标。

## 未运行项

- `fallow:audit`、`fallow:gate`、`fallow:health`、`evidence:record`、`test:coverage:layered`、`test:browser`、`test:e2e*`、`test:budget`、`verify:negative`、`reproduce`、`transcripts:check`、`typecheck`、`build`、host smoke、`verify:release`：降载期（PLAN-V0.4 §6.4）暂停集，本步未改产品运行路径。PR 的 `Not run` 按同一口径写明。
- 真实 heavy 运行：本步不切换仓库开关、不启用 Heavy；`HEAVY_GAP_REPORT` 的实际写入与 Heavy Comment gap 段由 R1 在 `main` 上验证。
- `dsh --profile web --dump-config`：未运行；`apply-agent-teams.py --check web` 已确认语义一致，且 profile 改动只涉及 `agent-teams` 条目的 protocol/role 文本。
- `desktop` profile 未同步：本步只允许同步 web，`--check desktop` 的既有差异不处理。

## 回滚方式

- 代码与文档：`git revert <E16 合并提交>`；不影响 `src/**`。
- 仓库外 profile：用 `agent-teams.patch.yml.bak-e16-20261203-194846` 恢复模板后重跑 `apply-agent-teams.py web`，或用 `cordis.patch.yml.bak-sync-20261203-194846` 覆盖 live profile；重启或重载 dsh 后生效。

## 遗留风险与未核实项

- `HEAVY_GAP_REPORT` 的写入没有在本机真实 heavy 中执行；单元测试覆盖了有值/空值两条分支，聚合步骤的环境变量由 workflow 守卫固定，但真实 runner 的 `RUNNER_TEMP` 可写性未实测，留给 R1。
- `coverage-gaps` 现在是 `allowFailure` 观测项；如果它的报告写入失败（例如路径不可写），该 gate 会红但不阻塞 heavy，gap 段会退回 `available:false`。这是 publisher 既有的“缺失不阻塞”设计，未改。
- `docs-budget` 从 1850 提到 2000：当前 1847 词，只留 153 词余量；再增长时应先 relocate/condense，而不是继续抬数字。
- 轮换规则改为按上下文与连续性后，队长要在每个任务后跑 `session:cost`；如果实际运行中没有执行，成员可能超过 15 万仍未轮换。该执行纪律已写入 `docs/agent-teams.md`，本步没有团队运行可对照。
- 队长 protocol 的 237 字依赖“视觉核对”替代 `visual-check`；成员名与工具策略仍是 `visual-checker` / `visual-review`，未改。
