# V0.6 交接：R 系列去留、变异测试与迁回前过渡

- 日期：2026-12-09；2026-12-10 追加 M4、M5、M3c 的状态（§8）与派单卡；2026-12-11 加 §9（迁回会失效的变异投入），按它修订 M3c、M3b、X2 卡；2026-12-12 追加 M6、M7 的起点（§10）与派单卡
- 读者：执行 V0.6 的调度会话；派单时把对应的派单卡复制进阶段任务
- 计划：[PLAN-V0.6](../PLAN.md) 拥有范围、步骤、验收与决定点；本文件只给开工时的状态快照、派单顺序与每步的派单卡，不复述计划里的规则
- 派单格式：[阶段模板](../../../../.agents/skills/dispatcher-sessions/assets/stages/TEMPLATE.md)；回报格式：[调度会话提示词第八节](../../../../.agents/skills/dispatcher-sessions/assets/dispatcher.md)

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
- 高敏感步骤（S2、T1、M2、M3a、M3b、M6、M7，以及动到 `tests/e2e/**` 的 T2、T6）合并前要用户明确批准。调度会话把 PR、head 与评审结论交给用户，不代为合并。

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
| 5 | M3a → M4 → M5 → M3c 收尾 ‖ M6 → M3b ‖ M7；X1 其余段（含第 7–9 项） | M3c 收尾与 M6 并行，M3b 与 M7 并行；合并顺序 M3c → M6 → M3b，M7 在 M6 之后 | X2 |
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

### M4. 测试文档重构

- 目标：PR #169 合并。`docs/testing.md` 只留通用规则，验证契约在 `tests/acceptance.md`，变异规则在 `tests/mutation.md`；不改任何规则。
- 输入：分支 `agent/testing-docs-layout`，head `a5b4886`，基于 `a16755e`；读计划 §7「M4、M5、M3c」；PR 描述的「Test design」（逐句比对，剩 7 处有意差异）。
- 预先授权：通用授权；只在评审 finding 需要时改这个分支。
- 完成检查：
  - `npm run check:self-test`、`npm run check:clean` → exit 0。
  - `npm run gates -- pr --base origin/main` → exit 0（改了 `tools/workflow.json` 与 `tests/**`，不属于 docs-only）。
  - CI 的 `unit`、`code-health`、`pr-gate`、`pre-merge` 与 head 绑定的 `heavy-gate` 为绿，`gate-artifact` 为绿。
- 评审重点：旧 `docs/testing.md` 的每句话是否都在新位置；`tests/<lane>.md` 这一位置、三个预算调整是否成立。
- 备注：高敏感（`tools/**`），合并前用户批准；`gh pr merge --merge`。

### M5. 变异判定标准与工具

- 目标：PR #170 合并。timeout 复核、按改动门禁的棘轮、等价类别、`--floors-from`、`test-gaps` 技能与决策记录 N6-9 生效。
- 输入：分支 `agent/mutation-standard`，head `f04187e`（含 M4 的提交）；读计划 §4.4 的 2026-12-10 修订与 §7「M4、M5、M3c」；`tests/mutation.md`；决策记录 `.agents/notes/implemented/testing/2026-12-10-mutation-timeout-recheck-and-equivalence-standard.md`；PR 描述的「Not run」与「Evidence」。
- 预先授权：通用授权；`gh pr ready 170`；heavy 锁内的定向变异运行。
- 完成检查：
  - `npm run check:self-test` → exit 0，输出含 4 条 `mutation:` 反例；`npm run check:clean` → exit 0。
  - `npm run gates -- pr --base origin/main` → exit 0。这是 `mutation` 门禁里对 base 的棘轮第一次真实运行，155 条 `unclassified` 应被接受。
  - `npm run test:mutation -- --files 'src/store/schema.ts' --files 'src/store/inbox.ts'`（默认参数，开跑前确认 `/tmp/dsh-cowork-heavy.lock` 不存在）→ exit 0；报告时长、`summary.rechecked`、复核后的 killed / timeout / survived、两个文件的分数与下限。接着 `npm run test:mutation -- --floors-from <该账本>`（不带 `--write`），输出贴进 PR。
  - CI 与 head 绑定的 `heavy-gate` 为绿，`gate-artifact` 为绿。
