# V0.4 降载期交接：W1 复盘与操作步骤

本记录服务于 [PLAN-V0.4](../PLAN-V0.4.md) §2.2、§6.4：前半部分是 W1 团队的实测数据，后半部分是降载期各检查点的操作步骤与命令。步骤、波次与完成标准仍由计划拥有；本记录只保存数据与可直接执行的命令。

## W1 实测

W1（会话 `b7ac9c48`，2026-12-03 03:30–06:45）用 AgentTeams（`impl-review-triangle`）并行交付 E1、E8、E3，产出三个 PR：#113（E1，+295/−7）、#114（E8，+1099/−111）、#115（E3，+3489/−921），均已合并；#114、#115 由用户以 bypass 合并（07:04 前后，`main` = `c015086`）。成本远超预期：

| 会话 | 承担 | token（含缓存读） | 步数 | 平均每步上下文 | 结束时上下文 |
|---|---|---|---|---|---|
| 队长 | 编排 27 个任务 | 65.1M | 200 | 33 万 | 48 万 |
| implementer-c | E3，7 个任务 | 125.4M | 315 | 40 万 | 63 万 |
| implementer-b | E8，6 个任务 | 56.4M | 240 | 24 万 | 38 万 |
| verifier | 7 个验证任务 | 32.6M | 164 | 20 万 | 34 万 |
| reviewer（pro） | 7 个评审任务 | 24.6M | 119 | 21 万 | 33 万 |
| implementer | E1，3 个任务 | 22.6M | 127 | 18 万 | 27 万 |
| 合计 | | 326.7M | 1165 | | |

数据来自会话投影缓存的 `tokenUsage`、`sessionStats` 与 `contextPressure`；99% 是缓存读，未缓存输入 2.2M，输出 1.1M。

1. **成本 ≈ 步数 × 当时的上下文**。成员会话是可续的（continuable），一个成员从实现一路做到修复、冻结、重录，上下文只增不减；implementer-c 后期每一步都要重读 60 万以上的上下文。
2. **返工链长**。E3、E8 都是成员报完成后，CI 的 `code-health`（fallow 复杂度、未使用导出）才变红，于是“修复 → 再冻结 → 再验证 → 再评审 → 再录制”整条链重走一遍；E3 的首次真实录制又发现 `evidence:compose` 漏了 5 条阻塞通道（t22）。27 个任务里，5 个是单独的“冻结候选与 gate 身份”任务，4 个是修复，3 个失败或作废。
3. **重负载重复且互相争用**。验证者在实现者已经跑过的 HEAD 上重跑预算、覆盖率和 `verify:*`，合计约 34 分钟；E8 录制 3 次（其中 1 次被 #113 触发的 heavy 工作流顶到负载 28 而中止），E3 录制 3 次（其中 1 次失败）；`budget.mjs --fault` 在宿主启动失败后挂起 11 分钟。
4. **队长被频繁唤醒**。200 步里有 136 条收件箱消息和 31 次建任务；每条成员消息都会让队长重读一次 30 万以上的上下文。
5. **递归深度不是原因**。成员会话的 `delegationDepth` 是 1，但首字延迟和生成速度并不比主会话差（手册第 16 章“子代理视角”）。

来源：`~/.dsh/storages/session_projcache/sessions/<id>.json`；团队记录 `.agent-teams/archive/v04-w1/team.json`；手册第 16 章“子代理视角”。

## 降载期范围

降载期从 R0 开始、到 R2 结束，覆盖 W1b、W2、W3（R1 之后 heavy 按需开放）。R0 独立执行，先于 E13 及所有 AgentTeam 改动。目的：在门禁图、复用、风险分层和机器锁落地之前，不让每个 PR 都付出完整的重负载代价。仓库设置的每一次切换都要用户明确批准；命令由执行会话运行，输出写进交付台账（R0 另写在 R0 小 PR 的描述里）。

## W1 收尾（已完成）

#114、#115 以 bypass 合并，没有走 rebase 后录制的流程。后果：

