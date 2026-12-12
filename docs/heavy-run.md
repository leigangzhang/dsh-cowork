# Heavy runner 运维手册

本文回答 heavy 的触发方式、head-bound 结果如何进入 `gate-artifact`，以及失败时怎么排查和回滚。流程背景见 [pr-gate-flow.md](./plan/v0.2/design/github-flow/pr-gate-flow.md)。

## 前提

- heavy 有三个入口：同仓库 `agent/*` PR 的 CI 成功后由 `workflow_run` 自动触发，维护者给同仓库 PR 加 `heavy` label，或用 `workflow_dispatch` 手动触发。fork PR 永远跳过 self-hosted job。
- workflow 在目标 `HEAD_SHA` 上发布 `heavy-gate` commit status 和 `heavy-gate-result` display check；`heavy-result.json` 记录 head、base、current main、diff SHA-256、porcelain、每个命令的退出码，以及观测性 coverage gap 报告的有界文本。
- 结果 publisher、pre-run 身份记录和 docs-only classifier 都从本地 checkout 的 `refs/remotes/origin/main` 导出到临时目录后执行，不执行 PR checkout 里的同名脚本；PR checkout 只用于测试命令和 git 身份读取。
- `gate-artifact` 现在是唯一 required context；docs-only 与 core-only PR 豁免 heavy，其他 PR 需要同 head 的 `heavy-gate` success 才能通过。
- ruleset 仍不直接要求 `heavy-gate`。它是 `gate-artifact` 的输入，不是第二个 required check。
- 新 commit 必须在新的 head 上重新产生结果；旧 status 不会自动迁移。
- heavy 不继承 runner 用户的 npm registry 镜像：workflow 固定使用 `https://registry.npmjs.org`，并把 npm cache 放在 `$HOME/.cache/dsh-cowork/npm`。同一 runner 用户会复用 cache；新增依赖或首次冷装仍会下载。cache 超过 2 GiB 时会在下一次安装前清空。
- heavy job 不声明任何 `uses:`：CI unit 工件用 runner 自带的 `gh run download` 取，准备阶段因此不下载 action。以后若新增 `uses:`，runner 会在启动 job 前查 `ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE` 指向的归档缓存（正确变量名不是 `ACTIONS_ARCHIVE_CACHE_DIRECTORY`），目录布局为 `<owner>_<repo>/<commit-sha>.tar.gz`。本机把变量写在 `~/actions-runners/dsh-cowork/.env`；runner 从启动环境读取变量，改完必须重启 runner 才生效（launchd 是否加载这个 `.env` 尚未核实，不生效时改 launchd 的 `EnvironmentVariables`）。`gh run download` 下载的是工件、不走这个缓存，所以它只作以后新增 `uses:` 的兜底。

## 宿主矩阵：地板与最新

heavy 的宿主通道跑两个角色（PLAN-V0.4 §7 E10）：

| 角色 | 变量 | 含义 |
|---|---|---|
| `latest` | `DSH_BIN_LATEST`（缺省回退 `DSH_BIN`，再回退 `dsh`） | runner 上最新的宿主二进制 |
| `floor` | `DSH_BIN_FLOOR`（必填，无回退） | 满足 `package.json` `engines.dsh`（当前 `>=0.2.1-rc.2`）的最低版本二进制 |

- 地板车道（`host-smoke-floor`、`e2e-floor`）启动前跑一次矩阵预检：两个二进制都必须能报出版本；`floor` 的版本必须满足 `engines.dsh`，`latest` 不得低于 `floor`。`floor` 缺失、不可执行、版本不可解析或低于地板时，预检报出期望范围并以非零退出；`DSH_HOST_SMOKE_STRICT` / `DSH_E2E_STRICT` 关闭时只跳过并打印原因，graph 与 heavy workflow 都设为 strict。最新车道只解析自己的二进制，所以 PR 的 heavy 只依赖 `latest`（workflow 在 PR 合并前还拿不到新环境变量，这是它不能反过来阻塞自己的原因）。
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

