# 开发指南

面向仓库贡献者的开发环境搭建、构建和本地 link 安装。用户安装、更新、卸载见 [README.md](../README.md)；测试分层与证据要求见 [testing.md](testing.md)。

## 前置条件

- Node.js **>= 22.19**，版本下限由 `package.json` 的 `engines` 声明。
- npm，仓库用 `package-lock.json` 锁定开发依赖；不要用未提交的浮动版本。
- Git。
- 运行插件和本地 smoke/E2E 需要已安装的 DSH app 与 `dsh` CLI。仅执行 `npm run build`、`npm run check:typescript`、`npm test` 不需要 DSH app，也不需要 DSH 源码 checkout。

## 首次搭建

```sh
git clone https://github.com/leigangzhang/dsh-cowork.git
cd dsh-cowork
npm ci
npm run check:typescript
npm run build
npm test
```

仓库根目录的 `.npmrc` 设置 `legacy-peer-deps=true`：`@deepseek-ai/dsh-tools` 等包把宿主包声明为 peer，npm 的严格 peer 解析会与开发锁文件冲突。运行时 peer 仍由 DSH 宿主提供。

首次搭建完成的标志是 `npm run check:typescript`、`npm run build` 和 `npm test` 都通过。

## 源码与构建产物

| 位置 | 归属 |
|---|---|
| `src/`、`src/client/` | 源码 |
| `tests/`、`scripts/`、`docs/` | 开发与文档 |
| `package.json` 的 `devDependencies` | 构建、测试、客户端打包 |
| `package.json` 的 `dependencies` | 服务端运行时依赖；当前为空 |
| `package.json` 的 `peerDependencies` | 必须由 DSH 宿主共享的单例 |
| `lib/` | `npm run build` 生成的 host/client 产物，gitignore |
| `lib/client.js` | 客户端预构建 bundle |

客户端重型库（Excalidraw、Mermaid、markdown-it、CodeMirror 等）放在 `devDependencies`，由 esbuild 打进 `lib/client.js`；本地 link 安装时不会单独安装它们。

打包指纹只由产物内容决定：客户端构建用 `--preserve-symlinks` 保留 symlink 的 `node_modules` 路径，`scripts/evidence/evidence-compose.mjs` 打包时归一化文件模式，并拒绝仍嵌入检出绝对路径的产物；因此同一个提交在普通检出与 symlink `node_modules` 的检出下得到同一个 `artifactSha256`。

## 本地插件开发

第一次把当前 checkout 装进 profile：

```sh
npm run dev:plugin-install
```

该命令把插件以 `link:` 依赖挂到 `$DSH_PROFILE`（默认 `web`），不生成 tarball，也不重新解析整个 profile 的依赖树。随后重启 DSH，或让 live profile 应用变更。

日常改代码：

```sh
npm run dev:plugin-hot
```

`dev:plugin-hot` 执行构建并检查 link 状态；宿主是否免重启取决于当前 profile 的 live 能力，无法确认时重启 DSH。

其他命令：

```sh
npm run dev:plugin-status       # 检查 link、bundle 列表与构建产物
npm run dev:plugin-uninstall    # 移除 link 安装
```

客户端 sourcemap 默认生成，供浏览器覆盖率使用；发布包通过 `files` 白名单排除。需要更小的本地构建时关闭：

```sh
DSH_COWORK_SOURCEMAP=0 npm run build
```

sourcemap 只留在本地，不提交。

## 检查命令

1. 写代码时用 `npm run dev:preflight -- --complexity` 检查改动。快速诊断只使用相关测试的覆盖率。
2. 提交前用 [find-simplifications](../.agents/skills/find-simplifications/SKILL.md) 检查是否能复用现有实现或简化分支。
3. 推送前运行 `npm run dev:preflight`，确认静态检查、单元覆盖率和代码健康检查通过。默认按当前分支选择目标，可用 `--base <ref>` 指定。预检检查本地工作树，heavy 由 CI 运行。