- `main` 上的 `release.json` 绑定 #115 合并前的 head，`verify:evidence` 会判为过期；降载期内不发版，R1 在 `main` 上补录。
- E3 与 E8 都改过 `scripts/evidence/budget.mjs`，合并提交 `05f9a9e` 解决了交叠；R0 的冒烟在锁内跑一次预算通道和故障注入来确认。
- `main` @ `c015086` 上 `npm run check` 已通过（2026-12-03 本地复核）。

## R0 进入降载期

R0 在 E13 之前单独执行，由一个会话完成，不建团队。

1. 仓库开关（用户批准后执行）：

```sh
gh variable get MERGE_POLICY_MODE -R leigangzhang/dsh-cowork          # 记录原值（block）
gh variable set MERGE_POLICY_MODE -R leigangzhang/dsh-cowork --body report
gh variable set CODE_HEALTH -R leigangzhang/dsh-cowork --body off       # 在 R0 小 PR 合并前设置即可，旧 ci.yml 忽略它
gh workflow disable Heavy -R leigangzhang/dsh-cowork
gh workflow disable "Heavy Comment" -R leigangzhang/dsh-cowork
gh workflow disable "Live evaluation" -R leigangzhang/dsh-cowork
gh workflow list --all -R leigangzhang/dsh-cowork                       # 复核：三者为 disabled_manually
gh variable list -R leigangzhang/dsh-cowork                             # 复核：MERGE_POLICY_MODE=report、CODE_HEALTH=off
```

2. R0 小 PR（`agent/r0-code-health-switch`，只改 `.github/workflows/ci.yml` 与 `tests/guards/ci-workflow.test.mjs`；高敏感路径，用户批准后合并）：
   - `code-health` job 的 `if` 改为 `needs.classify.result == 'success' && needs.classify.outputs.docs_only != 'true' && vars.CODE_HEALTH != 'off'`。
   - `pr-gate` 的 “Require code health for source changes” 步骤的 `if` 增加 `vars.CODE_HEALTH != 'off' &&`；“Reject unexpected code health lane on docs-only changes” 不变（关闭时结果为 `skipped`，仍满足）。
   - 守卫：断言两处条件都含 `vars.CODE_HEALTH != 'off'`，原有断言保持。
   - PR 的 `Not run` 写明 fallow 三条与暂停集。
3. 合并后冒烟（`main`，各一次）：轻量集；`lockf -k /tmp/dsh-cowork-heavy.lock npm run test:budget`；`lockf -k /tmp/dsh-cowork-heavy.lock node scripts/evidence/budget.mjs --fault panel-api-latency-over-budget`（预期以 `EXPECTED-FAILURE` 非零退出，且进程能正常结束）。失败先登记、修复，再开始 E13。

切换后：

- `gate-artifact` 走 report 模式的判定：head 上的评审标记、`pr-gate` 成功、PR head 包含当前 `main`、PR 元数据合规；不再要求 heavy 和 pre-merge。
- 保持运行：CI（`classify`、`docs-check`、`unit`、`pr-gate`；`code-health` 跳过）、Pre-Merge（结果只作参考：合并前看一次，不等待、不轮询）、Policy V2、Policy Base。
- 降载期内不打 tag、不发版。

## 降载期的本地命令

轻量集 L（每个 PR 必跑；成员报完成前也跑）：

```sh
base="$(git merge-base origin/main HEAD)"
npm run check
npm run check:self-test
COVERAGE_JOBS=6 npm run test:coverage            # 包含全部单元测试，不再单独跑 npm test
npm run invariant-delta -- --base "$base"
```

暂停集 H（降载期内默认不跑）：`fallow:audit`、`fallow-gate`、`fallow:health`、`evidence:record`、全通道 `evidence:compose`、`test:coverage:layered`、`test:browser`、`test:e2e`、`test:e2e:live`、`test:budget`、`verify:negative`、`reproduce`、`transcripts:check`、`typecheck`、`build`、host smoke、`verify:release`。

