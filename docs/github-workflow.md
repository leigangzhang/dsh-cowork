# GitHub 协作流程

本文说明一次改动如何从本地分支进入 `main`：PR 上运行哪些检查、`pr-gate` 如何裁决、heavy 在什么条件下运行，以及审查、合并和发布各由谁执行。默认人工合并；自动合并的授权例外见 [AGENTS.md](../AGENTS.md)。插件内部的 topic、work item 与 review request 协作见 [subsystems/routing.md](subsystems/routing.md)，测试命令和证据选择见 [testing.md](testing.md)。

## 1. 当前工作流

一个触发频率对应一个 workflow 文件（[.github/AGENTS.md](../.github/AGENTS.md) 拥有规则）：

| 文件 | `name:` | 触发 | 职责 |
|---|---|---|---|
| [ci.yml](../.github/workflows/ci.yml) | CI | PR 更新或任何 label 事件；push 到 `main` | `scope`、`static`、`unit`、`heavy`、`pr-gate`；push 时只跑 `base-recheck` |
| [heavy-nightly.yml](../.github/workflows/heavy-nightly.yml) | Heavy Nightly | `schedule`、`workflow_dispatch` | 在 `main` 上跑 nightly 聚合和 host 矩阵 |
| [mutation-nightly.yml](../.github/workflows/mutation-nightly.yml) | Mutation Nightly | `schedule`、`workflow_dispatch` | 每晚分片跑完整变异测试 |
| [live.yml](../.github/workflows/live.yml) | Live evaluation | `schedule`、`workflow_dispatch`、`live-eval` label | 注入提供方 secret 的固定评测 |
| [release.yml](../.github/workflows/release.yml) | Publish plugin | `v*` tag | 校验证据与 Heavy Nightly 后发布 npm 包 |

`ci.yml` 的 PR 触发类型是 `opened`、`synchronize`、`reopened`、`ready_for_review`、`labeled`，目标是 `main`。任何 label 事件都完整重跑当前合并提交；`recheck` 用来在当前合并提交上重新运行，`heavy` 强制需要 heavy 的同仓库 PR 运行它。`push: main` 只用于让打开的 PR 重新进入运行。

所有 PR job 检出同一个合并提交 `refs/pull/N/merge`（`github.sha`）：`HEAD^1` 是当时的 base，`HEAD^2` 是 PR head。PR job 不检出或修改 PR 分支本身。

## 2. CI 的六个 job

| job | 显示名 | 运行条件 | 做什么 |
|---|---|---|---|
| `scope` | Scope the change | 非 push | 运行 [classify-change.mjs](../scripts/ci/classify-change.mjs)，输出 `base_sha`、`head_sha`、`docs_only`、`core_only`、`heavy`、`heavy_run` |
| `static` | Run static checks | 非 push | `npm run gates -- static --base "$(git rev-parse HEAD^1)"`：`repo-rules-check`、`rule-checker-test`、`invariant-delta-check`、`typescript-check`，docs-only 也跑 |
| `unit` | Run unit tests with coverage | 非 docs-only | `npm run gates -- unit`；同一 job 内随后跑 `code-health`（`CODE_HEALTH=off` 时跳过该 step）并上传 `unit-coverage` |
| `heavy` | Run host checks on the heavy runner | `scope` 输出 `heavy_run=true` | 在 `[self-hosted, heavy]` 上跑 `npm run gates -- heavy`，上传 `heavy-result`；不写 GitHub status 或 PR 评论 |
| `pr-gate` | Require all checks to pass | 非 push，且 `!cancelled()` | 运行 [require-jobs.mjs](../scripts/ci/require-jobs.mjs)：`scope`、`static` 必须成功；`unit` 只在 docs-only 时允许 skipped；`heavy` 只在 `scope` 判定为不需要时允许 skipped |
| `base-recheck` | Invalidate stale PR verdicts | 仅 push 到 `main` | 用 `secrets.RECHECK_LABEL_TOKEN` 给每个打开的非草稿 PR 先摘再挂 `recheck` 标签 |

只有一个 required check：`pr-gate` 的显示名 `Require all checks to pass`。ruleset 按显示名匹配它；改名时两边一起改。`pr-gate` 被取消或跳过不算通过；PR 自己修改 `.github/workflows/ci.yml` 会改变自己运行的检查，因此这类改动需要人工审查。

### 跳过规则归 `scope`

`scope` 是唯一决定 skipped 的地方：

