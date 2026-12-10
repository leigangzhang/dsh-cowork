# V0.6 交接：R 系列去留、变异测试与迁回前过渡

- 日期：2026-12-09
- 读者：执行 V0.6 的调度会话；派单时把对应的派单卡复制进阶段任务
- 计划：[PLAN-V0.6](../PLAN.md) 拥有范围、步骤、验收与决定点；本文件只给开工时的状态快照、派单顺序与每步的派单卡，不复述计划里的规则
- 派单格式：[阶段模板](../../../../.agents/orchestration/stages/TEMPLATE.md)；回报格式：[调度会话提示词第八节](../../../../.agents/orchestration/dispatcher.md)

## 1. 开工时的状态

| 项 | 值 |
|---|---|
| 项目根 | `/Users/ray/Workspace/dsh-cowork`（执行会话的 cwd 用它，不用 worktree 路径） |
| 本仓库基点 | `main` @ `da901d2`（PR #157，V0.5 C6 收尾） |
| lab | `/Users/ray/Workspace/dsh-cowork-lab`，`main` @ `4cee524`，协议 `1.6.0`，无 `freeze/v0.7` 标签；最后提交 2026-12-06 |
| 不变量 | 14 条：holds 1（`INV-PERF-1`）、violated 11、unverified 2（`INV-SAFE-1`、`INV-NOISE-1`）；13 条 owner 指向暂停的 R 步骤 |
| `verify:release` | 必然失败（critical / high 未 holds，KI-78 无豁免）；本版不发版 |
| 遗留分支 | `origin/agent/redesign-{f2-r1-scenarios,f3-process-hooks,f5-recon-guard,r6-evidence-binding,r7-minify,r8-routing-core,r13-input-delivery}`，基点 `cb2db62`，落后 `main` 289 个提交 |
| Claude 修复克隆 | `.dsh-cowork/claude-wt/{r5,r12,r13-fix,r8-fix,r7-fix,r6-fix,f3-fix,r10}`（gitignored）；`r10` 没有提交 |
| 预评审结论 | claude.ai 项目文档 `claude/wave1-prereviews.md`；执行会话读不到，调度会话派 T2–T5 时把对应段落摘进「输入」 |
| 宿主 | 0.2.1-rc.2（KI-95，floor 与 latest 同一个二进制） |

开工前用只读命令复核这张表：`git -C /Users/ray/Workspace/dsh-cowork rev-parse origin/main`、`git -C /Users/ray/Workspace/dsh-cowork-lab rev-parse HEAD`、`npm run check`。与表不一致时以实际为准，在第一次报告里写出差异。

## 2. 运行方式

- 模式：调度会话 + 执行会话（[agent-teams.md](../../../agent-teams.md)「Dispatcher and execution sessions」）。执行会话标题带 `【执行】`，上下文上限 45 万换对象、50 万硬停；调度会话 30 万 / 40 万。
- 同一时刻只派一个需要 heavy 的录制（T2、T3、T4、T6、M2 的全量运行）；重负载命令都经 `node scripts/dev/heavy-lock.mjs -- <命令>`，`package.json` 里已带锁的脚本直接用。
- X0、X1 在 lab 仓库，用单独的执行会话，与本仓库的步骤并行；X0 由用户先验收 demo、给出 issue 清单后再派修复。lab 不走 PR 评审，调度会话在 X0、X1 各段结束时看证据（`npm run check`、`npm run e2e` 的输出与标签）。
- 完全授权模式（执行会话 `danger-full-access` + approval `never`、调度会话自动合并）只有在 S2 合并后才可以使用；S2 本身用 `workspace-write` / approval `ask`。之后每次切到完全授权都要有用户当次的明确授权，阶段结束切回并由 `permission-log.jsonl` 核对。
- 高敏感步骤（S2、T1、M2、M3a、M3b，以及动到 `tests/e2e/**` 的 T2、T6）合并前要用户明确批准。调度会话把 PR、head 与评审结论交给用户，不代为合并。

## 3. 开工前要用户决定的事

计划 §12 的 D1–D6。D1、D3、D5 已于 2026-12-09 定；D2、D4、D6 在对应步骤开工前再问。

