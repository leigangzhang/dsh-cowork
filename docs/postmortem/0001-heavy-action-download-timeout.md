# Postmortem 0001: heavy 准备阶段下载 action 归档超时（S2）

- Date: 2026-12-07
- Class: runner 基础设施 / runner infrastructure
- Status: resolved（护栏随本 PR 合并到 main 后生效；`workflow_run` 读的是默认分支上的 `heavy.yml`）

## Executive summary

heavy 的 self-hosted job 在准备阶段（`Set up job`）从 codeload 下载 `actions/download-artifact` 的 action 归档，本机到 codeload 只有约 10 KB/s，1.2 MB 的归档超过 HttpClient 的 100 秒超时，重试 3 次后整个 job 失败。失败发生在 workflow 的第一条命令之前，仓库内的测试和 CI 都看不见它；两次“修复”一次放错了目录、一次写错了变量名，第三次成功只是网络碰巧够快，但当时的报告把它记成了修复生效。护栏是把这个外部依赖整个去掉：`heavy.yml` 改用 runner 自带的 `gh run download`，准备阶段不再下载任何 action；归档缓存变量改回正确的 `ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE` 只作为以后新增 `uses:` 时的兜底。

## Summary

触发面是 heavy workflow 的准备阶段，不是某一行业务代码。`heavy.yml` 里只有一个 `uses:`（`actions/download-artifact`，固定到 `d3f86a106a0bac45b974a628896c90dbdf5c8093`，v4.3.0），用于按触发 CI 的 run id 取 `ci-unit-coverage` 工件。GitHub Actions runner 在执行任何 `run:` 之前会先把每个 `uses:` 的 action 归档下载到 `_work/_actions`；这个下载在 S2 手动 heavy 和之后 main 上的自动 heavy 中都在 `Set up job` 超时。runner 只有一个（`dsh-cowork-local`），所以每次失败都直接占用 heavy 的唯一通道。

## Impact

- S2 手动 heavy（run `47492050472`）从触发到成功 105 分钟，其中 CI/测试实际只跑了约 17 分钟；两次失败都停在 `Set up job`。
- `#138` 合并后 main 上的自动 heavy（run `47506565519`，head `3585b084`）第 1 次同样在 `Set up job` 失败，重跑后才成功。`HEAVY_AUTO=true`，所以此后每个非 docs-only 的 PR 都可能被卡住。
- 失败与代码、测试、锁文件无关；仓库内的 `pr-gate` 和 CI 全程绿色，本地检查无法复现。
- 未受影响：CI 的 unit 工件上传、docs-only 分类、heavy publisher 与结果身份校验，它们在失败尝试中根本没有开始执行。

## Timeline

时间为 2026-12-05（PT 为太平洋时间，UTC 为 GitHub 记录时间；run id 与 job id 均可在 GitHub Actions 反查）。

- 12-04 23:1x PT / 12-05 07:03:07 UTC：手动触发 heavy，run `47492050472`（`workflow_dispatch`，head `ebe07567`）。
- 07:03:15–07:09:05 UTC：第 1 次 job（job `145586777810`）失败，`jobs` API 只记录到 `Set up job` 一步且为 failure。
- 08:09:56–08:15:44 UTC：第 2 次 job（job `145604341478`）同样在 `Set up job` 失败。
- 08:43:38–08:48:20 UTC：第 3 次 job（job `145613404784`）成功；Worker 日志在 08:45:19 UTC 仍出现 codeload 下载（HTTP 200，约 96 秒），并非缓存命中。整 run 的成功时间为 08:48:21 UTC，距触发 105 分钟。
- 09:53:38 UTC：`#138` 合并后 main 的自动 heavy 触发，run `47506565519`（head `3585b084`）。
- 09:53:45–09:59:47 UTC：第 1 次 job（job `145632068232`）在 `Set up job` 失败。
- 10:05:30–10:11:55 UTC：重跑（`run_attempt=2`）成功。
- 12-07：C1 用 `gh run download` 替换该 action，并用 guard 测试锁住“heavy 不得有 `uses:`”。

## Root cause

