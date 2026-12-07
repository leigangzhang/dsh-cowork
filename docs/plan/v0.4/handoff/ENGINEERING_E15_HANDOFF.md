# E15 W2 复盘修订交接

- 日期：2026-12-03
- 上级计划：[PLAN-V0.4](../PLAN.md) §7 E15
- 分支：`agent/eng-e15-w2-retro`，从 `main` `a4d02ac` 创建
- 前置：E4 已合并（PR #119）；降载期（§6.4），`MERGE_POLICY_MODE=report`，不切换任何仓库开关
- 产出：[结果](./ENGINEERING_E15_RESULT.md)、`session:cost` 的空 id 处理、`docs/agent-teams.md` 的两条硬约束与 Visual review 小节、仓库外 profile 的轮换协议

本文件只拥有 E15 的执行边界与合并顺序；成本定义在 [PLAN-V0.4 §4.8](../PLAN.md#48-交付成本度量)，团队运行规则在 [docs/agent-teams.md](../../../agent-teams.md)。

## 冻结的边界

### inScope

- `scripts/dev/session-cost.mjs`
- `tests/guards/session-cost.test.mjs`
- `docs/agent-teams.md`
- `docs/plan/v0.4/PLAN.md`（工作区已有的 E15 与波次修订，随本 PR 提交）
- `docs/plan/v0.4/handoff/ENGINEERING_E15_HANDOFF.md`、`docs/plan/v0.4/handoff/ENGINEERING_E15_RESULT.md`
- `docs/plan/README.md`（V0.4 索引追加）
- 仓库外 `~/dsh-playgroud/dsh-config/agent-teams.patch.yml` 与 `~/.dsh/profiles/web/cordis.patch.yml`（只按已批准 diff 同步）

### outOfScope

- `src/**` 与产品行为、运行时 wire、持久化格式
- `desktop` profile 与 W3 其他步骤（E5、E9、E12）的文件
- `.agent-teams/**`、`.dsh-cowork/**`：本地运行时数据，不入库
- 仓库开关、fallow 与暂停集：降载期（§6.4）
- PR 合并：本步停在可合并状态，等待用户批准

## 并行与合并顺序

- **波次**：W3（[PLAN-V0.4 §6.2](../PLAN.md#62-波次与合并顺序)）。E15 先在主会话串行完成（它改团队规则与 profile），不建团队；E15 合并后才建 W3 团队。
- **并行步骤**：无。E15 是 E5、E9、E12 的前置；合并顺序由计划固定为 E15 → E12 → E9 → E5。
- **文件所有权**：只写上方 `inScope`；W3 其他步骤的文件不触碰。共享的 `docs/plan/README.md` 由本步单独提交，避免并行争用。
- **合并顺序**：本步单独一个 PR；高敏感路径（`tests/**`、仓库外 profile）按用户批准执行，不自动合并。
- **后合并者**：E5、E9、E12 在 E15 合并且 `main` 绿后从新 `main` 开工；E15 不 rebase 到未合并分支，也不在合并前创建 W3 团队。

## 执行顺序

1. `session:cost --team` 跳过没有会话 id 的成员，输出 `not-started <name>`，不计入合计；守卫加入含空 id 成员的夹具。
2. 提交工作区已有的 `## Visual review` 小节；在 `## Member sessions and context` 写轮换硬约束，在 `## Heavy commands` 写临时 worktree 的 git 身份限制。
3. 准备 `impl-review-parallel`、`impl-review-triangle` 的 profile diff（队长 protocol 折叠空白后 ≤240 字，verifier role 写明 2 个任务后轮换），先给用户看 diff。
4. 获批后先跑 `verify-agent-teams-config.py`，再 `apply-agent-teams.py web`，用 `--check web` 与 `dsh --profile web --dump-config` 复核。
5. 轻量集、`session:cost --team v04-w2` 与配置校验通过后写结果、提交、开 PR；独立 reviewer 在目标 HEAD 出 `review-verdict:v2`。

## 检查与反例

- `node --test tests/guards/session-cost.test.mjs`：空 id 成员进入 `not-started`，合计不含该成员；`missing` 与 `not-started` 仍是两种状态。
- `npm run --silent session:cost -- --team v04-w2`：exitCode 0，合计 199,121,348 tokens，`not-started visual-checker`。
- `python3 .../verify-agent-teams-config.py agent-teams.patch.yml`：9 个模板、0 违规。
- `python3 .../apply-agent-teams.py --check web`：语义一致。
- `dsh --profile web --dump-config`：exitCode 0，stderr 无 error/invalid/unknown/failed。
- 轻量集：`npm run check`、`npm run check:self-test`、`COVERAGE_JOBS=6 npm run test:coverage`、`npm run invariant-delta -- --base <verified-base>`。

## 停点

- profile diff 未获批准时不写 `dsh-config` 与 live profile；diff 展示与同步都不打印密钥。
- 不切换仓库开关，不跑 fallow 与 §6.4 暂停集。
- 不创建团队，不合并 PR；合并前等待用户明确批准。
- 需要改 `src/**` 或 W3 其他步骤的文件时先停下，不扩大 E15 范围。
