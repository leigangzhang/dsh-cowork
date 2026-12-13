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

### 1. 目录映射与层次

采用 [PLAN-V0.7 §4.2](../../../../docs/plan/v0.7/PLAN.md) 的映射作为唯一落点，不新增第二套。落地时补三条计划没展开的取舍：

- `web/src/shared/**` 不迁：它与本仓库 `src/client/ui/`、`theme.ts` 重复；迁回时把导入改回本仓库模块，丢弃 lab 副本。
- `web/src/kit/kit-styles.ts` 的 `cwl-*` 并入 `src/client/ui/styles.ts` 的 `cwk-*`，不保留两套类名。
- `src/protocol/**` 在 [architecture.test.mjs](../../../../tests/guards/architecture.test.mjs) 登记为 `CONTRACT_MODULES` 契约叶子（按目录），只放类型与常量；同时加一条「协议导入 Node 模块」的合成坏图。
- X1 已把 lab 的 9 个端口文件合并为单文件，落位为 `src/domains/plan/ports.ts`；核心按计划分 `src/domains/plan/**` 与 `src/domains/document/**` 两个 domain。
- lab 的 `design/`、`visual/` 与设计稿图片不迁；界面验收按 `antigravity.md` §4.1 的 E1–E20 例外表逐项对照（见本节第 5 小节）。
- 与本仓库既有能力对照时，同一能力只留一个归宿：`src/domains/artifact/` 与迁入的 document 能力先并存，L5 在决策记录列出逐函数取代关系，L14 删除被取代的一份。

### 2. 术语对齐

协议 `2.0.0` 已带改名，迁回只改路径与 JSDoc，不改形状：

- 文档统一叫 `document`（界面文案仍叫「工作项」）；`work item` 只指主题的隔离 checkout，保留 `cowork_work_item_*` 工具与 `workitem` 路径语义。
- 计划层保留 `plan`；`plan request` 在 [docs/glossary.md](../../../../docs/glossary.md) 改称「计划文件审批」并互链，避免与计划 DAG 同词两义。
- lab 的统一收件箱取代 `request inbox`（D1），并入主题页；旧 `inbox.json` 在 L14 迁移后删除，三个「收件箱」不再并存。
- 新增词先查 glossary，本记录不新建词条。

### 3. KI-49 的工具预算路径

- L8 注册五个工具后，`tool-schema-budget` 从 29 个 / 21433 B 改为「34 个 + 实测字节」两条上限；数字取 L8 head 的实测值，写进守卫与 [KI-49](../../../../docs/KNOWN_ISSUES.md)。
- 每新增一个工具仍要显式提高上限，并在 PR 写明旧值、新值、实测依据；提高预算须用户批准。
- 子代理（`delegationDepth ≥ 1`）只保留 `cowork_plan_submit`，其余新工具入口由 `TOOL_ACCESS` 拒绝；回归测试固定「子代理调 `cowork_project_init takeOver` 被拒」，对应 `INV-COST-1`。
- L14 退役被新层取代的旧工具（候选：`cowork_request_plan`、`cowork_decision_propose`、`cowork_topic_report` 中与 `cowork_task_report` 重叠的部分），数量回落并收紧上限。
- 工具定义变化后运行 `transcripts:record --decision <本记录> --reason ...`，让记录与工具面一致。

### 4. 测试转写与不变量

- 用 Node 的 `module.stripTypeScriptTypes` 把 lab 的 `.test.ts` 转成 `.test.mjs`，只改语法与导入；转写前后逐文件比对 `it` / `test` 名称与期望值（1143 条，138 个文件）。转写脚本放会话临时目录，不入库。
- `tests/rules/**` 落 `tests/domains/plan/**`、`tests/domains/document/**`；端口实现测试放 `tests/platform/`、`tests/store/`，用真实 git 与临时目录。
- 新增 `J-PLAN`、`J-WATCH`、`J-DOC` 三个旅程；每个新 `src/**` 文件属于一个旅程。每个旅程至少一条 `high` 不变量，检查用 `unit` + `mutation` 控制，真实宿主部分再加 keyless E2E + `fault` 控制。
- `invariant-delta` 只允许新增。L7 的合并改动必须在 delta 里写明 `INV-SAFE-1`、`INV-FLOW-1` 由哪条检查保持或由哪条新不变量取代，写不清不得合并。
- 迁入的 domain 自动进入 `mutation` 门禁；owner 文件上的按改动运行保持阻断。