| 编号 | 问题 | 默认 | 阻塞 |
|---|---|---|---|
| D1 | R4 是否被 lab 合并许可取代 | 已定：取代 | — |
| D2 | T5 是否做 | 按落地条件判断 | T5 |
| D3 | 变异测试引擎 | 已定：自有引擎，M1 数字触发切换条件时改 StrykerJS | — |
| D4 | 变异门禁何时阻断 | M3a 合并后，只对不变量归属文件 | M2 |
| D5 | lab 停止加新功能的生效日 | 已定：X0 结束即生效 | — |
| D6 | 第一波 PR、远程分支、本地克隆怎么处理 | 关闭 PR 并留评论、删远程分支、克隆保留到 V0.6 结束 | T1 合并后的仓库外写入 |

## 4. 派单顺序

| 序 | 派单 | 并行 | 合并后才能派的 |
|---|---|---|---|
| 1 | S1；S2 | 并行；合并顺序 S1 → S2 | T1；完全授权模式等 S2 |
| 2 | T1；M1；X0 → X1 改名段（lab） | 三者并行 | T2–T5、M2 |
| 3 | T2、T3、T4、T5 | 并行；合并顺序 T2 → T3 → T5 → T4 | T6（等 T2） |
| 4 | M2；T6 | 并行；合并顺序 M2 → T6 | M3a |
| 5 | M3a → M3b；X1 其余段（含第 7–9 项） | 两条线并行 | X2 |
| 6 | X2 → X3 | 串行 | V0.7 L0 |

一个步骤报告 `blocked` 时，不阻塞与它文件不相交的步骤；阻塞的是依赖它的步骤。

## 5. 参考代码怎么取

执行会话只读参考，不在参考分支上工作：

```sh
# 克隆里的提交（以 r5 为例）
git -C /Users/ray/Workspace/dsh-cowork/.dsh-cowork/claude-wt/r5 log --oneline -5
git -C /Users/ray/Workspace/dsh-cowork/.dsh-cowork/claude-wt/r5 show b5df765 --stat
git -C /Users/ray/Workspace/dsh-cowork/.dsh-cowork/claude-wt/r5 diff cd2dd18 b5df765 -- src tests
# 远程分支
git -C /Users/ray/Workspace/dsh-cowork diff cb2db62 origin/agent/redesign-r8-routing-core -- src tests
```

规则见计划 §4.3：可以照搬测试名称、期望值、负向用例与错误码；证据、文档路径、`invariants.json` 条目、导出基线与覆盖率登记按当前 `main` 重写；PR 描述写取舍。

## 6. 派单卡

每张卡的「预先授权的动作」在下面这条通用授权之上增减；没有列出的动作都不授权。

> 通用授权：在本步的 worktree 内改文件；`git add`、`git commit`、`git push`（只推本步分支）；`gh pr create`、`gh pr edit`、`gh pr checks`、`gh pr view`；运行本卡「完成检查」列出的命令。不授权：合并 PR、改 `main`、force push、改仓库变量、开关或 workflow 设置、安装软件、改 `.env`、写仓库外文件、关闭别的 PR、删除分支。

完成检查里的通用三条每张卡都适用，下面不重复：

- `npm run check` → exit 0。
- PR 已开，`pr-gate` 在当前 head 上为绿。
- 独立评审的 `pass` marker 在当前 head 上（`npm run review:marker -- --base origin/main --verdict pass --model <模型>` 由评审者生成；实现者不写自己的结论）。

### S1. V0.5 收尾与仓库清点

- 目标：一个只改文档与提案文件的 PR 合并，V0.5 的收尾事项清完，T1 需要的四项核对结果写在 PR 描述里。
- 输入：分支 `agent/v06-s1-v05-closeout`，基于 `origin/main`；读计划 §7 S1；读 `.agents/notes/README.md` 的生命周期；读 `docs/KNOWN_ISSUES.md` 中归属写 V0.5 的行。
- 预先授权：通用授权；另允许只读运行 `gh pr view <97–103> --json state,headRefOid,title`。
- 完成检查：
  - `npm run gates -- quick` → exit 0。
  - PR 描述有四段核对结果：第一波 PR 状态表、R6 剩余项结论、`version-management.md` 结论、`coverage-floor-ratchet.md` 的 A3–A5 结论。
  - `ls .agents/notes/proposed/process/2026-11-30-risk-tiered-gates.md` → 不存在。
