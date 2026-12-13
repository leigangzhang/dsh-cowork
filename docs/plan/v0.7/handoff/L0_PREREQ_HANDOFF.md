# V0.7 L0 前置核对与探针结论

- 日期：2026-12-13
- 范围：只核对 [PLAN-V0.7](../PLAN.md) §6.1 的六条开工门槛，并登记 2026-12-12 已完成的宿主探针 P1–P6 结论；不改产品代码
- 结论：六条全部成立；P3、P4 通过，P1、P2、P5、P6 不通过，替代落点与 KI 编号见下文
- 来源快照：lab `freeze/v0.7`（提交 `ad1531a`，协议 `2.0.0`）；lab `docs/handoff/probes.md`、`migration.md`、`merge-interface.md`、`exports.md`、`antigravity.md`

## 1. §6.1 逐条核对

| 条件 | 证据（命令 → 结果） | 判定 |
|---|---|---|
| V0.6 的最后一个 PR（X3）已合并，`main` 绿，降载开关处于正常位置 | `gh pr view 180 --json state,mergedAt,mergeCommit` → `MERGED`，`2026-12-13T13:11:13Z`，合并提交 `dea5e71`；`git fetch origin` 后 `git log -1 origin/main` → `dea5e71… Merge pull request #180`；`gh run list --commit dea5e71…` → `Policy Base` success（run `49113739321`）；`gh pr checks 180` → `pr-gate`、`gate-artifact`、`gate-artifact-v2`、`heavy-gate`、`pre-merge`、`unit`、`code-health`、`docs-check`、`policy-gate` 全部 pass；`gh variable list` → 只有 `HEAVY_AUTO`、`MERGE_POLICY_MODE=block`，`CODE_HEALTH` 未设置，`.github/workflows/ci.yml:132,213` 的 `vars.CODE_HEALTH != 'off'` 保持正常位置。本地 `main` 比 `origin/main` 多一个 docs-only 提交 `32bbdf5`，是本分支的基点（计划已预期），其内容由本 PR 的门禁覆盖 | 成立 |
| `freeze/v0.7` 标签存在（`ad1531a`，协议 `2.0.0`，2026-12-13），冻结时 lab `check` 1144 / 1144、`e2e` 299 / 299 全绿 | `git -C ~/Workspace/dsh-cowork-lab rev-parse 'freeze/v0.7^{commit}'` → `ad1531ac7b9d899e0019952f7226bfba90bd6cef`；`git show freeze/v0.7:src/protocol/panel.ts` → `PROTOCOL_VERSION = '2.0.0'`（第 35 行）；`git show freeze/v0.7:docs/handoff/x-run.md` → 2026-12-13 X1 收口复跑「check 1144/1144；e2e 299；行覆盖 100%；fallow 超阈值 0」，账本 `2026-12-13T10-43-46Z`；`/tmp/lab-freeze/src/protocol/panel.ts:35` 为同一值 | 成立 |
| T2 合并锁、T6 合并到 main、T4 能力表已合并 | `git log -1 ae91d64` → `fix(isolation): 用跨进程文件锁串行合并`（T2）；`gh pr view 166` → `MERGED`，合并提交 `ea8b0fa`（T6）；`git log -1 72c5251` → `feat(platform): 能力清单驱动预设承诺并为 master 注入权威状态段（T4）`；三个提交 `git merge-base --is-ancestor <sha> 32bbdf5` 均为真 | 成立 |
| `mutation` 门禁在门禁图中（`pr`、`record`、`heavy` 阻断） | `tools/gates/graph.mjs:85` → `MUTATION_GATES_ENABLED = true`；`:100-102` → `pr`、`record`、`heavy` 各含 `mutation`；`git merge-base --is-ancestor cb5dd7c 32bbdf5` → 真；`git log -1 32bbdf5 -- tools/gates/graph.mjs` → `cb5dd7c`（2026-12-12，V0.6 D9） | 成立 |
| KI-95 已有书面计划（取得第二个宿主版本的方式与时间点） | `docs/KNOWN_ISSUES.md:81` 的 KI-95 行写明：L13 前经用户批准装 Node ≥24.9，从 npm 装当日可用新 rc 作 `hosts[]` 第二版；未取得前 L13 只写 0.2.1-rc.2 单版本与 host matrix 警告 | 成立 |
| 门禁图、`workflow.json`、`gate-artifact` 的接口与 Agent 调度规则在 V0.6 后稳定 | 最后改动：`tools/gates/graph.mjs` 与 `tools/workflow.json` 为 `cb5dd7c`（2026-12-12），`scripts/review/gate-artifact.mjs` 为 `c653f79`（2026-12-04），`docs/agent-teams.md` 与 `.agents/orchestration/dispatcher.md` 为 `edaf43b`（2026-12-09）；`git log --oneline dea5e71..32bbdf5 --` 上述文件为空（X3 合并后无改动）；`package.json:79` 的 `gate-artifact` 仍指向 `node scripts/review/gate-artifact.mjs`；V0.6 X3 的 head 上 `pr-gate`、`gate-artifact`、`gate-artifact-v2`、`heavy-gate` 均通过 | 成立 |

