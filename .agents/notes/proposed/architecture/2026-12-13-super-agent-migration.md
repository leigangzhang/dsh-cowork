# Proposal: Super-Agent 迁回的目录、术语、门禁与落点契约（V0.7 L0）

Status: proposed
Date: 2026-12-13
Class: architecture

> 本记录是 V0.7 L0 的迁回决策，不落地任何产品代码。范围、步骤与验收仍由 [PLAN-V0.7](../../../../docs/plan/v0.7/PLAN.md) 拥有；本记录只固定跨步骤的横切契约与探针替代落点。

## Problem

lab 的 `freeze/v0.7`（提交 `ad1531a`，协议 `2.0.0`，2026-12-13）已定稿：规则与核心用例 1143 条（`tests/rules` + `tests/core`，138 个文件）、e2e 299 条、行覆盖 100%、fallow 超阈值 0（lab `docs/handoff/x-run.md` 的 2026-12-13 X1 收口复跑，账本 `2026-12-13T10-43-46Z`）。它要落进一个目录层次、术语、工具预算、测试形态与打包方式都不同的仓库。

这些契约如果不先写死，L3–L14 的 16 个 PR 会各自临时决定：lab 的 `web/src/shared` 与本仓库 `src/client/ui`、`theme.ts` 重复时迁哪一份；`document`、`work item`、`plan` 三组词怎么分工；KI-49 的 29 个工具 / 21433 B 上限怎么随五个新工具调整；1143 条 TypeScript 用例如何转成 `.test.mjs` 而期望值不变；darwin 截图基线放哪、哪些形态算阻塞；首屏 15.9 MB 的单文件怎么拆。每处临场决定都会让评审无法一致判断「迁回后是否与 lab 定稿一致」。

2026-12-12 提前完成的宿主探针 P1–P6 已经改变两处原定落点：§4.8 的 ESM 拆包不被宿主加载器接受，§4.6 依赖的宿主 `MarkdownText` 没有源码行锚点。不把替代落点与四条不通过项的归属写进一份记录，L7、L10、L12a、L12b 会各自重新发现同一个缺口。

## Proposal

### 1. 采用的计划规则

目录映射、术语对齐、KI-49 工具预算、测试转写与不变量、视觉通道与基线、按需加载方案 A'、依赖告警处理分别由 [PLAN-V0.7 §4.2–§4.9](../../../../docs/plan/v0.7/PLAN.md) 拥有。本记录不复制这些规则，也不为它们另立第二归宿；落地以计划为准，偏差先改计划。

本记录保留三部分需要跨步骤固定的落点：第 2 节的探针结论与替代落点、第 3 节的 D7–D10 采用默认、第 4 节的 P4 bash 缺口与 L7 合并落点。L2 的依赖告警结论按 PLAN §4.9 补进本记录。

### 2. 六个探针的结论与替代落点

探针为 2026-12-12 的只读静态读码，未构建、未启动宿主、未改宿主配置；宿主源码 `ddac96760b`（`dsh-v0.2.2-rc.2`），本机桌面 2.0.18 内置 `@deepseek-ai/dsh` `0.2.1-rc.2`。

| 编号 | 结论 | 替代落点 | 归属 |
|---|---|---|---|
| P1 | 不通过：没有全局 Chat / Cowork 标签槽；`main` 是 keyed 单面板，另有会话级 `conversation.view` | 工作室挂全局面板 `main` + `sidebar.panellist`（D8 默认）；会话级视图只给跟随会话的工作项查看器 | L12b（KI-101） |
| P2 | 不通过：加载器只接受 classic script 与 CJS closure factory，ESM 入口与 ESM chunk 不被接受；字体不能走 package asset 路由，全量 13 MB 与 6 MiB packed 预算冲突 | 方案 A'：CJS `client.<name>.js` chunk + `require.async`；字体默认只带拉丁字体（D9 默认） | L10，同时约束 L12b（KI-102） |
| P3 | 通过：内嵌 Chromium 152；CSS Custom Highlight 自 105、容器查询自 106 | 无 | — |
| P4 | 通过：审批事件可订阅；`recentToolCalls` 需自建 `session/event` fold + `sessionQuery` 补种；bash 写入的文件拿不到 `writtenPaths` | `forbid_path` 的 bash 缺口在 L7 定稿（见第 4 节），不登记为探针失败 | L7 |
| P5 | 不通过：宿主 `MarkdownText` 不输出 `data-source-line-start/end` | 文档标签自带 markdown-it 渲染，保留 1 起闭区间行锚点契约；宿主聊天消息的批注不做 | L12a（KI-103） |
| P6 | 不通过：现有合并锁与 `mergeCheckout` 封装在 `cowork_checkout_merge` 内、面向 checkout 分支，不能直接实现 `MergeHost` | 抽 `tryAcquire` lease；新增按 `expectedHead` 合到 main 的 domain 函数；门禁 / 评审归属按 D7 已定 | L7（KI-104） |