自动运行会在安装依赖前读取分类结果：docs-only 与 core-only 的 head 只做 refresh、checkout、base、classify 和 `Decide the heavy scope`，随后跳过 Node/依赖/cache 步骤、`gates heavy` 与 publisher。job 以 success 结束，`Decide the heavy scope` 写一条 notice 和 step summary 说明原因；`gate-artifact` 对这两类 PR 本来就不要求 `heavy-gate`（E7 的豁免），所以跳过不会让门禁变红。core-only 的判定在 `scripts/ci/classify-change.mjs`，host 接线、`package.json`/`package-lock.json`/`cordis.patch.yml` 或分类失败都会回到完整 aggregate。

`workflow_dispatch` 是显式请求，默认仍跑完整 aggregate（C1 建立的手动入口）。要在默认分支还不带新逻辑时验证自动路径，传 `-f scope=auto`：dispatch 会像自动 run 一样按分类结果短路。`pull_request_target` 的 `heavy` label 也视为显式请求，总是跑完整 aggregate。


自动触发在 workflow 文件进入默认分支后才会生效；首次落地前用 `workflow_dispatch` 验证。

给同仓库 PR 加标签：

```sh
gh pr edit <pr-number> --add-label heavy
```

手动触发：

```sh
gh workflow run heavy.yml \
  --ref agent/<topic> \
  -f repo_path="$HOME/Workspace/dsh-cowork"
```

验证 core-only 短路时加 `-f base=<包含 workflow 改动的 head-sha> -f scope=auto`，并把 core-only 提交留在临时分支上；默认 `scope=full` 不受分类结果影响。

`--ref` 决定手动运行的 `HEAD_SHA`。workflow 先从 `repo_path` 对应的 checkout fetch `refs/heads/*` 到 `refs/remotes/origin/*`，并记录 `refs/remotes/origin/main` 的 SHA；不传 `base` 时用这个 SHA 与 `HEAD_SHA` 的 merge-base，显式传 `-f base=<branch-or-sha>` 时在同一个 checkout 中解析成固定 SHA。`repo_path` 必须指向包含 `.git`、且 `origin` 指向仓库的本地 checkout；workflow 再从本地 clone 目标 head，不下载任何 action。这样自动触发的同仓库 PR head 不要求事先手工更新本地 checkout，base 也不会取到本地未刷新的 `main` 分支。

publisher、pre-run 身份记录和 classifier 从 `refs/remotes/origin/main` 导出；workflow 会把实际使用的 `trusted_sha` 写进运行日志。没有从 PR checkout 选择可信脚本的入口。

查看最近一次运行：

```sh
gh run list --workflow=heavy.yml --limit 5 \
  --json databaseId,status,conclusion,headBranch,headSha,createdAt \
  --jq '.[] | [.databaseId,.status,.conclusion,.headBranch,.headSha,.createdAt] | @tsv'
```

## 查看结果

先取被测试的 head。自动（`workflow_run`）触发的 Heavy 记录在默认分支上，run 的 `head_sha` 是 `main`，不是 PR head；使用 PR 的测试 head（PR 未更新时等于 `gh pr view <pr-number> --json headRefOid --jq .headRefOid`）。label 触发和 `workflow_dispatch --ref <branch>` 的 run 先从 run 的 `head_sha` 直接匹配：

```sh
# label and workflow_dispatch --ref <branch> runs
HEAD_SHA="$(gh api repos/leigangzhang/dsh-cowork/actions/runs/<database-id> --jq .head_sha)"
gh api "repos/leigangzhang/dsh-cowork/commits/$HEAD_SHA/statuses" \
  --jq '.[] | select(.context == "heavy-gate")
    | {context, state, description, target_url, created_at}'
gh api "repos/leigangzhang/dsh-cowork/commits/$HEAD_SHA/check-runs" \
  --jq '.check_runs[] | select(.name == "heavy-gate-result")
    | {name, app_id: .app.id, status, conclusion, output}'
```

`heavy-result.json` 在 runner workspace 中生成、被 `.gitignore` 忽略；workflow 的 `Show coverage evidence` 步骤会把内容打印到日志。不要提交这个文件，也不要把它当 release evidence。

## PR 摘要与 gap 评论