- 备注：不改代码，不关闭 PR。

### S2. 完全授权模式加固

- 目标：计划 §7 S2 的八项在一个 PR 里合并；每条拒绝与审计检查都有负向用例。
- 输入：分支 `agent/v06-s2-super-mode-hardening`；读计划 §7 S2；`.agents/skills/dispatcher-sessions/SKILL.md`「Permission modes」与「Merge handoff」；`docs/agent-teams.md`；`src/domains/context/execution-policy.ts` 与执行守卫；`src/tools/approval.ts`、`src/domains/context/approvals.ts`；`scripts/orchestration/dsh-orch.mjs` 的 `permission`；`tools/closeout-verify.mjs`、`tools/orchestration-lint.mjs`；`.dsh-cowork/orchestration/v05-run/dispatch-log.md`（只读，作为问题来源）；`docs/KNOWN_ISSUES.md` KI-49 行。
- 运行方式：本会话 `workspace-write` / approval `ask`，不切完全授权。
- 预先授权：通用授权。
- 完成检查：
  - `npm run check:self-test` → exit 0。
  - 负向用例逐条列在 PR 描述：每类被拒命令一条（合并、force push、工作树外 `rm -rf`、读 `.env`、连 inspector / 运行 `dsh-orch`、写 `approvals.json`）；自批审批被拒；收尾检查在缺少切回记录时失败。
  - `npm run gates -- pr --base origin/main` → exit 0。
  - KI-49 行写 29 个工具、21433 B。
- 备注：高敏感，合并前用户批准。

### T1. R 系列去留与不变量改归属

- 目标：去留决策记录、owner 新格式与守卫、`invariants.json` 改归属、提案移动在一个 PR 里合并。
- 输入：分支 `agent/v06-t1-redesign-disposition`；读计划 §2.2、§4.1、§4.2、§7 T1；S1 PR 描述的四段核对结果；D1 已定（取代，见计划 §12）；`tools/invariant-rules.mjs` 的 `OWNER` 与 `ownerList`；`tools/invariant-catalog-selftest.mjs` 的反例写法。
- 预先授权：通用授权。仓库外写入（关闭 PR #97–#103 并留评论、删除远程分支）只在 PR 合并后、且用户按 D6 明确同意后，由调度会话另派一次，不在本卡内。
- 完成检查：
  - `npm run check:self-test` → exit 0，且新增的两个反例都在输出里。
  - `npm run invariant-delta -- --base origin/main` → 只有 owner 变化，无 holds 回退、无证据丢失。
  - `npm run gates -- pr --base origin/main` → exit 0。
  - `grep -rn '"R[0-9]' tests/acceptance/invariants.json` → 没有 owner 命中。
- 备注：高敏感（`tools/**`），合并前用户批准。

### T2. R5 跨进程合并锁

- 目标：合并改用跨进程文件锁，两个真实子进程的并发测试从红到绿，KI-26 关闭或改写，PR 合并。
- 输入：分支 `agent/v06-t2-merge-lock`；读计划 §7 T2；参考克隆 `r5` @ `b5df765`（基点 `cd2dd18`）；预评审摘录：`wave1-prereviews.md` 的「R5 merge lock」整段（调度会话粘贴）；`src/tools/isolation.ts` 的 `serializeMerge` 与调用方；`src/store/atomic-json.ts` 的锁用法。
- 预先授权：通用授权；允许运行 `npm run test:e2e`（若本步改动 `tests/e2e/**`）。
- 完成检查：
  - `npm run gates -- pr --base origin/main` → exit 0。
  - PR 描述有红→绿记录：新测试在旧代码上失败的输出片段。
  - `merge-cross-process` 的结果写明 passing 或 blocked 及理由；`INV-SAFE-1` 的计算状态如实写出。
  - 动了 `tests/e2e/**` 时：`npm run test:e2e` → exit 0，且标为高敏感等待批准。
