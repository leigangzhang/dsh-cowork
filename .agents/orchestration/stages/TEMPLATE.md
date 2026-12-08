# 阶段任务模板

调度会话派单时复制本文件，填成该阶段的任务文件。填好的任务文件属于该次运行的过程记录，不作为仓库里的长期资产；模板本身只放字段和一份占位示例。

## 字段

### 目标

一句话说明这一阶段交付什么，以及做完的边界。写可观察的结果（合并一个 PR、产生一个标记、安装并校验一份配置），不写「改进」「优化」。

### 输入

- 项目根绝对路径（含 `.git`；执行会话的 cwd 用它，不用 worktree）、分支名、基点提交；从哪个 PR 或哪次运行继续。
- worktree 路径（若本阶段使用）：写进本字段，由执行会话 `cd` 进入；会话 cwd 仍是项目根。
- 必读文件和章节；不要写「读相关文档」。
- 上一阶段的「下一阶段输入」原文。
- 已知环境限制（缺宿主、缺密钥、机器锁、需要用户在场的步骤）。

### 预先授权的动作

逐条列出本阶段允许的动作与范围；没列出的动作都不授权。一个授权只放行它回答的那个动作，不推广成重试、扩大范围或合并。

- 允许：工作树内改文件；`git add`、`git commit`、`git push`；`gh pr create`、`gh pr edit`、`gh pr checks`、`gh pr view`；运行本阶段列出的检查。
- 允许：安装 `.agents/orchestration/profiles/` 里的 profile 源文件到本机（仅在固定顺序的第 2 段，且写明目标 profile）。
- 不授权：合并 PR、改 main、force push、改仓库变量/开关/workflow、改本机其他配置、安装软件、改 `.env`、写仓库外文件。
- 超过本清单的动作，先停下来问调度会话；调度会话只在自己能决定的范围内答复，超出范围由它转给用户。不自行扩大。宿主弹出的权限审批不是调度会话能代答的：先改窄命令，再由调度会话判断是否需要用户点击。

### 完成检查

每条检查写成「命令 → 期望结果」，或写成可由只读命令核对的事实。命令必须是仓库里现在就能跑的命令，例如 `npm run check`、`npm run gates -- pr --base origin/main`、`node scripts/dev/heavy-lock.mjs -- <命令>`、`npm run review:marker -- --base origin/main --verdict <pass|needs_revision|reject> --model <模型>`。门禁 id 和工作流名从 `tools/gates/graph.mjs` 与 `.github/workflows/` 取；计划中的检查不写成已存在。

- 本地检查、PR 状态、CI 的 `pr-gate`、独立评审 marker 各自一条。
- 没跑成的检查写明哪条、为什么，不能写成通过。
- 需要用户决定的事单独列出，不混进完成检查。

### 报告格式

统一用调度会话提示词第八节的格式；阶段任务里可以补充本阶段特有的证据项，但不改字段顺序，也不要求写交接文件、结果文件或决策提案。

## 固定顺序

一个阶段里同时有仓库内改动和仓库外写入时，顺序固定为：

1. **仓库内改动与 PR 在前**：分支、实现、测试、本地检查、推送、开 PR、独立评审、修 finding、确认 head。
2. **仓库外写入在后**：安装 profile、改本机 DSH 配置、改仓库变量或开关、改外部服务。

只有第 1 段完成后才执行第 2 段。确实需要反序时，在阶段任务里写明理由，并单独取得用户授权。这条顺序来自 [PC13](../../../docs/plan/v0.5/contract.md)；在自动检查落地前由评审人核对。

## 填写示例（全部是占位符）

```markdown
## 目标

把 `<子系统>` 的 `<行为 A>` 改成 `<行为 B>`，开一个 PR 并通过独立评审。

## 输入

- 工作区：`<绝对路径>`；分支 `<agent/v05-kx-slug>`，基于 `origin/main` 的 `<sha>`。
- 读：`<文档路径>` 的 `<章节>`；`<源码路径>` 的调用方。
- 上一阶段输入：`<粘贴原文>`。
- 机器锁：重负载命令统一经 `node scripts/dev/heavy-lock.mjs -- <命令>`。

## 预先授权的动作

- 允许：工作树内改文件；`git add`、`git commit`、`git push`；`gh pr create`、`gh pr edit`、`gh pr checks`、`gh pr view`。
- 允许：运行 `npm run check`、`npm run gates -- pr --base <verified-base>`、`npm run review:marker ...`。
- 不授权：合并 PR、改 main、force push、改仓库变量/开关、安装软件、改 `.env`。
- 仓库外写入：`<无 | 在 PR 之后运行 node scripts/orchestration/apply-profile.mjs --check 与安装>`。

## 完成检查

- `npm run check` → exit 0。
- `npm run gates -- pr --base <verified-base>` → exit 0；不能跑的项写明原因。
- PR `<n>` 已开，`pr-gate` 在 head `<sha>` 上为绿。
- 独立评审的 `pass` marker 在 head `<sha>` 上。

## 报告格式

按调度会话提示词第八节的格式回复，只写实际跑过的命令与 exit code；在「下一阶段输入」里写 PR 状态和未完成项。
```