- 例外：步骤自己的 diff 改了某条暂停通道的 runner 或断言时，在锁内单独跑这一条通道一次，结果写进 `## Testing`。E14 合并前用 `lockf -k /tmp/dsh-cowork-heavy.lock <命令>`，合并后用 `node scripts/dev/heavy-lock.mjs -- <命令>`（或直接用已加锁的 npm 脚本）。
- PR 的 `Not run` 固定写法：`降载期（PLAN-V0.4 §6.4）：未运行 <与本改动相关的暂停集命令>；在 R1/R2 于 main 上补跑。`
- 改 heavy 接线面（`heavy.yml`、`scripts/ci/heavy-contract.mjs`、宿主会话脚本）的步骤（E14、E5）需要一个验证窗口：用户批准后执行 `gh workflow enable Heavy -R leigangzhang/dsh-cowork` → `gh workflow run Heavy -R leigangzhang/dsh-cowork --ref <分支>` → `gh run watch <run-id> -R leigangzhang/dsh-cowork` → `gh workflow disable Heavy -R leigangzhang/dsh-cowork`。E14 合并前，窗口期间不推送其他 `agent/**` 分支；E14 合并后，先把 `HEAVY_AUTO` 设为 `false`，窗口内就不会有自动触发。

## R1 按需 heavy（E16 合并后）

条件：E4、E5、E14、E16 已合并，`main` 的 CI 绿。R1 由一个会话完成，不建团队。

1. 启用 Heavy，先**不**设置 `HEAVY_AUTO`（保持自动触发），本机不运行其他重负载：

```sh
gh variable list -R leigangzhang/dsh-cowork                                  # 确认没有 HEAVY_AUTO=false
gh workflow enable Heavy -R leigangzhang/dsh-cowork
gh workflow enable "Heavy Comment" -R leigangzhang/dsh-cowork
```

2. 在 `main` 的最新提交上新建分支 `agent/r1-evidence`，锁内 `npm run gates -- record`，提交 evidence-only 改动后 `npm run verify:evidence` 绿；同一窗口补 E4 遗留：旧清单与 `gates pr`/`record` 的结论对比和耗时，以及 KI-79 的 `npm pack` 耗时与 `sysctl -n vm.loadavg`。
3. 推送并开 PR。CI 跑完后由 `workflow_run` 自动触发 heavy，核对：工件下载成功（`unitCoverage.source=ci-run`）、新 publisher 生成 `heavy-result.json`、`heavy-gate` 为 success、Heavy Comment 含 gap 段。
4. heavy 通过后：

```sh
gh variable set HEAVY_AUTO -R leigangzhang/dsh-cowork --body false              # 之后只允许手动与 heavy 标签触发
```

5. R1 证据 PR 按 report 模式合并。任一核对失败先按 E12 分类登记并修复，再进入 W4。

W4 期间：本地用 `gates pr --skip <fallow 类 gate>` 代替轻量集；`gates record` 只在合并前跑一次；只有改宿主接线面的 PR 加 `heavy` 标签；`MERGE_POLICY_MODE` 仍为 `report`。

## R2 全量恢复（W4 全部合并后）

条件：E6、E7、E11 已合并；E7 的每晚 heavy 已在 `main` 上成功运行一次。

```sh
gh variable set HEAVY_AUTO -R leigangzhang/dsh-cowork --body true
gh variable set MERGE_POLICY_MODE -R leigangzhang/dsh-cowork --body block
gh variable delete CODE_HEALTH -R leigangzhang/dsh-cowork                # code-health 恢复为必需
gh workflow enable "Live evaluation" -R leigangzhang/dsh-cowork
```

先做 code-health 结算，再切换上面的开关：在 `main` 上以 R0 时的提交为 base 跑 `npm run fallow:audit -- --base <R0 提交>` 与 `npm run fallow:health`，降载期引入或恶化的复杂度、重复与死代码在一个 PR 里修掉；`tools/fallow-health-baseline.json` 的刷新只能走独立的维护 PR，逐条评审新增项。