四条不通过项的 KNOWN_ISSUES 行由本次 L0 登记，编号顺延为 KI-101–KI-104。

### 3. D7–D10 采用默认（2026-12-13 用户授权）

授权来源：用户 2026-12-13 的调度指令「待定事项采用计划建议默认」。PLAN §12 的对应行同步标为已定。

| 编号 | 采用的默认 | 落点 |
|---|---|---|
| D7 | `MergeHost` 的门禁与评审：适配器从宿主评审与门禁账本填入 `MergeRequest`，保留宿主 `refused` 检查，两层都过才合并；触发仍走 `cowork_checkout_merge` 的 master 限制，lab 许可的主题自合并到 L14 放开；非冲突失败按抛出 | L7 |
| D8 | 工作室挂全局主面板 `main` 加 `sidebar.panellist`；精确的 Chat / Cowork 全局标签条需宿主新增主区标签槽，V0.7 不做，登记 KI-101 | L12b |
| D9 | 画布只带拉丁字体（约 0.4 MB），中文手写体回退；保留 Xiaolai 需子集化实测，放宽 `pack:check` 预算需单独评审 | L12b |
| D10 | 首屏入口上限保持 4 MB；L10 按方案 A' 拆包后实测，若仍超出，登记 KI 并申请新上限，不先改数字 | L10 |

### 4. P4 的 bash 缺口与 L7 的合并落点

- `writtenPaths` 对 bash 不完整：bash 直接调 `ctx.shell`，`ShellRunResult` 没有写过的路径；`fs/write-intent` 是写入前的决策 waterfall，不是写后审计。L7 在两种落点中定稿并在实现记录写明：把 `forbid_path` 收窄到 fs 工具、在规则文案里写明「bash 写入不检测」（默认，低成本且语义诚实），或每次 bash 调用前后做 worktree diff（完整但昂贵）。P8 的「违反次数」是否可信取决于这个选择。
- `MergeHost`：把 `withMergeLock` 与锁路径抽成 `src/domains/isolation/merge-lock.ts` 的 lease，提供 `tryAcquire`（`waitMs: 0`，同一 task 重入返回 true）；新增 `mergeTopicToMain({ repoPath, branch, expectedHead })`，先校验 main 已检出、工作树干净、无 `MERGE_HEAD`、head 未移动，再 fetch + `git merge --no-ff`，返回 commit 或冲突文件列表。`cowork_checkout_merge` 改用同一个 lease，行为不变，T2 的测试照跑。
- `MergeHost` 的结果类型只保留两种：成功 `{ commit }`、冲突 `{ conflicts }`；其他失败抛出并保留稳定错误码。
- T2 / T6 的既有语义与锁序见 [跨进程合并队列](../../implemented/architecture/2026-11-30-cross-process-merge-queue.md) 与 [主题分支合并到 main](../../implemented/architecture/2026-11-30-topic-branch-merge-to-main.md)。

### 5. 依赖告警（L2 调研结论）

本步只读：不改 `package.json`、锁文件或依赖。取证在 worktree `v07-l2-deps`（`origin/main` = `ec95306`，2026-12-13）运行。

**a. 本仓库的实际告警。** 本机 npm 的默认 registry `registry.npmmirror.com` 不实现 audit 端点（404 `NOT_IMPLEMENTED`）；改用 `npm audit --json --registry=https://registry.npmjs.org` 得到 17 条：1 critical、13 high、1 moderate、2 low。按锁文件从 `@excalidraw/excalidraw` 做可达性遍历，其中 13 条在这条链上：

