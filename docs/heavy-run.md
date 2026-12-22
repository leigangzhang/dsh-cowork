# Heavy runner 运维手册

本文回答 heavy 何时运行、如何复用 unit 覆盖率、结果放在哪里，以及失败时怎么排查和回滚。流程总览见 [github-workflow.md](github-workflow.md)，宿主矩阵与 nightly 规则见 [testing.md](testing.md)。

## 现状

- heavy 是 [ci.yml](../.github/workflows/ci.yml) 中的 `heavy` job，不再有独立 workflow。它在 PR 事件（`opened`、`synchronize`、`reopened`、`ready_for_review`、`labeled`）和 `push: main` 上随 CI 一起调度；`push` 时 job 被 `if` 跳过。
- heavy 只在 `[self-hosted, heavy]` 上运行。`scope` 决定 `heavy_run`：只有同仓库 PR，且带 `heavy` label，或 head 分支以 `agent/` 开头且 `HEAVY_AUTO` 不为 `false` 时才为 true。fork PR 永远不进入 self-hosted 运行器；非 docs-only 的 fork PR 的 `heavy` 仍为 required 而 `heavy_run=false`，`pr-gate` 会失败并提示需要同仓库 PR。docs-only 跳过 unit 和 heavy，core-only 在没有 `heavy` label 时跳过 heavy。
- `heavy` 与同一运行的 `scope`、`static`、`unit` 检查同一个合并提交（`github.sha`）；base 是 `HEAD^1`。每个 PR 都是独立的新运行，没有可复用的旧 status；新提交必须重新运行。
- `heavy-result.json` 记录 head、base、current main、diff SHA-256、porcelain、每个命令的退出码、unit 覆盖率来源，以及覆盖率缺口报告的有界文本。它作为 `heavy-result` artifact 上传（保留 14 天），不发布 commit status 或 check，也不写 PR 评论。
- `pr-gate` 是唯一 required check：`heavy` job 必须成功，或在 `scope` 判定 `heavy=skip` 时被允许跳过；`heavy=required` 但被跳过时 `pr-gate` 失败并提示需要 `heavy` label。
- 机器路径来自仓库变量 `HEAVY_REPO_PATH`，不在 workflow 中写死。本机 checkout 必须包含 `.git`，且 `origin` 指向仓库；visual baselines 在该 checkout 的 `tests/visual/__screenshots__/`。
- `heavy` job 不写 GitHub 状态、不评论；工作流权限保持 `contents: read`。

## job 步骤