然后在 `main` 上：`gates record` 一次、heavy dispatch 一次、`npm run verify:release`（阻塞项与 V9 一致或更少）；再确认第一个新 PR 在 block 模式下 `gate-artifact` 能变绿。若 E7 按自身度量被回退，R2 照常执行，heavy 退回“所有非 docs PR 必需”。

## 回退

任一检查点之后出现无法解释的门禁失败：把开关退回上一个检查点（命令反向执行），写复盘（E12），不删除已录的证据。

## E13 写入 `docs/agent-teams.md` 的规则要点

- 提交工作树中尚未提交的 `## Team creation and approval` 小节（自动批准团队的规则，2026-12-03 写入）。
- 新增 `## When to use a team`：计划 §6.5 的规则。
- 新增 `## Member sessions and context`：成员会话只承担一个实现任务和它的第一次修复。之后的修复、重录和 delta 处理，由队长先 `agent_teams_remove_member` 旧成员，再 `agent_teams_add_member` 加一个带序号的新成员（如 `implementer-e3-2`）接手；新成员从交接文件、结果文件和任务输出开工，不继承旧会话。成员上下文超过 30 万时同样轮换。
- 新增 `## Implementer done definition`：报完成前跑本记录的轻量集（R1 后为 `gates pr`；R2 后含 code-health），命令和 exitCode 写进任务输出；冻结候选（HEAD、干净工作树、`change-scope` 在范围内）写在同一份输出里，不另建任务。
- 新增 `## Verifier scope`：验证者不重跑实现者在同一 HEAD 上已有结果的重负载通道，而是读取通道结果文件（`.dsh-cowork/lanes/<runId>/`）和命令 exitCode，自己只跑轻量集和一个针对性反例；HEAD 变了，旧的验证任务直接作废，不在旧 HEAD 上继续。
- 新增 `## Captain discipline`：队长不读代码和长日志，只读任务输出与交接/结果文件的相关小节；每个 PR 只开一个后台 `gh pr checks --watch`，不叠加轮询循环；对进度消息不回复，只在阻塞、失败和完成时行动。
- 新增 `## Heavy commands`：重负载命令经机器锁排队；推送会在本机触发 heavy（R2 之后），推送要避开其他成员的录制窗口。

## E13 对 profile `agent-teams` 块的改动

- 顶层 `executionPrompt` 加两条硬规则：报完成前跑当期轻量集（R2 后含 code-health），命令与 exitCode 写进输出；重负载经机器锁排队，不重跑他人在同一 HEAD 上已有结果的通道。
- `impl-review-parallel`、`impl-review-triangle` 的 protocol 开头（队长只看前 240 字符）写明：不建冻结候选任务；一个实现任务加一次修复后轮换成员；每个 PR 只开一个后台 watch。
- 新增工具策略 `visual-review`：`verify-only` 加 `read_image`，供多模态评审成员使用；工具名加载失败则去掉并在结果中写明。

## 交付台账

按 PLAN-V0.4 §4.4，每一步一行；同一会话或团队一次交付多步时合并为一行，token 为整个会话/团队的 `npm run session:cost` 合计，并在备注里列出步骤。W1–R1 的数字来自会话投影缓存的事后统计。

