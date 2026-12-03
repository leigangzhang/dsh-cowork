# E5 收拢清单交接

- 日期：2026-12-03
- 上级计划：[PLAN-V0.4](../PLAN-V0.4.md) §7 E5
- 分支：`agent/eng-e5-gate-list`，worktree `.dsh-cowork/wt/e5`，基线 `origin/main` `d09d3e2`
- 前置：E4 已合并（门禁图、调度器、账本与 `npm run gates` 入口可用）
- 产出：三个 workflow 改走聚合命令、heavy 的 command 表与 release 阻塞通道从图派生、`tools/workflow.json` 代码类 surface 改用 `gates:<mode>` 记号、聚合命令表与 `pre-push-checks` 去手抄；结果写 [ENGINEERING_E5_RESULT.md](ENGINEERING_E5_RESULT.md)

本文件只拥有 E5 的执行边界、并行顺序与停点；图与账本契约由 [PLAN-V0.4 §4.1–§4.2](../PLAN-V0.4.md#41-门禁图) 拥有，降载期开关与命令由 [ENGINEERING_REDUCED_LOAD_HANDOFF.md](ENGINEERING_REDUCED_LOAD_HANDOFF.md) 拥有。

## 并行与合并顺序

- **波次**：W3（[PLAN-V0.4 §6.2](../PLAN-V0.4.md#62-波次与合并顺序)），E15 先在主会话串行完成，再并行 E5 ‖ E9 ‖ E12。
- **并行步骤**：E5（收拢清单）、E9（worktree 本地 git 钩子）、E12（复盘与失败分类）。三个实现从同一 `main` HEAD `d09d3e2` 开工，各用独立 worktree：`.dsh-cowork/wt/e5`、`e9`、`e12`。
- **合并顺序**：E15 → E12 → E9 → E5。E5 最后合并；每步在它前面全部合并后把 `origin/main` merge 进自己的分支，重跑当期轻量集，做唯一一次录制/补录（降载期按 §6.4），再交出 delta 评审结论。
- **文件所有权**：
  - E5：`.github/workflows/{ci,pre-merge,heavy}.yml`、`scripts/ci/heavy-contract.mjs`、`scripts/ci/publish-heavy.mjs`、`tools/release-gate.mjs`、`tools/gates/{runner,cli}.mjs`、`tools/check-invariants.mjs`、`scripts/evidence/coverage-layered.mjs`、`docs/testing.md`、`.agents/skills/pre-push-checks/**`、对应 `tests/guards/*`、本交接与结果。
  - E9：`.githooks/**`、`scripts/dev/hooks-install.mjs`、`docs/development.md` 的钩子小节。
  - E12：`docs/postmortem/**`、`.agents/skills/failure-triage/**`、`docs/kinds.json`、`docs/publish.json`。
- **共享登记文件**：`tools/workflow.json` 由 E12 先合并并拥有 `checks` 区段；E5 按 §6.3 只改各 surface 的 `evidence` 区段（`gates:<mode>` 记号），不重排文件、不改 `checks`。`docs/handoff/README.md` 允许各步并行追加一行，由后合并者解决冲突。
- **后合并者**：E5 是 W3 最后一个合并者，负责解决 `docs/handoff/README.md` 与 `tools/workflow.json` 的追加冲突；rebase 前已评审的，只对新差异做 delta 评审。
- **heavy 窗口**：E5 改了 heavy 接线面；按 §6.4 由用户批准后开一次验证窗口（临时启用 Heavy，手动触发一次再禁用）。窗口由队长安排，实施会话不推送、不触发、不改仓库开关；窗口后由接手成员把 run id、HEAD、耗时与 ledger 证据补进结果文档。

## 冻结的边界

### inScope

- `.github/workflows/{ci,pre-merge,heavy}.yml`
- `scripts/ci/heavy-contract.mjs`、`scripts/ci/publish-heavy.mjs`
- `tools/gates/{runner,cli}.mjs`、`tools/release-gate.mjs`、`tools/check-invariants.mjs`
- `scripts/evidence/coverage-layered.mjs`
- `tools/workflow.json` 的 `surfaces[].evidence`（共享登记文件例外）
- `docs/testing.md`、`.agents/skills/pre-push-checks/SKILL.md`
- `tests/guards/{heavy-workflow,heavy-gate,release-gate,gates-graph,gates-runner,gates-cli,gates-record,ci-workflow,pre-merge-workflow,publish-gate,workflow,evidence-gate}.test.mjs`
- `docs/handoff/ENGINEERING_E5_{HANDOFF,RESULT}.md`、`docs/handoff/README.md` 的 V0.4 表追加一行

### outOfScope

- `tools/gates/graph.mjs`（E4 拥有；本步只消费 `GATES`/`MODES`/`RELEASE_LANES`）
- E9 的 `.githooks/**`、`scripts/dev/hooks-install.mjs`；E12 的 `docs/postmortem/**`、`.agents/skills/failure-triage/**`、`docs/kinds.json`、`docs/publish.json`
- `docs/AGENTS.md`、`docs/KNOWN_ISSUES.md`、`src/**`、`lib/**`
- 仓库开关（Heavy、`HEAVY_AUTO`、`MERGE_POLICY_MODE`、`CODE_HEALTH`）；不推送、不创建 PR、不触发 heavy
- `tests/acceptance/evidence/release.json`：不提交录制产物

## 执行顺序

1. `tools/gates/runner.mjs` 增加 `--commands-file`：每条完成的 gate 按聚合顺序写一行 `{"name","exitCode"}`，重试只留最终一行，被跳过/未选中的 gate 不写；`tools/gates/cli.mjs` 解析并透传该选项。
2. `scripts/ci/heavy-contract.mjs` 的 `HEAVY_COMMANDS` 从 `MODES.heavy` + `GATES` 派生（名字为 gate id），并新增 `check-unit` CLI：比对 CI 账本的 head/base/diff/porcelain 与本 job 预跑 artifact，输出 `reuse` 与单行 `reason`。
3. `.github/workflows/ci.yml` 的 `unit` 增加 merge-base 步骤，改跑 `npm run gates -- ci-unit --base <merge-base>`，上传 `coverage/unit.lcov`、`coverage/unit.json` 与 `.dsh-cowork/gates/*.json` 为固定名 `ci-unit-coverage`。
4. `.github/workflows/pre-merge.yml` 的 `check` + `test:coverage` 合并为 `npm run gates -- pre-merge`。
5. `.github/workflows/heavy.yml`：逐条命令替换为 `npm run gates -- heavy --base <base> --commands-file $RUNNER_TEMP/heavy-commands.jsonl`；按 `github.event.workflow_run.id` 用固定 SHA 的 `actions/download-artifact` 下载 CI unit 工件，校验身份后复用；缺失/不一致时本地跑 `test:coverage` 并把原因写进 `HEAVY_UNIT_COVERAGE_*`；heavy 聚合的 `layered` 在 `DSH_COVERAGE_MERGE_ONLY=1` 下只合并。
6. `tools/release-gate.mjs` 的阻塞通道从 graph 的 `RELEASE_LANES` 派生，matcher 缺少声明的通道时 import 即失败。
7. `tools/workflow.json` 代码类 surface 的 `evidence` 改成 `gates:<mode>` / `gates:<mode>/<gate>`；`tools/check-invariants.mjs` 校验记号与 `docs/testing.md` 的聚合名，纯文字条目放行。
8. `docs/testing.md` 的命令表改成聚合表；`pre-push-checks` 改为引用 `npm run gates -- pr` 等聚合，不再手抄 lane 清单。
9. 守卫与负向控制：heavy 契约与图一致、workflow 不再出现逐条测试命令、download-artifact 固定 SHA 与缺失回退、release lane 与图一致、`gates:` 未知 mode/gate 变红。

## 检查与反例

- 轻量集：`npm run check`、`npm run check:self-test`、`COVERAGE_JOBS=6 npm run test:coverage`、`npm run invariant-delta -- --base <merge-base>`。
- 专项：`node --test` 改动涉及的守卫文件。
- 负向控制：在临时副本把 `tools/gates/graph.mjs` 的一个 heavy gate 重命名，heavy 契约测试（固定计划 gate id）变红；`gates:` 未知 mode/gate 在 `check:self-test` 有合成反例。
- 降载期暂停集不跑（§6.4）；heavy 真实运行只在用户批准的窗口里做。

## 停点

- 本会话只推进到可合并：不推送、不创建 PR、不触发 heavy、不改仓库开关。
- 工作树保持干净；提交作者固定为 `leigang.zhang <45312275+leigangzhang@users.noreply.github.com>`。
