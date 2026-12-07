# E16 R1 前置修订交接

- 日期：2026-12-03
- 上级计划：[PLAN-V0.4](../PLAN.md) §7 E16
- 分支：`agent/eng-e16-r1-prereq`，从 `main` `7de3ee8` 创建
- 前置：E4、E5、E12、E15 已合并（PR #119、#124、#121、#120）；W3 已收尾
- 降载期（§6.4）：只跑轻量集；不切换任何仓库开关
- 产出：[结果](./ENGINEERING_E16_RESULT.md)、观测 gate 顺序、Heavy Comment gap 报告、索引与预算修正、按上下文轮换规则、仓库外 profile

本文件只拥有 E16 的执行边界与合并顺序；步骤与完成标准在 [PLAN-V0.4 §7 E16](../PLAN.md)，团队运行规则在 [docs/agent-teams.md](../../../agent-teams.md)。

## 冻结的边界

### inScope

- `tools/gates/graph.mjs`
- `tools/coverage-gaps.mjs`
- `.github/workflows/heavy.yml`（只加 `HEAVY_GAP_REPORT` 环境变量）
- `tools/workflow.json`（只改 `docs-budget`）
- `tests/guards/gates-graph.test.mjs`、`tests/guards/gates-cli.test.mjs`
- `tests/guards/coverage-gaps.test.mjs`、`tests/guards/heavy-workflow.test.mjs`
- `docs/README.md`、`docs/AGENTS.md`、`.agents/skills/README.md`
- `docs/agent-teams.md`
- `docs/plan/v0.4/PLAN.md`（工作区已有的 E16 与状态修订，随本 PR 提交）
- `docs/plan/v0.4/handoff/ENGINEERING_REDUCED_LOAD_HANDOFF.md`（工作区已有的 R1 改写，随本 PR 提交）
- `docs/plan/v0.4/handoff/ENGINEERING_E16_HANDOFF.md`、`docs/plan/v0.4/handoff/ENGINEERING_E16_RESULT.md`
- `docs/plan/README.md`（V0.4 索引追加）
- 仓库外 `~/dsh-playgroud/dsh-config/agent-teams.patch.yml` 与 `~/.dsh/profiles/web/cordis.patch.yml`（只按已批准 diff 同步）

### outOfScope

- `src/**` 与产品行为、运行时 wire、持久化格式
- `desktop` profile 与 W4 步骤（E6、E7、E11）的文件
- `.agent-teams/**`、`.dsh-cowork/**`：本地运行时数据，不入库
- 仓库开关、fallow 与暂停集：降载期（§6.4）
- PR 合并：本步停在可合并状态，等待用户批准

## 并行与合并顺序

- **波次**：R1 前置（[PLAN-V0.4 §6.2](../PLAN.md)）。W3 的 E15、E12、E9、E5 已按计划顺序合并；本步在 R1 之前单独完成，主会话串行，不建团队。
- **并行步骤**：无。E16 是 R1 的唯一前置；合并后执行 R1。
- **文件所有权**：只写上方 `inScope`；W4 步骤与产品源码不触碰。`docs/plan/README.md` 是共享登记文件，本步单独追加一行。
- **合并顺序**：本步单独一个 PR；高敏感路径（`tools/**`、`tests/**`、`.github/workflows/**`、仓库外 profile）按用户批准执行。
- **后合并者**：R1 在 E16 合并且 `main` 绿之后，从新 `main` 建 `agent/r1-evidence` 分支；R1 的 `gates record` 与 heavy 证据不进入本 PR。

## 执行顺序

1. `tools/gates/graph.mjs`：给 `e2e-bash` 加 `after: ['build']`、给 `coverage-gaps` 加 `after: ['browser', 'layered']`；`coverage-gaps` 读 `coverage/layered.json`，而 `layered` 与它都会绑定 `coverage/unit.json`、`coverage/client.json` 的同一身份，并发会让后绑定者失败。用 `gates heavy --dry-run` 与图守卫固定这两条顺序。
2. `tools/coverage-gaps.mjs`：报告同时写 stdout 和 `HEAVY_GAP_REPORT`（未设置或为空时只打印）；`heavy.yml` 的重负载聚合步骤传入该路径，恢复 `publish-heavy` 读取的 gap 文件。
3. `tools/workflow.json`：`docs-budget` 的 `maxWords` 由 1850 改为 2000，`why` 记录 E12 目录表的余量；同步 `docs/AGENTS.md` 的预算数字。
4. `docs/README.md` 加 `docs/postmortem/` 路由行；`.agents/skills/README.md` 加 `failure-triage` 一行。
5. `docs/agent-teams.md`：轮换改为按上下文与连续性判断，取消 verifier 的固定任务数；写明同角色新会话共享 profile 的角色说明、模型、推理强度与工具策略。
6. 准备两个并行 profile 的队长 protocol 与 verifier role 的 diff（队长前缀折叠空白后 ≤240 字），先给用户看；获批后 `verify-agent-teams-config.py`、`apply-agent-teams.py web`、`apply-agent-teams.py --check web`。
7. 轻量集通过、结果写完、提交、开 PR；独立 reviewer 在目标 HEAD 出 `review-verdict:v2`，`policy-gate` 在 report 模式通过后合并。

## 检查与反例

- `npm run gates -- heavy --dry-run`：`e2e-bash` 在 `build` 之后的层，`coverage-gaps` 在 `browser` 与 `layered` 之后的层（layer 3）；`tests/guards/gates-graph.test.mjs` 与 `tests/guards/gates-cli.test.mjs` 覆盖这两条 `after`。
- `node --test tests/guards/coverage-gaps.test.mjs`：`HEAVY_GAP_REPORT` 有值时文件内容等于 stdout；无值或空值时注入的写入器不被调用。
- `tests/guards/heavy-workflow.test.mjs`：重负载聚合步骤带 `HEAVY_GAP_REPORT`。
- `npm run check`：`docs-budget` 在 2000 处生效，新增路由行可达，skill 与 handoff/result 必需小节齐全。
- `python3 dsh-config/verify-agent-teams-config.py agent-teams.patch.yml`：0 违规；`python3 dsh-config/apply-agent-teams.py --check web`：语义一致。
- 轻量集：`npm run check`、`npm run check:self-test`、`COVERAGE_JOBS=6 npm run test:coverage`、`npm run invariant-delta -- --base <verified-base>`。

## 停点

- profile diff 未获批准时不写 `dsh-config` 与 live profile；diff 展示与同步都不打印密钥。
- 不切换仓库开关，不跑 fallow 与 §6.4 暂停集。
- 不创建团队；不合并 PR 直到 `policy-gate` 在本 PR head 上通过。
- 需要改 `src/**` 或 W4 其他步骤的文件时先停下，不扩大 E16 范围。