`Heavy Comment` workflow 在 `Heavy` 完成后触发，从受信任的 `main` checkout 运行 `scripts/ci/resolve-heavy-pr.mjs` 和 `scripts/ci/publish-heavy-comment.mjs`，持有 `pull-requests: write` 和 `actions: write`，不执行 PR 代码。

自动 Heavy 由 `workflow_run` 触发，run 记录挂在默认分支上，`workflow_run.head_sha` 是 `main` 而不是 PR head。解析分两步：run 来自非默认分支且 head 能唯一匹配 open PR 时直接采用（label 触发和 `workflow_dispatch --ref <branch>`）；否则扫描 open PR 的当前 head，取 `heavy-gate` status 的 `target_url` 等于本次 Heavy run URL 的那个 PR 和 head。解析结果同时决定读取 `heavy-gate` status / `heavy-gate-result` 的 head 和 `Policy V2` 的 `pr_number`。

发布步骤用 `<!-- heavy-gate-summary -->` marker 创建或原地更新一条摘要评论，内容包含 head、base、current main、diff SHA-256、worktree 状态、命令退出码、失败原因和 run 链接。heavy 在 layered coverage 之后以 observational 方式运行 `coverage:gaps`，把输出写到 `$RUNNER_TEMP/coverage-gaps.txt`；publisher 最多读取 64 KiB，清洗终端控制字符并限制为 12,000 字符 / 300 行后写入 `heavy-result.json` 的 `coverageGaps`。comment publisher 用 `<!-- coverage-gap-report -->` marker 创建或原地更新第二条评论，把报告放在足够长的 code fence 中；报告不可用时评论写明原因。两条评论都只用于审计和排查，不参与 `gate-artifact` 决策。

无 open PR 或 docs-only 成功但没有 heavy 结果时跳过；heavy 测试失败也发摘要，如果 `heavy-gate-result` 已发布，也从该失败 check 的 summary 读取命令和 gap 数据发评论。在 publisher 发布 `heavy-gate` 之前就失败（refresh、checkout、base 解析）的自动 run 没有可反查的 status，不写摘要；`workflow_dispatch --ref <branch>` 仍按 head 直接解析并写失败摘要。发布后 workflow 用 `workflow_dispatch` 把 PR 号传给 `Policy V2`，由唯一 gate publisher 重算 required status；这个 gate 请求即使评论步骤失败也会尝试执行。

## gate 如何消费结果

`publish-gate.mjs` 读取 head 上最新的 `heavy-gate` status 和 `heavy-gate-result` 的 JSON summary，并验证：

- status 是 `success`，summary 的 `result` 是 `pass`；
- summary head 等于当前 PR head；
- `porcelain` 为空、`clean: true`，所有 blocking 命令退出码为 0；
- base 同时是 head 和 current main 的祖先；
- 用 base..head 重新计算的 diff SHA-256 与 summary 一致。

docs-only 与 core-only PR 由可信 main 树里的共享 path classifier 判定；判定为 docs-only 或 core-only 时 heavy workflow 只做 refresh、checkout、base、classify 和 scope 决策，不安装依赖、不跑测试、不发布 heavy 结果。分类失败不会被当作豁免。任何一项不满足，`gate-artifact` 都会 blocked 并给出具名原因。`Heavy Comment` 在 Heavy 完成后用 `workflow_dispatch` 触发 `Policy V2`，由唯一 gate publisher 重算 required status；`Policy V2` 不再直接监听 `Heavy`。

## 判定绿色周期

以下条件必须同时满足：

- 运行是 `success`，且 `heavy-gate` 在同一个 `HEAD_SHA` 上发布 `state: success`；
- `heavy-gate-result` 是 `success`，其 summary 可以被 gate 解析并通过上面的身份检查；
- 所有 blocking 命令退出码为 0；`e2e-bash` 可以非 0，但必须作为 observational 结果保留；
- `base` 仍是 head 的祖先，`currentMain` 已记录；
- 新 commit 后旧 status 不能沿用，必须自动或手动重新产生。

## 变异 nightly 与两机 runner