| 阶段 | 步骤 / PR | 合并提交 | token | 完整录制 | 备注 |
|---|---|---|---|---|---|
| W1 | E1 #113、E8 #114、E3 #115 | `16c1aec` 起；#114、#115 为 bypass | 326.7M（团队） | E8 3、E3 3 | 平均约 109M/步 |
| R0、W1b | R0 小 PR #116；E13、E14 #117 | `237bd51`、`54ca460` | 90.4M（同一会话） | 0 | `CODE_HEALTH` 开关；heavy 窗口 1 次 |
| W2 | E2 #118、E4 #119 | `0acaa1e`、`a4d02ac` | 199.1M（团队） | 0 | 平均约 100M/步 |
| W3 | E15 #120 | `d09d3e2` | 28.4M（单会话） | 0 | |
| W3 | 修复 #123；E12 #121、E9 #122、E5 #124 | `9944378`、`744a534`、`a53e710`、`7de3ee8` | 119.4M（团队） | 0 | 平均约 40M/步；heavy 窗口 1 次 |
| R1 前置 | E16 #125 | `659b85f` | 38.7M（单会话） | 0 | |
| R1 | 过程修订 #126；预算预检修复 #127；R1 证据 #128 | `dd93414`、`601a372`、`a295932` | 58.8M（主会话 47.4M + 3 个评审子代理 11.4M） | 1（另有 2 次 BLOCKED-ENV 中止） | `gates record` 7m42s；`gates pr` 4m38s；旧清单 5m33s；自动 heavy 2 次；`HEAVY_AUTO=false` |
| W4 | E11 #130、E6 #132、E7 #131（按合并顺序） | `8cd847d`、`42866f5`、`f4e5943` | 340.8M（团队 11 会话，含队长；收尾评审子代理另计，数字为写此行时的值） | E11 0（用户在 record 前合并，证据继承 R1）；E6 2（3m49s、1m43s）；E7 3（2 次失败：缺 `DEEPSEEK_API_KEY`、budget 负载；成功 5m02s） | E7 前测：docs #129 16m43s、#126 3m17s；host #91 10m22s；full-lane #128 8m02s；core-only #96 17m35s；后测无样本（KI-94，R2）。成员结束上下文：队长 53.5万、implementer 33.8万、implementer-b 28.1万、implementer-c 37.3万、implementer-c-2 45.3万、verifier 35.3万、verifier-2 14.5万、verifier-3 13.0万、verifier-4 21.9万、reviewer 31.5万、visual-checker 7.2万 |
| R2 | R2-1 #137；R2-2 开关；R2-3 #138；R2-4 #139 | `ebe0756`、—、`3585b08`、见 R2-4 PR | 208.1M（208,108,529 tokens；调度 `ee194f02` 52,250,882 + 执行 A `b08bd292` 128,056,043 + 执行 A2 `a4e31b22` 13,081,273 + R2 评审子代理 `c610da50` 5,275,092、`227c734d` 1,115,232、`baeef2d2` 5,348,655、`a9b82e67` 2,981,352；写入时值，A 含 S0–S2 前段；R2-4 评审子代理写入后新增，未计） | 1（`gates record` 274,410 ms） | 开关命令（R2-2，均无 stdout）：`gh variable set HEAVY_AUTO --body true`、`gh variable set MERGE_POLICY_MODE --body block`、`gh variable delete CODE_HEALTH`、`gh workflow enable "Live evaluation"`；生效：`gh variable list` → `HEAVY_AUTO=true`、`MERGE_POLICY_MODE=block`、`CODE_HEALTH` 不存在，`gh workflow list --all` → Heavy、Heavy Comment、Live evaluation active。heavy：手动 1 次（失败 2 次后成功，attempt 1/2 在 Set up job 下载 action 归档超时，attempt 3 4m42s）、workflow_run 自动 3 次（4m2s、4m17s、4m03s）；KI-92 三次独立 budget 通道仅本机自述（inbox p95 2.1/2.2/2.2 ms，loadavg 2.35/2.40/2.53）；KI-93 origin-only heavy 已验（HEAD_SHA 224f8f5）；`verify:release` 9 blockers 与 V9 一致 |
| W5 | E10 #140 | `53aab4c` | 写入时 253.1M（调度 `ee194f02` 94.8M + 执行 B `464aa10f` 150.9M + 评审子代理 `3f8a1945` 3.76M、`e82111dd` 3.67M；S5 另计，写台账时现取） | 1（`gates record` 双宿主 319,313 ms）+ 1（nightly 双宿主 190,425 ms） | 开关未变（`MERGE_POLICY_MODE=block`、`CODE_HEALTH` 不存在、`HEAVY_AUTO=true`、Live evaluation active）；双宿主同为 0.2.1-rc.2（KI-95）；KI-90 移交 V0.5；heavy 两次 Set up job 归档超时后修 runner 归档缓存并通过 |
| V0.4 收尾 | #141、#142 | `147a6a0`、见 V0.4 收尾 PR | 写入时 480.0M（480,001,113 tokens；调度 `ee194f02` 105.4M + 执行 A `b08bd292` 128.1M + A2 `a4e31b22` 21.9M + B `464aa10f` 165.0M + 本会话 C `01103c34` 17.0M + 评审子代理 12 个 42.6M；含 R2/W5 会话终值，与上两行写入时值重叠，勿相加；另有 A 的 5 个重构子代理 47,722,876 与调度探针 175,645 未计入） | 1（`gates record` 360,901 ms，双宿主） | 最终开关：`gh variable list` → `HEAVY_AUTO=true`、`MERGE_POLICY_MODE=block`、`CODE_HEALTH` 不存在；`gh workflow list --all` → 9 个 workflow 全 active（含 Heavy、Heavy Comment、Heavy Nightly、Live evaluation）。§9：`gates record` run `2026-12-05T14-30-17-961Z-5d114792`（0 复用、0 重复、`budget` 未复用、floor/latest 均 0.2.1-rc.2）；`gates report --since abe2c9b` 29 次运行；`verify:evidence` exit 0；`verify:release` 9 blockers 与 V9 一致；`check`、`check:self-test`、`change-scope` 见本 PR |