```sh
npm run check:repo-rules              # 可执行约定、文档发布清单、E2E 证据
npm run check:rules-self-test    # 证明检查本身能失败
npm test                   # 契约与行为测试
npm run test:unit      # 逐文件覆盖率门禁
npm run check:typescript          # host + client 类型检查
npm run build              # host + client 构建
npm run test:host-smoke    # 临时 DSH profile 启动检查，需要 dsh
npm run test:e2e           # keyless E2E，需要 dsh
```

单个 gate 的本地入口是 `npm run gates -- run <gate>`，由 runner 负责机器锁、超时并写 ledger；本地发布被 `prepublishOnly` 拒绝，只能由 release workflow 发布。

新旧命令对照（gate id 等于脚本名把 `:` 换成 `-`）：

| 旧 | 新 |
|---|---|
| `npm run check` | `npm run check:repo-rules` |
| `npm run check:self-test` | `npm run check:rules-self-test` |
| `npm run typecheck` | `npm run check:typescript` |
| `npm run invariant-delta` | `npm run check:invariant-delta` |
| `npm run gates -- code-health` | `npm run check:code-health` |
| `npm run transcripts:check` | `npm run check:transcripts` |
| `npm run test:coverage` | `npm run test:unit` |
| `npm run test:coverage:layered` | `npm run coverage:layered` |
| 旧 gate `host-smoke`（脚本 `npm run test:host-smoke`） | 新 gate `test-host-smoke` |
| 旧 gate `host-smoke-floor`（脚本 `npm run test:host-smoke`） | 新 gate `test-host-smoke-floor` |
| 旧 gate `e2e`（脚本 `npm run test:e2e`） | 新 gate `test-e2e` |
| 旧 gate `e2e-floor`（脚本 `npm run test:e2e`） | 新 gate `test-e2e-floor` |
| `npm run verify:negative` | `npm run test:negative-controls` |
| `npm run reproduce` | `npm run test:reproductions` |
| `npm run verify:evidence` | `npm run evidence:verify` |
| `npm run verify:release` | `npm run release:verify` |
| `npm run pack:check` | `npm run release:pack-check` |
| `npm run change-scope` | `npm run dev:change-scope` |
| `npm run gate-artifact` | `npm run dev:gate-artifact` |
| `npm run review:marker` | `npm run dev:review-marker` |
| `npm run fallow:audit` / `fallow:health` / `fallow:report` | `npm run dev:fallow-audit` / `dev:fallow-health` / `dev:fallow-report` |
| `npm run session:cost` / `closeout:record` | `npm run dev:session-cost` / `dev:closeout-record` |
| `npm run hooks:install` | `npm run dev:hooks-install` |
| `npm run plugin:status` / `install` / `uninstall` / `hot` | `npm run dev:plugin-status` / `dev:plugin-install` / `dev:plugin-uninstall` / `dev:plugin-hot` |
| `npm run transcripts:record` | `npm run evidence:transcripts-record` |
| `npm run coverage:check` / `coverage:merge` | `npm run evidence:coverage-check` / `evidence:coverage-merge` |
| `npm run mutation:cache` | `npm run evidence:mutation-cache` |
| `npm run ui:capture` | `npm run evidence:ui-capture` |
| `npm run test:visual:update` | `npm run dev:visual-update` |
| `npm run check:clean` | `npm run dev:clean-check` |
| `npm run test:mutation:coverage` | `npm run dev:mutation-coverage` |
| `npm run release` | `npm run release:publish` |

`test:host-smoke` 和 `test:e2e` 使用临时 DSH home，不读写用户的真实 profile。`test:e2e:live` 需要 `DEEPSEEK_API_KEY` 等提供方配置；它写入 `release.json` 的 `live` 段，是 `evidence-compose` 的 `REQUIRED_LANES` 与 `release:verify` 的 blocking lane，不是仅观测 lane。

## GitHub Actions 与 CI

这一节是给 agent 的 GitHub Actions 操作索引：workflow 文件、六个 job、跳过规则、base 前进、job summary 格式要点和本地核对命令。为什么这样设计见 [github-workflow.md](github-workflow.md)，heavy 端到端流程、信任边界、宿主矩阵与 action 缓存见 [heavy-run.md](heavy-run.md)，workflow YAML、注释、日志与 summary 规则见 [.github/AGENTS.md](../.github/AGENTS.md)。