- 备注：`INV-SAFE-1` 做不到 holds 时不改写成 holds。

### T3. R8 路由阶段 1

- 目标：最近一次路由复用被删除、焦点改为加分、新建主题必须带画像，四条路由复现消失，PR 合并。
- 输入：分支 `agent/v06-t3-routing-stage1`；读计划 §7 T3；参考克隆 `r8-fix` @ `66f6a7e`（`c1e744e` + 修复，基点 `cb2db62`）；预评审摘录：`wave1-prereviews.md` 的「#101 R8 stage 1a」；`docs/subsystems/routing.md`；`.agents/notes/implemented/architecture/2026-11-30-routing-delivery-rules.md`。
- 预先授权：通用授权；允许 `npm run transcripts:record -- --decision <本步记录路径> --reason <一句话>`；允许 `npm run test:e2e:live`（key 存在时）。
- 完成检查：
  - `npm run gates -- pr --base origin/main` → exit 0。
  - `npm run transcripts:check` → exit 0（录制后）。
  - `npm run test:e2e:live` → exit 0；没有 key 时写 `Not run: 缺 DEEPSEEK_API_KEY`，对应检查标 `blocked`。
  - `invariants.json` 中四条复现（`route-last-route-fallback`、`route-last-route-misroute`、`route-title`、`route-created-topic-profile`）已删除，同名检查为 passing 并带负向控制。
- 备注：「先判断后投递」不在本步。

### T4. R12 能力清单阶段 1a

- 目标：能力表、承诺守卫、master 状态段与上报去重合并，`INV-COMM-1` 的复现消失。
- 输入：分支 `agent/v06-t4-capabilities`；读计划 §7 T4；参考克隆 `r12` @ `ea62ea3`（基点 `dd5eb4f`）；预评审摘录：`wave1-prereviews.md` 的「R12 stage 1a」；当前 `src/platform/presets.ts`、`src/platform/memory-prompt.ts`、`tests/guards/tool-schema-budget.test.mjs`；T3 合并后的 `main`（合并顺序在 T3 之后，开工可以更早，推送前合入最新 `main`）。
- 预先授权：通用授权；`transcripts:record` 与 `test:e2e:live` 同 T3；允许按 KI-49 的规则提高工具 schema 上限并写理由。
- 完成检查：
  - `npm run gates -- pr --base origin/main` → exit 0。
  - `npm run transcripts:check` → exit 0。
  - `npm run test:budget` → `progress-rows-per-delivery` 为 1。
  - live 同 T3。
- 备注：`mergeToMain` 在本步为 false，T6 改为 true。

### T5. R13 讨论串回复（条件步骤）

- 目标：先判断落地条件；满足时回复 id 归一与 seam 测试合并，不满足时报告 `blocked` 并给出 T1 记录的改判文字。
- 输入：分支 `agent/v06-t5-thread-reply`；读计划 §7 T5；参考分支 `origin/agent/redesign-r13-input-delivery` @ `8d89b96` 与克隆 `r13-fix` @ `fd66750`；预评审摘录：`wave1-prereviews.md` 的「#102 R13 stage 1」；D2 的答复。
- 预先授权：通用授权。
- 完成检查：
  - 落地时：`npm run gates -- pr --base origin/main` → exit 0；`artifact-reply-in-thread` 的 seam 检查为 passing 并带负向控制。
  - 不落地时：报告写出超出的文件或工作量，并附一段可直接放进 T1 记录的改判文字。

### T6. R9 阶段 1：合并到 main 与首提交基线

- 目标：允许在前置条件下合并到 `main`，首提交可以请求评审，`merge-on-main` 在 default 环境的 keyless E2E 为 passing。
- 输入：分支 `agent/v06-t6-merge-to-main`，基于 T2 合并后的 `main`；读计划 §7 T6；`.agents/notes/implemented/architecture/2026-11-30-topic-branch-merge-to-main.md` 第 4 条；lab `src/core/merge-flow.ts`、`src/core/merge-permit.ts`（只读，对照前置条件）；`tests/acceptance/reproductions/` 中 `merge-on-main`、`review-initial-commit` 的复现。
- 预先授权：通用授权；允许运行 `npm run test:e2e`；允许把 T4 的 `mergeToMain` 改为 true 并重录 transcripts。
- 完成检查：
  - `npm run gates -- pr --base origin/main` → exit 0。
  - `npm run test:e2e` → exit 0，`merge-on-main` 为 passing。
  - `npm run reproduce` → 四条复现已删除，`review-shared-tree` 仍复现。
  - 标为高敏感（`tests/e2e/**`），等待用户批准。