## V0.4 收尾度量（§9）

最终检查集在 `main`（`147a6a0`）上运行。`gates record` 的 run id 为 `2026-12-05T14-30-17-961Z-5d114792`，总耗时 360,901 ms；账本 `duplicates=[]`、无复用通道、`budget` 未复用，floor/latest 两个宿主各一条记录（均为 0.2.1-rc.2，KI-95）。`gates report --since abe2c9b` 共 29 次运行。

### §2.1 指标前后对比

| 指标 | 基线（V7–V9） | V0.4 目标 | V0.4 实际 | 结论 / 去向 |
|---|---|---|---|---|
| 评审前本地检查耗时 | PR #112 清单单遍串行约 43 分钟（估算） | `gates pr` ≤ 8 分钟 | V0.4 最大 4m38s（277,879 ms）；W5 2m23s（142,940 ms，head `8e53639`） | 达标 |
| 一次完整录制耗时 | 11–20 分钟（`evidence:record` 串行 10 段） | `gates record` ≤ 12 分钟；只改评审修复时 ≤ 5 分钟 | R1 7m42s；W4 E7 5m02s；R2 4m34s（274,410 ms）；W5 5m19s（319,313 ms）；V0.4 收尾 6m01s（360,901 ms）；修复录制 E6 3m49s/1m43s | 达标 |
| 可合并前「测试 + 证据」总耗时 | V9 109 分钟 | ≤ 30 分钟 | R2 `gates pr` 2m30s + record 4m34s ≈ 7m04s；W5 2m23s + 5m19s ≈ 7m42s；收尾 record 6m01s | 达标（按门禁账本耗时，不含 CI 队列与评审等待） |
| 每次交付完整录制次数 | V8 4；V9 3 | ≤ 2；无代码返工为 1 | R2 1；W5 1（另有 nightly 1）；收尾 1；E7 3（2 次失败） | R2/W5/收尾达标；E7 未达标（KI-94 后测无样本，V0.5） |
| 同一 HEAD 同一通道重复运行 | browser 8、negative 5、live 4 | 每条通道 ≤ 1 | 收尾 `record` 账本 `duplicates=[]`、`reused=[]`；`budget` 未复用；floor/latest 各有记录 | 达标 |
| 等待期间的轮询式模型调用 | V7 约 50 步、V8 约 40 步 | 0 | 执行会话无 `sleep`/轮询；调度会话依赖 10 分钟 `schedule` 巡检（`ee194f02` 385 步含阶段复核与干预） | 执行会话达标；调度巡检是否计入该指标未定义，若计入则未达标（V0.5 评估事件驱动） |
| 评审标记格式导致的门禁误报 | 1 次 | 0 | 0；#141 的 `gate-artifact` 首次 ACTION_REQUIRED 是缺 verdict，补评审后通过，无格式错误 | 达标 |
| heavy 对 core-only PR | 必需 | 不必需；`main` 每晚运行 | R2/W5 无 core-only 样本；Heavy 在 `main`/PR 按规则触发；nightly 双宿主 190,425 ms | 未取样（KI-91、KI-94，V0.5） |
| `INV-PERF-1` 目标 / 基线 | 100–300 倍 | ≤ 3 倍 | `release.json`：唯一 `holds` 为 INV-PERF-1；budget lane passing | 达标 |
| 每步 token（全部会话） | W1 约 109M/步 | ≤ 40M | 见下表；达标：W3 28.4M、W3 修复批 29.9M、R1 19.6M；其余超 | 部分达标；未达标原因见下（V0.5） |
| 成员平均每步上下文 | W1 最高约 40 万 | ≤ 20 万 | W4 成员结束上下文 7.2万–53.5万（8 个 ≥20 万）；R2/W5 单会话平均 26.6万–37.4万 | 未达标（KI-87，V0.5） |
| 成员报完成后 CI `code-health` 变红 | W1 2 次 | 0（R2 后计） | R2 后无团队交付，0 次 | 未取样（R2 后无团队成员） |
| 验证者在同一 HEAD 重跑重负载 | 约 34 分钟 | 0 | R2/W5 无 verifier 角色，0 次；W4 未记录到重复重负载 | 未取样（无可比样本） |

