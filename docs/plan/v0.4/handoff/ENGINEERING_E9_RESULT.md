# E9 结果：worktree 本地 git 钩子

- 日期：2026-12-03
- 交接：[ENGINEERING_E9_HANDOFF.md](./ENGINEERING_E9_HANDOFF.md)
- 上级计划：[PLAN-V0.4](../PLAN.md) §7 E9
- 分支：`agent/eng-e9-git-hooks`
- 基线：`main` `d09d3e2`

本文件只记录实际改动、实际命令与结果；规则以 [docs/development.md](../../../development.md) 与 `.githooks/` 为准。

## 实际改动

- `.githooks/pre-commit`（100755）：运行 `git diff --cached --check`，非零退出阻止提交；注释写明钩子是提速手段、CI 是唯一权威，不得用 `--no-verify` 绕过已知失败。
- `.githooks/pre-push`（100755）：非终端时排空 git 写入 stdin 的 refs 列表；用 `git rev-parse --abbrev-ref --symbolic-full-name '@{u}'` 解析上游，无上游回退 `origin/main`；基准无法解析或 `npm run gates -- quick --affected --base <upstream>` 失败都非零退出。
- `scripts/dev/hooks-install.mjs`：先校验 `.githooks/pre-commit`、`pre-push` 存在且可执行，再 `git config --local extensions.worktreeConfig true`（共享仓库配置），最后 `git config --worktree core.hooksPath .githooks`（当前 worktree 的 `config.worktree`）；两步都先读后写，重复执行输出 `kept` 且不改变值；失败时打印 git 的 stderr。
- `package.json`：只新增 `"hooks:install": "node scripts/dev/hooks-install.mjs"`，未动依赖与 `package-lock.json`。
- `docs/development.md`：新增「本地 git 钩子（可选）」一节，写明安装、两个钩子的行为、生效范围、撤销命令与 `--no-verify` 边界。生效范围按实测补了一条：git 在新增 worktree 时会复制主 worktree 的 `config.worktree`，所以安装之后新建的 worktree 会继承 `core.hooksPath`，需要时在那一边单独撤销（git 2.54.0 实测）。
- `tests/guards/hooks-install.test.mjs`：7 个用例，覆盖钩子文件可执行、安装幂等且不写共享 `core.hooksPath`、安装作用域隔离（先建第二个 worktree 再安装；配置读与“提交是否被拦截”两种证据）、`pre-commit` 阻止空白错误且提交作者来自 `-c` 身份、`pre-push` 在 `gates` 失败时阻止 push（本地 bare 远端 ref 不动）、无上游时回退 `origin/main`、`gates` 通过时 push 成功。fixture 用 `GIT_CONFIG_GLOBAL=/dev/null`、`GIT_CONFIG_NOSYSTEM=1` 隔离全局配置，不写任何全局设置。
- `docs/plan/v0.4/handoff/ENGINEERING_E9_HANDOFF.md`、本文件。
- `docs/plan/README.md`：V0.4 表追加 E9 一行（共享登记文件并行追加例外，未改其他行）。
- `tools/gates/graph.mjs` 未改：`quick` 的 p95 为 6.6 秒，低于 60 秒目标。

## 命令与结果

代码与守卫在提交 `bf9ff12` 上运行；`npm run check` 在含本记录的最终工作树上复跑。

| 命令 | exitCode | 结果 |
|---|---|---|
| `node --test tests/guards/hooks-install.test.mjs` | 0 | 7/7 pass，约 4.8s；含失败 push 被阻止与 bare 远端 ref 不动的断言 |
| `npm run check` | 0 | 36 项检查全 PASS（含 publish-manifest、markdown-links、required-sections、source-hygiene） |
| `npm run check:self-test` | 0 | 10 类检查的负向控制、空语料、合成反例全部 PASS |
| `COVERAGE_JOBS=6 npm run test:coverage` | 0 | 182 个测试文件、6 worker、28,449ms；owner map 102 个文件 100.00%（37,356/37,356） |
| `npm run invariant-delta -- --base d09d3e2` | 0 | 0 个受影响不变量；13 个未变的红色项仅报告，无回归 |
| `npm run gates -- quick --affected --base origin/main` × 5 | 0 | 每次 PASSED；见 `## 交付度量` 的耗时表 |
| `git ls-files -s .githooks/pre-commit .githooks/pre-push` | 0 | `100755` |
| `git log -1 --format='%an <%ae>'` | 0 | `leigang.zhang <45312275+leigangzhang@users.noreply.github.com>` |

## 未运行项

降载期（PLAN-V0.4 §6.4）：未运行 `fallow:audit`、`fallow:health`、`evidence:record`、`test:coverage:layered`、`test:browser`、`test:e2e*`、`test:budget`、`verify:negative`、`reproduce`、`transcripts:check`、`npm run build`、`npm run test:host-smoke`、`verify:release`；在 R1/R2 于 `main` 上补跑。`gates quick` 内的 `typecheck` 按本任务验收例外跑了 5 次，但独立 `npm run typecheck` 不在降载期执行；`npm test` 未单独跑，`test:coverage` 已运行同一批 182 个测试文件。

本步改了 `scripts/**`（workflow 的 source surface 期望 `build` 与 `test:host-smoke`），两者在降载期暂停，未用其他命令替代。

## 回滚方式