1. **Checkout merge commit**：workflow 内联 bootstrap（checkout 之前仓库脚本还不存在，是「逻辑在脚本里」的唯一例外）。校验 `$LOCAL_REPO/.git`，清空 workspace，从 `HEAVY_REPO_PATH` 克隆（不检出），再用 extraheader 从真实 origin 按 SHA 拉取当前合并提交并 `git checkout --detach FETCH_HEAD`。本地 checkout 只有自己的 refs；提交只存在于 origin 时也能检出（KI-88）。
2. **Prepare runner**：运行 [heavy-prepare.mjs](../scripts/ci/heavy-prepare.mjs)。要求 runner 的 `node --version` 与 `.node-version` 一致，写入 `npm_config_cache=$HOME/.cache/dsh-cowork/npm`，设置临时测试仓库的默认分支为 `main`，并初始化 `HEAVY_COMMANDS_FILE`。
3. **Install dependencies**：`npm ci --prefer-offline --no-audit --no-fund` 与 `npx playwright install chromium`。
4. **Prepare visual baselines**：运行 [heavy-visual-baselines.mjs](../scripts/ci/heavy-visual-baselines.mjs)。mirror 本地 baselines 到检出的 workspace；缺失时给出路径和 `npm run test:visual:update`。
5. **Prepare pre-run identity**：用 [gate-artifact.mjs](../scripts/review/gate-artifact.mjs) 记录运行前的 head/base/diff/porcelain。
6. **Download unit-coverage**：下载同一运行 `unit` job 上传的 `unit-coverage` artifact 到临时目录。
7. **Prepare unit coverage reuse**：运行 [heavy-unit-coverage.mjs](../scripts/ci/heavy-unit-coverage.mjs)，由 [heavy-contract.mjs](../scripts/ci/heavy-contract.mjs) 的 `check-unit` 比较 artifact 的 head、base、diff、干净工作树和通过的 `unit-coverage` gate。匹配时复制 `coverage/unit.*` 并记录 `HEAVY_UNIT_COVERAGE_SOURCE=ci-run` 与 `GITHUB_RUN_ID`；不匹配时记录原因，下一步本地补跑。
8. **Run unit lane**（仅复用失败时）：`npm run gates -- unit --base "$BASE_SHA"`。本地补跑同样写入合并提交身份，供 layered 合并。
9. **Run heavy lane**：`npm run gates -- heavy --base "$BASE_SHA" --commands-file "$HEAVY_COMMANDS_FILE"`，并设置 `DSH_HOST_SMOKE_STRICT=1`、`DSH_E2E_STRICT=1`、`DSH_BROWSER_STRICT=1`、`DSH_COVERAGE_MERGE_ONLY=1`。命令清单由 [tools/gates/graph.mjs](../tools/gates/graph.mjs) 的 `MODES.heavy` 拥有，不在 workflow 重复列出。
10. **Prepare heavy result**：运行 [publish-heavy.mjs](../scripts/ci/publish-heavy.mjs)，比较运行前后身份和当前 `main`，写出 `heavy-result.json`。`e2e-bash` 只作观测；脏工作区、head/base/diff 不匹配、base 不再是 head 祖先、阻塞命令失败都会让结果不是 `pass`。
11. **Upload heavy-result**：上传 `heavy-result.json`、命令结果 JSONL、`coverage-gaps.txt` 和 `.dsh-cowork/gates/*.json` 与 `.dsh-cowork/gates/*/*.log`（含 spill 日志）。`heavy-result.json` 被 `.gitignore` 忽略，不要提交，也不要当作 release evidence。

`unit` job 的 `unit-coverage` artifact 包含 `coverage/unit.lcov`、`coverage/unit.json`、`coverage/istanbul/coverage-final.json` 与 `.dsh-cowork/gates/*.json` 与 `.dsh-cowork/gates/*/*.log`（含 spill 日志）。heavy 不跨 workflow run 或跨提交复用 artifact。

## 宿主矩阵：地板与最新

heavy 的宿主通道跑两个角色（PLAN-V0.4 §7 E10）：

| 角色 | 变量 | 含义 |
|---|---|---|
| `latest` | `DSH_BIN_LATEST`（缺省回退 `DSH_BIN`，再回退 `dsh`） | runner 上最新的宿主二进制 |
| `floor` | `DSH_BIN_FLOOR`（必填，无回退） | 满足 `package.json` `engines.dsh`（当前 `>=0.2.1-rc.2`）的最低版本二进制 |

- 地板车道（`host-smoke-floor`、`e2e-floor`）启动前跑一次矩阵预检：两个二进制都必须能报出版本；`floor` 的版本必须满足 `engines.dsh`，`latest` 不得低于 `floor`。`floor` 缺失、不可执行、版本不可解析或低于地板时，预检报出期望范围并以非零退出；`DSH_HOST_SMOKE_STRICT` / `DSH_E2E_STRICT` 关闭时只跳过并打印原因，graph 与 heavy workflow 都设为 strict。最新车道只解析自己的二进制，所以 PR 的 heavy 只依赖 `latest`。
- 负向控制：把 `DSH_BIN_FLOOR` 指向低于地板或不可执行的二进制，再以 `DSH_HOST_ROLE=floor DSH_HOST_SMOKE_STRICT=1` 跑 `npm run test:host-smoke`，会以非零退出并报出 `expected >=0.2.1-rc.2 (package.json engines.dsh)`。
- 角色由 `DSH_HOST_ROLE` 选择，只有 graph 里的宿主门禁会设置它；其它车道（browser、budget、live）始终用 `latest`。
- 运行范围：PR 的 `gates heavy` 只跑 `latest`；`gates nightly`（Heavy Nightly）与 `gates record` 跑两个角色。`record` 在 `release.json` 写入 `hosts[]`（角色、版本、二进制路径 SHA-256、通过的 gate），`verify:release` 要求两个角色都有记录，缺地板记录时阻塞。
- 两个角色可以指向同一个二进制（本机当前两者都是 `/Users/ray/bin/dsh`，0.2.1-rc.2）。此时 `evidence:compose` 与 `verify:release` 会打印 `WARNING host matrix: …`，写明两行记录的是同一个二进制、这不是双版本证据；角色记录与矩阵检查仍然成立，但不能据此宣称「最新宿主已验证」。限制与发版前要求见 KNOWN_ISSUES KI-95。
- 本地录制示例（路径按机器替换）：