[mutation-nightly.yml](../.github/workflows/mutation-nightly.yml) 在 mac-mini（runner `dsh-cowork-local`，标签 `self-hosted`、`macOS`、`ARM64`、`heavy`、`mutation`）与 macbook（runner `macbook-mutation`，标签 `self-hosted`、`macOS`、`ARM64`、`mutation`）上每晚分片跑一次冷全量的变异测试。它只由 `schedule`（cron `5 10 * * *`，本地 02:05 / 03:05）与 `workflow_dispatch` 触发，fork PR 不会在 self-hosted 上运行。变异规则见 [tests/mutation.md](../tests/mutation.md)。

- 窗口：本地 02:00–06:00 留给两台机器。每片的 deadline 是当晚本地 05:45，到点写部分账本并开工单，不会跑进上午。
- 角色：`plan` 与 `collect` 钉在 mac-mini（`runs-on: [self-hosted, mutation, heavy]`，标签交集只匹配 mac-mini）；分片矩阵 `runs-on: [self-hosted, mutation]`，两台机器各接一片，`max-parallel: 2`。
- 取码：job 不从 GitHub 拉仓库。2026-12-12 实测两机到 GitHub 的浅 fetch 只有 2–6 KB/s，而两机 LAN 约 19 MB/s。plan 从 mac-mini 的本地 checkout（dispatch 输入 `repo_path`，默认 `/Users/ray/Workspace/dsh-cowork`）取当晚 sha——本地已有该对象就跳过 fetch——把 worktree 放到 `~/.cache/dsh-cowork/mutation/repo` 并 rsync 给 macbook；每个 job 从本机 stage 复制进工作区。
- plan：准备 worktree → 合并两机缓存 → 快照运行前缓存索引 → `plan --shards 6` → 经 SSH 把 plan 交给 macbook。
- shards：checkout 当晚 sha、`npm ci`、经 `npm run test:mutation` 拿机器级 heavy 锁、跑 `--shard k/6 --no-cache-read --deadline-at`，账本与运行信息写到 `~/.cache/dsh-cowork/mutation/nightly/<run-id>/`。
- collect（`if: always()`）：同步缓存、取回 macbook 的账本、`merge` 并判下限、用运行前快照核对漂移、推孤立分支 `baseline/mutation`、开关 `mutation-nightly` 工单。
- 红的判据：分片缺失或崩溃、`merge` 不过（含低于下限）、漂移非零、推分支失败。macbook 离线本身不判红，但会让 mac-mini 独自跑完或产出部分账本。

### 两机维护

1. runner 作为 launchd 服务运行：`cd ~/actions-runners/dsh-cowork && ./svc.sh status`；不在线时 `./svc.sh start`。mac-mini 的 runner 需要 `heavy` 与 `mutation` 两个标签，macbook 只需要 `mutation`。
2. 唤醒：两台机器各执行 `sudo pmset repeat wakeorpoweron MTWRFSU 01:55:00`，排在 cron 之前。macbook 接电源并 `sudo pmset -c sleep 0`（只在电源下禁用休眠）；合盖或电池供电仍可能掉线。
3. Runner 的 PATH 必须解析到 `.node-version` 的同一版本：macbook 的 `~/actions-runners/dsh-cowork/.env` 里 `PATH=` 以 `node-v22.22.1/bin` 开头。每个 job 先跑 `test "$(node --version)" = "v$(cat .node-version)"`，不符会在第一分钟失败。
4. 免密 SSH：mac-mini → macbook（`~/.ssh/config` 的 `Host macbook`）供 `mutation:cache sync`、plan 分发和 collect 取账本使用；`ssh macbook true` 应无口令成功且 host key 在 `known_hosts`。collect 只在 mac-mini 上运行，反向 SSH 不需要。
5. 缓存目录：`~/.cache/dsh-cowork/mutation/{results,selection}` 两机各一份，由 collect 并集同步；`nightly/<run-id>/` 存当晚的 plan、快照、分片账本与漂移报告，保留 30 天。
6. 提交身份：collect 用固定 `github-actions[bot]` 身份推 `baseline/mutation`。该分支是生成数据，缓存里的 `key` 是高熵哈希，个人全局 gitleaks hook 会把它当成疑似密钥；publisher 只在这条子进程链里把 `GIT_CONFIG_GLOBAL` 指向空配置，项目仓库自己的 hook 不受影响。
7. `heavy-nightly` 已移到 `5 15 * * *`（本地 07:05 / 08:05），不与变异窗口重叠，也不再跑变异全量。