- 评审重点：`recheckTimeouts` 与 `classifyScope`；`ratchetProblems` 的新登记规则；基线迁移只加了 `category`；`tests/mutation.md` 的类别与不接受的理由；决策记录的数字能否从账本复算。评审按 `test-gaps` 与 `code-review` 的变异条目执行。
- 备注：M4 先合并；M4 以 `--merge` 合并后本 PR 的 head 不变，不需要 rebase，评审仍有效；若要解决冲突，head 变了就重新评审。定向运行若有文件低于下限，停下报告，补测试或例外放到 M3c，不在本 PR 下调。高敏感，合并前用户批准。

### M3c. M3a 范围按新标准复核

- 目标：M3a 范围（`isolation`、`review`、`routing`、`requests`、`store`）满足 `tests/mutation.md` 的完成判定。
- 输入：分支 `agent/v06-m3c-mutation-audit`，基于 M5 合并后的 `main`；读计划 §7「M4、M5、M3c」、`tests/mutation.md`、`test-gaps` 技能、N6-9；M3a 报告的两项非阻断缺口；账本 `2026-12-11T00-55-08Z` 与 `2026-12-10T22-01-35Z`（在 `.dsh-cowork/worktrees/v06-m3a/.dsh-cowork/mutation/`）。
- 预先授权：通用授权；heavy 锁内的变异运行。
- 完成检查：
  - 155 条 `unclassified` 中，退役候选文件（§9：`store/inbox.ts` 2 条、`store/request-store.ts` 16 条、`store/artifact-store.ts` 10 条、`store/artifact-schema.ts` 3 条，共 31 条，按 `main` @ `4a8a108` 的基线计）保持 `unclassified`，PR 里写一句保留原因「V0.7 L14 退役候选」即可，不逐条归类。其余 124 条逐条处理：归入三类之一并补足理由，或删除登记并改为补测试或 `test-debt` 例外；`grep -c '"category": "unclassified"' tools/mutation-baseline.json` → 31，否则逐条写明保留原因。
  - 最终 head 上默认参数运行 M3a 范围（`--files` 分五个参数）→ exit 0，`summary.rechecked` 等于首轮 timeout 数；报告时长。退役候选以外的文件 `survived = 0`；退役候选文件的存活变异不补测试，PR 里单列数量；下限因此低于现有值时用 `test-debt` 例外（`exitWhen`：V0.7 L14 删除该文件）。
  - `npm run test:mutation -- --floors-from <最终账本> --write`；`git diff tools/mutation-baseline.json` 只有上调或新增，否则有匹配的 `floorExceptions`。
  - `npm run test:coverage`、`npm run gates -- pr --base origin/main` → exit 0。
- 评审重点：抽样亲手应用被新测试针对的变异，确认测试失败；逐条读新类别的理由；`reviewedBy` 只由评审者填写。
- 备注：高敏感（基线）；与 M3b 都改基线文件，串行 M3c → M3b；全量运行（含复核）可能超过 3 小时，见 §7。

### M3b. 存活变异处理：其余 domain

- 目标：`context`、`memory`、`notices`、`topic` 的存活变异全部处理，判定标准按 `tests/mutation.md`。`artifact` 是退役候选（§9），只测量并由账本生成下限，存活变异不补测试、不登记等价，PR 里单列数量。
- 输入：分支 `agent/v06-m3b-mutation-rest`，基于 M3c 合并后的 `main`（§8 里基于 `a16755e` 的旧工作树作废）；读计划 §7 M3b、`tests/mutation.md`、`test-gaps` 技能；M3c 合并后的基线文件。
- 预先授权：通用授权。
- 完成检查：
  - `npm run test:mutation -- --files 'src/domains/context/**' --files 'src/domains/memory/**' --files 'src/domains/notices/**' --files 'src/domains/topic/**' --files 'src/domains/artifact/**'` → timeout 已复核；`artifact` 以外无未处理存活变异；分数不低于基线下限。不再跑默认范围全量：M3a 范围的下限由 M3c 的最终账本给出，本步没有改那些文件。
  - 下限由 `--floors-from <最终账本> --write` 生成；新等价登记都有 `unclassified` 以外的类别，`reviewedBy` 是独立评审者。
  - `npm run test:coverage` → exit 0。
  - `npm run gates -- pr --base origin/main` → exit 0。