```sh
export DSH_BIN_LATEST=/Users/ray/bin/dsh
export DSH_BIN_FLOOR=/Users/ray/bin/dsh
set -a; . ./.env; set +a
node scripts/dev/heavy-lock.mjs -- npm run gates -- record
```

## 触发方式

给同仓库 PR 强制 heavy：

```sh
gh pr edit <pr-number> --add-label heavy
```

任何 label 事件都会完整重跑当前合并提交；`heavy` label 同时让 core-only 的 heavy 变为 required 并运行。自动路径只覆盖同仓库、`agent/*` 分支、`HEAVY_AUTO` 不为 `false` 的 PR。fork PR 没有 heavy 入口。

查看最近一次 CI 运行（heavy 是其中的 `heavy` job）：

```sh
gh run list --workflow=ci.yml --limit 5 \
  --json databaseId,status,conclusion,headBranch,headSha,createdAt \
  --jq '.[] | [.databaseId,.status,.conclusion,.headBranch,.headSha,.createdAt] | @tsv'
```

## 查看结果

先取被测试的 head。`heavy` 与 `scope` 使用同一个合并提交 `github.sha`；publish-heavy 记录的 `head`、`base`、`diffSha256` 和 `currentMain` 都在 `heavy-result.json` 里。

- 运行页面：`gh run view <database-id>`，查看 `heavy` job 的日志；`Run heavy lane` 的 job summary 由 gates runner 写入。
- 下载结果：`gh run download <database-id> -n heavy-result`，读取 `heavy-result.json`、`heavy-commands.jsonl`、`coverage-gaps.txt`。
- 本地复跑同一车道：`npm run gates -- heavy --base <base-sha>`；需要 unit 覆盖率时先跑 `npm run test:coverage`，或带 `DSH_COVERAGE_MERGE_ONLY=1` 合并已有 lane 报告。

`coverage:gaps` 是 observational 门禁，输出写到 `HEAVY_GAP_REPORT`；publisher 最多读取 64 KiB，清洗终端控制字符并限制为 12,000 字符 / 300 行后写入 `heavy-result.json` 的 `coverageGaps`。

## 结果如何进入 pr-gate

`heavy` job 自身的成功或失败决定 `pr-gate` 对这个 need 的判定：`pr-gate` 用 [require-jobs.mjs](../scripts/ci/require-jobs.mjs) 接收 `scope`/`static`/`unit`/`heavy` 的结果，只允许成功，或 `scope` 声明为不需要的 skipped。`heavy-result.json` 是排查 artifact，不生成 commit status 或 check run，也没有评论流程。

## 每晚与发布

[heavy-nightly.yml](../.github/workflows/heavy-nightly.yml) 每天 `5 15 * * *`（UTC）在 `main` 上跑 `npm run gates -- nightly --base origin/main`；失败创建或更新 `heavy-nightly` issue，恢复后评论并关闭。也可以手动 `gh workflow run heavy-nightly.yml --ref main`。

[release.yml](../.github/workflows/release.yml) 要求发布 head（tag 指向的提交）上最近一次 Heavy Nightly 运行成功；由 [require-heavy-nightly.mjs](../scripts/ci/require-heavy-nightly.mjs) 查询 Actions runs 并按 `created_at` 取最新一条。nightly 未覆盖该提交时，先手动 dispatch Heavy Nightly，成功后再打 tag。

