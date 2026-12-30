# 阶段任务模板

调度会话派单时复制本文件，填成该阶段的任务文件。填好的任务文件属于该次运行的过程记录，不作为仓库里的长期资产；模板本身只放字段和一份占位示例。

## 字段

### 目标

一句话说明这一阶段交付什么，以及做完的边界。写可观察的结果（合并一个 PR、产生一个标记、安装并校验一份配置），不写「改进」「优化」。

### 输入

- 项目根绝对路径（含 `.git`；执行会话的 cwd 用它，不用 worktree）、分支名、基点提交；从哪个 PR 或哪次运行继续。
- 受管 Task 填入 Plan、Task、指派、租约代次、目标分支和验证过的基点。按 [Task commands](../dispatcher.md#managed-tasks) 列出已授权的命令。
- worktree 路径（若本阶段使用）：写进本字段，由执行会话 `cd` 进入；会话 cwd 仍是项目根。
- 必读文件和章节，写到章节或行区间；不要写「读相关文档」「按实际导出读」，也不要把整层目录列为必读。
- 上游层的接口摘要：本阶段调用前面阶段已合并的代码时，调度会话在基点提交上用 `node .agents/skills/dispatcher-sessions/scripts/api-digest.mjs` 生成摘要，这里写摘要文件路径。执行会话先读摘要，再按行区间读实现。
- 上一阶段的「下一阶段输入」原文。
- 已知环境限制（缺宿主、缺密钥、机器锁、需要用户在场的步骤）。

- 下面「读取纪律」一节的七条，原样放在本字段末尾。

### 预先授权的动作

逐条列出本阶段允许的动作与范围；这里只抄写用户当次已经授权的动作，模板本身不产生授权。没列出的动作都不授权。一个授权只放行它回答的那个动作，不推广成重试、扩大范围或合并。

- 允许（用户当次授权覆盖时才抄入）：工作树内改文件；`git add`、`git commit`、`git push`；`gh pr create`、`gh pr edit`、`gh pr checks`、`gh pr view`；运行本阶段列出的检查。
- 允许（用户当次授权覆盖时才抄入）：安装 `.agents/skills/dispatcher-sessions/assets/profiles/` 里的 profile 源文件到本机（仅在固定顺序的第 2 段，且写明目标 profile）。
- 不授权：合并 PR、改 main、force push、改仓库变量/开关/workflow、改本机其他配置、安装软件、改 `.env`、写仓库外文件。
- 超过本清单的动作，先停下来问调度会话；调度会话只在自己能决定的范围内答复，超出范围由它转给用户。不自行扩大。宿主弹出的权限审批不是调度会话能代答的：先改窄命令，再由调度会话判断是否需要用户点击。

### 完成检查

每条检查写成「命令 → 期望结果」，或写成可由只读命令核对的事实。命令必须是仓库里现在就能跑的命令，例如 `npm run check:repo-rules`、`npm run gates -- pr --base <verified-base>`、`node scripts/dev/heavy-lock.mjs -- <命令>`、`npm run dev:review-marker -- --base <verified-base> --verdict <pass|needs_revision|reject> --model <模型>`。门禁 id 和工作流名从 `tools/gates/graph.mjs` 与 `.github/workflows/` 取；计划中的检查不写成已存在。

复杂度预算。单个函数的圈复杂度控制在 10 以内，测试用表驱动，解析、校验和执行拆开。

写完一个函数或测试就运行一次 `npm run dev:preflight -- --complexity`。推送前运行 `npm run dev:preflight`。
- 本地检查、PR 状态、CI 的 `pr-gate`、独立评审 marker 各自一条。
- 没跑成的检查写明哪条、为什么，不能写成通过。
- 需要用户决定的事单独列出，不混进完成检查。

### 报告格式

统一用 [references/dispatch.md](../../references/dispatch.md#dispatch-log-and-report) 的报告格式；阶段任务里可以补充本阶段特有的证据项，但不改字段顺序。阶段报告写到 `.dsh-cowork/orchestration/<run>/reports/<stage>.md`（不入库），回复只给阶段、状态、PR、head 和该路径；不往仓库提交交接文件、结果文件或决策提案。

## 读取纪律

派单时把下面七条原样放进阶段任务「输入」的末尾。执行会话的上下文主要消耗在动手前的整文件读取上：V0.7 的 L8、L10 在写第一个文件之前上下文已到 26–30 万，单次工具结果平均 5.5–6.9K 字符，约为 L3–L5 的 3 倍。

1. 先读接口摘要和任务里给出的行区间；摘要里已有的签名，不再打开源文件核对。
2. 摘要超过 2 万字符时，不要整份读：先用 `rg -n '<符号名或关键词>' <摘要路径>` 查到条目，再按条目给出的行号读源码区间。
3. 一条命令只读一个文件的一个区间：先 `rg -n` 定位，再 `sed -n '<a>,<b>p' <path>`，单次输出不超过约 200 行。不要用 `cat a; cat b; cat c` 拼接，也不要整份 `cat` 超过 200 行的文件。
4. 可能很长的输出（测试、构建、`gh`、JSON）先过滤再看：`| tail -n 40`、`rg <模式>`，或用 `node -e` 只取需要的字段。
5. 读过的接口、坑和决定记进 `/tmp/<阶段 id>-notes.md`；需要时重读笔记，不重读源文件。
6. 上下文到 25 万还没开始写代码时，停止探查，按已知信息动手；缺的信息写进报告的「未核实/风险」。
7. 验证只跑受影响的 spec 或场景，全量只在推送前跑一次；覆盖率开发中跑定向单测、全量只在收尾跑一次；测试、构建、fallow 输出只看摘要行，失败时再取片段。

## 评审说明

派评审子代理时在评审任务里写明这些输入，不给整份 diff：

- diff 范围：`git diff <base>..<head> --stat`，加上需要细读的文件和行区间。
- 本阶段摘要路径：接口摘要和阶段报告。
- PLAN 对应章节。
- 调用方（评审子代理）只用 `rg` 查给出的摘要与文件，不做整层探查；本文件的「读取纪律」同样适用于评审子代理。
- 目标评审子代理峰值上下文 ≤ 约 20 万。

## 固定顺序

一个阶段里同时有仓库内改动和仓库外写入时，顺序固定为：

1. **仓库内改动与 PR 在前**：分支、实现、测试、本地检查、推送、开 PR、独立评审、修 finding、确认 head。
2. **仓库外写入在后**：安装 profile、改本机 DSH 配置、改仓库变量或开关、改外部服务。

只有第 1 段完成后才执行第 2 段。确实需要反序时，在阶段任务里写明理由，并单独取得用户授权。这条顺序把仓库内的改动与 PR 放在前面，让仓库外写入基于已评审、可核对的基线；在自动检查落地前由评审人核对。

## 填写示例（全部是占位符）

```markdown
## 目标

把 `<子系统>` 的 `<行为 A>` 改成 `<行为 B>`，开一个 PR 并通过独立评审。

## 输入

- 工作区：`<绝对路径>`；分支 `<agent/v05-kx-slug>`，基于 `<verified-base>` 的 `<sha>`。
- 读：`<文档路径>` 的 `<章节>`；`<源码路径>` 第 `<a>–<b>` 行。
- 接口摘要：`<项目根>/.dsh-cowork/orchestration/<run>/digests/<阶段 id>.md`（基点提交上由 `node .agents/skills/dispatcher-sessions/scripts/api-digest.mjs` 生成）。
- 上一阶段输入：`<粘贴原文>`。
- 机器锁：重负载命令统一经 `node scripts/dev/heavy-lock.mjs -- <命令>`。
- 读取纪律：<模板「读取纪律」七条原文>。

## 预先授权的动作

- 授权出处：`<用户当次授权>`；以下为条件占位条目，只有用户当次授权点名包含的动作才抄入，模板本身不产生授权。
- 条件条目（仅当用户当次授权包含时才写入）：工作树内改文件；`git add`、`git commit`、`git push`；`gh pr create`、`gh pr edit`、`gh pr checks`、`gh pr view`。
- 条件条目（仅当用户当次授权包含时才写入）：运行 `npm run check:repo-rules`、`npm run gates -- pr --base <verified-base>`、`npm run dev:review-marker ...`。
- 不授权（始终列出）：合并 PR、改 main、force push、改仓库变量/开关、安装软件、改 `.env`。调度会话核对合并条件后，明确指示该 Plan 复用的专用合并会话执行 DSH Task 的合并，该会话不使用「【执行】」标记；Codex Task 可由原执行线程按调度会话的明确指令执行合并。
- 仓库外写入（仅当用户当次授权包含安装时才写入）：`<无 | 在 PR 之后运行 node .agents/skills/dispatcher-sessions/scripts/apply-profile.mjs --check 与安装>`。

## 完成检查

- `npm run check:repo-rules` → exit 0。
- `npm run gates -- pr --base <verified-base>` → exit 0；不能跑的项写明原因。
- PR `<n>` 已开，`pr-gate` 在 head `<sha>` 上为绿。
- 独立评审的 `pass` marker 在 head `<sha>` 上。

## 报告格式

按 [references/dispatch.md](../../references/dispatch.md#dispatch-log-and-report) 的报告格式写 `.dsh-cowork/orchestration/<run>/reports/<stage>.md`，回复阶段、状态、PR、head 和该路径；只写实际跑过的命令与 exit code，在「下一阶段输入」里写 PR 状态和未完成项。
```