| 包 | 严重度 | 进入路径 | 今天的用法 |
|---|---|---|---|
| `@excalidraw/excalidraw@0.18.1` | moderate | 直接 devDependency | 画布查看器导入，构建时打进 `lib/client.js` |
| `@excalidraw/mermaid-to-excalidraw@2.2.2` | high | Excalidraw 的依赖 | 我们的代码不导入；只能经 Excalidraw 自带的 Mermaid 对话框触达 |
| `mermaid@11.17.2`、`katex@0.16.47` | low | ← `mermaid-to-excalidraw@2.2.2` | 间接 |
| `@mermaid-js/parser@0.6.3`、`langium@3.3.1`、`chevrotain@11.0.3`、`@chevrotain/gast`、`@chevrotain/cst-dts-gen`、`lodash-es@4.17.21`、`dompurify@3.4.18` | high | ← `mermaid-to-excalidraw@2.2.2` 的传递依赖 | 间接 |
| `nanoid@3.3.3`、`nanoid@4.0.2` | high | ← `excalidraw` / `mermaid-to-excalidraw` | 间接 |
| `cross-spawn@7.0.6` | critical | ← `excalidraw` 的 `cross-env@7.0.3`（CLI） | 只在 Node 脚本里用，不进浏览器 bundle |

另有 4 条 high 在 `zod@4.4.3` 链上（`@deepseek-ai/dsh-llm`、`dsh-sandbox-policy`、`dsh-session`），来自 devDependencies；`src/` 没有导入 zod，和 Excalidraw 无关，不属于本步的 L2b 决定，列为范围外发现。

lab 在 2026-12-06 记录的是 12 条，来自同一类链。今天的 13 条多出 `cross-spawn`（critical）：`cross-env@7.0.3` 一直在 `0.18.1` 的依赖里，这是 advisory 库新增的条目，不是依赖树变化。

**b. 上游修复与 API 影响。** `npm view @excalidraw/excalidraw dist-tags` 的 `latest` 是 `0.18.1`，发布于 2026-04-20；GitHub Releases 最新也是 `v0.18.1`（2026-04-21）。`next` 指向 `0.18.0-0d9da45`（2026-12-12 的 prerelease）：它已把 `@excalidraw/mermaid-to-excalidraw` 换成 `3.6.0`，但仍是 prerelease，且 `nanoid` 仍是 `3.3.8`（仍在 `<3.3.18` 的告警范围）。**没有可升级的稳定版本，所以「升级会不会改 API」没有可对比的对象。** 我们依赖的 0.18.1 API 是：`Excalidraw` 的 `initialData`、`viewModeEnabled`、`theme`、`validateEmbeddable`、`onChange`；`serializeAsJSON(elements, appState, files, 'local' | 'database')`（`data/json.d.ts`）；场景容器 `elements` / `appState` / `files`；暗色由组件的 `theme` 反相滤镜承担（L12b 才接，当前固定 `theme="light"`）。将来出现稳定新版本时按这四项重新比对，不假定兼容。

**c. `mermaid-to-excalidraw` 的候选版本。** 最新是 `3.6.0`（2026-11-04），与 `@excalidraw/excalidraw@0.18.1` 匹配：lab `freeze/v0.7`（`ad1531a`）就是这个组合。子图可用：lab `?demo=live` 的 T3 图表种子含 `subgraph 宿主` / `subgraph 核心`，`e2e/diagram.spec.ts` 的「转为画布」用例在该组合上通过（X1 的 e2e 299/299）；lab P7 同时记录 `2.2.2` 解析子图报 `SubGraph element not found`，`3.6.0` 改用 pele 1.13.0（与预览渲染器同版本）且不再依赖 mermaid。**L12b 用 3.6.0。** 它不会移除 `0.18.1` 内嵌的 `2.2.2`，所以不减少上面 13 条；它只是不让新功能再叠一条 mermaid 解析链。