## 变异 nightly 与两机 runner

[mutation-nightly.yml](../.github/workflows/mutation-nightly.yml) 在 mac-mini（runner `dsh-cowork-local`，标签 `self-hosted`、`macOS`、`ARM64`、`heavy`、`mutation`）与 macbook（runner `macbook-mutation`，标签 `self-hosted`、`macOS`、`ARM64`、`mutation`）上每晚分片跑一次冷全量的变异测试。它只由 `schedule`（cron `5 10 * * *`，本地 02:05 / 03:05）与 `workflow_dispatch` 触发，fork PR 不会在 self-hosted 上运行。变异规则见 [tests/mutation.md](../tests/mutation.md)。

- 窗口：本地 02:00–06:00 留给两台机器。每片的 deadline 是当晚本地 05:45，到点写部分账本并开工单，不会跑进上午。
- 角色：`plan` 与 `collect` 钉在 mac-mini（`runs-on: [self-hosted, mutation, heavy]`，标签交集只匹配 mac-mini）；分片矩阵 `runs-on: [self-hosted, mutation]`，两台机器各接一片，`max-parallel: 2`。
- 取码：job 不从 GitHub 拉仓库。plan 从 mac-mini 的本地 checkout（dispatch 输入 `repo_path`，默认 `/Users/ray/Workspace/dsh-cowork`）取当晚 sha——本地已有该对象就跳过 fetch——把 worktree 放到 `~/.cache/dsh-cowork/mutation/repo` 并 rsync 给 macbook；每个 job 从本机 stage 复制进工作区。
- plan：准备 worktree → 合并两机缓存 → 快照运行前缓存索引 → `plan --shards 6` → 经 SSH 把 plan 交给 macbook。
- shards：checkout 当晚 sha、`npm ci`、经 `npm run test:mutation` 拿机器级 heavy 锁、跑 `--shard k/6 --no-cache-read --deadline-at`，账本与运行信息写到 `~/.cache/dsh-cowork/mutation/nightly/<run-id>/`。
- collect（`if: always()`）：同步缓存、取回 macbook 的账本、`merge` 并判下限、用运行前快照核对漂移、推孤立分支 `baseline/mutation`、开关 `mutation-nightly` 工单。
- 红的判据：分片缺失或崩溃、`merge` 不过（含低于下限）、漂移非零、推分支失败。macbook 离线本身不判红，但会让 mac-mini 独自跑完或产出部分账本。

### 两机维护

1. runner 作为 launchd 服务运行：`cd ~/actions-runners/dsh-cowork && ./svc.sh status`；不在线时 `./svc.sh start`。mac-mini 的 runner 需要 `heavy` 与 `mutation` 两个标签，macbook 只需要 `mutation`。
2. 唤醒：两台机器各执行 `sudo pmset repeat wakeorpoweron MTWRFSU 01:55:00`，排在 cron 之前。macbook 接电源并 `sudo pmset -c sleep 0`（只在电源下禁用休眠）；合盖或电池供电仍可能掉线。
3. Runner 的 PATH 必须解析到 `.node-version` 的同一版本：macbook 的 `~/actions-runners/dsh-cowork/.env` 里 `PATH=` 以 `node-v22.22.1/bin` 开头。每个 job 先检查 `node --version`，不符会在第一分钟失败。
4. 免密 SSH：mac-mini → macbook（`~/.ssh/config` 的 `Host macbook`）供 `mutation:cache sync`、plan 分发和 collect 取账本使用；`ssh macbook true` 应无口令成功且 host key 在 `known_hosts`。collect 只在 mac-mini 上运行，反向 SSH 不需要。
5. 缓存目录：`~/.cache/dsh-cowork/mutation/{results,selection}` 两机各一份，由 collect 并集同步；`nightly/<run-id>/` 存当晚的 plan、快照、分片账本与漂移报告，保留 30 天。
6. 提交身份：collect 用固定 `github-actions[bot]` 身份推 `baseline/mutation`。该分支是生成数据，缓存里的 `key` 是高熵哈希，个人全局 gitleaks hook 会把它当成疑似密钥；publisher 只在这条子进程链里把 `GIT_CONFIG_GLOBAL` 指向空配置，项目仓库自己的 hook 不受影响。
7. `heavy-nightly` 使用 `5 15 * * *`（本地 07:05 / 08:05），不与变异窗口重叠，也不跑变异全量。