### Workflow 分工

| 文件 | `name:` | 触发 | 职责 |
|---|---|---|---|
| [ci.yml](../.github/workflows/ci.yml) | CI | 指向 `main` 或 `plan/**` 的 PR 更新或任何 label 事件；push 到 `main` | `scope`、`static`、`unit`、`heavy`、`pr-gate`；push 时只跑 `base-recheck` |
| [heavy-nightly.yml](../.github/workflows/heavy-nightly.yml) | Heavy Nightly | `schedule`、`workflow_dispatch` | 在 `main` 上跑 nightly 聚合（含 `test-unit` 与 `test-visual`，`Run nightly mode` 前用 `heavy-visual-baselines.mjs` 准备 baselines；不含 `coverage-gaps`）和 host 矩阵 |
| [mutation-nightly.yml](../.github/workflows/mutation-nightly.yml) | Mutation Nightly | `schedule`、`workflow_dispatch` | 每晚分片跑完整变异测试 |
| [live.yml](../.github/workflows/live.yml) | Live evaluation | `schedule`、`workflow_dispatch`、`live-eval` label | 注入提供方 secret 的固定评测 |
| [release.yml](../.github/workflows/release.yml) | Publish plugin | `v*` tag；`workflow_dispatch`（`dry_run` 默认 true） | 前置校验 tag 提交在 main、合并 PR head 必需检查成功、main push CI 无失败、Heavy Nightly 成功，跑 `gates release` 后发布或演练 |

`ci.yml` 的 PR job 都检出同一个合并提交 `refs/pull/N/merge`。`HEAD^1` 是 base，`HEAD^2` 是 PR head。`static` 默认深度 2，`sync/` 或 `plan/` 分支取完整历史；不检出或修改 PR 分支本身。`static` 步骤用 `PLAN_CHECK_HEAD_REF`、`PLAN_CHECK_BASE_REF` 从 `github.event.pull_request` 传入分支名。
`live.yml` 使用独立 CI 账号，余额即硬上限；`Run the live evaluation` step 通过 `LIVE_MAX_REQUESTS`（默认 110）、`LIVE_MAX_TOKENS`（默认 2200000）、`LIVE_MAX_RETRIES`（默认 1）限制用量，不限并发，请求数和 token 上限不变；超限以非 0 退出并在日志与 job summary 写 `hit the live budget: N requests / M tokens`，余额不足提示请为 CI 账号充值。

live 已暂停（GitHub 手动停用：`gh workflow disable live.yml`）；触发条件保留不动，重新启用前先完成重新设计。

### ci.yml 的六个 job

| job | 显示名 | 运行条件 | 做什么 |
|---|---|---|---|
| `scope` | Scope the change | 非 push | 运行 [classify-change.mjs](../scripts/ci/classify-change.mjs)，输出 `base_sha`、`head_sha`、`docs_only`、`core_only`、`heavy`、`heavy_run` |
| `static` | Run static checks | 非 push | `npm run gates -- static --base "$(git rev-parse HEAD^1)"`：`check-repo-rules`、`check-rules-self-test`、`check-invariant-delta`、`check-typescript`、`check-plan-check`，docs-only 也跑 |
| `unit` | Run unit tests with coverage | 非 docs-only | `npm run gates -- unit`，同一 job 内跑 `check-code-health`（`CODE_HEALTH=off` 时跳过）和 `dev:fallow-health`，上传 `test-unit` |
| `heavy` | Run host checks on the heavy runner | `scope` 输出 `heavy_run=true`，且依赖的 `static`/`unit` 成功（依赖失败时自动 skipped，`pr-gate` 仍因失败 job 失败） | 在 `[self-hosted, heavy]` 上运行 heavy 聚合（含 `test-visual`，`Run heavy mode` 前准备视觉 baselines），上传 `heavy-result`；不写 GitHub 状态或 PR 评论 |
| `pr-gate` | Require all checks to pass | 非 push，且 `!cancelled()` | 运行 [require-jobs.mjs](../scripts/ci/require-jobs.mjs)：`scope`、`static` 必须成功；`unit` 只在 docs-only 时允许 skipped；`heavy` 只在 `scope` 判定不需要时允许 skipped（`static`/`unit` 失败导致 `heavy` 被依赖跳过时，仍按 `static`/`unit` 失败判红） |
| `base-recheck` | Invalidate stale PR verdicts | 仅 push 到 `main` | 用 `secrets.RECHECK_LABEL_TOKEN` 给每个打开的非草稿 PR 先摘再挂 `recheck` 标签 |