### M1. 变异测试方案与探针

- 目标：两种引擎在 `src/domains/routing/` 上的对比数字与决策记录（proposed）合并。
- 输入：分支 `agent/v06-m1-mutation-probe`；读计划 §4.4、§7 M1；`scripts/evidence/negative-controls.mjs`、`tests/acceptance/negative/support.mjs`（复制树机制）；`tests/support/ts-hook.mjs`（TS 加载方式）。
- 预先授权：通用授权；允许在会话临时目录（仓库外、`$TMPDIR` 下）安装 StrykerJS 做探针，不改 `package.json`。
- 完成检查：
  - 决策记录含变异数、总时长、存活数、等价比例、外推全量时长，两种方案各一组。
  - `npm run gates -- quick` → exit 0。
- 备注：探针代码不入库；D3 已定为自有引擎，只有数字触发切换条件时才报告给用户改选。

### M2. 变异测试运行器与门禁

- 目标：`npm run test:mutation`、门禁图 `mutation` 通道（只报告）、基线文件与自测反例合并，第一次全量运行的摘要写在 PR 里。
- 输入：分支 `agent/v06-m2-mutation-runner`；读计划 §4.4、§7 M2；M1 记录与 D4 的答复（D3 已定为自有引擎）；`tools/gates/graph.mjs`、`tools/workflow.json`、`.github/workflows/heavy-nightly.yml`；E8 棘轮记录。
- 预先授权：通用授权；若 D3 选 StrykerJS，允许 `npm install --save-dev` 该依赖并更新锁文件。
- 完成检查：
  - `npm run check:self-test` → exit 0，两个新反例在输出里。
  - `npm run test:mutation -- --files 'src/domains/routing/**'` → exit 0，账本写出。
  - `npm run test:mutation` 全量 → 摘要（变异数、各结果计数、时长）写进 PR 描述。
  - `npm run gates -- pr --base origin/main` → exit 0。
- 备注：高敏感（`tools/**`、`.github/**`、`docs/testing.md`），合并前用户批准。

### M3a. 存活变异处理：高风险 domain

- 目标：T2–T6 全部合并后的全量基线；`isolation`、`review`、`routing`、`requests` 与 `store` 的存活变异全部处理；不变量归属文件清单与门禁转阻断合并。
- 输入：分支 `agent/v06-m3a-mutation-core`，基于 T2–T6 与 M2 都合并后的 `main`；读计划 §4.4、§7 M3a；M2 的全量账本。
- 预先授权：通用授权。
- 完成检查：
  - `npm run test:mutation -- --files 'src/domains/{isolation,review,routing,requests}/**' --files 'src/store/**'` → 无未处理存活变异；等价登记数量写进 PR 描述。
  - `npm run test:coverage` → exit 0（新测试不降低覆盖）。
  - `npm run gates -- pr --base origin/main` → exit 0。
- 备注：高敏感（基线文件在 `tools/**`），合并前用户批准。

### M3b. 存活变异处理：其余 domain

- 目标：其余 domain 的存活变异全部处理，§4.4 范围内无未处理存活变异。
- 输入：分支 `agent/v06-m3b-mutation-rest`，基于 M3a 合并后的 `main`；读计划 §7 M3b；M3a 合并后的基线文件。
- 预先授权：通用授权。
- 完成检查：
  - `npm run test:mutation` 全量 → 无未处理存活变异，分数不低于基线下限。
  - `npm run test:coverage` → exit 0。
  - `npm run gates -- pr --base origin/main` → exit 0。
- 备注：高敏感，合并前用户批准。

### X0. lab 验收与问题收集