- docs-only（只改 `docs/**` 和 `README.md`）跳过 `unit` 与 `heavy`；
- core-only（只改 `src/domains/**`、`src/store/**`、`tests/domains/**`、`tests/store/**`、`docs/**`、`.agents/**`、`README.md`，且不碰 `package.json`、`package-lock.json`、`cordis.patch.yml`）在没有 `heavy` label 时跳过 `heavy`；
- `heavy_run` 只有同仓库 PR 且满足下列之一才为 true：带 `heavy` label，或 head 分支以 `agent/` 开头且仓库变量 `HEAVY_AUTO` 不为 `false`。fork PR 永远不进入 self-hosted 运行器。
- fork PR 永远不进入 self-hosted 运行器；非 docs-only 的 fork PR 的 `heavy` 仍为 required 但 `heavy_run=false`，`pr-gate` 会因此失败并提示需要同仓库 PR，需要先把改动转到同仓库分支。

其他 job 不重新分类。判定逻辑和反例都在 `classify-change.mjs` 及其 guard 测试里。

### base 前进

不因 `main` 前进而更新 PR 分支。`main` 前进后 `base-recheck` 给打开的 PR 摘挂 `recheck` 标签，触发一次新运行；新运行检出新的合并提交并重跑全部 job。`GITHUB_TOKEN` 打的标签不会触发 workflow，所以这一步使用 PAT（`secrets.RECHECK_LABEL_TOKEN`）。普通 label 事件也会触发完整运行。

审查在旧 head 上的结论是否仍适用于新 head，由维护者按改动路径判断；解决冲突会改变 head，必须重新审查。

### Job summaries

每个 job 的步骤把统一格式的 Markdown 追加到 `$GITHUB_STEP_SUMMARY`；渲染与写入统一走 [job-summary.mjs](../scripts/ci/job-summary.mjs)，本地未设置该变量时静默跳过，不报错。

- 标题是 `## <job 显示名>`，第一行是一句结论：`✅ passed`、`❌ failed` 或 `⚠️ degraded`，后面写原因。
- `### Inputs` 列出 event、base/head 短 SHA，以及决定本 job 判定的 env/输入；不写 token 或任何凭据。
- `### Results` 是表格：默认列为 `check | result | time | reason`，`reason` 写判定依据；`pr-gate` 使用 `job | result | required? | verdict | reason`；没有耗时的行写 `-`。
- 长内容（完整路径清单、分模块覆盖率表、fallow 完整报告、coverage-gaps 文本）放在 `<details><summary>…</summary>` 折叠块里。
- `### Artifacts` 列出本 job 上传的 artifact 名称（如 `unit-coverage`、`heavy-result`）；没有时写 `none`。
- 单个 job 的 summary 文件总量控制在 1 MiB 内，超出时截断并写明截断提示。

各 job 的 summary 内容：`scope` 写 `docs_only`、`core_only`、`heavy`、`heavy_run` 及理由、改动路径数量与折叠清单；`static` 写 4 个静态 gate 与 invariant-delta 的 affected/unchanged red 数量；`unit` 写 unit-coverage 结果、owner map 门槛结论、`src` 分模块覆盖率表、fallow-gate 的 introduced/worsened 与 fallow health 判定行/分数及折叠的 fallow 报告；`heavy` 写 unit 覆盖率来源（reused/local 及原因）、10 个 heavy gate（含 blocking 标记）、heavy-result 判定与 reasons、e2e/browser/visual 关键计数和折叠的 coverage-gaps；`pr-gate` 写逐项 `job` 裁决表；`base-recheck` 写每个 PR 的编号、标题、是否跳过 draft、摘挂标签结果与失败原因。

## 3. 本地检查与证据

作者按改动范围选择测试（见 [tools/workflow.json](../tools/workflow.json) 与 [testing.md](testing.md)）：

```sh
npm run change-scope -- --base origin/main   # committed/staged/unstaged/untracked 路径
npm run gate-artifact -- --base origin/main  # HEAD、合并 base、二进制 diff SHA-256、porcelain
```

`tests/acceptance/evidence/release.json` 由 `npm run evidence:record` 在干净工作区录制，`npm run verify:evidence` 校验 freshness，`npm run verify:release` 在发布前按 severity 与 lane 判定。E2E 范围或版本变化时必须重录；录制后只有 evidence-only 路径变化时不需要重录。

本地检查通过不代表 GitHub 上的 `pr-gate` 或 heavy 通过；PR 的 `Testing`、`Evidence` 和 `Not run` 要写实际运行过的命令与结果。

## 4. PR 阶段