**d. 外部输入边界。** 当前画布只渲染登记为工作项的本地 `.excalidraw` 文件；`parseCanvasScene` 只做 JSON 形状检查，`validateEmbeddable={false}` 让 `embeddableURLValidator` 对所有 URL 返回 false（0.18.1 `element/embeddable.ts:411`），文件里的 embeddable 不会加载第三方 frame，也没有网络请求。今天唯一可能触达 `2.2.2` 的路径是编辑模式下 Excalidraw 自带的 Mermaid 对话框（0.18.1 的 prod 构建含 `import('@excalidraw/mermaid-to-excalidraw')`），输入是用户在该对话框键入的文本。L12b 的「转为画布」输入是图表工作项的 Mermaid 源码；lab 允许用户编辑或粘贴这段源码，转换在浏览器本地完成，输出写本地 `.excalidraw`，全程无网络。边界是「用户可控的本地 Mermaid 文本」：解析器可能抛错或耗 CPU，没有远端输入，也没有把解析结果当 HTML 执行的路径。

**结论：接受现状，不插入 L2b。** 升级没有目标版本，override 没有可测的同组合，现有代码路径也不把解析器暴露给远端输入。登记 KI-105，重估条件写在那里。L12b 仍按 `3.6.0` 引入转换能力；如果上游先发布稳定版，L12b 开工前按 KI-105 重估，不自动升级。

被否方案：

- **插入 L2b 升级 `@excalidraw/excalidraw`。** 没有 0.18.1 之后的稳定版本可升；把 `next` 的 prerelease 当升级目标，会让插件依赖一个没有发布说明的构建。
- **用 `overrides` 把内嵌 `mermaid-to-excalidraw` 强升到 3.6.0。** 上游 master 已经在做这个迁移，不满足「长期不修」；lab 也没有在「0.18.1 + override」组合上测过画布，违反 §4.9 的前置条件。
- **`npm audit fix` 升级传递依赖。** 那是锁文件漂移，不是 Excalidraw 升级；`nanoid` 的修复跨大版本，audit 给的建议是降级到 `0.17.6` 或 semver-major 变更，不能作为 L2b。
- **在 L2b 里先加 `mermaid-to-excalidraw@3.6.0` 来「清掉告警」。** 3.6.0 不会移除 `0.18.1` 内嵌的 `2.2.2`，告警仍在；它属于 L12b 的功能依赖，不是告警修复。

### 6. L7 实现决定（2026-12-14）

L7 的宿主事实以本机安装的 `@deepseek-ai/dsh` `0.2.1-rc.2` 为准（`@deepseek-ai/dsh-api-session-controller` 同版本）；本记录第 2 节探针读的是 `dsh-v0.2.2-rc.2` 源码，两处不同的地方在下面逐条写明。测试与落点见 `src/platform/plan-*.ts` 与 `tests/platform/plan-*.test.mjs`。