- 目标：用户验收 lab demo 后提出的后端 issue 全部在 lab 修复关闭，lab 全绿。
- 输入：lab 仓库 `/Users/ray/Workspace/dsh-cowork-lab`，`main` @ `4cee524`；用户给出的 issue 清单（原文）；lab `docs/super-agent-handoff.md`、`docs/protocol.md`。用户还没给清单时不派修复。
- 预先授权：在 lab 仓库内改文件、提交并推 lab `main`（lab 的轻流程），只做清单内的 issue。不授权：改本仓库、改 lab 的 CI 设置、做清单外的新功能。
- 完成检查：
  - 每个 issue 有关闭证据（提交号与对应用例或截图）。
  - lab `npm run check` → exit 0；`npm run e2e` → exit 0。
- 备注：X0 结束即停止 lab 新功能（D5）。

### X1. lab 冻结前整改

- 目标：lab 打上 `freeze/v0.7` 标签，满足计划 §4.5 的九项；分改名段与其余段两次派单。
- 输入：lab 仓库，X0 结束时的 `main`；读计划 §4.5；V0.7 计划 §4.1–§4.3 与 L0 第 2 部分；lab `docs/super-agent-handoff.md`、`docs/protocol.md`。第 7 项等 M2 合并后再做。
- 预先授权：在 lab 仓库内改文件、提交并推 lab `main`（lab 的轻流程）；改名段允许 `npm run e2e:update` 重生成截图基线；创建并推送 `freeze/v0.7` 标签（第 9 项完成后）。不授权：改本仓库、改 lab 的 CI 设置。
- 完成检查（改名段）：
  - `src/protocol/panel.ts` 的 `PROTOCOL_VERSION` 为 `2.0.0`；lab `npm run check`、`npm run e2e` → exit 0；更新的基线数量写进报告。
- 完成检查（其余段）：
  - lab `npm run check` → exit 0；`npm run e2e` → exit 0。
  - 覆盖率报告：`src/core`、`src/protocol` 行覆盖 100%。
  - 第 7 项的变异运行摘要；第 8 项的接口对照结论。
  - `git -C /Users/ray/Workspace/dsh-cowork-lab tag -l 'freeze/v0.7'` → 存在。

### X2. V0.7 计划修订

- 目标：PLAN-V0.7 按 V0.6 计划 §7 X2 的八项修订合并。
- 输入：分支 `agent/v06-x2-v07-revision`；读计划 §7 X2；T1 决策记录；X1 的冻结标签与重计的数字；M2 的门禁名。
- 预先授权：通用授权。
- 完成检查：
  - `npm run gates -- quick` → exit 0。
  - `grep -n '尚未成文' docs/plan/v0.7/PLAN.md` → 无结果。
  - V0.7 每个承接 R 要求的 L 步骤都能在 T1 记录里找到对应行。

### X3. V0.6 验收与交接

- 目标：V0.6 收尾记录通过校验，plan README 切到 V0.7，V0.7 §6.1 逐条成立。
- 输入：分支 `agent/v06-x3-closeout`；读计划 §3、§10；修订后的 V0.7 §6.1。
- 预先授权：通用授权；允许运行计划 §10 的全部命令。
- 完成检查：
  - `npm run closeout:record` 写出记录；`node tools/closeout-verify.mjs --record <path> --head <sha>` → exit 0。
  - 计划 §10 的每条命令有 exit code；`verify:release` 的失败项逐条列出并对应到 V0.7 的 owner。
  - V0.7 §6.1 每条写「成立」或「不成立 + 原因」；有不成立的就停，不开 V0.7。

## 7. 停止条件

除调度会话提示词第九节外，本版另有：

- 任一 T 步骤发现参考代码依赖的前提在当前 `main` 上已不成立（例如函数已被 V0.5 重写），先报告，由调度会话决定按计划 §11 改判，不在执行会话里扩大范围。
- `invariant-delta` 报 holds 回退或证据丢失。
- 变异全量运行超过 2 小时，或机器负载使其他 heavy 运行排队超过 30 分钟。
- lab 在 D5 生效后出现计划 §4.5 以外的提交。