### 排查

- 列出运行：`gh run list --workflow=mutation-nightly.yml --limit 5 --json databaseId,status,conclusion,headSha,createdAt`。
- 每晚结果：run 的 step summary 有分片表（runner、退出码、变异数、分钟数）与 merge / floors / 漂移日志；工单正文与 summary 相同。
- 只有一片失败：`gh run rerun <run-id> --failed`；同一 sha 的冷跑有进度日志，重跑只补未完成的变异。
- 孤立分支：`git ls-remote origin baseline/mutation`；换机或新 worktree 用 `npm run mutation:cache -- pull` 取缺失缓存。
- `plan` 在 mac-mini 失败通常是 `ssh macbook true` 不通、Node 版本不对，或 `repo_path` 里没有当晚 sha；dispatch 一个未合并的分支时传 `-f repo_path=<该分支的本地 worktree>`。
- 分片在 macbook 失败先确认 `node --version` 是 22.22.1，以及 `~/.cache/dsh-cowork/mutation/repo` 是否被 plan rsync 到位（macbook 离线时 plan 的 peer staging 是 `skipped`）。
- macbook 首次 `npm ci` 冷装慢时，先从 mac-mini `rsync -a ~/.cache/dsh-cowork/npm/ macbook:.cache/dsh-cowork/npm/` 预热；2026-12-12 演练里缓存命中后单 shard 从复制到跑完是 78 秒。

## 回滚

因为 `heavy-gate` 不在 ruleset 中，回滚不需要改规则：

1. 回退 `.github/workflows/heavy.yml`、`.github/workflows/heavy-comment.yml`、`.github/workflows/gate-artifact-v2.yml`、`scripts/ci/publish-gate.mjs`、`scripts/ci/publish-heavy.mjs`、`scripts/ci/resolve-heavy-pr.mjs`、`scripts/ci/publish-heavy-comment.mjs` 或相关测试；core-only 短路本身回退 `heavy.yml` 的 `Decide the heavy scope` 与 `scope` 输入；若要按 KI-94 回退整个豁免，还要回退 `publish-gate.mjs` 的 core-only 分支并保留 nightly；
2. 在同一 head 上重新运行 publisher 会原地覆盖 `heavy-gate` status；摘要与 gap 评论分别按 marker 原地更新；
3. 如果只需撤销某个错误状态，重新 dispatch 该 head，不要删除 ruleset。

## 常见错误

- **把 job 绿色当成 heavy 绿色**：测试失败时 publisher 仍可能发布一个失败 state；job 退出码和 status 是两件事。
- **把 `heavy-gate` 加进 ruleset**：它会变成所有 PR 的无条件 required check，违背 docs-only 豁免和单 required context 设计。
- **依赖旧 head 的绿色结果**：新 commit 没有 `heavy-gate`，gate 会 blocked；必须重新运行。
- **只看 commit status 不看 result check**：status 是粗粒度裁决，base/diff/porcelain 身份在 `heavy-gate-result` summary 中。
- **工作区不干净**：runner 上的未跟踪文件会进入 `porcelain`，publisher 必须发布 failure。
- **`npm ci` 慢**：先看 npm debug log 里大 tarball 的下载源与耗时，再确认持久 cache 是否命中；不要靠修改 runner 的 `~/.npmrc` 回退到不稳定的镜像。
- **让 PR checkout 执行 publisher**：分支可以改写 `publish-heavy.mjs` 来伪造 success；publisher、pre-run 身份记录和 classifier 必须从可信 main 树的临时导出执行。
- **把评论 workflow 当成 gate**：`heavy-comment` 只写摘要和 gap 审计评论，失败、延迟或 gap 命令非 0 都不影响 `gate-artifact`；也不要给执行 PR 代码的 job 加 `pull-requests: write`。
- **在默认分支还没有新 workflow 时期待自动触发**：`workflow_run` 使用默认分支上的 workflow 文件；合并前只能手动 dispatch。