### 5. 视觉通道与基线（§4.6 / §4.7，D4 / D5）

- 两层各回答一个问题：组件层 `visual`（lab 的 Playwright spec 迁入 `tests/visual/`，驱动本仓库构建出的面板包；宿主壳与数据来自 `tests/visual/harness/` 的测试夹具，即 D5 的模拟宿主壳与内存适配器）证明「外观与交互和 lab 定稿一致」；真实宿主层 `test:browser` 证明「挂进宿主后能用」，做 DOM / ARIA / HTTP 与 TSX 覆盖，不做像素比对。截图以组件层为准。
- 基线只留本地、只 darwin、不入 git、不用 LFS（D4，2026-12-12 用户定）；模板 `tests/visual/__screenshots__/<spec>/<arg>-darwin.png`，`maxDiffPixelRatio: 0.002`；冻结时 216 张。
- `visual` 进入 `heavy` 与 `record` 聚合，在 self-hosted heavy Mac 上阻塞；不设 `visual-linux`、不新增 CI 视觉 job；`check:self-test` 加一个合成像素偏移的反例，证明比对会变红。
- 界面验收按 `antigravity.md` §4.1 的 E1–E20 逐项对照：例外只放过表里写明的数值、位置或项目，格式、颜色、字号、布局仍按表外规则一致；该表只作验收说明，不复制成新阈值。新增或扩大偏差须用户同意。
- 只有有意的界面改动才更新基线；PR 列出改动的基线路径、原因与 compare 图。

### 6. 按需加载：方案 A'（§4.8，D10）

- 保留 CJS closure factory；每个重型引擎（Excalidraw、React Flow、CodeMirror、图表）打成 `client.<name>.js` chunk，主 bundle 用 `require.async('./client.<name>.js')` 加载；每个 chunk `external: react`，共享宿主单例。
- esbuild 不支持 CJS 的 `splitting`，构建改用 rolldown / tsdown 或手写多入口 + 相同 banner/footer。L10 先用一个人造 chunk 验证加载、注册、materialize 与 HMR，再拆完整引擎。
- 守卫：`tests/guards/client-bundle-size.test.mjs` 把首屏入口上限定在 4 MB；L10 按 A' 拆后实测，若仍超则登记 KI 并申请新上限（D10 默认：先实测，不先改数字）。
- 退路：方案 C（保持单文件）只在 A' 的构建成本不可接受时使用，并在 KNOWN_ISSUES 写明重估条件；首屏维持 15 MB 级。
- 字体：默认只带拉丁字体（约 0.4 MB），中文手写体回退；全量 13 MB（其中 Xiaolai 12 MB）与 `pack:check` 的 6 MiB packed 预算不可兼得。不放宽预算、不扩展宿主 asset 媒体类型白名单（D9 默认）。

### 7. 依赖告警处理（§4.9）

本步只定处理路径，结论由 L2 回答四个问题后补进本记录的 L2 段：

- 本仓库届时的 Excalidraw 版本（现 0.18.1）与 `npm audit` 结果；上游是否已发布修复版本、升级是否改我们用的 API（`Excalidraw`、`serializeAsJSON`、场景元素字段、暗色滤镜）；`mermaid-to-excalidraw` 是否有匹配新版本且子图解析可用的版本；这些代码是否接触外部输入（目前只渲染本地文档）。
- 默认不随迁回升级。若升级，插入 L2b 单独 PR（在 L12b 之前），L12b 按新版本适配并生成画布基线；若不升级，接受现状并登记 KI，写明重估条件。
- 不使用 `overrides` 强升间接依赖。