- **会话端口字段收窄。** 安装的 `sessionController.list()` 行只有 `sessionId`、`running`、`agentAvailable`、`updatedAt`、`formatStatus`、`blank`、cwd/header 字段与 `projections`，没有会话状态或待消费队列；`queuedMessageIds` 因此恒为 `[]`。队列字段只在 `0.2.2` 源码里出现，本机没有可读接口。`retract` 仍能从 `sessionQuery.load` 的 `agent/inbox/spliced`、`user/message` 事件找出 `hostMessageId` 对应的 itemId，再调安装的 `updateQueue({ action: { kind: 'remove' } })`；它不依赖列表行。
- **token 与上下文来源。** `totalTokens` 是 `tokenUsage` 投影四个桶 `uncachedInputTokens`、`outputTokens`、`cacheReadTokens`、`cacheWriteTokens` 之和（负数按 0 计，缺投影为 `null`）。`contextTokens`/`contextWindow` 取 `contextPressure` 投影的 `projectedTokens ?? pressureTokens` 与 `contextWindow`；没有投影时为 `null`，不从消息长度估算。
- **审批只活在进程内。** `approval/asked` / `approval/decided` 由 `session/event` fold 进内存表；重启后表为空，重启前的孤儿 `approval/asked` 不算挂起，也不会在唤醒宽限 tick 里变成告警。`pendingApproval.command` 用事件里的 `callId` 回查已折叠的 `tool/call`。安装的宿主没有「决定挂起审批」的公开接口（审批决定的入口是 `approval/request` waterfall），所以适配器不实现可选的 `decideApproval`：`reconcile` 对 `approval_pending` 只写 `kind: 'alert'` 条目，收件箱的 `allow_once`/`reject` 动作按 `illegal_state` 拒绝。这是本步保留的缺口，等宿主导出决定接口或 L10 定义别的转交方式。
- **定时与唤醒。** 周期 tick 用宿主 `ctx.interval`（通过 `ctx.get('timer')` 读取，插件不把 `timer` 写进 inject；宿主没有 timer 时记 warning 且不挂载任何东西）。需要 master 判断的定时用安装的 `schedule` 形状：`create(sessionId, { title, prompt, at })` 返回带 `id` 的行，`delete({ sessionId, id })` 取消；没有 schedule 服务时调度调用抛错，不伪造成功。最后一次 tick 写入计划 `KvStore` 的 `plan.lastTickAt`，不依赖宿主 `storageDomain`，因此重启后第一个 tick 由 `watchdogTickMode` 判为唤醒宽限 dry-run。
- **计划主题与分支落计划 KV。** `plan.topics` 存主题画像，`plan.taskBranches` 存 `taskId → { topicId, path, branch }`；旧项目索引在 L14 迁移前不参与新主题目录。结构化打分权重沿用冻结的 3/3/2/2（ownedPaths、aliases、title、scope）；`TopicProfile` 没有 digest 与时间戳字段，那两项没有输入。
- **master 与会话事件仍读旧项目索引。** 计划层没有自己的 master 记录，`createProjectMasterResolver` 从旧 `ProjectStore` 索引的 `masterSessionId` 取值；索引缺失或不可读时记日志并返回 `null`，不当作启动失败。`runRound` 在没有 master 时拒绝派发；L14 迁走旧索引后再改这个来源。
- **projectId 生成。** 计划运行时用 `plan-<sha256(repoPath) 前 12 位十六进制>` 作为 `ProjectId`，与旧项目索引里的 projectId 无关；同一仓库路径稳定，避免依赖尚未迁移的旧索引，也把计划事件与旧索引的 projectId 区分开。
- **面板只做发布器。** `plan-publisher.ts` 提供按 projectId 分区的订阅与 SSE 帧格式（事件名 `cowork.plan.events`，只有 `event` 帧带 `id:`）；路由归 L10，本步不在 `webServer` 上注册任何计划路由。
- **门禁归属。** `merge` 先从事件与快照重建 `MergeRequest`（最新 done 交接的 head/changedPaths/commands，晚于交接的 review verdict，其他 feature 与在途 assignment），再过 `mergePermit`，宿主侧的前置检查在 `mergeTopicToMain` 内保留；`requiredGates` 在 L8 声明契约门禁前固定为空数组，因此当前只校验交接里带出的命令结果，没有强制门禁清单。
- **合并取的是主题克隆。** 主题提交在 `.dsh-cowork/topics/<topicId>` 的 `cowork/topic-<topicId>` 分支上，`mergeTopicToMain` 接受 `sourcePath`：先校验克隆分支 HEAD 等于评审 head，再 `git fetch` 该分支到主仓库，最后检查 main 已检出、工作树干净、无 `MERGE_HEAD`、主仓库分支 HEAD 未移动，然后 `git merge --no-ff`；冲突 abort 并返回路径，非冲突 git 失败抛稳定错误码。`MergeHost` 的 `acquire`/`release` 是非阻塞租约，同一 task 重入为真；门禁与评审两层都过才合并，不包装 `cowork_checkout_merge`。租约的宿主 `withFileLock`、共享读取 helper 与目录模式由 `src/platform/plan-merge-lock.ts` 注入 `src/domains/isolation/merge-lock.ts`，domain 文件不导入宿主包或 store，保持架构守卫的 domain 纯度。
- **`writtenPaths` 收窄到 fs 工具。** 适配器只从宿主 `tool/result` 的 `meta.diffs` 取写入路径（相对路径与落在 repoPath 内的绝对路径），bash 写入（含重定向与二进制）不可见；`forbid_path` 的检查因此只对 fs 工具可机械判定，规则文案需写明这个边界，`tests/platform/plan-session-host.test.mjs` 固定了 bash 写入不产生 `writtenPaths`。没有采用每次 bash 前后的 worktree diff：它会给每个命令加成本，且在没有 fs 写入时仍拿不到可靠路径。
- **E2E 驱动方式。** 开关默认关闭；测试在一次性 profile 的 patch 里打开 `superAgent` 并插入一个只监听 loopback 的测试插件，它把 `coworkPlanRuntime` 服务的命令转成 POST，并在 `approval/request` waterfall 上扣住真实审批。产品工具与路由本步一个都不加。