唯一的 required check 是 `pr-gate` 的显示名 `Require all checks to pass`；ruleset 按显示名匹配，改名时两边一起改。`pr-gate` 被取消或跳过不算通过；PR 修改 `.github/workflows/ci.yml` 会改变自己运行的检查，因此这类改动需要人工审查。`scope` 非 success 时 `pr-gate` 只报 scope 结论，`static`/`unit`/`heavy` 行标为 `not evaluated (scope failed)`。

### 跳过规则与 base 前进

- 除依赖 job 失败导致的跳过外，`scope` 是唯一决定 skipped 的地方：docs-only（只改 `docs/**` 和 `README.md`）跳过 `unit` 与 `heavy`；core-only（只改 `src/domains/**`、`src/store/**`、`tests/domains/**`、`tests/store/**`、`docs/**`、`.agents/**`、`README.md`，且不碰 `package.json`、`package-lock.json`、`cordis.patch.yml`）在没有 `heavy` label 时跳过 `heavy`。`heavy` 的 `needs` 含 `static`、`unit`，它们失败时 GitHub 会自动跳过 `heavy`；这不是 `scope` 放宽，`pr-gate` 仍因 `static`/`unit` 失败而失败。
- `heavy_run=true` 只有同仓库 PR 且满足下列之一：带 `heavy` label，或 head 分支以 `agent/`、`task/`、`sync/`、`snapshot/` 或 `plan/` 开头且仓库变量 `HEAVY_AUTO` 不为 `false`。fork 的 `heavy_run` 恒为 `false`，非 docs-only 时 `pr-gate` 失败并提示改为同仓库分支；信任边界见 [heavy-run.md#3-触发条件与信任边界](heavy-run.md#3-触发条件与信任边界)。
- 不因 `main` 前进更新 PR 分支。`push: main` 的 `base-recheck` 摘挂 `recheck` 标签触发新合并提交上的完整重跑；`GITHUB_TOKEN` 打的标签不会触发 workflow，所以使用 PAT；解决冲突会改变 head，需要重新审查。

### Job summaries

每个 job 追加一份 [job-summary.mjs](../scripts/lib/job-summary.mjs) 渲染的 Markdown summary：`## <job 显示名>`、一句 `✅ passed`/`❌ failed`/`⚠️ degraded` 结论与原因、`### Inputs`、`### Results` 表格、折叠在 `<details>` 中的长内容、`### Artifacts`；不写 token 或凭据。本地未设置 `GITHUB_STEP_SUMMARY` 时静默跳过，单文件到 1 MiB 截断并写明提示。格式、日志和 YAML 约束以 [.github/AGENTS.md](../.github/AGENTS.md) 为准；为什么统一格式和失败/降级语义见 [github-workflow.md](github-workflow.md)。

### 本地检查与核对

```sh
npm run dev:change-scope -- --base origin/main
npm run dev:gate-artifact -- --base origin/main
node scripts/dev/heavy-runner-action-cache.mjs --cache-dir "$ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE" --check
```

- 本地证据选择见 [检查命令](#检查命令)、[testing.md](testing.md) 与 [pre-push-checks](../.agents/skills/pre-push-checks/SKILL.md)。
- 核对设置：workflow 与命令看 [.github/workflows/](../.github/workflows/ci.yml)、[tools/workflow.json](../tools/workflow.json)、[tools/gates/graph.mjs](../tools/gates/graph.mjs)；跳过与聚合看 [classify-change.mjs](../scripts/ci/classify-change.mjs)、[require-jobs.mjs](../scripts/ci/require-jobs.mjs) 及其 guard；heavy 看 [.github/workflows/ci.yml](../.github/workflows/ci.yml)、[heavy-run.md](heavy-run.md)、[heavy-nightly.yml](../.github/workflows/heavy-nightly.yml)；发布看 [release.yml](../.github/workflows/release.yml)、[release-precheck.mjs](../scripts/ci/release-precheck.mjs)、[require-heavy-nightly.mjs](../scripts/ci/require-heavy-nightly.mjs)；GitHub 远端 Rules 页面只要求 `Require all checks to pass`，合并方式为 merge commit。

## 本地 git 钩子（可选）

仓库在 `.githooks/` 提供两个钩子，可以装进当前 worktree：

```sh
npm run dev:hooks-install
```

- `pre-commit` 运行 `git diff --cached --check`，暂存内容有行尾空白等错误时阻止提交。
- `pre-push` 按 stdin 传来的 ref 逐个解析并运行 `npm run gates -- quick --affected --base <base>`。`task/<KEY>-*` 与 `sync/<KEY>-*` 用唯一匹配的完整 ref `refs/remotes/origin/plan/<KEY>-*`，`plan/*` 用 `origin/main`；其他分支和原来一样取 `@{u}`，没有上游时回退 `origin/main`。`task/*`、`sync/*` 运行时给 gate 设置 `PLAN_CHECK_HEAD_REF`（推送分支）与 `PLAN_CHECK_BASE_REF`（匹配到的 Plan 分支名），`plan/*` 与其他分支清掉调用者传入的同名变量；本地 `check.mjs` 用 `git merge-base <base> <head>` 作为实际比较的 base，没有唯一合并基时退出 2。`task/*`、`sync/*`、`plan/*` 必须指向当前 HEAD，否则失败并提示先检出该分支再单独推送；所有 ref 检查完才开始跑 gate；匹配不到或不唯一时失败并提示先 `git fetch origin`；删除远端分支跳过。

安装器先打开共享仓库配置里的 `extensions.worktreeConfig`（git 读取 per-worktree 配置的前提），再把 `core.hooksPath=.githooks` 写进当前 worktree 的 `config.worktree`。命令幂等，重复执行不改变任何值，也不写共享的 `core.hooksPath`。钩子只对安装它的 worktree 生效；git 在新增 worktree 时会复制主 worktree 的 `config.worktree`，所以安装之后新建的 worktree 会继承这个设置，需要时在那里单独撤销。

只撤销当前 worktree：

```sh
git config --worktree --unset core.hooksPath
```

`extensions.worktreeConfig` 是共享配置，其他 worktree 可能仍在使用，安装器不会替你撤销它；确认没有 worktree 依赖 per-worktree 配置后，再执行 `git config --local --unset extensions.worktreeConfig`。

`--no-verify` 的边界：钩子只是本地提速手段，CI（`pr-gate` 汇总的 `static`、`unit`、`heavy` lane）才是唯一权威。只有明确知道某个钩子在本机不可用、并且已经用等价命令完成验证时，才可以用 `git commit --no-verify` 或 `git push --no-verify`，并在提交说明或 PR 里写明替代命令；不得用 `--no-verify` 绕过已知失败。

## 常见问题

- `tsc: not found`：依赖未安装，运行 `npm ci`。
- `dsh: command not found`：`npm run build` 不需要 DSH，但 `dev:plugin-install`、host smoke 和 E2E 需要安装 DSH app/CLI。
- npm peer 冲突：确认仓库根 `.npmrc` 的 `legacy-peer-deps=true` 生效后运行 `npm ci`；不要用 `--force` 绕过。
- `lib/` 缺失或过期：运行 `npm run build`；`lib/` 不入 git。
- 安装后仍加载旧代码：重启 DSH；当前 profile 是否支持 live 应用以宿主能力为准。

## 不在本仓库做的事

- 不把 profile 的本地插件或 registry 缓存 vendor 进本仓库。
- 不提交 `lib/`、`*.tgz`、`node_modules/` 或 sourcemap。