## 2. 宿主探针 P1–P6（2026-12-12 已完成）

探针只读宿主源码与公开扩展点，未构建、未启动宿主、未改宿主配置。宿主源码 `/Users/ray/Workspace/deepseek-harness` @ `ddac96760b`（tag `dsh-v0.2.2-rc.2`）；本机桌面 `/Applications/DSH Desktop 2.app` 2.0.18，内置 `@deepseek-ai/dsh` `0.2.1-rc.2`。

| 编号 | 结论 | 替代落点 | 归属 |
|---|---|---|---|
| P1 | 不通过：没有全局 Chat / Cowork 标签槽；`main` 是 keyed 单面板，另有会话级 `conversation.view` | 工作室挂全局面板 `main` + `sidebar.panellist`（D8 默认）；会话级视图只给跟随会话的工作项查看器 | L12b（KI-101） |
| P2 | 不通过：加载器只接受 classic script 与 CJS closure factory，ESM 入口与 ESM chunk 不被接受；字体不能走 package asset 路由，全量 13 MB 与 6 MiB packed 预算冲突 | 方案 A'：CJS `client.<name>.js` chunk + `require.async`；字体默认只带拉丁字体（D9 默认） | L10，同时约束 L12b（KI-102） |
| P3 | 通过：内嵌 Chromium 152；CSS Custom Highlight 自 105、容器查询自 106 | 无 | — |
| P4 | 通过：`approval/asked` / `approval/decided` 可订阅；`recentToolCalls` 需自建 `session/event` fold + `sessionQuery` 补种；bash 写入的文件拿不到 `writtenPaths` | `forbid_path` 的 bash 缺口在 L7 定稿（收窄到 fs 工具并在规则文案写明，或做 worktree diff），不登记为探针失败 | L7 |
| P5 | 不通过：宿主 `MarkdownText` 不输出 `data-source-line-start/end` | 文档标签自带 markdown-it 渲染，保留 1 起闭区间行锚点契约；宿主聊天消息的批注不做 | L12a（KI-103） |
| P6 | 不通过：现有合并锁与 `mergeCheckout` 封装在 `cowork_checkout_merge` 内、面向 checkout 分支，不能直接实现 `MergeHost` | 抽 `tryAcquire` lease；新增按 `expectedHead` 合到 main 的 domain 函数；门禁 / 评审归属按 D7 已定（两层都过） | L7（KI-104） |

## 3. 未核实

- 探针是静态读码与官方版本元数据，没有在运行中的宿主里挂载、没有跑 Chromium、没有做真实合并、没有构造真实审批事件；`probes.md` §10 的未核实项在对应步骤（L7、L10、L12a、L12b）用实测补齐。
- P4：`archived`、`queuedMessageIds`、`totalTokens` 的数据源未展开；`fs/write-intent` 的 actor 到「哪个会话 / 哪次 tool call」的映射未核实；插件热重载时未决审批的补种未实测。三项都在 L7 核对。