### 各步 token

| 阶段 | 步数 | token | 每步 | 备注 |
|---|---|---|---|---|
| W1 | 3 | 326.7M | 108.9M | 团队 |
| R0、W1b | 2 | 90.4M | 45.2M | 同一会话 |
| W2 | 2 | 199.1M | 99.6M | 团队 |
| W3 | 1 | 28.4M | 28.4M | 单会话 |
| W3 修复批 | 4 | 119.4M | 29.9M | 团队 |
| R1 | 3 | 58.8M | 19.6M | 主会话 + 3 个评审子代理 |
| W4 | 3 | 340.8M | 113.6M | 团队 11 会话 |
| R2 | 4 | 208.1M | 52.0M | 写入时值 |
| W5 | 1 | 253.1M | 253.1M | 写入时值 |
| V0.4 收尾 | 1 | 480.0M | — | 全量合计，含 R2/W5 会话终值，不按步折算 |

`≤40M/步` 只有 W3、W3 修复批、R1 达到；W1/W2/W4 的团队长会话、R2/W5 的调度会话与单会话上下文是主因。下一步归 V0.5：减少调度巡检步数、评审与实现分离到新会话、按 50 万上下文轮换（KI-87）。

### 最终开关（2026-12-05T06:30-08:00）

```text
$ gh variable list
HEAVY_AUTO	true	2026-12-05T06:57:36Z
MERGE_POLICY_MODE	block	2026-12-05T06:57:41Z
```

`CODE_HEALTH` 已删除（列表无该行）。`gh workflow list --all`：Policy Base、CI、Policy V2、Heavy Comment、Heavy Nightly、Heavy、Live evaluation、Pre-Merge、Publish plugin 全部 `active`。

### 接线面核对

`heavy.yml`、`pre-push-checks`、`docs/testing.md` 只引用 `npm run gates -- <mode>`，命令清单由 `tools/gates/graph.mjs` 拥有；`scripts/ci/heavy-contract.mjs` 直接 `import { GATES, MODES }`；`gate-graph` 守卫的 9 个反例在 `check:self-test` 中通过。`release-gate.mjs` 消费 `release.json` 与 `tools/release-gate.mjs` 的严重度规则，不复制通道清单。