## Invariant impact

L5 新增 `INV-DOC-1`（建议不覆盖用户改动）、`INV-DOC-2`（批注附件上限与地址校验）、`INV-DOC-3`（统一投递生命周期：`failed` 带 `code` 与 `retryable`，超时落到 `failed(timeout)`），以及旅程 `J-DOC`。三条都只有 domain 层单元证据，真实宿主场景在 L7 / L10 接入并记录 release evidence 之前保持 `unverified`。`INV-COMM-2` 不变：它仍是 `holds`，只覆盖讨论串回复；统一生命周期以 `INV-DOC-3` 表达，避免在没有新 release evidence 时改动一条 `holds` 不变量。L7 会改变合并实现，届时 `invariant-delta` 必须写明 `INV-SAFE-1`、`INV-FLOW-1` 由哪条检查保持或由哪条新不变量取代，写清之前不改合并实现。

## 文档域取代关系（L5）

L5 把 lab 的文档半边迁入 `src/domains/document/**`，与 `src/domains/artifact/{anchor,merge,state}.ts` 暂时并存。下表逐函数列出迁入实现取代 artifact 的哪个函数，供 L14 在面板切到新文档域后删除。没有对应行表示 artifact 没有同一职责的函数（新能力），L14 不为它删除任何东西；标记「保留」的行表示两者职责不同，不能按同名删除。

| 迁入实现（`src/domains/document/`） | 取代 `src/domains/artifact/` 的 | 说明 |
|---|---|---|
| `text-anchor.ts` `anchorFromRange` | `anchor.ts` `deriveLineAnchor` | 两者都从正文区间生成锚点；lab 存 quote + prefix/suffix + 起止行 + revision，artifact 存行区间 + quote + 上下文。新锚点以 revision 为准，取代旧行锚点。 |
| `text-anchor.ts` `relocateAnchor` | `anchor.ts` `relocateLineAnchor` | lab 按 quote + 上下文打分重定位并给出 exact/moved/stale；取代 artifact 的行号重定位。 |
| `text-anchor.ts` 内部的上下文截断 | `anchor.ts` `boundQuote` | 两者都截断存入的文本；lab 截 prefix/suffix（`ANCHOR_CONTEXT_CHARS`），artifact 截 quote。L14 随 `anchor.ts` 一起删除 `boundQuote`。 |
| `text-anchor.ts` `applySuggestion`、`suggestionSegments` | 无 | 建议的接受与分段渲染是 artifact 没有的能力。 |
| `document-projection.ts` `projectDocuments` | `state.ts` `applyCommentEvent`、`applyActiveDispatch`、`applyStatusAction` | 事件折叠取代逐条状态修改：批注、讨论串、建议、确认与投递状态都由同一条投影产生。 |
| `document-projection.ts` `EMPTY_DOCUMENTS` | 无 | 空的文档投影常量，artifact 没有对应结构。 |
| `document.ts` `createDocumentCommands` | `state.ts` `applyCommentEvent`（评论与讨论串部分） | 命令负责校验并写事件，投影负责折叠；artifact 的「读事件直接改状态」被这一对取代。 |
| `document.ts` `documentView` | 无同名函数 | artifact 的读模型在 `src/panel/artifact-*.ts`；L14 由面板切换决定是否删除，本表不把它算作 domain 取代。 |
| `document.ts` `checkComment`（附件引用校验） | 无 | `artifact/attachments.ts` 的嗅探与文件名清洗是上传落盘层（L6 保留）；本步只校验评论引用的条数、大小与地址。 |
| `document.ts` `reviseCanvas` 内部的合并 | `merge.ts` `mergeText`、`diffHunks` | 画布场景的三方合并取代文本行合并；markdown 的文本合并仍由 artifact 保留到 L14。 |
| `canvas-scene.ts` `parseCanvasScene`、`serializeCanvasScene` | 无 | Excalidraw 场景的解析与序列化是 artifact 没有的能力。 |
| `canvas-scene.ts` `mergeCanvasScenes` | `merge.ts` `mergeText`（画布场景） | 按元素 id 合并，冲突按元素报告；这是画布取代文本合并的那一半。 |
| `canvas-scene.ts` `canvasElementLabel`、`checkElementChanges`、`applyElementChanges` | 无 | 元素标签、按元素建议的校验与落地。 |
| `canvas-scene.ts` `splitLines`、`joinLines` 的等价实现 | `merge.ts` `splitLines`、`joinLines` | lab 在序列化与行计数里内联处理；L14 删除 artifact 的两个导出，不另立新家。 |
| `diagram-map.ts` `diagramSourceMap`、`elementsAtLine`、`resolveDiagramElement`、`elementDefinitionRange` | 无 | Mermaid 源码映射是 artifact 没有的能力。 |
| `generated-docs.ts` `generatedDocList`、`contractMarkdown`、`lineDiff`、`generatedDocView` | 无 | 生成的契约文档与 diff 视图。 |
| `markdown-tools.ts` `markdownOutline`、`toggleTaskItem`、`markdownTable`、`imageMarkdown` | 无 | 文档编辑的纯函数工具。 |
| `decision.ts` `decisionTemplate`、`checkDecisionBody`、`decisionPath`、`localDate`、`projectDecisions`、`createDecisions`、两个名字表 | 无 | 决策记录。仓库模板对应关系由 `tests/domains/document/decision-templates.test.mjs` 锁定，见下。 |
| `activity.ts` `activityEntries` | 无 | 活动流读模型；`src/store/activity.ts` 是另一条旧读模型，L14 由面板切换决定。 |
| `studio.ts` `documentStage`、`projectStudioAssets`、`createStudioCommands`、`projectReviews`、`studioEntries`、`EMPTY_STUDIO_ASSETS` | 无 | 工作室。 |
| `studio-export.ts` `exportLocation`、`createExportCommand`、`assetLibrary` | 无 | 工作室导出。 |
| `project-memory.ts` `projectMemoryView`、`blackoutText`、`createMemoryCommands` | 无 | 决策与运行参数的项目记忆读模型；与 `src/domains/memory/**` 的旧项目记忆并存，L14 决定去留。 |
| `delivery.ts` 全部导出 | 无 domain 对应 | 统一投递生命周期。现存的 `src/platform/artifact-dispatch.ts` 自有 `errorCode` 与超时；L7 把它改为消费本模块，届时删除 platform 里的重复状态定义。 |

