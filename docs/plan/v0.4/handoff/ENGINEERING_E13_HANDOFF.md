# E13 AgentTeam 交付经济性交接

- 日期：2026-12-03
- 上级计划：[PLAN-V0.4](../PLAN.md) §7 E13
- 分支：`agent/v04-e13-e14`，从 `main` `237bd51` 创建；与 E14 同一分支、同一个 PR
- 前置：R0 已完成（PR #116 合并；`MERGE_POLICY_MODE=report`、`CODE_HEALTH=off`、Heavy/Heavy Comment/Live evaluation 禁用）
- 产出：[结果](./ENGINEERING_E13_RESULT.md)、`scripts/dev/session-cost.mjs`、`npm run session:cost`、`docs/agent-teams.md` 六个运行规则小节、仓库外 AgentTeams profile 同步

本文件只拥有 E13 的执行边界与合并顺序；成本定义在 [PLAN-V0.4 §4.8](../PLAN.md#48-交付成本度量)，团队运行规则在 [docs/agent-teams.md](../../../agent-teams.md)。

## 冻结的边界

### inScope

- `docs/agent-teams.md`（团队使用、成员轮换、完成定义、验证范围、队长纪律、重负载命令）
- `scripts/dev/session-cost.mjs`
- `tests/guards/session-cost.test.mjs`
- `package.json`（只新增 `session:cost`）
- `docs/plan/v0.4/handoff/ENGINEERING_E13_HANDOFF.md`、`docs/plan/v0.4/handoff/ENGINEERING_E13_RESULT.md`
- `docs/plan/README.md`（V0.4 索引追加）
- 仓库外 `~/dsh-playgroud/dsh-config/agent-teams.patch.yml` 与 `~/.dsh/profiles/web/cordis.patch.yml`（只按已批准 diff 同步）

### outOfScope

- `src/**` 与产品 API、运行时 wire、持久化格式
- `scripts/dev/heavy-lock.mjs`、`scripts/evidence/budget.mjs`、`.github/workflows/heavy.yml`：E14 的文件
- `~/.agents/AGENTS.md`：P18 需要用户单独同意，本步只在结果文档中列建议
- `.dsh-cowork/**`：本地运行时数据，不入库

## 并行与合并顺序

- **波次**：W1b（[PLAN-V0.4 §6.2](../PLAN.md#62-波次与合并顺序)）。E13 先于 E14，单会话串行，不建交付团队。
- **并行步骤**：无。E14 依赖 E13 的规则与 `session:cost` 落地；两者同一分支、同一 PR。
- **文件所有权**：E13 只写上方 `inScope`；E14 只写 `scripts/dev/heavy-lock.mjs`、`scripts/evidence/budget.mjs`、`.github/workflows/heavy.yml`、对应守卫、`package.json` 重负载脚本与 E14 记录。共享的 `package.json`、`docs/plan/README.md` 由串行提交避免争用。
- **合并顺序**：E13 → E14，最后只开一个 PR。高敏感文件（`tests/**`、`.github/**`、仓库外 profile）合并前需要用户批准；本会话不自动合并。
- **后合并者**：E14 在 E13 的本地提交之后继续；不 rebase 到未合并的 PR，不在 E13 完成前创建第二个分支或 PR。

## 执行顺序

1. 新增 `session-cost` 读取投影缓存，按 team 或 session 汇总 token、步数、平均每步上下文和当前上下文压力；缺文件显式 `missing`。
2. 为脚本写夹具守卫，覆盖合计、平均值、缺文件、只输出 id/数值、非法 id 和 `DSH_PROJCACHE_DIR` 覆盖。
3. 在 W1 归档团队上运行 `npm run session:cost -- --team v04-w1`，合计与 [降载期交接](./ENGINEERING_REDUCED_LOAD_HANDOFF.md) 的 326.7M 对照。
4. 在 `docs/agent-teams.md` 落六个规则小节，不复制 `PLAN-V0.4` 的完整计划。
5. 准备 AgentTeams profile diff，取得用户批准后先对齐同步输入与 live `agent-teams` 条目，再运行 `apply-agent-teams.py web`；备份由 apply 脚本生成。
6. `dsh --profile web --dump-config` 必须退出 0；用一名成员的临时团队选择 `visual-review`，任务完成 `OK` 后立即删除团队。

## 检查与反例

- `node --test tests/guards/session-cost.test.mjs`：夹具合计、平均值、缺文件与输出边界。
- `npm run --silent session:cost -- --team v04-w1`：6 个会话、1165 步、326,684,476 tokens。
- `python3 .../apply-agent-teams.py --check web`：语义一致。
- `dsh --profile web --dump-config`：exitCode 0。
- 临时团队：`visual-review` 被接受，成员完成任务后团队已归档并删除。

## 停点

- 外部 profile 的 diff 未获批准时不写 live profile。
- profile 同步语义不一致、配置加载失败或 `visual-review` 无法拉起成员时，停止并记录，不静默去掉策略。
- 需要改 `src/**` 或 E14 文件时先停下，不扩大 E13 范围。