错误假设是“heavy 准备阶段不需要外部下载”。实际上每个 `uses:` 都在 job 启动前触发一次 action 归档下载，而本机到 codeload 的链路只有约 10 KB/s；1.2 MB 的归档在 100 秒的 HttpClient 超时内下不完，runner 重试 3 次后放弃。这个失败发生在 workflow 的第一条命令之前，所以仓库里的任何检查都不可能看到它。

两次修复都没击中这一层：

1. 把归档预置到 `_work/_actions`，但 runner 每个新 job 开始都会清空这个目录，第 2 次注定失败。
2. 在 runner `.env` 里设了 `ACTIONS_ARCHIVE_CACHE_DIRECTORY`，runner 读的却是 `ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE`。变量名写错，缓存目录即使存在也不会命中。
3. 第 3 次成功是网络当时够快；当时的报告写成“修好 runner 后第 3 次成功”，掩盖了问题仍在（`#138` 合并后的 main 自动 heavy 又失败了一次）。

诊断信息本身也存在，但只存在于 runner 日志的 `Set up job` 段：仓库的检查清单没有一条覆盖“准备阶段失败”，所以这次失败被当成了一次环境抖动，而不是一条系统性缺口。

## Guardrails added

- [`.github/workflows/heavy.yml`](../../.github/workflows/heavy.yml)：删除唯一的 `uses:`，`Download the CI unit coverage` 改为 `gh run download "$RUN_ID" --repo "$GITHUB_REPOSITORY" --name "$ARTIFACT" --dir "$RUNNER_TEMP/ci-unit"`；`workflow_run` 仍取同一个 CI run id 和 `ci-unit-coverage` 工件，`continue-on-error`、身份校验（head/base/diff/porcelain）与本地 `unit-coverage` 回退不变。合并后 heavy 的 `Set up job` 不再下载任何 action。
- [`tests/guards/heavy-workflow.test.mjs`](../../tests/guards/heavy-workflow.test.mjs)：断言 heavy workflow 的 `uses:` 列表为空、不含 `actions/download-artifact`、`gh run download` 参数与 `continue-on-error`/`GH_TOKEN`/`RUN_ID` 完整；负向对照把 action 加回去必须让 guard 变红。docs-only 分类、发布步骤、权限等原有断言保留。
- 本机 runner `~/actions-runners/dsh-cowork/.env`：把 `ACTIONS_ARCHIVE_CACHE_DIRECTORY` 改名为 `ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE`（值不变），作为以后新增 `uses:` 时的兜底；runner 在启动时读取环境变量，改动需要重启 runner 才生效。
- [`docs/heavy-run.md`](../heavy-run.md)：runner 前提写明正确的归档缓存变量名、目录布局，以及“改完需重启 runner”；`gh run download` 不经过这个缓存，也不产生 action 下载。
- PLAN-V0.5 G5 的“连续 5 次 heavy 准备阶段没有下载超时”是这条护栏上线后的验收度量。

## Lessons

- “重跑后通过”不是修复生效的证据；要看通过那次运行的日志是否还出现原来的失败特征。S2 的第 3 次成功仍然从 codeload 下载，当时就可以从 Worker 日志里读出来。
- 当外部依赖位于每个 job 的必经路径上时，优先去掉依赖，而不是调缓存或超时；缓存只能降低概率，去掉 `uses:` 才是把这类失败从准备阶段移除。
- 环境变量名、目录生命周期这类事实要查 runner 的文档或源码；`_work/_actions` 每个 job 清空、变量名是 `ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE`，都不能凭印象。
- 本 PR 的 heavy 证据来自 `workflow_dispatch`（它执行分支上的 workflow 文件，走的是“没有触发 CI run → 本地 unit 回退”分支）；`workflow_run` 的“复用 CI 工件”分支要等 `heavy.yml` 合并进 main 后才会执行，合并前标为未核实。
- 未核实：launchd 服务是否加载 `~/actions-runners/dsh-cowork/.env`（若重启后仍不生效，需改 launchd 的 `EnvironmentVariables`）；重启 runner 由调度会话在安全窗口执行，本记录不声称它已经完成。