决策记录模板的对应关系：`decisionTemplate` 的三份输出与 `.agents/notes/{proposed,implemented,rejected}/TEMPLATE.md` 章节一一对应，由 `tests/domains/document/decision-templates.test.mjs` 锁定。lab 的 `skills/decision-record/templates/*.md` 不再单独迁入，避免同一骨架有第二个归宿。

## Alternatives considered

**照搬 lab 的 ESM + `splitting` 构建。** 否决：宿主加载器只执行 classic script 与 CJS closure factory，ESM 入口直接失败；ESM 相对 chunk 也不被 `require.async` 接受，lab 的产物搬过来加载不了。

**继续用宿主 `MarkdownText` 并批注宿主聊天消息。** 否决：`MarkdownText` 不输出行锚点，全仓 grep 为 0；要支持就得改宿主，V0.7 明确不改宿主。插件自带的 markdown-it 已在依赖里，成本更低且保留 1 起闭区间的行锚点契约。

**直接把 `cowork_checkout_merge` 包成 `MergeHost`。** 否决：工具内部阻塞等待锁、只合 clone 分支、强制 dsh-cowork 评审请求与 `mergeGate`；包一层要么双重门禁，要么绕过 `INV-SAFE-1` / `INV-FLOW-1`，两条路都不能接受。

**保持单文件、不拆包（方案 C）作为默认。** 否决为默认：首屏 15.9 MB 与 ≤ 4 MB 的目标冲突；A' 的构建成本未经实测前放弃会失去主要收益。方案 C 保留为退路，只在 A' 不成立时使用。

## Acceptance criteria