- 备注：高敏感，合并前用户批准。

### M6. 变异引擎缓存、续跑与分片

- 目标：[设计记录](../design/mutation/incremental-and-sharding.md) §4 落地：逐变异结果缓存、按测试的选择缓存、自限时与续跑、`plan` / `--shard` / `merge`、两机缓存同步、子进程并发与首轮超时定标。不改 CI，不改 `tools/mutation-baseline.json` 的数值。
- 输入：分支 `agent/v06-m6-mutation-cache`，基于当前 `main`；读设计记录 §2–§4、`tests/mutation.md`、M1 决策记录与 N6-9；M3c 账本 `2026-12-11T12-56-05Z`（`.dsh-cowork/worktrees/v06-m3c/.dsh-cowork/mutation/`）作为分片耗时与冷跑对照。
- 预先授权：通用授权；heavy 锁内的变异运行；读写两台机器的 `~/.cache/dsh-cowork/mutation/`；经 SSH 在 macbook 上运行本卡的验收命令。定标运行只在 PST 02:00–06:00。
- 完成检查：
  - 同一 commit 先冷跑（`--no-cache-read`）、再热跑，逐键状态一致，热跑执行数为 0；两份账本的 run id 与执行数写进 PR。
  - 改一个源文件后热跑，只执行受影响的文件；PR 附执行清单。
  - 冷跑中途 `kill -9`，同一 sha 再跑一次能完成，结果与一次冷跑逐键一致。
  - 4 片 `--shard` 加 `merge` 与单进程全量逐键一致；缺一片时 `merge` 非零退出。
  - `mutation:cache sync` 之后，另一台机器热跑执行数为 0。
  - `--floors-from` 拒绝含 `source: cache` 的账本；`--deadline-*` 到点以退出码 3 结束并写部分账本。
  - 定标表：两台机器各自 c = 4 / 6 / 8 / 10 在 requests 与 store 上的总数、首轮 timeout 数、复核后 timeout 数、逐文件分数，以及选定的默认值。
  - `npm run check:self-test`、`npm run test:mutation:coverage`（引擎 100% 行覆盖）、`npm run fallow:audit -- --base origin/main`、`npm run gates -- pr --base origin/main` → exit 0。
- 评审重点：缓存键是否漏了测试会用到的输入（`tools/mutation-inputs.json`）；只缓存复核后的最终状态；ordinal 与 merge 的“恰好一次”；首轮超时自适应不改变复核规则；探针项只在逐键一致时启用。
- 备注：高敏感（`tools/**`），合并前用户批准。`.dsh-cowork/orchestration/v06-w2-w4/mutation-chunks.mjs` 在本步之后不再使用。

### M7. 两机 nightly 与 PR 增量门禁

