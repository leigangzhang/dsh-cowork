# E2 结果：评审标记生成与诊断

- 日期：2026-12-03
- 交接：[ENGINEERING_E2_HANDOFF.md](./ENGINEERING_E2_HANDOFF.md)
- 上级计划：[PLAN-V0.4](../PLAN.md) §7 E2
- 分支：`agent/eng-e2-review-marker`（PR [#118](https://github.com/leigangzhang/dsh-cowork/pull/118)）
- 基线：`main` `54ca460`（本步从该 HEAD 开工）

本文件只记录实际改动、实际命令与结果；标记格式由 [docs/github-workflow.md §4.6](../../../github-workflow.md) 拥有，解析与派生 gate 的契约由 `scripts/ci/review-verdict.mjs`、`scripts/ci/publish-gate.mjs` 拥有。

## 实际改动

- `scripts/review/verdict-marker.mjs`（新增）：`npm run review:marker` 生成器。拒绝 staged、unstaged、untracked 工作区（gitignored 文件不阻塞）；取 `--base` 与 `HEAD` 的 merge-base；复用 `publish-gate.mjs` 的 `binaryDiffSha`；stdout 只输出一行 v2 标记，并在生成时用 `parseReviewMarker` 回环自检字段一致。
- `package.json`：新增 `review:marker` 脚本（队长在开工前提交 `1b6bb23`）。
- `scripts/ci/review-verdict.mjs`：marker 识别改为「注释级 + `name=value` 词法」扫描；失败分为 `no review-verdict marker`、`unknown marker field: <name>`、`malformed marker field: <name>` 三类具名错误（`ReviewMarkerError`）；带占位符的示例引文仍按无标记处理；v1/v2 与 `requireV2` 语义不变。
- `scripts/ci/publish-gate.mjs`：`findReviewDecision` 保留本 head 上最新的具名解析错误，`findPassingReview` 把它拼进 `latest review decision is missing: …`；report 模式的 legacy gate 把该文本作为 reasons 第一项写进 required `gate-artifact` description，不再被空 catch 吞掉。
- `.agents/skills/code-review/SKILL.md`：第 7 步改为用 `npm run review:marker` 生成标记并原样粘到 review 正文首行，删除手算 merge-base 与 `shasum` 的指令。
- `tests/guards/verdict-marker.test.mjs`（新增）、`tests/guards/review-gate.test.mjs`、`tests/guards/publish-gate.test.mjs`：覆盖往返、merge-base 取点、三种脏工作区、gitignored 放行、三类具名错误、report 模式 publisher 端到端（commit status description 与 display summary）。

实现提交为 `499b53d`（7 条路径）；`1b6bb23` 与 `a32784d` 是队长在开工前提交的 `package.json` 接线与交接文档。

## 命令与结果

| 命令 | exitCode | 结果 |
|---|---|---|
| `node --test tests/guards/verdict-marker.test.mjs tests/guards/review-gate.test.mjs tests/guards/publish-gate.test.mjs` | 0 | 39/39 pass（实现者 t2、验证者 t8、审查者 t13 各跑一次） |
| `npm run check` | 0 | conventions、docs、guards 全绿 |
| `npm run check:self-test` | 0 | 10 种检查与全部合成反例通过 |
| `COVERAGE_JOBS=6 npm run test:coverage` | 0 | 177 test files；owner map line 100.00%（37356/37356） |
| `npm run invariant-delta -- --base 54ca46044dd59f2f16fc1fa209d7c715b71a3e01` | 0 | 0 affected invariants；13 条 REPORT-ONLY unchanged red 为既有项 |
| `npm run --silent review:marker -- --base 54ca460… --verdict pass --model test-model` | 0 | 一行 v2 标记；diffSha=`964ac59…`，与 `gate-artifact` 的 `diff.sha256` 相同 |
| `npm run --silent gate-artifact -- --base 54ca460…` | 0 | diff.sha256=`964ac597…`（44421 B），porcelain=[] |
| `gh pr checks 118`（t11 记录） | — | pr-gate pass 24s；unit pass；pre-merge / pre-merge-test pass；classify、docs-check、policy-gate pass；code-health skipping（`CODE_HEALTH=off`） |
| `gh pr review 118 --comment`（t13） | — | 发布一条 `review-verdict:v2`：comment 6175662113，head `499b53d`，verdict=pass，reviewer=agentteam |

- 观察：`node --test` 三守卫文件在实现提交后首跑出现过 1 例失败，随后 16 次连跑全绿（t2），t8 复跑未复现。疑与本机全局 `core.hooksPath` 的 gitleaks pre-commit 在并发夹具仓库上偶发有关，未核实。

## 未运行项

- 降载期（PLAN-V0.4 §6.4）暂停集：`fallow:audit`、`fallow-gate`、`fallow:health`、`evidence:record`、`test:coverage:layered`、`test:browser`、`test:e2e*`、`test:budget`、`verify:negative`、`reproduce`、`transcripts:check`、`typecheck`、`build`、host smoke、`verify:release`。R1/R2 在 `main` 上补跑。
- 完整录制 0 次；本步未触及打包、浏览器或 E2E 通道。
- `docs/agent-teams.md` 的 reviewer 委派模板不在本步写域（该文件有用户未提交改动），交接里已登记顺延。

## 回滚方式

- 逻辑回滚：`git revert 499b53d`（以及本结果提交）。解析器仍接受 v1/v2 旧标记，report 模式对旧 PR 无影响。
- 只停用生成器：删除 `package.json` 的 `review:marker` 行与 `scripts/review/verdict-marker.mjs`；`publish-gate.mjs` 的诊断增强可独立保留。
- 无迁移、无持久化格式变化。

## 交付度量

### session:cost

规定的 `npm run session:cost -- --team v04-w2` 连续两次 exitCode 1：`FAIL session-cost: invalid session id: `。原因是 `.agent-teams/v04-w2/team.json` 的 `visual-checker` 成员 `id` 为空串，`scripts/dev/session-cost.mjs` 的 `safeSessionId` 拒绝空值；两者都不在本步写域。改用 `--session` 显式列出 captain 与四个成员，取得同一口径的数值（测量时刻 2026-12-03T18:10:37Z）：

```text
session=session-5543a1be-e6a9-40c2-baf1-a2322aefc650 tokens=21268954 steps=95 avgContextTokens=223884 contextPressureTokens=331583
session=0cae7381-c52e-470d-ab4a-e3ddfe38751e tokens=16625067 steps=104 avgContextTokens=159856 contextPressureTokens=266983
session=9313906e-006f-4349-b74a-438bfb876ef0 tokens=16806974 steps=99 avgContextTokens=169767 contextPressureTokens=266494
session=dcef34bb-6b69-43d8-b62d-59d62eed4ee6 tokens=22772277 steps=125 avgContextTokens=182178 contextPressureTokens=338858
session=8414095e-fb15-4b11-9520-ee54a00062a9 tokens=1518066 steps=25 avgContextTokens=60723 contextPressureTokens=89060
total tokens=78991338 steps=448 avgContextTokens=176320 missing=0
```

- 团队窗口合计 78,991,338 tokens / 448 steps / 平均 176,320 tokens/step / missing=0；涵盖 E2 与 E4 两条并行线，无法从会话记录里拆分单步。

### 账本与录制

- 门禁账本 0 次：`npm run gates` 是 E4 的产物，本分支不存在；E2 只跑既有 npm 脚本。
- 完整录制（`evidence:record`）0 次；原因：降载期 §6.4 暂停集。
- PR CI 由 t11 创建 PR 时自动触发一次；未因证据重录而重跑。

### 等待方式

- 任务推进靠任务终态与消息事件；PR 检查只开一个后台 `gh pr checks 118 --watch`（t11），没有轮询式模型调用。
- 评审在 `pr-gate` 绿后进行，一次发布标记，没有等待重试。

### 评审轮次

- 1 轮：t13 pass，无 blocker finding；未产生 repair 提交。
- t8 报 F1 low（`.agents/skills/code-review/SKILL.md:23` 的 code span 未写 `--silent`，stdout 会带 npm 的 run 头），review 判为非阻塞；本结果提交不改代码，留给后续决定。

### 可合并到合并时长

- 待用户批准合并后补录。可合并状态以 PR #118 的 head 为准：本结果提交前为 `499b53d`，`pr-gate` 在其上绿；本提交是 docs-only，需要 delta 评审（t18）后由收口任务（t20）重新确认 `gate-artifact`。

### 与 §2.1 基线对比

| 指标 | §2.1 基线 → 目标 | 本步实测 | 结论 |
|---|---|---|---|
| 每步 token（全部会话） | W1 约 109M/步 → ≤40M | 团队窗口 78.99M（E2 与 E4 并行，未拆分） | 均摊约 39.5M/步，低于目标；均摊是估算，不能归给单步 |
| 成员平均每步上下文 | W1 最高约 40 万 → ≤20 万 | 成员最高 182,178（verifier）；captain 223,884 | 成员达标；队长略超 |
| 等待期间的轮询式模型调用 | V7 约 50 步 / V8 约 40 步 → 0 | 1 次后台 `--watch`，无轮询 | 达标 |
| 评审标记格式导致的门禁误报 | V7 1 次 → 0 | 生成器一次产出即被 `parseReviewMarker` 接受（t13）；评审后 `gate-artifact` 复算待 t20 核实 | 本步无格式误报（复算未核实） |
| 验证者在同一 HEAD 重跑重负载 | W1 约 34 分钟 → 0 | t8 只跑轻量集，未重跑 heavy/暂停集 | 达标 |
| 每次交付的完整录制次数 | V8 4 / V9 3 → ≤2 | 0（降载期暂停集） | 达标（暂停集口径） |
| 可合并前“测试 + 证据”总耗时 | V9 109 分钟 → ≤30 分钟 | 未单独测量；从团队开工到 E2 评审通过约 28.6 分钟墙钟（任务记录，含并行 E4） | 口径不同，不作达标声明 |
| 可合并到合并时长 | — | 待用户批准合并后补录 | 待补录 |
