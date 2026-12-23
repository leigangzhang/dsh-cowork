# Heavy runner 运行与设计

本文说明 heavy 为什么存在、在什么条件下运行、如何复用 unit 覆盖率、结果怎样进入 `pr-gate`，以及 self-hosted runner 的信任边界、action 归档缓存、宿主矩阵、排查和回滚。GitHub 流程总览见 [github-workflow.md](github-workflow.md)，workflow/job 速查见 [development.md](development.md#github-actions-与-ci)，宿主矩阵与 nightly 规则也见 [testing.md](testing.md)。

## 1. 为什么需要 heavy

GitHub 提供的 Ubuntu runner 能稳定运行 `npm run check`、静态 gate、unit 测试与覆盖率、code-health；它没有安装真实 DSH 宿主、Chromium、机器本地 visual baselines，也不适合承担需要数分钟真实进程、浏览器和宿主交互的测试。heavy 在本机 `[self-hosted, heavy]` runner 上补上这些证据：

- `host-smoke` 启动真实 DSH profile，打包后的插件在临时宿主中加载；
- `test:browser` 与 layered coverage 需要真实宿主和 Chromium，并合并 unit/browser 两车道；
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
- `heavy` 与 `scope`、`static`、`unit` 的 job summary 由 [job-summary.mjs](../scripts/ci/job-summary.mjs) 统一渲染；格式要点见 [development.md](development.md#job-summaries)。
- `heavy-nightly` 与 `heavy` job 使用同一内联 checkout：从 `vars.HEAVY_REPO_PATH` 克隆、按 `github.sha` 从 origin 拉取并 detach，并把 `origin/main` 指向该提交（nightly 聚合用 `--base origin/main`）；该 workflow 没有 `uses:`。宿主二进制来自仓库变量 `DSH_BIN_PATH`（同时传给 `DSH_BIN_LATEST` 与 `DSH_BIN_FLOOR`）；两个变量未设置或二进制不可执行时在 checkout 后明确报错，不继续使用空路径。
- 两种 heavy 都包含 `visual` gate；`MODES.heavy` 另含 `mutation` 与观察项 `coverage-gaps`，`MODES.nightly` 不含这两项，改为在同一个聚合里跑 `typescript-check`、`unit-coverage` 与 floor 宿主通道（清单由 [graph.mjs](../tools/gates/graph.mjs) 拥有）。nightly 不跑 `coverage-gaps`，因为它的 checkout 把 `origin/main` 指向被测提交本身，changed-line 列表恒为空；PR heavy 保留该观察项并复用同 run 的 CI unit artifact，nightly 没有 CI run 可复用，因此没有单独的 unit 步骤，`unit-coverage` 作为 gate 在 `Run nightly lane` 内运行（`needs: build`），随后由 `DSH_COVERAGE_MERGE_ONLY=1` 的 `layered` 合并它与 `browser` 生成的报告。`heavy-nightly` 复用 PR heavy 的 `Prepare visual baselines` step（`id: visual_baselines`）：在 `Install Chromium` 之后、`Run nightly lane` 之前调用 [heavy-visual-baselines.mjs](../scripts/ci/heavy-visual-baselines.mjs)，从 `HEAVY_REPO_PATH` 的 `tests/visual/__screenshots__/` 把 darwin-only 基线镜像进 workspace；基线缺失会直接失败，并由工单列为失败步骤。
- 发布要求：`release.yml` 通过 [require-heavy-nightly.mjs](../scripts/ci/require-heavy-nightly.mjs) 检查 tag 提交（`head_sha == RELEASE_SHA`）上最新 Heavy Nightly 成功。若该提交没有成功记录，用 `gh workflow run heavy-nightly.yml --ref <tag 或分支>` 补跑；`--ref` 只接受分支或 tag 名（不能传任意 SHA），run 的 `head_sha` 与 workflow 检出的 `$GITHUB_SHA` 都是该 ref 当前指向的提交，成功后重跑 release workflow。
- 工单：`heavy-nightly` 的 `Prepare nightly issue`（`if: always()`）把 `job.status` 与关键 step outcomes 交给 [nightly-issue.mjs](../scripts/ci/nightly-issue.mjs)：任一步失败（含 checkout、install、visual baselines、aggregate）都开/更新一个 `heavy-nightly` issue 并列出失败步骤，成功时关闭；checkout 失败导致 workspace 没有脚本时，step 的 inline bootstrap 兜底直接用 `gh issue` 写出失败步骤与运行链接，再往 `$GITHUB_STEP_SUMMARY` 写降级摘要；兜底不依赖 `HEAVY_REPO_PATH` 或尚未检出的工作树。

## 3. 触发条件与信任边界

### 3.1 触发条件的设计

除依赖 job 失败导致 `heavy` 被自动跳过外，`scope` 是唯一决定主动 skipped 的 job；高风险改动才付出本机 runner 的时间成本：

- **docs-only**（只改 `docs/**` 与 `README.md`）跳过 `unit` 和 `heavy`；
- **core-only**（只改 `src/domains/**`、`src/store/**`、`tests/domains/**`、`tests/store/**`、`docs/**`、`.agents/**`、`README.md`，且不碰 `package.json`、`package-lock.json`、`cordis.patch.yml`）在没有 `heavy` label 时跳过 `heavy`；
- 其余同仓库 PR 的 `heavy` 为 required；`heavy_run` 只有在 head 分支是 `agent/**` 且仓库变量 `HEAVY_AUTO` 不为 `false`，或者 PR 带 `heavy` label 时为 true；
- 非 docs-only 的 fork PR 的 `heavy` 仍为 required，但 `heavy_run=false`，`pr-gate` 失败并提示需要同仓库 PR；需要先把改动转到同仓库分支；
- `heavy` 的 `needs` 是 `[scope, static, unit]`：`static` 或 `unit` 失败时 GitHub 自动把 `heavy` 标记为 skipped，这不是 `scope` 的跳过判定，`pr-gate` 仍因 `static`/`unit` 失败而失败；
- 任何 label 事件都会完整重跑当前合并提交；`recheck` 用于重新运行，`heavy` 强制需要 heavy 的同仓库 PR 运行它；
- `main` 上的 [heavy-nightly.yml](../.github/workflows/heavy-nightly.yml) 与 [mutation-nightly.yml](../.github/workflows/mutation-nightly.yml) 只由 `schedule`/`workflow_dispatch` 触发，不执行 PR head。

设计理由：docs-only 改动不改变运行时行为；core-only 改动限定了影响面，显式 label 可以让人选择加强验证；`agent/**` 自动路径让日常开发默认获得本机证据，同时保留 `HEAVY_AUTO=false` 关闭自动运行的退路。分类逻辑和反例在 [classify-change.mjs](../scripts/ci/classify-change.mjs) 及其 guard 中。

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
  G->>U: 非 docs-only 时运行 unit + code-health + fallow:health
  U-->>G: 上传 unit-coverage artifact（含覆盖率与 gate ledgers）
  G->>H: 同一 run 启动 heavy job
  H->>H: 内联 checkout 合并提交 → Prepare runner
  H->>H: Install dependencies → Prepare visual baselines → Prepare pre-run identity
  H->>H: Download unit-coverage → Prepare unit coverage reuse
  alt 复用成功
    H->>H: 复制 coverage/unit.*，记录 HEAVY_UNIT_COVERAGE_SOURCE=ci-run
  else 复用失败
    H->>H: Run unit lane，本地补跑并记录原因
  end
  H->>H: Run heavy lane（MODES.heavy）
  H->>H: Prepare heavy result，写 heavy-result.json 并 staging
  H-->>G: Upload heavy-result artifact
  G->>P: 汇总 scope / static / unit / heavy 结果
  P-->>G: pr-gate 成功或失败
```

步骤含义：

1. **Checkout merge commit**：workflow 内联 bootstrap。校验 `$LOCAL_REPO/.git`，清空 workspace，从 `HEAVY_REPO_PATH` 克隆（不检出），再用权限 0600 的临时 git 配置文件注入 extraheader，从真实 origin 按 SHA 拉取合并提交并 `git checkout --detach FETCH_HEAD`（token 不进入命令行参数，trap 覆盖 EXIT/INT/TERM 删除配置文件）；`ci.yml` 的 heavy job 复用同一写法。这是 heavy 的内联 bootstrap 例外，因为 checkout 之前仓库脚本还不存在（支持本地 checkout 只有自己 refs、提交只存在于 origin 的 KI-88 情形）；mutation-nightly 的 job 也有同类内联 bootstrap。
2. **Prepare runner**：运行 [heavy-prepare.mjs](../scripts/ci/heavy-prepare.mjs)，要求 runner 的 `node --version` 与 `.node-version` 一致，写入 `npm_config_cache=$HOME/.cache/dsh-cowork/npm`，设置临时测试仓库默认分支为 `main`，初始化 `HEAVY_COMMANDS_FILE`。
3. **Install dependencies**：`npm ci --prefer-offline --no-audit --no-fund` 与 `npx playwright install chromium`。
4. **Prepare visual baselines**：运行 [heavy-visual-baselines.mjs](../scripts/ci/heavy-visual-baselines.mjs)，mirror 本地 baselines 到检出 workspace；缺失时给出路径与 `npm run test:visual:update`。`heavy-nightly` 在 `Install Chromium` 后、`Run nightly lane` 前运行同一个脚本，输入同样是 `LOCAL_REPO`（`HEAVY_REPO_PATH`）与 workspace 路径。
5. **Prepare pre-run identity**：用 [gate-artifact.mjs](../scripts/review/gate-artifact.mjs) 记录运行前的 head/base/diff/porcelain。
6. **Download unit-coverage**：下载同一运行的 `unit` job 上传的 `unit-coverage` artifact 到临时目录。
7. **Prepare unit coverage reuse**：运行 [heavy-unit-coverage.mjs](../scripts/ci/heavy-unit-coverage.mjs)，由 [heavy-contract.mjs](../scripts/ci/heavy-contract.mjs) 的 `check-unit` 比较 artifact 的 head、base、diff、干净工作树和通过的 `unit-coverage` gate。匹配时复制 `coverage/unit.*` 并记录 `HEAVY_UNIT_COVERAGE_SOURCE=ci-run` 与 `HEAVY_UNIT_COVERAGE_RUN_ID`；不匹配时记录原因，下一步本地补跑。
8. **Run unit lane**（仅复用失败时）：`npm run gates -- unit --base "$BASE_SHA"`；本地补跑同样写入合并提交身份，供 layered 合并。
9. **Run heavy lane**：`npm run gates -- heavy --base "$BASE_SHA" --commands-file "$HEAVY_COMMANDS_FILE"`，并设置 `DSH_HOST_SMOKE_STRICT=1`、`DSH_E2E_STRICT=1`、`DSH_BROWSER_STRICT=1`、`DSH_COVERAGE_MERGE_ONLY=1`。命令清单由 [tools/gates/graph.mjs](../tools/gates/graph.mjs) 的 `MODES.heavy` 拥有，不在 workflow 重复列出。
10. **Prepare heavy result**：始终运行（`if: always()`）[publish-heavy.mjs](../scripts/ci/publish-heavy.mjs)，比较运行前后身份和当前 `main`，写出 `heavy-result.json` 并 staging 命令结果与 gap 报告（gate ledger 由 workflow 的 Upload heavy-result 步骤单独上传）。`e2e-bash` 只作观测；脏工作区、head/base/diff 不匹配、base 不再是 head 祖先、阻塞命令失败或 workflow 步骤 outcome 异常都会让结果不是 `pass`。
11. **Upload heavy-result**：上传 `heavy-result.json`、命令结果 JSONL、`coverage-gaps.txt` 和 `.dsh-cowork/gates/*.json` 与 `.dsh-cowork/gates/*/*.log`（含 spill 日志）。

`unit` job 的 `unit-coverage` artifact 包含 `coverage/unit.lcov`、`coverage/unit.json`、`coverage/istanbul/coverage-final.json` 与 `.dsh-cowork/gates/*.json` 与 `.dsh-cowork/gates/*/*.log`（含 spill 日志）。heavy 不跨 workflow run 或跨提交复用 artifact。

## 5. 身份与覆盖率复用的设计

- **合并提交身份。** PR job 的 `github.sha` 是 `refs/pull/N/merge` 合并提交，`HEAD^1` 是当时的 base，`HEAD^2` 是 PR head。重跑或 base 前进会得到不同合并提交，因此旧结果不能迁移；新提交必须重新运行。`publish-heavy` 会校验 base 仍是 head 的祖先、运行前后 head/base/diff/porcelain 一致、记录当前 `main`，并把不匹配写成失败原因。
- **`--full-index` 与可复现的 diff。** [gate-artifact.mjs](../scripts/review/gate-artifact.mjs) 使用固定参数 `-c diff.algorithm=myers diff --no-ext-diff --no-textconv --binary --full-index` 计算 base..head 的二进制 diff SHA-256。`--full-index` 让 blob id 不依赖 `core.abbrev=auto`：完整 clone 与 ref-limited clone 的 `index` 行可能因对象数量不同而缩写不同，固定 full index 后同一对提交在不同检出得到同一个 `diffSha256`。unit 复用因此不依赖 runner 或工作区的 git 缩写配置。
- **覆盖率复用。** `unit` job 上传同一次运行的覆盖率 artifact 与 gate ledger；heavy 的 `heavy-contract` 只在 artifact 的 head/base/diff、干净工作树和通过的 `unit-coverage` gate 全部匹配时才复用，并记录 `source=ci-run`、`runId`、`reason`。任何不匹配都回退到本地 `Run unit lane`，原因写入结果；heavy 不会在 `coverage-gaps` 不可用时伪造覆盖率。这样既省去重复的 2–3 分钟 unit lane，也避免把其他提交或脏工作区的覆盖率拼进来。
- **结果结构。** `heavy-result.json` 包括 `formatVersion`、`head`、`base`、`currentMain`、`diffSha256`、`porcelain`、`commands[]`（name、command、blocking、exitCode、signal）、`result`（pass/fail）、`reasons[]`、`unitCoverage` 与有界 `coverageGaps`（最多读取 64 KiB，清洗控制字符并限制为 12,000 字符 / 300 行）。`publish-heavy` 还会把 `Prepare runner`、`Install dependencies`、`Prepare visual baselines`、`Prepare pre-run identity`、`Download unit-coverage`、`Prepare unit coverage reuse`、`Run unit lane`、`Run heavy lane` 的 step outcome 纳入失败原因，避免前序步骤失败却被聚合器当作通过。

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

- 地板车道（`host-smoke-floor`、`e2e-floor`）启动前跑一次矩阵预检：两个二进制都必须能报出版本；`floor` 的版本必须满足 `engines.dsh`，`latest` 不得低于 `floor`。`floor` 缺失、不可执行、版本不可解析或低于地板时，预检报出期望范围并以非零退出；`DSH_HOST_SMOKE_STRICT` / `DSH_E2E_STRICT` 关闭时只跳过并打印原因，graph 与 heavy workflow 都设为 strict。最新车道只解析自己的二进制，所以 PR 的 heavy 只依赖 `latest`。
- 同一宿主版本时跳过地板车道：floor 门禁启动前，runner 复用矩阵预检解析两个二进制；若 floor 版本等于 latest 版本，或两者 realpath 指向同一文件，且本次运行对应的 latest 门禁（`host-smoke` / `e2e`）已在该版本的 lane 上通过，则该 floor 门禁不执行，在 ledger 记成 `reused`（不是 `passed`），`skipReason` 写明例如 `floor == latest (dsh 0.2.1-rc.2); covered by host-smoke`，`reusedFrom` 指向被复用的 latest 门禁记录，同时把 latest lane 复制成带 `reusedFrom` 的 floor lane。ledger、job summary、`--commands-file` 和 nightly issue 都显示这条跳过及原因；floor 门禁在 graph 里排在对应 latest 门禁之后。若 latest 门禁失败、未运行，或两个版本不同/预检失败，floor 仍按原规则执行。
- 负向控制：把 `DSH_BIN_FLOOR` 指向低于地板或不可执行的二进制，再以 `DSH_HOST_ROLE=floor DSH_HOST_SMOKE_STRICT=1` 跑 `npm run test:host-smoke`，会以非零退出并报出 `expected >=0.2.1-rc.2 (package.json engines.dsh)`。
- 角色由 `DSH_HOST_ROLE` 选择，只有 graph 里的宿主门禁会设置它；其它车道（browser、budget、live）始终用 `latest`。
- 运行范围：PR 的 `gates heavy` 只跑 `latest`；`gates nightly`（Heavy Nightly）与 `gates record` 跑两个角色。`record` 在 `release.json` 写入 `hosts[]`（角色、版本、二进制路径 SHA-256、通过的 gate），`verify:release` 要求两个角色都有记录，缺地板记录时阻塞。同一版本时 `record` 的 floor 门禁也按上述规则跳过，floor lane 带 `reusedFrom`，`hosts[]` 的 floor 行带 `reusedFrom` 列表标注复用来源（`host-smoke`、`e2e`）；`verify:release` 接受这种带标注的同版本记录并保留同二进制警告，但缺任一角色或标注格式错误仍阻塞。
- 两个角色可以指向同一个二进制（本机当前两者都是 `/Users/ray/bin/dsh`，0.2.1-rc.2）。此时 nightly/record 的 floor 门禁按同版本规则复用 latest 并带 `reusedFrom` 标注；`evidence:compose` 与 `verify:release` 会打印 `WARNING host matrix: …`，写明两行记录的是同一个二进制、这不是双版本证据；角色记录与矩阵检查仍然成立，但不能据此宣称「最新宿主已验证」。限制与发版前要求见 KNOWN_ISSUES KI-95。
- 本地录制示例（路径按机器替换）：

```sh
export DSH_BIN_LATEST=/Users/ray/bin/dsh
export DSH_BIN_FLOOR=/Users/ray/bin/dsh
set -a; . ./.env; set +a
node scripts/dev/heavy-lock.mjs -- npm run gates -- record
```

## 9. 变异 nightly 与两机 runner

[mutation-nightly.yml](../.github/workflows/mutation-nightly.yml) 在 mac-mini（runner `dsh-cowork-local`，标签 `self-hosted`、`macOS`、`ARM64`、`heavy`、`mutation`）与 macbook（runner `macbook-mutation`，标签 `self-hosted`、`macOS`、`ARM64`、`mutation`）上每晚分片跑一次冷全量的变异测试。它只由 `schedule`（cron `5 10 * * *`，本地 02:05 / 03:05）与 `workflow_dispatch` 触发；变异规则见 [tests/mutation.md](../tests/mutation.md)。

- 窗口：本地 02:00–06:00 留给两台机器。每片的 deadline 是当晚本地 05:45，到点写部分账本并开工单，不会跑进上午。
- 角色：`plan` 与 `collect` 固定在 mac-mini（`runs-on: [self-hosted, mutation, heavy]`，只有 mac-mini 同时带 `heavy` 与 `mutation`）；分片矩阵 `max-parallel: 2`，`runs-on` 由 plan 输出 `shards_runs_on` 决定：peer 就绪时为 `[self-hosted, mutation]`（两台机器各接一片），否则为 `[self-hosted, mutation, heavy]`（留在 mac-mini）。
- 取码：job 不从 GitHub 拉仓库。plan 从 mac-mini 的本地 checkout（仓库变量 `HEAVY_REPO_PATH`，dispatch 输入 `repo_path` 可覆盖）取当晚 sha——本地已有该对象就跳过 fetch——把 worktree 放到 `~/.cache/dsh-cowork/mutation/repo` 并 rsync 给 macbook；每个 job 先从本机 stage（或 plan 的 `LOCAL_REPO`）的 git 对象里把 `$GITHUB_SHA` 的 `scripts/` 取进工作区，再从本机 stage 复制完整 worktree；`LOCAL_REPO` 为空时 plan 明确报错。`scripts/` 尚未进入工作区时，summary/issue step 走 inline bootstrap 兜底（`gh issue` 与 `$GITHUB_STEP_SUMMARY`，含失败步骤与运行链接），不读取 `$LOCAL_REPO/scripts/`。
- plan：准备 worktree → 合并两机缓存 → 快照运行前缓存索引 → `plan --shards 6` → 经 SSH 把 plan 交给 macbook 并校验 sha256；peer 铺树或 plan 送达失败时用带 `heavy` 标签的 mac-mini 单机跑全部分片。
- shards：从本机 stage 复制 worktree 到工作区并校验 `HEAD == $GITHUB_SHA`（`Checkout staged worktree`，不从 GitHub checkout），再 `npm ci`、经 `npm run test:mutation` 拿机器级 heavy 锁、跑 `--shard k/6 --no-cache-read --deadline-at`，账本与运行信息写到 `~/.cache/dsh-cowork/mutation/nightly/<run-id>/`；每个分片在 `GIT_CONFIG_GLOBAL=/dev/null` 下运行，把失败首行 `FAIL test:mutation` 和 runner 写进 `meta-<n>.json`，并保留 `shard-<n>.log`（计划缺失时也写 meta）。
- 测试仓库分支：测试与测试支持代码建仓必须显式 `git init -q -b main`，不能依赖 runner 的全局 `init.defaultBranch`。根因是 macbook 的 PATH 先解析到 `/usr/local/bin/git` 2.33.0，它不读 Apple 系统级 gitconfig 的 `init.defaultBranch=main`，`git init -q` 建出 `master` 使 `tests/domains/isolation/checkout.test.mjs` 的 `checkout/main-required` 用例失败；`-b` 需要 git ≥ 2.28（两台机器最旧 2.33.0）。分片保留 `GIT_CONFIG_GLOBAL=/dev/null` 隔离个人 hook/签名配置，因此测试必须自带分支名；guard 禁止测试代码出现不带 `-b`/`--initial-branch` 的 `git init`。
- collect（`if: always()`）：同步缓存、取回 macbook 的账本、用 `mutation-cache report --brief` 在日志打印分片计数与失败行（完整分片表进 job summary）、`merge` 并判下限；只有 `merge` 退出码为 0 时才执行 `Require mutation floors`、`Require cache match` 和 `Upload mutation baseline`（都以 `steps.merge.outputs.exit_code == '0'` 门控），随后始终写 summary 并开关 `mutation-nightly` 工单。
- 红的判据：分片缺失或崩溃、`merge` 不过（含低于下限）、漂移非零、推分支失败。macbook 离线本身不判红，分片会退回 mac-mini 独自跑完。

### 9.1 两机维护

1. runner 作为 launchd 服务运行：`cd ~/actions-runners/dsh-cowork && ./svc.sh status`；不在线时 `./svc.sh start`。mac-mini 的 runner 需要 `heavy` 与 `mutation` 两个标签，macbook 只需要 `mutation`。
2. 唤醒：两台机器各执行 `sudo pmset repeat wakeorpoweron MTWRFSU 01:55:00`，排在 cron 之前。macbook 接电源并 `sudo pmset -c sleep 0`（只在电源下禁用休眠）；合盖或电池供电仍可能掉线。
3. Runner 的 PATH 必须解析到 `.node-version` 的同一版本：macbook 的 `~/actions-runners/dsh-cowork/.env` 里 `PATH=` 以 `node-v22.22.1/bin` 开头。每个 job 先检查 `node --version`，不符会在第一分钟失败。
4. 免密 SSH：mac-mini → macbook（`~/.ssh/config` 的 `Host macbook`）供 `mutation:cache sync`、plan 分发和 collect 取账本使用；`ssh macbook true` 应无口令成功且 host key 在 `known_hosts`。collect 只在 mac-mini 上运行，反向 SSH 不需要。
5. 缓存目录：`~/.cache/dsh-cowork/mutation/{results,selection}` 两机各一份，由 collect 并集同步；`nightly/<run-id>/` 存当晚的 plan、快照、分片账本与漂移报告，保留 30 天。
6. 提交身份：collect 用固定 `github-actions[bot]` 身份推 `baseline/mutation`。该分支是生成数据，缓存里的 `key` 是高熵哈希，个人全局 gitleaks hook 会把它当成疑似密钥；publisher 只在这条子进程链里把 `GIT_CONFIG_GLOBAL` 指向空配置，项目仓库自己的 hook 不受影响。
7. `heavy-nightly` 使用 `5 15 * * *`（本地 07:05 / 08:05），不与变异窗口重叠，也不跑变异全量。
8. 仓库变量：`HEAVY_REPO_PATH`（mac-mini 本地 checkout，建议 `/Users/ray/Workspace/dsh-cowork`）与 `DSH_BIN_PATH`（runner 的 dsh 二进制，建议 `/Users/ray/bin/dsh`）；`mutation-nightly` 的 dispatch 输入 `repo_path` 留空时取 `HEAVY_REPO_PATH`。未设置时 workflow 明确报错，不用空路径继续。

## 10. 排查

- 列出 CI 运行：`gh run list --workflow=ci.yml --limit 5 --json databaseId,status,conclusion,headBranch,headSha,createdAt`；heavy 是其中的 `heavy` job。
- 列出 nightly：`gh run list --workflow=heavy-nightly.yml --limit 5 --json databaseId,status,conclusion,headSha,createdAt`。
- 看 heavy 结果：`gh run download <database-id> -n heavy-result`，读取 `heavy-result.json`、命令 JSONL、`coverage-gaps.txt`；先核对 head/base/currentMain/diff/porcelain 和 reasons，再看失败命令日志。
- 本地复跑同一车道：`npm run gates -- heavy --base <base-sha>`；需要覆盖率时先跑 `npm run test:coverage`，或带 `DSH_COVERAGE_MERGE_ONLY=1` 合并已有 lane 报告。
- `Set up job` 阶段超时或失败：先确认 action 归档在缓存里（`heavy-runner-action-cache.mjs --check`），再看 runner `_diag/Worker_*.log` 的 `Found action archive` / `use cache True` 与 `_work/_actions`；必要时重启 launchd runner（先确认没有运行中的 job）。
- 只有分片失败：`gh run rerun <run-id> --failed`；同一 sha 的冷跑有进度日志，重跑只补未完成的变异。
- `plan` 在 mac-mini 失败通常是 `ssh macbook true` 不通、Node 版本不对，或 `repo_path` 里没有当晚 sha。
- macbook 首次 `npm ci` 冷装慢时，先从 mac-mini `rsync -a ~/.cache/dsh-cowork/npm/ macbook:.cache/dsh-cowork/npm/` 预热。

## 11. 回滚

heavy 只是 `pr-gate` 的一个 need，ruleset 不单独要求它；回滚不需要改 ruleset：

1. 回退 `.github/workflows/ci.yml` 的 `heavy` job、相关 `scripts/ci/heavy-*.mjs`、`scripts/ci/publish-heavy.mjs`、`scripts/ci/heavy-contract.mjs`、`scripts/dev/heavy-runner-action-cache.mjs` 或相关 guard 测试；
2. 需要撤销某次 heavy 结果时，重新 push 或加 `heavy`/`recheck` 标签触发新的运行；artifact 每次运行独立上传；
3. action 归档缓存是 runner 本机优化：清空或删除缓存目录不会改变仓库判定，只是重新触发下载；不要通过删除 `pr-gate` 规则或跳过 heavy 来回滚；
4. 不要因某个 head 的 heavy 失败而修改分支保护规则；修复后重新运行即可。

## 12. 常见错误

- **把 heavy job 绿色当成所有 host 行为通过**：heavy 只跑 `MODES.heavy`；`code-health` 在 `unit` job，`invariant-delta-check`/`typescript-check` 在 `static` job。
- **依赖旧提交或旧合并提交的结果**：新提交必须重新运行；`heavy-result.json` 按运行上传，不能跨提交引用。
- **只看 job 状态不看结果文件**：`heavy-result.json` 记录 head/base/current main/diff/porcelain/各命令退出码与信号；排查失败时读它和日志。
- **工作区不干净**：runner 上的未跟踪文件会进入 `porcelain`，publisher 会写出失败结果。
- **`npm ci` 慢**：先看 npm debug log 里大 tarball 的下载源与耗时，再确认持久 cache 是否命中；不要靠修改 runner 的 `~/.npmrc` 回退到不稳定的镜像。
- **把 visual baselines 放进 git**：baselines 是机器本地数据，缺失时在 `HEAVY_REPO_PATH` 执行 `npm run test:visual:update`。
- **在默认分支还没有 workflow 改动时期待 PR 触发**：workflow 文件以 PR 合并提交/默认分支上的版本运行；合并前先在分支上验证 guard 和脚本。
- **重放 action 下载失败**：先看 `Set up job` 是否只有 `Download action repository ...` 后出现 `HttpClient.Timeout`；按 §6 检查变量名、目录布局和缓存命中，不要把超时当作测试失败，也不要跳过 heavy。
- **在 self-hosted job 里给 PR 代码写权限**：heavy 只读且不做 PR 评论/状态；需要发布状态时先重新设计信任边界，不要直接加 `pull-requests: write` 或 fork 入口。

## 13. 事实来源

| 事实 | 来源 |
|---|---|
| heavy job、触发、步骤与权限 | [ci.yml](../.github/workflows/ci.yml) |
| 分类与触发条件 | [classify-change.mjs](../scripts/ci/classify-change.mjs)、[require-jobs.mjs](../scripts/ci/require-jobs.mjs) |
| heavy 身份、覆盖率复用与结果 | [gate-artifact.mjs](../scripts/review/gate-artifact.mjs)、[heavy-contract.mjs](../scripts/ci/heavy-contract.mjs)、[heavy-unit-coverage.mjs](../scripts/ci/heavy-unit-coverage.mjs)、[publish-heavy.mjs](../scripts/ci/publish-heavy.mjs) |
| action 归档缓存机制 | [actions/runner Constants.cs](https://github.com/actions/runner/blob/main/src/Runner.Common/Constants.cs#L293)、[ActionManager.cs](https://github.com/actions/runner/blob/main/src/Runner.Worker/ActionManager.cs#L1218-L1369)、[Program.cs](https://github.com/actions/runner/blob/main/src/Runner.Listener/Program.cs#L170-L199)、[ActionManagerL0.cs](https://github.com/actions/runner/blob/main/src/Test/L0/Worker/ActionManagerL0.cs#L357-L459) |
| action 缓存填充脚本 | [heavy-runner-action-cache.mjs](../scripts/dev/heavy-runner-action-cache.mjs) |
| Heavy Nightly 与变异 nightly | [heavy-nightly.yml](../.github/workflows/heavy-nightly.yml)、[mutation-nightly.yml](../.github/workflows/mutation-nightly.yml)、[tests/mutation.md](../tests/mutation.md) |
| 宿主矩阵与发布要求 | [testing.md](testing.md)、[heavy-nightly.yml](../.github/workflows/heavy-nightly.yml)、[release.yml](../.github/workflows/release.yml) |
| action 超时事故与教训 | [postmortem 0001](postmortem/0001-heavy-action-download-timeout.md) |
