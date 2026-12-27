# Heavy runner 运行与设计

本文说明 heavy 为什么存在、在什么条件下运行、如何复用 unit 覆盖率、结果怎样进入 `pr-gate`，以及 self-hosted runner 的信任边界、action 归档缓存、宿主矩阵、排查和回滚。GitHub 流程总览见 [github-workflow.md](github-workflow.md)，workflow/job 速查见 [development.md](development.md#github-actions-与-ci)，宿主矩阵与 nightly 规则也见 [testing.md](testing.md)。

## 1. 为什么需要 heavy

GitHub 提供的 Ubuntu runner 能稳定运行 `npm run check:repo-rules`、静态 gate、unit 测试与覆盖率、code-health；它没有安装真实 DSH 宿主、Chromium、机器本地 visual baselines，也不适合承担需要数分钟真实进程、浏览器和宿主交互的测试。heavy 在本机 `[self-hosted, heavy]` runner 上补上这些证据：

- `test:host-smoke` 启动真实 DSH profile，打包后的插件在临时宿主中加载；
- `test:browser` 与 `coverage:layered` 需要真实宿主和 Chromium，并合并 unit/browser 两组结果；
- `test:e2e` 运行 keyless E2E 场景，覆盖跨进程会话、工具执行、store 写入和面板路由；
- visual baselines 是 darwin 机器本地数据，不能从 git 或干净的 origin clone 得到；
- coverage-gaps 作为观测输出记录 changed uncovered lines，不阻塞判定。

heavy 不是第二个 required check，也不是代码审查；它只是 `pr-gate` 需要的 `heavy` job，补充托管 runner 无法提供的真实环境测试。`pr-gate` 只保证被选中的命令在同一次运行中成功，不保证行为一定被断言覆盖。

## 2. 适用范围与当前状态

- heavy 是 [ci.yml](../.github/workflows/ci.yml) 的 `heavy` job，不再有独立 workflow；它随 PR 事件与 `push: main` 的 CI run 一起调度，`push` 时被 `if` 跳过。
- 它只在 `[self-hosted, heavy]` 上运行，权限保持 `contents: read`；不写 commit status、不创建 PR 评论，只上传 `heavy-result` artifact。
- 所有 job 检查同一个合并提交 `github.sha`；base 是 `HEAD^1`，PR head 是 `HEAD^2`。每个新提交或新的合并提交都需要新的运行，没有跨 run 或跨提交复用的 heavy 结果。
- `heavy-result.json` 记录 head、base、currentMain、diff SHA-256、porcelain、每条命令的退出码与信号、unit 覆盖率来源和 coverage-gaps 的有界文本；artifact 保留 14 天，被 `.gitignore` 忽略，不提交，也不当作 release evidence。
- `pr-gate` 在 [require-jobs.mjs](../scripts/ci/require-jobs.mjs) 中把 `heavy` 作为 need：成功即可；除 `static`/`unit` 失败导致 `heavy` 被依赖自动跳过外，只有 `scope` 判定 `heavy=skip` 时才允许 skipped。依赖失败时 `heavy` 虽然 skipped，`pr-gate` 仍因 `static`/`unit` 失败而失败；`heavy=required` 且不是依赖失败导致的 skipped 时，`pr-gate` 失败并提示需要 `heavy` label。
- 机器路径来自仓库变量 `HEAVY_REPO_PATH`，不写死在 workflow 中；本机 checkout 必须包含 `.git` 且 `origin` 指向仓库。visual baselines 使用该 checkout 的 `tests/visual/__screenshots__/`。
- `heavy` 与 `scope`、`static`、`unit` 的 job summary 由 [job-summary.mjs](../scripts/lib/job-summary.mjs) 按 gate 声明的 `summary` 片段拼装，格式原语在 [summary-format.mjs](../scripts/lib/summary-format.mjs)，各 workflow 的渲染器放在对应 CI 脚本旁；fixture 快照测试保证输出逐字节不变，格式要点见 [development.md](development.md#job-summaries)。
- `heavy-nightly` 与 `heavy` job 使用同一内联 checkout：从 `vars.HEAVY_REPO_PATH` 克隆、按 `github.sha` 从 origin 拉取并 detach，并把 `origin/main` 指向该提交（nightly 聚合用 `--base origin/main`）；该 workflow 没有 `uses:`。宿主二进制来自仓库变量 `DSH_BIN_PATH`（同时传给 `DSH_BIN_LATEST` 与 `DSH_BIN_FLOOR`）；两个变量未设置或二进制不可执行时在 checkout 后明确报错，不继续使用空路径。
- 两种 heavy 都包含 `test-visual` gate；`MODES.heavy` 另含 `test-mutation` 与观察项 `coverage-gaps`，`MODES.nightly` 不含这两项，改为在同一个聚合里跑完整的 `static`（`check-repo-rules`、`check-rules-self-test`、`check-invariant-delta`、`check-typescript`）、`test-unit` 与 floor 宿主通道（mode 清单由 [modes.mjs](../tools/gates/modes.mjs) 拥有，gate 声明见 [graph.mjs](../tools/gates/graph.mjs)）。nightly 不跑 `coverage-gaps`，因为它的 checkout 把 `origin/main` 指向被测提交本身，changed-line 列表恒为空；PR heavy 保留该观察项并复用同 run 的 CI unit artifact，nightly 没有 CI run 可复用，因此没有单独的 unit 步骤，`test-unit` 作为 gate 在 `Run nightly mode` 内运行（`needs: build`），随后由 `DSH_COVERAGE_MERGE_ONLY=1` 的 `coverage-layered` 合并它与 `test-browser` 生成的报告。`heavy-nightly` 复用 PR heavy 的 `Prepare visual baselines` step（`id: visual_baselines`）：在 `Install Chromium` 之后、`Run nightly mode` 之前调用 [heavy-visual-baselines.mjs](../scripts/lib/heavy-visual-baselines.mjs)，从 `HEAVY_REPO_PATH` 的 `tests/visual/__screenshots__/` 把 darwin-only 基线镜像进 workspace；基线缺失会直接失败，并由工单列为失败步骤。
- 发布要求：`release.yml` 先运行 [release-precheck.mjs](../scripts/ci/release-precheck.mjs)，确认 tag 提交在 `main` 上、来自合并且产生它的 PR head 上 `Require all checks to pass` 是 success、该提交在 main 上的 push CI（`base-recheck` 等）没有失败、以及 [require-heavy-nightly.mjs](../scripts/ci/require-heavy-nightly.mjs) 检查的该提交最新 Heavy Nightly 成功（`head_sha == RELEASE_SHA`）；不在 PR 里产生的提交直接 fail closed，skipped 不算通过。Heavy Nightly 只按 `head_sha == RELEASE_SHA` 匹配，不检查触发 run 的 ref；这样足够，因为 heavy-nightly 按 `$GITHUB_SHA` 检出并断言 `rev-parse HEAD == $GITHUB_SHA`，任何 ref 上成功的 run 验证的都是同一个提交。任一项不满足即失败并给出补法：重跑该提交的 CI，或用 `gh workflow run heavy-nightly.yml --ref <tag 或分支>` 补跑；`--ref` 只接受分支或 tag 名（不能传任意 SHA），run 的 `head_sha` 与 workflow 检出的 `$GITHUB_SHA` 都是该 ref 当前指向的提交，成功后重跑 release workflow。前置校验通过后只运行 `npm run gates -- release`（`build`、`evidence-verify`、`release-verify`、`release-pack-check`），不重跑 typecheck、测试或 `npm run check:repo-rules`；`workflow_dispatch` 的 `dry_run` 默认 true，演练会跑前置校验与 `gates release` 但跳过 publish、provenance、打包和 GitHub Release。
- 工单：`heavy-nightly` 的 `Prepare nightly issue`（`if: always()`）把关键 step outcomes 与 gate ledger 交给 [nightly-issue.mjs](../scripts/ci/nightly-issue.mjs)（模板/分类在 [nightly-issue-render.mjs](../scripts/ci/nightly-issue-render.mjs)，GitHub 生命周期在 [nightly-issue-lifecycle.mjs](../scripts/ci/nightly-issue-lifecycle.mjs)，step 解析在 [nightly-issue-steps.mjs](../scripts/ci/nightly-issue-steps.mjs)）：Result 由步骤结果和 ledger 推导（不读 `job.status`，allowFailure 观察项不判红），Failure class 按基础步骤、gate 故障和 product 区分，统一模板列出失败步骤、Gates、复用/设计跳过与复现；ledger 缺失或无法解析时写诊断正文并列出各步骤结果。同一 label 只保留一个 open issue，再次变红更新正文并评论，恢复时注明 run/commit 后只关闭 bot 创建的 issue；checkout 失败导致 workspace 没有脚本时，inline 兜底只写固定标题、label、Result、Failure class 和失败步骤（用 STEP_OUTCOMES 里的 step id），不依赖 `HEAVY_REPO_PATH` 或尚未检出的工作树；步骤 id → 显示名只从对应 workflow YAML 的 step `id` / `name` 读取，脚本和 inline 兜底都不再手写映射表。

### 2.1 nightly 的定位、发布窗口与 PR 分工

- **职责。** nightly 是发布前提：定时运行验证届时的 `main` HEAD，手动补跑验证 `--ref` 指向的提交；precheck 另行确认发布提交在 `main` 历史上。模式差异见 [§2](#2-适用范围与当前状态)。
- **发布窗口。** `release.yml` 的 `RELEASE_SHA` 是 `github.sha`。发布要求同一提交最新一次 nightly 成功，较新的失败或未完成运行会让旧的成功失效。从 `main` 触发 dry-run 时，窗口是当前 `main` HEAD 的最新一次 nightly 已成功且 `main` 没有新提交。旧提交若仍在 `main` 历史上、自身最新一次 nightly 已成功且其余条件满足，打 tag 同样通过。
- **错过窗口。** 下一次定时运行验证届时的 `main` HEAD；发布固定旧提交须用指向它的分支或 tag 按 [上文「发布要求」](#2-适用范围与当前状态) 补跑，要求该提交最新一次 nightly 成功后再重跑 release。`main` 前进后，只有新提交的最新一次 nightly 缺失或未成功时，这项检查才失败。
- **PR 与 nightly 的分工。** PR heavy 验证触发时 GitHub 生成的合并提交，Plan 分支 → `main` 的集成 PR 也一样；它不能代替 nightly。定时 nightly 验证触发时已在 `main` 上的提交并多跑 floor 宿主；手动补跑验证 `--ref` 指向的提交。跳过 heavy 的条件见 [§3.1](#31-触发条件的设计)。

## 3. 触发条件与信任边界

### 3.1 触发条件的设计

除依赖 job 失败导致 `heavy` 被自动跳过外，`scope` 是唯一决定主动 skipped 的 job；高风险改动才付出本机 runner 的时间成本：

- **docs-only**（只改 `docs/**` 与 `README.md`）跳过 `unit` 和 `heavy`；
- **core-only**（只改 `src/domains/**`、`src/store/**`、`tests/domains/**`、`tests/store/**`、`docs/**`、`.agents/**`、`README.md`，且不碰 `package.json`、`package-lock.json`、`cordis.patch.yml`）在没有 `heavy` label 时跳过 `heavy`；
- 其余同仓库 PR 的 `heavy` 为 required；`heavy_run` 只有在 head 分支是 `agent/**`、`task/**`、`plan/**` 之一且仓库变量 `HEAVY_AUTO` 不为 `false`，或者 PR 带 `heavy` label 时为 true；
- 非 docs-only 的 fork PR 的 `heavy` 仍为 required，但 `heavy_run=false`，`pr-gate` 失败并提示需要同仓库 PR；需要先把改动转到同仓库分支；
- `heavy` 的 `needs` 是 `[scope, static, unit]`：`static` 或 `unit` 失败时 GitHub 自动把 `heavy` 标记为 skipped，这不是 `scope` 的跳过判定，`pr-gate` 仍因 `static`/`unit` 失败而失败；
- 任何 label 事件都会完整重跑当前合并提交；`recheck` 用于重新运行，`heavy` 强制需要 heavy 的同仓库 PR 运行它；
- `main` 上的 [heavy-nightly.yml](../.github/workflows/heavy-nightly.yml) 与 [mutation-nightly.yml](../.github/workflows/mutation-nightly.yml) 只由 `schedule`/`workflow_dispatch` 触发，不执行 PR head。

设计理由：docs-only 改动不改变运行时行为；core-only 改动限定了影响面，显式 label 可以让人选择加强验证；`agent/**`、`task/**`、`plan/**` 自动路径让日常开发默认获得本机证据，同时保留 `HEAVY_AUTO=false` 关闭自动运行的退路。分类逻辑和反例在 [classify-change.mjs](../scripts/ci/classify-change.mjs) 及其 guard 中。

### 3.2 信任边界与旧设计取舍

self-hosted runner 执行的是**同仓库 PR 的合并提交**：不仅测试代码和 `scripts/ci/*.mjs`，workflow 文件本身也随 PR 走。能向同仓库分支 push 的协作者已经可以修改 runner 上执行的代码，因此 heavy 只对同仓库可信协作者开放，fork 永远不进入 self-hosted runner。这是当前流程最重要的边界：

- 旧设计把 publisher、pre-run identity 和 classifier 从 `main` 的可信树导出到临时目录执行，避免 PR checkout 改写 `publish-heavy.mjs` 等脚本；代价是需要维护可信树导出、多个 workflow 和派生 gate。现在 heavy 在同一个 `ci.yml` 中执行合并提交里的脚本，信任域从“只信 main 树上的脚本”改为“信任有同仓库写权限的协作者”；因为真实宿主测试本来就要执行 PR 代码，只隔离 publisher 并不能把恶意 PR 挡在 runner 之外。
- 取舍后仍保留的保护：fork 不进入 self-hosted；PR 的 heavy job 没有写 GitHub 权限，不发布状态或评论；`heavy-result.json` 只是 artifact；release、nightly 和 live 的触发面与权限独立；`.github/**` 和 `scripts/ci/*.mjs` 的改动需要人工审查。
- 不要在 heavy job 中加入持有写权限的 token、`pull-requests: write` 或执行 fork 输入的分支；如果将来需要把结果发布成 GitHub 状态，必须重新设计信任边界，而不是直接把写权限交给 PR 代码。

## 4. 一次 heavy 运行的时序

```mermaid
sequenceDiagram
  autonumber
  participant G as GitHub Actions
  participant S as scope（hosted）
  participant U as unit（hosted）
  participant H as heavy（self-hosted）
  participant P as pr-gate（hosted）

  G->>S: pull_request / label，合并提交
  S->>S: classify-change，输出 docs_only / core_only / heavy / heavy_run
  S-->>G: heavy_run=true
  G->>U: 非 docs-only 时运行 unit + code-health + dev:fallow-health
  U-->>G: 上传 test-unit artifact（含覆盖率与 gate ledgers）
  G->>H: 同一 run 启动 heavy job
  H->>H: 内联 checkout 合并提交 → Prepare runner
  H->>H: Install dependencies → Prepare visual baselines → Prepare pre-run identity
  H->>H: Download test-unit → Prepare unit coverage reuse
  alt 复用成功
    H->>H: 复制 coverage/unit.*，记录 HEAVY_UNIT_COVERAGE_SOURCE=ci-run
  else 复用失败
    H->>H: Run unit mode，本地补跑并记录原因
  end
  H->>H: Run heavy mode（MODES.heavy）
  H->>H: Prepare heavy result，写 heavy-result.json 并 staging
  H-->>G: Upload heavy-result artifact
  G->>P: 汇总 scope / static / unit / heavy 结果
  P-->>G: pr-gate 成功或失败
```

步骤含义：

1. **Checkout merge commit**：workflow 内联 bootstrap。校验 `$LOCAL_REPO/.git`，清空 workspace，从 `HEAVY_REPO_PATH` 克隆（不检出），再用权限 0600 的临时 git 配置文件注入 extraheader，从真实 origin 按 SHA 拉取合并提交并 `git checkout --detach FETCH_HEAD`（token 不进入命令行参数，trap 覆盖 EXIT/INT/TERM 删除配置文件）；`ci.yml` 的 heavy job 复用同一写法。这是 heavy 的内联 bootstrap 例外，因为 checkout 之前仓库脚本还不存在（支持本地 checkout 只有自己 refs、提交只存在于 origin 的 KI-88 情形）；mutation-nightly 的 job 也有同类内联 bootstrap。
2. **Prepare runner**：运行 [heavy-prepare.mjs](../scripts/ci/heavy-prepare.mjs)，要求 runner 的 `node --version` 与 `.node-version` 一致，写入 `npm_config_cache=$HOME/.cache/dsh-cowork/npm`，设置临时测试仓库默认分支为 `main`，初始化 `HEAVY_COMMANDS_FILE`。
3. **Install dependencies**：`npm ci --prefer-offline --no-audit --no-fund` 与 `npx playwright install chromium`。
4. **Prepare visual baselines**：运行 [heavy-visual-baselines.mjs](../scripts/lib/heavy-visual-baselines.mjs)，mirror 本地 baselines 到检出 workspace；缺失时给出路径与 `npm run dev:visual-update`。`heavy-nightly` 在 `Install Chromium` 后、`Run nightly mode` 前运行同一个脚本，输入同样是 `LOCAL_REPO`（`HEAVY_REPO_PATH`）与 workspace 路径。
5. **Prepare pre-run identity**：用 [gate-artifact.mjs](../scripts/review/gate-artifact.mjs) 记录运行前的 head/base/diff/porcelain。
6. **Download test-unit**：下载同一运行的 `unit` job 上传的 `test-unit` artifact 到临时目录。
7. **Prepare unit coverage reuse**：运行 [heavy-unit-coverage.mjs](../scripts/ci/heavy-unit-coverage.mjs)，由 [heavy-contract.mjs](../scripts/lib/heavy-contract.mjs) 的 `check-unit` 比较 artifact 的 head、base、diff、干净工作树和通过的 `test-unit` gate。匹配时复制 `coverage/unit.*` 并记录 `HEAVY_UNIT_COVERAGE_SOURCE=ci-run` 与 `HEAVY_UNIT_COVERAGE_RUN_ID`；不匹配时记录原因，下一步本地补跑。
8. **Run unit mode**（仅复用失败时）：`npm run gates -- unit --base "$BASE_SHA"`；本地补跑同样写入合并提交身份，供 layered 合并。
9. **Run heavy mode**：`npm run gates -- heavy --base "$BASE_SHA" --commands-file "$HEAVY_COMMANDS_FILE"`，并设置 `DSH_HOST_SMOKE_STRICT=1`、`DSH_E2E_STRICT=1`、`DSH_BROWSER_STRICT=1`、`DSH_COVERAGE_MERGE_ONLY=1`。命令清单由 [tools/gates/modes.mjs](../tools/gates/modes.mjs) 的 `MODES.heavy` 拥有，不在 workflow 重复列出。
10. **Prepare heavy result**：始终运行（`if: always()`）[publish-heavy.mjs](../scripts/ci/publish-heavy.mjs)，比较运行前后身份和当前 `main`，写出 `heavy-result.json` 并 staging 命令结果与 gap 报告（gate ledger 由 workflow 的 Upload heavy-result 步骤单独上传）。`test-e2e-bash` 只作观测；脏工作区、head/base/diff 不匹配、base 不再是 head 祖先、阻塞命令失败或 workflow 步骤 outcome 异常都会让结果不是 `pass`。
11. **Upload heavy-result**：上传 `heavy-result.json`、命令结果 JSONL、`coverage-gaps.txt` 和 `.dsh-cowork/gates/*.json` 与 `.dsh-cowork/gates/*/*.log`（含 spill 日志）。

`unit` job 的 `test-unit` artifact 包含 `coverage/unit.lcov`、`coverage/unit.json`、`coverage/istanbul/coverage-final.json` 与 `.dsh-cowork/gates/*.json` 与 `.dsh-cowork/gates/*/*.log`（含 spill 日志）。heavy 不跨 workflow run 或跨提交复用 artifact。

## 5. 身份与覆盖率复用的设计

- **合并提交身份。** PR job 的 `github.sha` 是 `refs/pull/N/merge` 合并提交，`HEAD^1` 是当时的 base，`HEAD^2` 是 PR head。重跑或 base 前进会得到不同合并提交，因此旧结果不能迁移；新提交必须重新运行。`publish-heavy` 会校验 base 仍是 head 的祖先、运行前后 head/base/diff/porcelain 一致、记录当前 `main`，并把不匹配写成失败原因。
- **`--full-index` 与可复现的 diff。** [gate-artifact.mjs](../scripts/review/gate-artifact.mjs) 使用固定参数 `-c diff.algorithm=myers diff --no-ext-diff --no-textconv --binary --full-index` 计算 base..head 的二进制 diff SHA-256。`--full-index` 让 blob id 不依赖 `core.abbrev=auto`：完整 clone 与 ref-limited clone 的 `index` 行可能因对象数量不同而缩写不同，固定 full index 后同一对提交在不同检出得到同一个 `diffSha256`。unit 复用因此不依赖 runner 或工作区的 git 缩写配置。
- **覆盖率复用。** `unit` job 上传同一次运行的覆盖率 artifact 与 gate ledger；heavy 的 `heavy-contract` 只在 artifact 的 head/base/diff、干净工作树和通过的 `test-unit` gate 全部匹配时才复用，并记录 `source=ci-run`、`runId`、`reason`。任何不匹配都回退到本地 `Run unit mode`，原因写入结果；heavy 不会在 `coverage-gaps` 不可用时伪造覆盖率。这样既省去重复的 2–3 分钟 unit mode，也避免把其他提交或脏工作区的覆盖率拼进来。
- **结果结构。** `heavy-result.json` 包括 `formatVersion`、`head`、`base`、`currentMain`、`diffSha256`、`porcelain`、`commands[]`（name、command、blocking、exitCode、signal）、`result`（pass/fail）、`reasons[]`、`unitCoverage` 与有界 `coverageGaps`（最多读取 64 KiB，清洗控制字符并限制为 12,000 字符 / 300 行）。`publish-heavy` 还会把 `Prepare runner`、`Install dependencies`、`Prepare visual baselines`、`Prepare pre-run identity`、`Download test-unit`、`Prepare unit coverage reuse`、`Run unit mode`、`Run heavy mode` 的 step outcome 纳入失败原因，避免前序步骤失败却被聚合器当作通过。

## 6. action 下载与归档缓存

自托管 job 当前使用的 action（当前为 `actions/checkout`、`actions/download-artifact`、`actions/upload-artifact`；`ci.yml` heavy 的 checkout 是内联脚本）会在 job 的第一条 `run:` 之前由 runner 下载并解包到 `_work/_actions`。若 runner 到 codeload 的链路慢，1–2 MB 的归档超过 runner HttpClient 的 100 秒超时，重试后仍会让整个 job 卡在 `Set up job`，且发生在仓库脚本之前；[postmortem 0001](postmortem/0001-heavy-action-download-timeout.md) 记录了这个失败模式。优先方案是给 self-hosted runner 配置 **action 归档缓存**，让 action 归档从本机磁盘复制而不是每次从 codeload 下载。

### 6.1 runner 机制（源码依据）

以下结论来自 `actions/runner` 官方源码（v2.338.2 对应实现）：

- 环境变量名是 **`ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE`**（[Constants.cs](https://github.com/actions/runner/blob/main/src/Runner.Common/Constants.cs#L293)），旧文档里的 `ACTIONS_ARCHIVE_CACHE_DIRECTORY` 不是有效变量名。
- runner 在进程启动时读取 runner 根目录下的 `.env`，逐行 `KEY=VALUE` 写入进程环境（[Program.cs](https://github.com/actions/runner/blob/main/src/Runner.Listener/Program.cs#L174-L198)）；也可以通过 launchd 服务的 `EnvironmentVariables` 注入。变量在启动时读取，**修改后必须重启 runner 服务**。
- 只有该环境变量非空且目录存在时才启用缓存（[ActionManager.cs](https://github.com/actions/runner/blob/main/src/Runner.Worker/ActionManager.cs#L1230-L1236)）；目录不存在时 runner 直接按未命中处理。
- 缓存布局：目录名是 `ResolvedNameWithOwner`（`owner/repo`）把路径分隔符替换成 `_`，即 `<cache>/<owner>_<repo>/`；文件名是 `<ResolvedSha>.tar.gz`（macOS/Linux）或 `<ResolvedSha>.zip`（Windows）（[ActionManager.cs](https://github.com/actions/runner/blob/main/src/Runner.Worker/ActionManager.cs#L1281-L1287)）。本机 macOS 使用 `.tar.gz`，例如 `actions_upload-artifact/cf430e...tar.gz`。
- 命中时 runner 把缓存归档复制到 `_work/_actions` 的临时文件，再通过 `tar -xzf` 解包；归档必须非空、可被 tar 解开，并且只包含一个根目录（[ActionManager.cs](https://github.com/actions/runner/blob/main/src/Runner.Worker/ActionManager.cs#L1310-L1369)、[ActionManagerL0.cs](https://github.com/actions/runner/blob/main/src/Test/L0/Worker/ActionManagerL0.cs#L357-L459)）。
- 日志与观测：命中时 runner 诊断日志出现 `Found action archive '<cache>/<owner>_<repo>/<sha>.tar.gz' in cache directory '<cacheDir>'`，并记录 `Action archive cache usage: <action>@<sha> use cache True has cache True size <bytes> bytes`；未命中时出现 `Check if action archive '<action>@<sha>' already exists in cache directory '<cacheDir>'`，随后 `Download action repository '<action>@<ref>' (SHA:<sha>)` 并走 codeload 下载。`Set up job` 步骤日志里通常只看到 `Download action repository ...`；命中时它立即完成且没有 `Failed to download action ... HttpClient.Timeout` warning，精确的 `Found action archive` / `use cache True` 行在 runner 的 `_diag/Worker_*.log` 中。开启 step debug 时还能看到 `Copied action archive ...`。

### 6.2 缓存填充脚本与维护

仓库提供 [scripts/dev/heavy-runner-action-cache.mjs](../scripts/dev/heavy-runner-action-cache.mjs)：

- 扫描 `.github/workflows/*.yml` 中 `runs-on` 含 `self-hosted` 的 job 所使用的全部 action：支持 `owner/repo[/path]@<40 位 sha>`（按 `owner/repo` 与 sha 缓存），递归读取本地 composite action（`./path/action.yml` 或 `action.yaml`）里的 `uses:`，跳过 `docker://`；
- 把缺失归档从 `https://codeload.github.com/<owner>/<repo>/tar.gz/<sha>` 下载到 `<cache-dir>/<owner>_<repo>/<sha>.tar.gz`（不需要 token）；每个下载有超时和重试，写临时文件后校验非空、能被 `tar -tzf` 列出且只有一个根目录，再原子改名；
- `--cache-dir` 缺省读取 `ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE`；`--check` 只报告 `missing`/`invalid` 并以非 0 退出，不下载。

本机 runner 目录 `/Users/ray/actions-runners/dsh-cowork` 的 `.env` 已有：

```text
ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE=/Users/ray/actions-runners/action-archive-cache
```

launchd 服务的 `EnvironmentVariables` 也设置了同一路径；若重建或换机，把这一行写入 `/Users/ray/actions-runners/dsh-cowork/.env`（或 plist 的 `EnvironmentVariables`）并重启服务。填充与检查命令：

```sh
node scripts/dev/heavy-runner-action-cache.mjs --cache-dir /Users/ray/actions-runners/action-archive-cache
node scripts/dev/heavy-runner-action-cache.mjs --cache-dir /Users/ray/actions-runners/action-archive-cache --check
```

runner 以 launchd 服务运行，服务名 `actions.runner.leigangzhang-dsh-cowork.dsh-cowork-local`（plist 在 `~/Library/LaunchAgents/`）。修改 `.env` 或 plist 后需要重启才能让 runner 进程重新读取；使用 `launchctl kickstart -k "gui/$(id -u)/actions.runner.leigangzhang-dsh-cowork.dsh-cowork-local"`（或在确认服务状态后使用 `cd /Users/ray/actions-runners/dsh-cowork && ./svc.sh stop && ./svc.sh start`）。重启前确认没有正在运行的 heavy/nightly job。

维护规则：

- action 版本（SHA）升级后，先运行填充命令把新 SHA 的归档放进缓存，再推送修改了 `uses:` 的 workflow；旧 SHA 的归档可以保留，`--check` 会按当前 workflow 报告缺失或损坏项。
- 每次遇到 `Set up job` 的 codeload 超时，先运行 `--check`，再看 runner 的 `_diag/Worker_*.log` 是否出现 `use cache True`；不要用跳过 heavy 或放宽检查来规避。
- `scripts/dev/heavy-runner-action-cache.mjs --check` 可以在本地或 CI 的普通 shell 步骤中运行（脚本不依赖额外 action）；当前没有把网络填充放进 workflow。

## 7. 结果如何进入 pr-gate

`heavy` job 自身的成功或失败决定 `pr-gate` 对这个 need 的判定：`pr-gate` 用 [require-jobs.mjs](../scripts/ci/require-jobs.mjs) 接收 `scope`/`static`/`unit`/`heavy` 的结果，只允许成功，或 `scope` 声明为不需要的 skipped；`static`/`unit` 失败导致 `heavy` 被依赖自动跳过时，`pr-gate` 仍因 `static`/`unit` 失败而失败。`heavy-result.json` 是排查 artifact，不生成 commit status 或 check run，也没有评论流程；PR 的审查者和维护者通过下载 artifact 与查看日志核对结果，但不能把它当作 CI 自动强制。

## 8. 宿主矩阵：地板与最新

heavy 的宿主通道跑两个角色（PLAN-V0.4 §7 E10）：

| 角色 | 变量 | 含义 |
|---|---|---|
| `latest` | `DSH_BIN_LATEST`（缺省回退 `DSH_BIN`，再回退 `dsh`） | runner 上最新的宿主二进制 |
| `floor` | `DSH_BIN_FLOOR`（必填，无回退） | 满足 `package.json` `engines.dsh`（当前 `>=0.2.1-rc.2`）的最低版本二进制 |

- 地板车道（`test-host-smoke-floor`、`test-e2e-floor`）启动前跑一次矩阵预检：两个二进制都必须能报出版本；`floor` 的版本必须满足 `engines.dsh`，`latest` 不得低于 `floor`。`floor` 缺失、不可执行、版本不可解析或低于地板时，预检报出期望范围并以非零退出；`DSH_HOST_SMOKE_STRICT` / `DSH_E2E_STRICT` 关闭时只跳过并打印原因，graph 与 heavy workflow 都设为 strict。最新车道只解析自己的二进制，所以 PR 的 heavy 只依赖 `latest`。
- 同一宿主版本时跳过地板 gate：floor 门禁启动前，runner 复用矩阵预检解析两个二进制；若 floor 版本等于 latest 版本，或两者 realpath 指向同一文件，且本次运行对应的 latest 门禁（`test-host-smoke` / `test-e2e`）已在该版本的 lane 上通过，则该 floor 门禁不执行，在 ledger 记成 `reused`（不是 `passed`），`skipReason` 写明例如 `floor == latest (dsh 0.2.1-rc.2); covered by test-host-smoke`，`reusedFrom` 指向被复用的 latest 门禁记录，同时把 latest lane 复制成带 `reusedFrom` 的 floor lane。ledger、job summary、`--commands-file` 和 nightly issue 都显示这条跳过及原因；floor 门禁在 graph 里排在对应 latest 门禁之后。若 latest 门禁失败、未运行，或两个版本不同/预检失败，floor 仍按原规则执行。
- 负向控制：把 `DSH_BIN_FLOOR` 指向低于地板或不可执行的二进制，再以 `DSH_HOST_ROLE=floor DSH_HOST_SMOKE_STRICT=1` 跑 `npm run test:host-smoke`，会以非零退出并报出 `expected >=0.2.1-rc.2 (package.json engines.dsh)`。
- 角色由 `DSH_HOST_ROLE` 选择，只有 graph 里的宿主门禁会设置它；`test-host-smoke` 与 `test-e2e` 在 [graph.mjs](../tools/gates/graph.mjs) 声明 `roles: ['latest', 'floor']`，由展开逻辑生成 `<id>` 与 `<id>-floor`（floor 自动排在 latest 之后，同版本复用映射也来自展开），其它车道（browser、budget、live）始终用 `latest`。
- 运行范围：PR 的 `gates heavy` 只跑 `latest`；`gates nightly`（Heavy Nightly）与 `gates record` 跑两个角色。`record` 在 `release.json` 写入 `hosts[]`（角色、版本、二进制路径 SHA-256、通过的 gate），`release:verify` 要求两个角色都有记录，缺地板记录时阻塞。同一版本时 `record` 的 floor 门禁也按上述规则跳过，floor lane 带 `reusedFrom`，`hosts[]` 的 floor 行带 `reusedFrom` 列表标注复用来源（`test-host-smoke`、`test-e2e`）；`release:verify` 接受这种带标注的同版本记录并保留同二进制警告，但缺任一角色或标注格式错误仍阻塞。
- 两个角色可以指向同一个二进制（本机当前两者都是 `/Users/ray/bin/dsh`，0.2.1-rc.2）。此时 nightly/record 的 floor 门禁按同版本规则复用 latest 并带 `reusedFrom` 标注；`evidence:compose` 与 `release:verify` 会打印 `WARNING host matrix: …`，写明两行记录的是同一个二进制、这不是双版本证据；角色记录与矩阵检查仍然成立，但不能据此宣称「最新宿主已验证」。限制与发版前要求见 KNOWN_ISSUES KI-95。
- 本地录制示例（路径按机器替换）；机器锁由 runner 在运行 host/live 门禁时统一获取，不再套外层 `heavy-lock`：

```sh
export DSH_BIN_LATEST=/Users/ray/bin/dsh
export DSH_BIN_FLOOR=/Users/ray/bin/dsh
set -a; . ./.env; set +a
npm run gates -- record
```

## 9. 变异 nightly 与两机 runner

[mutation-nightly.yml](../.github/workflows/mutation-nightly.yml) 在 mac-mini（runner `dsh-cowork-local`，标签 `self-hosted`、`macOS`、`ARM64`、`heavy`、`mutation`）与 macbook（runner `macbook-mutation`，标签 `self-hosted`、`macOS`、`ARM64`、`mutation`）上每晚分片跑一次冷全量的变异测试。它只由 `schedule`（cron `5 10 * * *`，本地 02:05 / 03:05）与 `workflow_dispatch` 触发；变异规则见 [tests/mutation.md](../tests/mutation.md)。

- 窗口：本地 02:00–06:00 留给两台机器。每片的 deadline 是当晚本地 05:45，到点写部分账本并开工单，不会跑进上午。
- 角色：`plan` 与 `collect` 固定在 mac-mini（`runs-on: [self-hosted, mutation, heavy]`，只有 mac-mini 同时带 `heavy` 与 `mutation`）；分片矩阵 `max-parallel: 2`，`runs-on` 由 plan 输出 `shards_runs_on` 决定：peer 就绪时为 `[self-hosted, mutation]`（两台机器各接一片），否则为 `[self-hosted, mutation, heavy]`（留在 mac-mini）。
- 取码：job 不从 GitHub 拉仓库。plan 从 mac-mini 的本地 checkout（仓库变量 `HEAVY_REPO_PATH`，dispatch 输入 `repo_path` 可覆盖）取当晚 sha——本地已有该对象就跳过 fetch——把 worktree 放到 `~/.cache/dsh-cowork/mutation/repo` 并 rsync 给 macbook；每个 job 先从本机 stage（或 plan 的 `LOCAL_REPO`）的 git 对象里把 `$GITHUB_SHA` 的 `scripts/`、`tools/` 和 `.github/workflows/` 取进工作区，再从本机 stage 复制完整 worktree；`LOCAL_REPO` 为空时 plan 明确报错。`scripts/` 尚未进入工作区时，summary/issue step 走 inline bootstrap 兜底（`gh issue` 与 `$GITHUB_STEP_SUMMARY`，含失败步骤与运行链接），不读取 `$LOCAL_REPO/scripts/`；正常路径的步骤清单从 workflow YAML 读取。
- plan：准备 worktree → 合并两机缓存 → 快照运行前缓存索引 → `plan --shards 6` → 经 SSH 把 plan 交给 macbook 并校验 sha256；peer 铺树或 plan 送达失败时用带 `heavy` 标签的 mac-mini 单机跑全部分片。
- shards：从本机 stage 复制 worktree 到工作区并校验 `HEAD == $GITHUB_SHA`（`Checkout staged worktree`，不从 GitHub checkout），再 `npm ci`、经 `npm run test:mutation` 拿机器级 heavy 锁、跑 `--shard k/6 --no-cache-read --deadline-at`，账本与运行信息写到 `~/.cache/dsh-cowork/mutation/nightly/<run-id>/`；每个分片在 `GIT_CONFIG_GLOBAL=/dev/null` 下运行，把失败首行 `FAIL test:mutation` 和 runner 写进 `meta-<n>.json`，并保留 `shard-<n>.log`（计划缺失时也写 meta）。
- 测试仓库分支：测试与测试支持代码建仓必须显式 `git init -q -b main`，不能依赖 runner 的全局 `init.defaultBranch`。根因是 macbook 的 PATH 先解析到 `/usr/local/bin/git` 2.33.0，它不读 Apple 系统级 gitconfig 的 `init.defaultBranch=main`，`git init -q` 建出 `master` 使 `tests/domains/isolation/checkout.test.mjs` 的 `checkout/main-required` 用例失败；`-b` 需要 git ≥ 2.28（两台机器最旧 2.33.0）。分片保留 `GIT_CONFIG_GLOBAL=/dev/null` 隔离个人 hook/签名配置，因此测试必须自带分支名；guard 禁止测试代码出现不带 `-b`/`--initial-branch` 的 `git init`。
- collect（`if: always()`）：同步缓存、取回 macbook 的账本、用 `mutation-cache report --brief` 在日志打印分片计数与失败行（完整分片表进 job summary）、`merge` 并判下限；只有 `merge` 退出码为 0 时才执行 `Require mutation floors`、`Require cache match` 和 `Upload mutation baseline`（都以 `steps.merge.outputs.exit_code == '0'` 门控），随后始终写 summary 并开关 `mutation-nightly` 工单。工单沿用统一模板与生命周期：Result 只计 failure/cancelled 的步骤和阻断 gate；分片准备阶段（copy/install 等）失败归 infrastructure，未上报 ledger 归 gate fault，正常结束但不达标归 product；再次变红更新正文并评论，恢复时评论 run/commit 后只关闭 bot 创建的 issue。
- 红的判据：分片缺失或崩溃、`merge` 不过（含低于下限）、漂移非零、推分支失败。退回只在 plan 阶段按 peer 准备与 plan 送达结果决定：此时 macbook 离线不判红，分片改用带 `heavy` 标签的 mac-mini；分片派出后 macbook 掉线不会自动退回。

### 9.1 两机维护

1. runner 作为 launchd 服务运行：`cd ~/actions-runners/dsh-cowork && ./svc.sh status`；不在线时 `./svc.sh start`。mac-mini 的 runner 需要 `heavy` 与 `mutation` 两个标签，macbook 只需要 `mutation`。
2. 唤醒：两台机器各执行 `sudo pmset repeat wakeorpoweron MTWRFSU 01:55:00`，排在 cron 之前。macbook 接电源并 `sudo pmset -c sleep 0`（只在电源下禁用休眠）；合盖或电池供电仍可能掉线。
3. Runner 的 PATH 必须解析到 `.node-version` 的同一版本：macbook 的 `~/actions-runners/dsh-cowork/.env` 里 `PATH=` 以 `node-v22.22.1/bin` 开头。每个 job 先检查 `node --version`，不符会在第一分钟失败。
4. 免密 SSH：mac-mini → macbook（`~/.ssh/config` 的 `Host macbook`）供 `evidence:mutation-cache sync`、plan 分发和 collect 取账本使用；`ssh macbook true` 应无口令成功且 host key 在 `known_hosts`。collect 只在 mac-mini 上运行，反向 SSH 不需要。
5. 缓存目录：`~/.cache/dsh-cowork/mutation/{results,selection}` 两机各一份，由 collect 并集同步；`nightly/<run-id>/` 存当晚的 plan、快照、分片账本与漂移报告，保留 30 天。
6. 提交身份：collect 用固定 `github-actions[bot]` 身份推 `baseline/mutation`。该分支是生成数据，缓存里的 `key` 是高熵哈希，个人全局 gitleaks hook 会把它当成疑似密钥；publisher 只在这条子进程链里把 `GIT_CONFIG_GLOBAL` 指向空配置，项目仓库自己的 hook 不受影响。
7. `heavy-nightly` 使用 `5 15 * * *`（本地 07:05 / 08:05），不与变异窗口重叠，也不跑变异全量。
8. 仓库变量：`HEAVY_REPO_PATH`（mac-mini 本地 checkout，建议 `/Users/ray/Workspace/dsh-cowork`）与 `DSH_BIN_PATH`（runner 的 dsh 二进制，建议 `/Users/ray/bin/dsh`）；`mutation-nightly` 的 dispatch 输入 `repo_path` 留空时取 `HEAVY_REPO_PATH`。未设置时 workflow 明确报错，不用空路径继续。

## 10. 排查

- 列出 CI 运行：`gh run list --workflow=ci.yml --limit 5 --json databaseId,status,conclusion,headBranch,headSha,createdAt`；heavy 是其中的 `heavy` job。
- 列出 nightly：`gh run list --workflow=heavy-nightly.yml --limit 5 --json databaseId,status,conclusion,headSha,createdAt`。
- 看 heavy 结果：`gh run download <database-id> -n heavy-result`，读取 `heavy-result.json`、命令 JSONL、`coverage-gaps.txt`；先核对 head/base/currentMain/diff/porcelain 和 reasons，再看失败命令日志。
- 本地复跑同一 mode：`npm run gates -- heavy --base <base-sha>`；需要覆盖率时先跑 `npm run test:unit`，或带 `DSH_COVERAGE_MERGE_ONLY=1` 合并已有 lane 报告。单独跑一个 gate 用 `npm run gates -- run <gate> --base <base-sha>`，由 runner 负责机器锁、超时与 ledger。直接运行 `npm run test:browser`、`npm run test:e2e` 等重型 npm 脚本不会再获取机器锁；本地跑这些重型检查请用 `npm run gates -- run <gate>`。`base` 等于 HEAD 时，`base: 'required'` 的 gate（`check-code-health`、`check-invariant-delta`、`coverage-gaps`、`test-mutation`）在 ledger 与 summary 里记为 `skipped (no change scope (base equals HEAD))`，不会执行也不会算作通过；nightly 把 `origin/main` 指向被测提交时因此不再空跑这些 gate。
- `Set up job` 阶段超时或失败：先确认 action 归档在缓存里（`heavy-runner-action-cache.mjs --check`），再看 runner `_diag/Worker_*.log` 的 `Found action archive` / `use cache True` 与 `_work/_actions`；必要时重启 launchd runner（先确认没有运行中的 job）。
- 只有分片失败：`gh run rerun <run-id> --failed`；同一 sha 的冷跑有进度日志，重跑只补未完成的变异。
- `plan` 在 mac-mini 失败通常是 `ssh macbook true` 不通、Node 版本不对，或 `repo_path` 里没有当晚 sha。
- macbook 首次 `npm ci` 冷装慢时，先从 mac-mini `rsync -a ~/.cache/dsh-cowork/npm/ macbook:.cache/dsh-cowork/npm/` 预热。

### 10.1 gate 超时与进程清理

heavy 的 gate 清单由 [tools/gates/modes.mjs](../tools/gates/modes.mjs) 组合，每个 gate 在 [tools/gates/graph.mjs](../tools/gates/graph.mjs) 中声明 `timeoutMs` 与 `cleanupBudgetMs`（默认 15s 宿主清理链），按历史 heavy 账本耗时的约 3–5 倍核定，避免单个挂起进程占住唯一的 runner：`check-typescript` 90s（不在 heavy 账本中，按 static/本地实测约 4–5s 并给冷启动留余量保守估算）、`check-repo-rules`/`check-rules-self-test`/`check-invariant-delta` 90s（static 与 nightly）、`test-unit` 240s（本地 unit 通道实测约 75–113s，为冷启动与负载留余量）、`build` 60s（heavy 账本约 7s）、`test-host-smoke`/`test-host-smoke-floor` 120s（历史 24s）、`test-e2e`/`test-e2e-floor` 240s（历史 66s）、`check-transcripts` 90s（历史 23s）、`test-browser` 480s（历史 106–112s）、`test-visual` 90s（heavy 账本 21s）、`coverage-layered` 45s（heavy 账本 0.35s）、`coverage-gaps` 45s（heavy 账本 0.34s）、`test-e2e-bash` 90s（heavy 账本约 4s）、`test-mutation` 1200s（引擎自带 15 分钟 deadline，另留 5 分钟收尾）。heavy 模式各 gate 的 `timeoutMs` 合计 2460s，加上每个 gate 的清理宽限与兜底仍小于 heavy job 的 60 分钟减去前后步骤预留的 10 分钟（3000s）；nightly 模式各 gate 的 timeoutMs 加上清理宽限与兜底也小于 heavy-nightly job 的 240 分钟减去 60 分钟预留（10800s）。[gates-graph.test.mjs](../tests/guards/gates-graph.test.mjs) 逐个 gate 断言新算出的清理宽限仍等于历史 20s，并断言任一 heavy/nightly gate 的 `timeoutMs` 加清理宽限与兜底小于对应预算，heavy/nightly 合计也小于预算，且两个模式都没有 `timeoutMs: null` 的 gate；[graph-validation.mjs](../tools/gates/graph-validation.mjs) 在开跑前拒绝 timeout 加宽限超过 job 限时的图。注意「2460s 加清理时间小于 3000s」的断言默认所有 heavy gate 都串行跑满超时；它没有把 setup/install 和 unit 补跑算进求和，这些前序工作依赖 60 分钟 job timeout 减去 10 分钟预留后的剩余余额。

其余 gate（`check-code-health`、`test-e2e-live`、`test-budget`、`test-negative-controls`、`test-reproductions`、`release-build`、`evidence-compose`、`evidence-verify`）的 `timeoutMs` 为 `null`，在 CI 由所在 job 的超时兜底；本地 `pr`/`record` 模式没有 job 超时，这些 gate 不受 runner 超时限制。

超时与中断后的行为：

- runner 向该 gate 的整个进程组发送 `SIGTERM`，等待该 gate 的清理宽限（`cleanupBudgetMs` 15s 加 5s 余量＝20s，`timeoutKillGraceMs` 只在测试中覆盖；严格大于宿主清理链，见下条）；进程组已经空了就提前返回，不再固定等满宽限。宽限后若进程组仍存活才发送 `SIGKILL`，再用 `processGroupAlive` 而不是 leader 的 `exitCode`/`signalCode` 判断，覆盖 leader 先退出但同组孙进程仍存活的情况。
- 超时的 gate 账本状态记为 `failed`，`skipReason` 为 `timeout after <ms>ms`，命令记录保留 `signal`（若进程以信号退出）和缓存输出，失败 footer 也会打印 `timeout after <ms>ms; signal …`；超时的 gate 不进入重试路径。
- 超时和 fail-fast 共用同一套终止路径与清理宽限：被中断的 gate 在升级后同样以 `exit` 事件或已空的进程组确定退出结果，设 `TIMEOUT_EXIT_FALLBACK_MS`（默认 2s）兜底；到点主动 destroy 该 gate 的 `stdout`/`stderr`，以 `skipped`/`fail-fast`（runner 收到信号时为 `signal`）结束，已缓存输出仍保留。即使 detach 的孙进程继承了管道且 `close` 一直不来，runner 也不会永久挂住。失败 gate 自己的进程组也会在 fail-fast 时被清理。
- runner 自身监听 `SIGINT`/`SIGTERM`：收到信号时不再启动新 gate；如果正在等待机器锁，就终止正在等待的 `heavy-lock` 子进程并唤醒主循环；如果锁已经拿到，则在 `finally` 里释放。随后终止 `ctx.running` 里每一个 gate 进程组，等待这些终止完成并释放机器锁后才退出，避免 job 被取消时留下宿主或浏览器进程。信号 handler 保留到 `finally` 全部结束（终止完成且锁已释放）之后才卸载；清理期间再收到信号只打印一行 `SIGNAL …: cleanup already in progress`，不会让 runner 被默认信号处理直接杀掉。包脚本不再套 `heavy-lock`；如果调用方已经持有锁并传入 `DSH_HEAVY_LOCK_HELD=1`，runner 不重复申请也不释放锁，否则由 runner 自己申请并在 `finally` 中释放锁文件。
- 宽限时间与清理链对齐：宿主进程在独立进程组（`detached: true`），runner 发给 gate 进程组的信号到不了它，只能靠 gate 脚本的 `installSignalCleanup` 清理——先执行 lane 自己的清理回调并并行关闭浏览器（`browser.close`）、宿主（`host.stop`）、plan 宿主（`planHost.stop`）与模型（`model.close`，`Promise.all`），再执行 `terminateActiveHostChildren()`；`stopChild` 先 `SIGTERM`，最多等 `SHUTDOWN_TIMEOUT_MS` 5s，再 `SIGKILL`；`CLEANUP_FORCE_EXIT_MS` 10s 的强制退出计时器在收到信号时启动，与上述清理并行计时，到点无论清理是否结束都退出。`installSignalCleanup` 的清理回调抛错只记录错误，之后仍会执行 `terminateActiveHostChildren()`，并在强制退出计时器之内等它完成。`SHUTDOWN_TIMEOUT_MS` 与 `CLEANUP_FORCE_EXIT_MS` 由 [dsh-host-session.mjs](../scripts/lib/dsh-host-session.mjs) 导出，[tools/gates/process.mjs](../tools/gates/process.mjs) 的 `cleanupGraceMs` 取 `cleanupBudgetMs`（两者之和 15s）再加 [CLEANUP_GRACE_MARGIN_MS](../tools/gates/process.mjs) 5s 余量（默认 20s）；宽限若只有 6s，脚本会先被 SIGKILL，宿主进程组反而留下。
- `browser-panel` 的 `browser.close()` 有 5 秒超时；超时或失败时，从显式 pid 或本进程的 OS 进程树找到 Chromium pid，校验进程名/命令行确实是 Chromium 后才按进程组发送 `SIGKILL`，并以整个进程组清空（而不只是 leader 退出）作为成功判据；失败原因与强制终止结果都会写入输出。Playwright 没有公开的 Chromium pid API，因此不读取私有结构，命令行只用于身份校验、不写入日志。强制终止成功时 lane 结果维持原样，只打印 `WARN browser-panel cleanup`；取不到 pid、pid 不是 Chromium 或强制终止失败时把 `process.exitCode` 置为非 0。其它资源清理错误只打印 warning，不改变已有退出码。`browser-panel` 启动的宿主进程使用独立进程组（`detached: true`）；任何失败、异常、`SIGINT`/`SIGTERM` 都会按上述清理链关闭 Chromium、对每个宿主进程组发 `SIGTERM`、超时后 `SIGKILL`，再以非 0 退出。runner 通过内部 `heavy-lock` 子进程持有锁；如果持锁进程被 `SIGKILL` 或异常终止而来不及释放，锁文件会留在原处，但它记录了 holder pid，后续 `heavy-lock.mjs` 检测到 pid 不存在时会自动回收，不会永久占用。
- 同版本 floor 复用在 gate 启动前完成：被复用的 floor gate 不启动子进程，也不启动 `timeoutMs` 计时，在 ledger 中直接记为 `reused`；它不在 `ctx.running` 中，fail-fast 或 runner 信号不会把它改成 `skipped`，只有实际运行的 gate 会被中断或超时。
- 该失败按普通 blocking/observational 失败处理：`failFast` 开启时其余运行中 gate 走同一个终止路径、未开始的 gate 标记 `skipped (fail-fast)`；`failFast` 关闭或 gate 是 `allowFailure` 时后续 gate 继续运行。无论哪种路径，runner 都会继续收尾、写 ledger 与 job summary（含 `--commands-file` 的 `exitCode=1` 行），并在调度循环结束时释放机器锁。

如果 CI 取消或超时后仍怀疑有残留进程，只查询 PID 与可执行名，**不要打印完整命令行**（`ps -ef`、`pgrep -fl` 或读取锁文件的 command 字段都包含完整命令行）：

```sh
pgrep -f 'cowork-browser'          # 只输出 PID
pgrep -f 'playwright|chromium'     # 只输出 PID
ps -o pid=,pgid=,comm= -p <pid>    # 核对可执行名与进程组
kill -TERM -- -<pgid>              # 向整个进程组发 SIGTERM
# 等待几秒仍存活时再对同一 pgid 发 SIGKILL；确认 comm 后再执行
kill -KILL -- -<pgid>
```

机器锁 `/tmp/dsh-cowork-heavy.lock` 若其 holder pid 已不存在会被下一次 runner 取锁时的 `heavy-lock.mjs` 自动回收；不要用 `cat` 打印整个锁文件。只有确认 pid 对应本仓库的宿主的可执行名后才整组清理。

### 10.2 变红后的分诊与重跑

nightly 或集成 PR 的 heavy 变红后，先按 [failure-triage](../.agents/skills/failure-triage/SKILL.md) 冻结证据：run、attempt、head、失败 gate 与检查项、首个稳定错误和产物；归因后再决定修复或重跑。

冻结后仅在证据指向 runner 基础设施或外部 provider 瞬态、且失败与本次改动无关时，允许重跑一次：`npm run gates -- heavy:rerun <run-id>`（[rerun.mjs](../tools/gates/rerun.mjs)）；该入口同样适用于 heavy-nightly，Flake policy 见 [testing.md](testing.md#flake-policy)。同一检查项已重跑过、断言失败与本次改动有关、同一检查连续失败两次时不许重跑。

重跑通过仍须在 ItsaPlan 看板 DSHC 项目的 Draft 登记 run、检查项、首次错误与怀疑原因；同一检查项已有条目时追加到原条目，不写 [KNOWN_ISSUES.md](KNOWN_ISSUES.md)。这与 [nightly 工单](#2-适用范围与当前状态) 并存：GitHub issue 自动记录整次运行的失败与恢复，Draft 记录逐检查项的分诊。

## 11. 回滚

heavy 只是 `pr-gate` 的一个 need，ruleset 不单独要求它；回滚不需要改 ruleset：

1. 回退 `.github/workflows/ci.yml` 的 `heavy` job、相关 `scripts/ci/heavy-*.mjs`、`scripts/ci/publish-heavy.mjs`、`scripts/lib/heavy-contract.mjs`、`scripts/dev/heavy-runner-action-cache.mjs` 或相关 guard 测试；
2. 需要撤销某次 heavy 结果时，重新 push 或加 `heavy`/`recheck` 标签触发新的运行；artifact 每次运行独立上传；
3. action 归档缓存是 runner 本机优化：清空或删除缓存目录不会改变仓库判定，只是重新触发下载；不要通过删除 `pr-gate` 规则或跳过 heavy 来回滚；
4. 不要因某个 head 的 heavy 失败而修改分支保护规则；修复后重新运行即可。

## 12. 常见错误

- **把 heavy job 绿色当成所有 host 行为通过**：heavy 只跑 `MODES.heavy`；`check-code-health` 在 `unit` job，`check-invariant-delta`/`check-typescript` 在 `static` job。
- **依赖旧提交或旧合并提交的结果**：新提交必须重新运行；`heavy-result.json` 按运行上传，不能跨提交引用。
- **只看 job 状态不看结果文件**：`heavy-result.json` 记录 head/base/current main/diff/porcelain/各命令退出码与信号；排查失败时读它和日志。
- **工作区不干净**：runner 上的未跟踪文件会进入 `porcelain`，publisher 会写出失败结果。
- **`npm ci` 慢**：先看 npm debug log 里大 tarball 的下载源与耗时，再确认持久 cache 是否命中；不要靠修改 runner 的 `~/.npmrc` 回退到不稳定的镜像。
- **把 visual baselines 放进 git**：baselines 是机器本地数据，缺失时在 `HEAVY_REPO_PATH` 执行 `npm run dev:visual-update`。
- **在默认分支还没有 workflow 改动时期待 PR 触发**：workflow 文件以 PR 合并提交/默认分支上的版本运行；合并前先在分支上验证 guard 和脚本。
- **重放 action 下载失败**：先看 `Set up job` 是否只有 `Download action repository ...` 后出现 `HttpClient.Timeout`；按 §6 检查变量名、目录布局和缓存命中，不要把超时当作测试失败，也不要跳过 heavy。
- **gate 超时后留下宿主或浏览器进程**：先读 ledger/summary 中的 `timeout after <ms>ms`、`signal` 与机器锁状态，再按 §10.1 只查 PID 与可执行名并整组清理；确认 `browser-panel` 的失败/信号路径已关闭它自己启动的浏览器和 detached 宿主进程组，不要把残留进程当成测试本身偶发失败。
- **在 self-hosted job 里给 PR 代码写权限**：heavy 只读且不做 PR 评论/状态；需要发布状态时先重新设计信任边界，不要直接加 `pull-requests: write` 或 fork 入口。

## 13. 事实来源

| 事实 | 来源 |
|---|---|
| heavy job、触发、步骤与权限 | [ci.yml](../.github/workflows/ci.yml) |
| 分类与触发条件 | [classify-change.mjs](../scripts/ci/classify-change.mjs)、[require-jobs.mjs](../scripts/ci/require-jobs.mjs) |
| heavy 身份、覆盖率复用与结果 | [gate-artifact.mjs](../scripts/review/gate-artifact.mjs)、[heavy-contract.mjs](../scripts/lib/heavy-contract.mjs)、[heavy-unit-coverage.mjs](../scripts/ci/heavy-unit-coverage.mjs)、[publish-heavy.mjs](../scripts/ci/publish-heavy.mjs) |
| action 归档缓存机制 | [actions/runner Constants.cs](https://github.com/actions/runner/blob/main/src/Runner.Common/Constants.cs#L293)、[ActionManager.cs](https://github.com/actions/runner/blob/main/src/Runner.Worker/ActionManager.cs#L1218-L1369)、[Program.cs](https://github.com/actions/runner/blob/main/src/Runner.Listener/Program.cs#L170-L199)、[ActionManagerL0.cs](https://github.com/actions/runner/blob/main/src/Test/L0/Worker/ActionManagerL0.cs#L357-L459) |
| action 缓存填充脚本 | [heavy-runner-action-cache.mjs](../scripts/dev/heavy-runner-action-cache.mjs) |
| Heavy Nightly 与变异 nightly | [heavy-nightly.yml](../.github/workflows/heavy-nightly.yml)、[mutation-nightly.yml](../.github/workflows/mutation-nightly.yml)、[tests/mutation.md](../tests/mutation.md) |
| 宿主矩阵与发布要求 | [testing.md](testing.md)、[heavy-nightly.yml](../.github/workflows/heavy-nightly.yml)、[release.yml](../.github/workflows/release.yml) |
| action 超时事故与教训 | [postmortem 0001](postmortem/0001-heavy-action-download-timeout.md) |