### 排查

- 列出运行：`gh run list --workflow=mutation-nightly.yml --limit 5 --json databaseId,status,conclusion,headSha,createdAt`。
- 每晚结果：run 的 step summary 有分片表（runner、退出码、变异数、分钟数）与 merge / floors / 漂移日志；工单正文与 summary 相同。
- 只有一片失败：`gh run rerun <run-id> --failed`；同一 sha 的冷跑有进度日志，重跑只补未完成的变异。
- 孤立分支：`git ls-remote origin baseline/mutation`；换机或新 worktree 用 `npm run mutation:cache -- pull` 取缺失缓存。
- `plan` 在 mac-mini 失败通常是 `ssh macbook true` 不通、Node 版本不对，或 `repo_path` 里没有当晚 sha；dispatch 一个未合并的分支时传 `-f repo_path=<该分支的本地 worktree>`。
- 分片在 macbook 失败先确认 `node --version` 是 22.22.1，以及 `~/.cache/dsh-cowork/mutation/repo` 是否被 plan rsync 到位（macbook 离线时 plan 的 peer staging 是 `skipped`）。
- macbook 首次 `npm ci` 冷装慢时，先从 mac-mini `rsync -a ~/.cache/dsh-cowork/npm/ macbook:.cache/dsh-cowork/npm/` 预热；2026-12-12 演练里缓存命中后单 shard 从复制到跑完是 78 秒。

## 回滚

heavy 只是 `pr-gate` 的一个 need，ruleset 不单独要求它：

1. 回退 `.github/workflows/ci.yml` 的 `heavy` job、`scripts/ci/heavy-*.mjs`、`scripts/ci/publish-heavy.mjs`、`scripts/ci/heavy-contract.mjs` 或相关 guard 测试；
2. 需要撤销某次 heavy 结果时，重新 push 或加 `heavy`/`recheck` 标签触发新的运行；artifact 每次运行独立上传；
3. 不要因为某个 head 的 heavy 失败而删除或放宽 `pr-gate` 规则。

## 常见错误

- **把 `heavy` job 绿色当成所有 host 行为通过**：heavy 只跑 `MODES.heavy`；`code-health` 在 `unit` job，`invariant-delta-check`/`typescript-check` 在 `static` job。
- **依赖旧提交的结果**：新提交必须重新运行；`heavy-result.json` 按运行上传，不能跨提交引用。
- **只看 job 状态不看结果文件**：`heavy-result.json` 记录 head/base/current main/diff/porcelain/各命令退出码；排查失败时读它和日志。
- **工作区不干净**：runner 上的未跟踪文件会进入 `porcelain`，publisher 会写出失败结果。
- **`npm ci` 慢**：先看 npm debug log 里大 tarball 的下载源与耗时，再确认持久 cache 是否命中；不要靠修改 runner 的 `~/.npmrc` 回退到不稳定的镜像。
- **把 visual baselines 放进 git**：baselines 是机器本地数据，缺失时在 `HEAVY_REPO_PATH` 执行 `npm run test:visual:update`。
- **在默认分支还没有 workflow 改动时期待 PR 触发**：workflow 文件以 PR 合并提交/默认分支上的版本运行，合并前先在分支上验证 guard 和脚本。
- **重放 action 下载失败**：`heavy` 使用固定的 `actions/download-artifact` 与 `actions/upload-artifact`；如果 runner 在 job 启动前的 action 归档下载超时，按 [postmortem 0001](postmortem/0001-heavy-action-download-timeout.md) 检查 runner 缓存与网络，而不是跳过 heavy。