### 8. 六个探针的结论与替代落点

探针为 2026-12-12 的只读静态读码，未构建、未启动宿主、未改宿主配置；宿主源码 `ddac96760b`（`dsh-v0.2.2-rc.2`），本机桌面 2.0.18 内置 `@deepseek-ai/dsh` `0.2.1-rc.2`。

| 编号 | 结论 | 替代落点 | 归属 |
|---|---|---|---|
| P1 | 不通过：没有全局 Chat / Cowork 标签槽；`main` 是 keyed 单面板，另有会话级 `conversation.view` | 工作室挂全局面板 `main` + `sidebar.panellist`（D8 默认）；会话级视图只给跟随会话的工作项查看器 | L12b（KI-101） |
| P2 | 不通过：加载器只接受 classic script 与 CJS closure factory，ESM 入口与 ESM chunk 不被接受；字体不能走 package asset 路由，全量 13 MB 与 6 MiB packed 预算冲突 | 方案 A'：CJS `client.<name>.js` chunk + `require.async`；字体默认只带拉丁字体（D9 默认） | L10，同时约束 L12b（KI-102） |
| P3 | 通过：内嵌 Chromium 152；CSS Custom Highlight 自 105、容器查询自 106 | 无 | — |
| P4 | 通过：审批事件可订阅；`recentToolCalls` 需自建 `session/event` fold + `sessionQuery` 补种；bash 写入的文件拿不到 `writtenPaths` | `forbid_path` 的 bash 缺口在 L7 定稿（见第 10 节），不登记为探针失败 | L7 |
| P5 | 不通过：宿主 `MarkdownText` 不输出 `data-source-line-start/end` | 文档标签自带 markdown-it 渲染，保留 1 起闭区间行锚点契约；宿主聊天消息的批注不做 | L12a（KI-103） |
| P6 | 不通过：现有合并锁与 `mergeCheckout` 封装在 `cowork_checkout_merge` 内、面向 checkout 分支，不能直接实现 `MergeHost` | 抽 `tryAcquire` lease；新增按 `expectedHead` 合到 main 的 domain 函数；门禁 / 评审归属按 D7 已定 | L7（KI-104） |

四条不通过项的 KNOWN_ISSUES 行由本次 L0 登记，编号顺延为 KI-101–KI-104。

### 9. D7–D10 采用默认（2026-12-13 用户授权）

授权来源：用户 2026-12-13 的调度指令「待定事项采用计划建议默认」。PLAN §12 的对应行同步标为已定。

| 编号 | 采用的默认 | 落点 |
|---|---|---|
| D7 | `MergeHost` 的门禁与评审：适配器从宿主评审与门禁账本填入 `MergeRequest`，保留宿主 `refused` 检查，两层都过才合并；触发仍走 `cowork_checkout_merge` 的 master 限制，lab 许可的主题自合并到 L14 放开；非冲突失败按抛出 | L7 |
| D8 | 工作室挂全局主面板 `main` 加 `sidebar.panellist`；精确的 Chat / Cowork 全局标签条需宿主新增主区标签槽，V0.7 不做，登记 KI-101 | L12b |
| D9 | 画布只带拉丁字体（约 0.4 MB），中文手写体回退；保留 Xiaolai 需子集化实测，放宽 `pack:check` 预算需单独评审 | L12b |
| D10 | 首屏入口上限保持 4 MB；L10 按方案 A' 拆包后实测，若仍超出，登记 KI 并申请新上限，不先改数字 | L10 |

### 10. P4 的 bash 缺口与 L7 的合并落点