- 前提（用户完成）：macbook 已按设计记录 §5.3 注册为带 `mutation` 标签的 self-hosted runner，mac-mini 的 runner 也带 `mutation` 标签；两机定时唤醒；两机之间免密 SSH。
- 目标：设计记录 §5 落地。`mutation-nightly.yml` 在两台机器上分片冷全量（cron `5 10 * * *`，deadline 本地 05:45）；heavy-nightly 移出 PST 02:00–06:00；`mutation-full` 由新 workflow 执行；`mutation`（按改动）在 heavy 通道带缓存运行的接线就绪；`docs/heavy-run.md` 写唤醒与 runner 维护步骤；`tests/mutation.md` 门禁状态段同步。`MUTATION_GATES_ENABLED` 保持 `false`，重开是 M3b 之后的 D9。
- 输入：分支 `agent/v06-m7-mutation-nightly`，基于 M6（与 M3b，若已合并）之后的 `main`；读设计记录 §5、`.github/workflows/heavy-nightly.yml`、`tools/gates/graph.mjs`、`docs/heavy-run.md`。
- 预先授权：通用授权；`gh workflow run mutation-nightly.yml --ref <本步分支>`；`gh run view`、`gh run rerun --failed`。
- 完成检查：
  - 手动触发一次：两台机器各领到分片；`merge` 产出完整账本；collect 推送孤立分支 `baseline/mutation` 并按结果开或关工单。
  - 连续 3 晚在本地 05:45 前完成，PR 附每晚两机墙钟与分片分布；有一晚 macbook 离线时，mac-mini 独自完成，或按 deadline 产出部分账本并开工单。
  - 缓存核对的漂移数为 0；不为 0 时逐条写原因与对应的输入登记。
  - `npm run gates -- nightly --dry-run` 不再列出 `mutation-full`；临时把开关改为 `true` 时 `-- pr --dry-run` 列出带缓存的 `mutation`，改回后 `cmp` 一致。
  - `npm run check:self-test` → exit 0。
- 评审重点：workflow 只由 `schedule` 与 `workflow_dispatch` 触发，fork PR 不会在 self-hosted 上运行；收口 job `if: always()`；孤立分支只由 collect 写；heavy-nightly 的新时间不与窗口重叠。
- 备注：高敏感（`.github/**`、`tools/gates/**`），合并前用户批准。与 M3b 文件不相交，可以并行。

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

- 目标：PLAN-V0.7 按 V0.6 计划 §7 X2 的八项修订合并，另加 §9.3 一项。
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
- 变异全量运行（含 timeout 复核）超过 4 小时，或机器负载使其他 heavy 运行排队超过 30 分钟。
- M7 之后，变异 nightly 连续两晚在本地 05:45 前没有完成。M3a 的全范围运行已约 2.5 小时，复核再加时长，原 2 小时上限于 2026-12-10 放宽（N6-9）。
- lab 在 D5 生效后出现计划 §4.5 以外的提交。

## 8. 2026-12-10 追加步骤的起点

| 项 | 值 |
|---|---|
| `main` | `a16755e`（PR #168，M3a 合并） |
| M4 | PR #169，`agent/testing-docs-layout` @ `a5b4886`，工作树 `.dsh-cowork/worktrees/testing-docs` |
| M5 | PR #170（draft），`agent/mutation-standard` @ `f04187e`，工作树 `.dsh-cowork/worktrees/mutation-std` |
| 已运行 | 在 Linux、Node 22.23.5 的工作树副本上：两者 `npm run check`、`check:self-test` exit 0；M5 另有 `typecheck` exit 0、`tests/guards/mutation.test.mjs` 40/40 |
| 未运行 | 两者的 `gates -- pr`、`check:clean`、CI 与 heavy 结果、独立评审；M5 的定向变异运行 |
| M3b | 工作树 `.dsh-cowork/worktrees/v06-m3b` 基于 `a16755e`，未派单；`.dsh-cowork/orchestration/v06-w2-w4/M3b-task.md` 按旧标准写成，派单前按本文件的 M3b 卡重写 |
| 调度 | W4 调度会话 `session-55ec624b-…` 于 2026-12-10 20:14 由用户暂停 |

这几个工作树是在 Linux VM 里创建、再改回 Mac 路径的；不要在 VM 里运行 `git worktree prune`。开工前用 `git -C /Users/ray/Workspace/dsh-cowork worktree list` 与 `gh pr view 169 170 --json headRefOid,isDraft` 复核这张表。

## 9. 迁回会失效的变异投入（2026-12-11）

依据计划 §4.4 的 2026-12-11 修订：V0.7 L14 会删除的文件，在 V0.6 不为它补测试或归类等价。

### 9.1 退役候选

