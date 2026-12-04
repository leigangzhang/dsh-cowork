# E9 worktree 本地 git 钩子交接

- 日期：2026-12-03
- 上级计划：[PLAN-V0.4](../PLAN-V0.4.md) §7 E9
- 分支：`agent/eng-e9-git-hooks`，从 `main` `d09d3e2` 创建
- 前置：E4 已合并（PR #119），`npm run gates` 可用；降载期（§6.4），`MERGE_POLICY_MODE=report`，不切换任何仓库开关
- 产出：`.githooks/{pre-commit,pre-push}`、`scripts/dev/hooks-install.mjs`、`npm run hooks:install`、`docs/development.md` 的安装与 `--no-verify` 边界、`tests/guards/hooks-install.test.mjs`；结果见 [ENGINEERING_E9_RESULT.md](ENGINEERING_E9_RESULT.md)

本文件只拥有 E9 的执行边界与合并顺序；门禁图的 `quick` 组成由 [PLAN-V0.4 §4.1](../PLAN-V0.4.md#41-门禁图) 与 [tools/gates/graph.mjs](../../tools/gates/graph.mjs) 拥有，钩子的行为由 `.githooks/` 本身拥有。

## 冻结的边界

### inScope

- `.githooks/pre-commit`、`.githooks/pre-push`（新增，100755）
- `scripts/dev/hooks-install.mjs`（新增）
- `tests/guards/hooks-install.test.mjs`（新增）
- `package.json`（只加 `hooks:install`，不动依赖与锁文件）
- `docs/development.md`（安装、生效范围、撤销、`--no-verify` 边界）
- `docs/handoff/ENGINEERING_E9_HANDOFF.md`、`docs/handoff/ENGINEERING_E9_RESULT.md`
- `docs/handoff/README.md`（共享登记文件，只追加 E9 一行）

### outOfScope

- `.github/workflows/**`、`scripts/ci/**`、`tools/workflow.json`、`tools/release-gate.mjs`、`docs/testing.md`、`.agents/skills/pre-push-checks/**`：E5 的写域
- `docs/postmortem/**`、`.agents/skills/failure-triage/**`、`docs/kinds.json`、`docs/publish.json`：E12 的写域
- `src/**` 与产品行为、运行时 wire、持久化格式
- `tools/gates/graph.mjs`：只有 `quick` 的 p95 超过 60 秒时才允许改动；本次测量未超
- 仓库开关（Heavy、`HEAVY_AUTO`、`MERGE_POLICY_MODE`、`CODE_HEALTH`）
- 合并与推送：本步停在可合并，等待用户批准

## 并行与合并顺序

- **波次**：W3（[PLAN-V0.4 §6.2](../PLAN-V0.4.md#62-波次与合并顺序)）。E15 已在主会话串行完成并先合并；E5、E9、E12 从 `main` `d09d3e2` 开工，各用独立 worktree `.dsh-cowork/wt/<e<N>>`。
- **并行步骤**：E5 收拢清单、E9 本步、E12 复盘。E9 与 E5、E12 的写域互斥；E9 只碰 `.githooks/**` 与 `scripts/dev/hooks-install.mjs`（[§6.3](../PLAN-V0.4.md#63-文件所有权)），外加共享登记文件 `package.json` 的 `scripts`、`docs/handoff/README.md` 的追加。
- **文件所有权**：本步唯一可能与其他步骤相撞的是 `package.json`（E5 也可能改 workflow 引用）与 `docs/handoff/README.md` 的 V0.4 表；两者都按“并行追加、后合并者解冲突”处理，不改别人的行。
- **合并顺序**：E15 → E12 → E9 → E5（计划固定，不得临时改变）。E12 先合并；E9 在 E12 合并后 `git merge origin/main`，按 §6.4 重跑轻量集与 `gates quick` 计时，再请评审；E5 最后合并。
- **后合并者**：E5 是 W3 的后合并者，负责 `package.json` 与 `docs/handoff/README.md` 的追加冲突；E9 若在 E12 之后合并，需在合并后重录 `## 交付度量` 的 `session:cost` 与 `quick` 计时，因为旧 HEAD 的证据不再有效。
- **停点**：本步不推送、不创建 PR、不合并；在 worktree 内不安装钩子本身（安装只发生在临时仓库与临时 worktree 的测试里），避免影响队长的推送与提交。

## 执行顺序

1. `.githooks/pre-commit` 运行 `git diff --cached --check`，非零退出阻止提交；注释写明钩子是提速手段、CI 才是权威，不得用 `--no-verify` 绕过已知失败。
2. `.githooks/pre-push` 先排空 git 写入 stdin 的 refs 列表（非终端时才读，避免交互调用阻塞），解析 `git rev-parse --abbrev-ref --symbolic-full-name '@{u}'`；无上游时回退 `origin/main`；基准无法解析或 `npm run gates -- quick --affected --base <upstream>` 失败都非零退出。
3. `scripts/dev/hooks-install.mjs` 先校验 `.githooks` 存在且可执行，再用 `git config --local extensions.worktreeConfig true` 写共享配置，最后用 `git config --worktree core.hooksPath .githooks` 写当前 worktree；重复执行不改变任何值，不写共享的 `core.hooksPath`。
4. `package.json` 只加 `"hooks:install": "node scripts/dev/hooks-install.mjs"`；不动依赖与 `package-lock.json`。
5. `docs/development.md` 写明安装、生效范围（worktree 级；git 新增 worktree 时复制主 worktree 的 `config.worktree`，因此之后新建的 worktree 会继承，需要时单独撤销）、撤销命令与 `--no-verify` 边界。
6. `tests/guards/hooks-install.test.mjs` 在临时仓库与临时 worktree 中验证安装幂等、作用域隔离、空白错误阻止提交、静态检查失败阻止 push；每个 fixture 用 `GIT_CONFIG_GLOBAL=/dev/null` 隔离全局配置，提交用 `-c user.name/-c user.email` 给身份，不写全局配置。
7. 在本机连续 5 次测量 `npm run gates -- quick --affected --base origin/main`，记录每次耗时与 p95；超过 60 秒才把超出的 gate 移出 `quick`（本次未超，`graph.mjs` 未改）。
8. 报完成前跑轻量集与专项，命令与 exitCode 写进结果；工作树保持干净并记录 HEAD；`session:cost --team v04-w3` 原始输出粘进 `## 交付度量`。

## 检查与反例

- `node --test tests/guards/hooks-install.test.mjs`：安装两次都 exit 0 且 `config.worktree` 值一致；第二个 worktree 的 `core.hooksPath` 为空且其提交不被钩子拦截；暂存空白错误时提交被阻止且 HEAD 计数不变；`gates` 退出非零时 push 被阻止且 bare 远端 ref 不动；无上游时回退 `origin/main`；`gates` 通过时 push 成功。
- `npm run check`：文档发布清单、链接、required-sections、`package.json` 约定全部通过。
- `npm run check:self-test`：证明新文档没有放宽任何检查（本步未改检查器，只验证现有负向控制仍全绿）。
- 轻量集：`npm run check`、`npm run check:self-test`、`COVERAGE_JOBS=6 npm run test:coverage`、`npm run invariant-delta -- --base <merge-base>`。

## 停点

- 不在 `.dsh-cowork/wt/e9` 安装钩子；安装与提交只发生在测试创建的一次性仓库中。
- 不修改 git config（提交用 `-c` 传身份），不推送、不建 PR、不合并。
- 降载期（§6.4）不跑暂停集；唯一例外是 `gates quick`（含 `typecheck`）5 次计时。