- `writtenPaths` 对 bash 不完整：bash 直接调 `ctx.shell`，`ShellRunResult` 没有写过的路径；`fs/write-intent` 是写入前的决策 waterfall，不是写后审计。L7 在两种落点中定稿并在实现记录写明：把 `forbid_path` 收窄到 fs 工具、在规则文案里写明「bash 写入不检测」（默认，低成本且语义诚实），或每次 bash 调用前后做 worktree diff（完整但昂贵）。P8 的「违反次数」是否可信取决于这个选择。
- `MergeHost`：把 `withMergeLock` 与锁路径抽成 `src/domains/isolation/merge-lock.ts` 的 lease，提供 `tryAcquire`（`waitMs: 0`，同一 task 重入返回 true）；新增 `mergeTopicToMain({ repoPath, branch, expectedHead })`，先校验 main 已检出、工作树干净、无 `MERGE_HEAD`、head 未移动，再 fetch + `git merge --no-ff`，返回 commit 或冲突文件列表。`cowork_checkout_merge` 改用同一个 lease，行为不变，T2 的测试照跑。
- `MergeHost` 的结果类型只保留两种：成功 `{ commit }`、冲突 `{ conflicts }`；其他失败抛出并保留稳定错误码。
- T2 / T6 的既有语义与锁序见 [跨进程合并队列](../../implemented/architecture/2026-11-30-cross-process-merge-queue.md) 与 [主题分支合并到 main](../../implemented/architecture/2026-11-30-topic-branch-merge-to-main.md)。

## Invariant impact

不新增产品不变量。本记录只固定迁回的落点、门禁路径与探针替代方案；L7 会改变合并实现，届时 `invariant-delta` 必须写明 `INV-SAFE-1`、`INV-FLOW-1` 由哪条检查保持或由哪条新不变量取代，写清之前不改合并实现。

## Alternatives considered

**照搬 lab 的 ESM + `splitting` 构建。** 否决：宿主加载器只执行 classic script 与 CJS closure factory，ESM 入口直接失败；ESM 相对 chunk 也不被 `require.async` 接受，lab 的产物搬过来加载不了。

**继续用宿主 `MarkdownText` 并批注宿主聊天消息。** 否决：`MarkdownText` 不输出行锚点，全仓 grep 为 0；要支持就得改宿主，V0.7 明确不改宿主。插件自带的 markdown-it 已在依赖里，成本更低且保留 1 起闭区间的行锚点契约。

**直接把 `cowork_checkout_merge` 包成 `MergeHost`。** 否决：工具内部阻塞等待锁、只合 clone 分支、强制 dsh-cowork 评审请求与 `mergeGate`；包一层要么双重门禁，要么绕过 `INV-SAFE-1` / `INV-FLOW-1`，两条路都不能接受。

**保持单文件、不拆包（方案 C）作为默认。** 否决为默认：首屏 15.9 MB 与 ≤ 4 MB 的目标冲突；A' 的构建成本未经实测前放弃会失去主要收益。方案 C 保留为退路，只在 A' 不成立时使用。

**把 `web/src/shared` 一并迁入。** 否决：它与 `src/client/ui/`、`theme.ts` 重复，会形成同一能力的第二个归宿；本仓库的「一个事实一个归宿」规则不允许。

**用 Git LFS 存截图基线。** 否决（2026-12-12 用户定，D4）：基线只留本地，避免仓库体积与二进制历史；两台 Mac 用同一套本地目录同步。

**等宿主补齐主区标签槽再做工作室。** 否决：V0.7 不含宿主改动；D8 采用 `main` 面板承载工作室，精确的 Chat / Cowork 标签条登记 KI-101。

**现在就提高首屏上限到 15 MB 级。** 否决：D10 采用默认先按 A' 实测，超了再申请新上限；先改数字会让拆包失去约束，也无法证明 A' 是否可行。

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
- [A10] PLAN §12 的 D7–D10 标为已定（2026-12-13 用户授权采用建议默认），与本记录第 9 节的采用默认逐条一致 — `decisions`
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
3. **L3–L6。** 协议、两个核心 domain、事件日志与存储按第 1、4 节落位。
4. **L7–L8。** 宿主适配、`MergeHost` 与工具预算按第 3、10 节落地。
5. **L9–L12b。** 视觉通道、按需加载与面板按第 5、6 节落地。
6. **L13–L14。** 端到端验收，然后切换默认值、迁移数据、删除被取代的模块。