- [A1] 迁入的 lab 模块按 PLAN §4.2 落位；`web/src/shared` 不迁，`cwl-*` 并入 `styles.ts`，`src/protocol/**` 在 `tests/guards/architecture.test.mjs` 登记为契约叶子并有一条合成坏图 — `tests`
- [A2] `PROTOCOL_VERSION` 为 `2.0.0`；glossary 中 `document`、`work item checkout`、`plan request` 三处不再同词两义 — `plan-docs`
- [A3] L8 后 `tests/guards/tool-schema-budget.test.mjs` 记录 34 个工具与实测字节，超任一上限即红；子代理调 `cowork_project_init takeOver` 的回归用例被拒 — `workflow`
- [A4] 转写后 `npm test` 的规则与核心用例逐文件名称、期望值与 lab 一致（1143 条，138 个文件），条数不减 — `tests`
- [A5] 每个新 `src/**` 文件归入 J-PLAN / J-WATCH / J-DOC 之一；`npm run invariant-delta` 只出现新增，L7 的合并改动写明 `INV-SAFE-1`、`INV-FLOW-1` 的去向 — `coverage-policy`
- [A6] `visual` 进入 heavy 与 record 聚合并在 heavy Mac 阻塞；`git ls-files` 中没有基线文件；合成像素偏移反例使 `npm run check:self-test` 变红 — `browser`
- [A7] L10 后首屏入口 ≤ 4 MB，重型引擎只在 `client.<name>.js` chunk 中；`tests/guards/client-bundle-size.test.mjs` 超限即红 — `packaging`
- [A8] 人造 chunk 的加载、注册、materialize 与 HMR 验证先于完整引擎拆分；`pack:check` 覆盖新产物路径 — `packaging`
- [A9] 四个不通过的探针各有 KNOWN_ISSUES 行，归属分别为 L12b、L10（同时写 L12b）、L12a、L7，且各带重估条件 — `plan-docs`
- [A10] PLAN §12 的 D7–D10 标为已定（2026-12-13 用户授权采用建议默认），与本记录第 3 节的采用默认逐条一致 — `decisions`
- [A11] L2 的四个问题（版本与 audit、上游修复、mermaid-to-excalidraw、外部输入）在本记录补齐结论；升级则 L2b 单独 PR，不升级则 KI 带重估条件 — `decisions`
- [A12] L7 在实现记录中定稿 `forbid_path` 对 bash 的语义（收窄到 fs 工具或 worktree diff），规则文案与实现一致 — `decisions`

## Risks

- CJS chunk 构建要换 bundler 或手写多入口，工作量可能被低估；A' 不成立时退方案 C，首屏维持 15 MB 级，并在 KI 写明重估条件。
- 4 MB 上限可能拆不出来（lab 冻结时的 `web/dist/app.js` 是 4.1 MB，已略高于目标）；此时按 D10 登记 KI 并申请新上限，不能悄悄放宽。
- 只带拉丁字体会让中文画布回退到系统字体；由 D9 默认承担。若用户要 Xiaolai，需子集化实测或单独评审预算。
- 1143 条用例的转写与 100% 覆盖率会在 L4 / L5 形成大 PR；按模块分批评审，但仍是一步一个 PR。
- P1 让界面与 lab 定稿不同（没有主区标签条）；E1–E20 只覆盖已列偏差，出现新偏差须用户同意。
- P6 的合并实现改变 `INV-SAFE-1`、`INV-FLOW-1` 的保持路径；delta 写不清时 L7 不得合并。
- 截图基线只在本地，两台 Mac 不同步会产生假红；按 L9 的目录与同步命令恢复，不靠重新生成掩盖差异。
- 探针都是静态读码；槽注册、chunk HMR、审批事件时序与 merge 集成的运行时行为仍需在 L7 / L10 / L12 实测。实测推翻结论时先改本记录与计划，再继续。

## Delivery stages

1. **L0（本记录）。** 前置核对、探针结论、D7–D10 定稿与 KI 登记完成；不写产品代码。
2. **L2 / L2b。** 依赖告警结论补进本记录；需要升级时插入单独 PR。
3. **L3–L6。** 协议、两个核心 domain、事件日志与存储按 PLAN §4.2 / §4.5 与本记录 §1 落位。
4. **L7–L8。** 宿主适配、`MergeHost` 与工具预算按 PLAN §4.4 与本记录 §3、§4 落地。
5. **L9–L12b。** 视觉通道、按需加载与面板按 PLAN §4.6–§4.8 落地。
6. **L13–L14。** 端到端验收，然后切换默认值、迁移数据、删除被取代的模块。