| 文件 | 依据 |
|---|---|
| `src/domains/artifact/**` | V0.7 §6.3 的 L14 行点名；L5 的 `document` 取代同一能力 |
| `src/store/inbox.ts`、`src/store/request-store.ts` | V0.7 §6.3 的 L14 行点名；§4.3 lab 收件箱取代 `request inbox` |
| `src/store/artifact-store.ts`、`src/store/artifact-schema.ts` | `artifact` 的存储；L14 迁移 artifacts 数据后随 `artifact` 删除（按 D1 推定） |

其余文件（含 `src/domains/requests/**`、`src/store/migration.ts`）不是退役候选，按 `tests/mutation.md` 照常处理。V0.7 L0 的迁回决策记录若增删退役文件，以它为准并回改本表。

### 9.2 对退役候选的做法

- 照常测量并由账本生成下限，让 L14 之前的回退仍被 `mutation-full` 发现；测量顺带在 M3c、M3b 的运行里完成，不单独跑全量。
- 不补新测试，不把 `unclassified` 登记重新归类，存活变异留着，PR 里单列数量。账本使下限低于现有值时，用 `test-debt` 例外下调，`exitWhen` 写「V0.7 L14 删除该文件」。
- 已在 `invariantOwnerFiles` 里的仍受按改动门禁约束：L14 之前改这些文件的 PR 照常处理改动行上的存活变异。

### 9.3 X2 的增项：V0.7 的变异测试规则

X2 在 V0.7 计划里新增「变异测试」一节，写清迁回期间的三条规则：

1. **迁入代码当步定下限。** L4、L5、L6 在同一 PR 里对新目录跑 `--files` 全量（含复核），处理存活变异后用 `--floors-from --write` 生成下限；新 high 不变量的归属文件加进 `invariantOwnerFiles`。没有下限的文件不会让 `mutation-full` 变红（`mutationGateProblems` 只比较已有下限），不这样做迁入代码实际只报告。
2. **删除与改名写明下限去向。** `ratchetProblems` 跳过已不存在的文件，删除或改名会让下限静默消失。改名时把下限与等价登记的 `file` 改到新路径（`fingerprint` 不含路径，仍有效）；L14 的 PR 附下限退役表。需要时另开高敏感 PR，给基线加 `retiredFloors` 并让棘轮检查它。
3. **全量运行分片。** lab `src/core` 与现有 domain + store 同一量级，迁入后全量时长约翻倍；`mutation-full` 按目录分片或轮转。`tests/mutation.md`「账本必须是全量范围」改为「目标范围的全量运行」，与 `floorsFromLedger` 只拒绝按改动账本的实现一致。

## 10. 2026-12-12 追加步骤的起点

| 项 | 值 |
|---|---|
| `main` | `461f329`（PR #173 合并后；变异门禁默认关闭） |
| 变异门禁 | `MUTATION_GATES_ENABLED = false`；重开由 M7 与 D9 决定 |
| M3c | 已合并（PR #173，head `f9c3b67` 收尾）；账本 `2026-12-11T12-56-05Z`（4,301 个变异，217.9 分钟，首轮 timeout 537 全部复核，34 个仍为 timeout，4 个存活） |
| M6 | PR #175，分支 `agent/v06-m6-mutation-cache`，已 rebase 到 `461f329`；#173 先合并，本节编号保持 §10 |
| macbook runner | 未确认是否注册；M7 的前提，按设计记录 §5.3 由用户完成 |
| heavy-nightly | cron `27 9 * * *`（UTC），上限 240 分钟，会延伸进 PST 02:00–06:00 窗口；M7 移开 |
| 夜间窗口 | PST 02:00–06:00 两机空闲（用户 2026-12-12 确认）；窗口内不派需要 heavy 的任务 |

开工前复核：`git -C /Users/ray/Workspace/dsh-cowork rev-parse origin/main`、`gh pr view 173 --json state,headRefOid`，以及 GitHub 仓库 Settings → Actions → Runners 里两台机器的标签。