1. **提交并创建 PR**：使用一个 `agent/<topic>` 分支；PR 标题使用 Conventional Commits，正文按 [pr-description](../.agents/skills/pr-description/SKILL.md) 写 `Motivation`、`Changes`、`Testing`、`Evidence`。
2. **等待 `pr-gate`**：`static`、`unit`（非 docs-only）和所需的 `heavy` 都通过后 `pr-gate` 才绿。`pr-gate` 变绿只表示这些 lane 在当前合并提交上成功。
3. **独立审查**：实现者不能做自己改动的最终审查者。审查者按 [code-review](../.agents/skills/code-review/SKILL.md) 读代码、测试设计和证据，必要时在隔离副本复跑；审查结论通过 PR review 评论发布。`review-verdict:v2` 标记是审查者本地生成的记录（`npm run review:marker`），不是 CI 输入，没有 workflow 读取它。
4. **人工合并**：维护者核对测试、审查结论和 `pr-gate` 后手动合并（merge commit）。仓库不使用 auto-merge、merge queue 或 merge train；自动合并例外见 [AGENTS.md](../AGENTS.md)。

`heavy` 的运行细节、结果读取和排查见 [heavy-run.md](heavy-run.md)。

## 5. 每晚检查与发布

- [heavy-nightly.yml](../.github/workflows/heavy-nightly.yml) 每天 `5 15 * * *`（UTC）在 `main` 上跑 `npm run gates -- nightly --base origin/main`；失败时创建或更新 `heavy-nightly` issue，恢复后评论并关闭。也可手动 dispatch。
- [mutation-nightly.yml](../.github/workflows/mutation-nightly.yml) 在两台本机 runner 上分片跑完整变异测试；只由 `schedule`/`workflow_dispatch` 触发，规则见 [tests/mutation.md](../tests/mutation.md)。
- [live.yml](../.github/workflows/live.yml) 需要提供方 secret，只由 `schedule`、`workflow_dispatch` 和 `live-eval` label 触发，不会成为 PR 阻塞项。
- [release.yml](../.github/workflows/release.yml) 推送 `v*` tag 触发，发布前校验版本与 `package.json` 一致，依次运行测试、仓库约定、发布证据与发布 gate；还要求发布 head（tag 指向的提交）上最近一次 Heavy Nightly 运行成功（[require-heavy-nightly.mjs](../scripts/ci/require-heavy-nightly.mjs)）。nightly 没覆盖该提交时，先手动 dispatch Heavy Nightly，成功后再打 tag。发布只在 tag 上发生，不随合并发生。

## 6. 合并后

合并到 `main` 产生一个 merge commit，来源分支自动删除；`push: main` 上的 `base-recheck` 会让其他打开的 PR 重跑。合并后的行为以 `main` 上的实际运行和证据为准。

## 7. 如何核对当前设置

1. workflow 与命令：[.github/workflows/](../.github/workflows/ci.yml)、[tools/workflow.json](../tools/workflow.json)、[tools/gates/graph.mjs](../tools/gates/graph.mjs)；
2. PR 检查与跳过规则：[.github/workflows/ci.yml](../.github/workflows/ci.yml)、[classify-change.mjs](../scripts/ci/classify-change.mjs)、[require-jobs.mjs](../scripts/ci/require-jobs.mjs)；
3. heavy：[heavy-run.md](heavy-run.md)、[ci.yml](../.github/workflows/ci.yml)、[heavy-nightly.yml](../.github/workflows/heavy-nightly.yml)；
4. 发布：[release.yml](../.github/workflows/release.yml)、[require-heavy-nightly.mjs](../scripts/ci/require-heavy-nightly.mjs)；
5. GitHub 远端设置（Rules 页面）：只要求 `Require all checks to pass`，合并方式为 merge commit；设置不由仓库文件改变，按页面核对。

workflow、脚本或 ruleset 改动后同步更新本文，并运行受影响的 guard；只改文档时至少运行 `npm run check`。

## 8. 事实来源

| 事实 | 来源 |
|---|---|
| PR 检查、跳过与 required check | [ci.yml](../.github/workflows/ci.yml)、[classify-change.mjs](../scripts/ci/classify-change.mjs)、[require-jobs.mjs](../scripts/ci/require-jobs.mjs) |
| PR 合并提交身份与 base 前进 | [ci.yml](../.github/workflows/ci.yml)、[base-recheck.mjs](../scripts/ci/base-recheck.mjs) |
| heavy 运行、结果与排查 | [heavy-run.md](heavy-run.md)、[ci.yml](../.github/workflows/ci.yml) |
| 每晚与发布 | [heavy-nightly.yml](../.github/workflows/heavy-nightly.yml)、[mutation-nightly.yml](../.github/workflows/mutation-nightly.yml)、[live.yml](../.github/workflows/live.yml)、[release.yml](../.github/workflows/release.yml) |
| 本地证据记录 | [gate-artifact.mjs](../scripts/review/gate-artifact.mjs)、[change-scope.mjs](../scripts/review/change-scope.mjs) |
| 测试分层与命令 | [testing.md](testing.md) |
| 审查方法 | [code-review](../.agents/skills/code-review/SKILL.md) |