- 代码回滚：`git revert <E9 提交>`；或删除 `.githooks/`、`scripts/dev/hooks-install.mjs`、`tests/guards/hooks-install.test.mjs`，并删掉 `package.json` 的 `hooks:install` 一行、`docs/development.md` 的钩子小节与两份 handoff 记录。
- 本地钩子回滚（任何已安装的 worktree）：`git config --worktree --unset core.hooksPath`；共享的 `extensions.worktreeConfig` 只有在确认没有其他 worktree 使用时才 `git config --local --unset extensions.worktreeConfig`。
- 本步没有改共享 git 配置、没有在 `.dsh-cowork/wt/e9` 安装钩子、没有推送或创建 PR，回滚不涉及远端或运行时数据。

## 交付度量

- 完整录制：0 次。降载期（§6.4）不跑 `evidence:record`，本步只改开发脚本、测试与文档。
- 运行账本：`gates quick` 5 次，账本在 `.dsh-cowork/gates/`（gitignored），每次 `PASSED`。
- 等待方式：无轮询、无 sleep；轻量集与 5 次计时都是串行前台命令。
- 评审：PR 后由独立 reviewer 在目标 HEAD 出具 `review-verdict:v2`；本记录不预写结论。
- 可合并到合并时长：待用户批准合并后补录。
- 与 §2.1 基线（可合并前“测试 + 证据”总耗时 ≤ 30 分钟）对比：本步轻量集墙钟约 36 秒（check ~6s + self-test 0.5s + coverage 28.5s + invariant-delta 0.4s），另加 5 次 `quick` 计时共约 24 秒；没有 heavy 通道，因此没有可比的 109 分钟量级。
- `quick` 5 次（`npm run gates -- quick --affected --base origin/main`，HEAD `bf9ff12`，base `d09d3e2`）：

| 次数 | 墙钟耗时 | runner 内部 PASSED | check | typecheck | self-test | invariant-delta |
|---|---|---|---|---|---|---|
| 1 | 6,578ms | 5,932ms | 5,932ms | 5,211ms | 1,537ms | 405ms |
| 2 | 5,765ms | 5,403ms | 5,402ms | 4,745ms | 1,506ms | 296ms |
| 3 | 3,975ms | 3,689ms | 3,689ms | 2,445ms | 946ms | 228ms |
| 4 | 3,708ms | 3,442ms | 3,441ms | 2,257ms | 670ms | 165ms |
| 5 | 3,947ms | 3,511ms | 3,511ms | 2,369ms | 675ms | 159ms |

- p95（nearest-rank，n=5 → 第 5 个值）：6,578ms ≈ 6.6s；中位数 3,975ms；最大值 6,578ms。目标 ≤ 60s，达标，`tools/gates/graph.mjs` 未改。
- 4 条 `quick` gate 每次都运行：`check`、`self-test` 无 `inputs`/`reach` 属静态 gate，`invariant-delta` 的 `reach` 为空也按静态 gate 处理（[scheduler.mjs](../../../../tools/gates/scheduler.mjs) 的 `affectedSelects`），所以 `--affected` 在本步没有削减 gate 数；这是 E4 图的既有语义，本步不修改。
- `session:cost --team v04-w3` 原始输出（2026-12-03T20:04:46Z 快照）：

```text
session=session-c7840059-5792-40b5-ae20-09bcfc527520 tokens=8867631 steps=63 avgContextTokens=140756 contextPressureTokens=229435
session=93cff780-2f60-4781-8a70-90872a9a11a0 tokens=9823820 steps=73 avgContextTokens=134573 contextPressureTokens=187915
session=85eb7f0a-b8b0-4926-87fe-ef441065532a tokens=7203390 steps=66 avgContextTokens=109142 contextPressureTokens=151812
session=ff14928f-c17a-4c7d-b880-3ce94fc69ea4 tokens=10996912 steps=69 avgContextTokens=159376 contextPressureTokens=234536
not-started verifier
not-started reviewer
not-started visual-checker
total tokens=36891753 steps=271 avgContextTokens=136132 missing=0
```

## 遗留风险与未核实项

- 5 次计时不是空载测量：W3 的 E5、E12 可能同时在本机运行命令，前两次受缓存冷启动影响偏慢；6.6 秒远低于 60 秒，结论不受影响，但该数字不能当作隔离环境的基准。
- `worktree add` 复制主 worktree `config.worktree` 的行为在 git 2.54.0 实测，已在 `docs/development.md` 写明；旧版 git 是否一致未核实。若某天 git 不再复制，新 worktree 需要手动安装，钩子不会静默失效（`core.hooksPath` 读取为空即不运行钩子）。
- `pre-push` 只在本地 bare 远端上端到端验证过；对真实 `origin`（网络推送、多 ref 推送、tag push、受保护分支）未跑。`@{u}` 指向的远端跟踪 ref 过期时，`gates` 会用过期的 base 计算 affected，这一点未核实。
- 没有在真实仓库（含 `.dsh-cowork/wt/e9` 与本机主 worktree）安装钩子：安装器只在临时仓库/临时 worktree 中执行过，`npm run hooks:install` 在真实仓库上的激活路径按设计未实测（避免影响队长的提交与推送）。
- 钩子手动调用（非 git 触发）时的行为未实测；`pre-push` 只在 stdin 非终端时排空，终端下不读取，按设计不会阻塞。
- 本步未改 `.agents/skills/pre-push-checks/**`（E5 写域），因此该技能还没有提到 `pre-push` 钩子；是否需要在钩子上线后同步技能，留给 E5 或后续维护判断。
