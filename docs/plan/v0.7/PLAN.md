# dsh-cowork PLAN-V0.7：Super-Agent 从 lab 迁回

- 文档状态：V0.7，产品迁回计划；2026-12-06 初稿；同日用户定 D1–D6（§12）
- 日期：2026-12-06
- 关系：产品范围仍由 [PLAN-V0.2](../v0.2/PLAN.md) 拥有，本计划在其上新增「计划 › Feature › 任务」调度层与新面板；验证契约由 [PLAN-V0.3](../v0.3/PLAN.md) 拥有；交付协议、门禁图与并行规则由 [PLAN-V0.4](../v0.4/PLAN.md) 拥有，V0.5（清理 V0.4 遗留问题并重建指令与编排）与 V0.6（不变量与变异测试）落地后以它们为准。本文件只拥有迁回的范围、拆分、顺序、验收与迁回期间的临时规则
- 来源：原型仓库 `leigangzhang/dsh-cowork-lab`（本机 `~/Workspace/dsh-cowork-lab`）`main` @ `f1e8c2b`（协议 1.5.0；本文的 lab 数字都是该提交的快照，开工时以 `freeze/v0.7` 标签为准）；lab 的交接文档 `docs/super-agent-handoff.md`、`docs/handoff/P0.md`–`P7.md`、`docs/protocol.md`；本仓库 `main` @ `af35473`
- 执行方式：L0–L14，每步一个会话、一个 `agent/v07-l<N>-<slug>` 分支和一个 PR；按 §6 的波次执行。例外：L1 已随本计划在 [PR #143](https://github.com/leigangzhang/dsh-cowork/pull/143) 中交付

## 1. 决策与优先级

- **迁回的是定稿，不是原型。** lab 的协议（`src/protocol/`）与核心（`src/core/`、`src/ports/`）按正式质量写成，原样迁入；原型壳（`web/src/host/`）、内存适配器（`src/adapters/memory/`）与演示种子不进产品代码。它们中能复用的部分只作为测试夹具进入 `tests/`（§4.6，决定点 D5）。
- **一次走完本仓库的完整流程。** lab 不跑的门禁在这里全部生效：`check`、`check:self-test`、100% 行覆盖、`fallow:health` / `fallow:audit` 零新增、导出基线、`noUnused*`、架构方向守卫、不变量目录、`invariant-delta`、transcripts、heavy 与 `gate-artifact`。迁回不申请豁免；某条门禁在诚实证据下无法通过时，按 [AGENTS.md](../../../AGENTS.md)「Closing the gate」报告，不绕过。
- **能在 lab 里便宜做完的整改，迁回前在 lab 做完。** 覆盖率缺口、复杂度超标、只被测试使用的导出、术语改名，在 lab 的轻流程里改远比在本仓库的 PR 评审里改便宜（L0、§6.1）。
- **新旧并存，最后切换。** 新调度层与新面板先在显式 `Config` 开关后面落地，旧界面与旧数据路径照常工作；验收通过后由 L14 一次切换默认值、迁移存量数据并删除被取代的模块（决定点 D1）。
- **协议冻结跟随迁回。** lab 在 L0 打冻结标签后，凡是已迁入的模块，下一次修改只在本仓库发生；lab 不再改这些文件（§4.1）。
- **不放宽任何既有契约。** 现有不变量、严重度规则、evidence-only 规则、负向控制与复现语义不变；新增行为以新增不变量与旅程表达。
- 高敏感路径与合并前批准沿用 [PLAN-V0.4 §1](../v0.4/PLAN.md#1-决策与优先级)；[AGENTS.md](../../../AGENTS.md)「Manual merge」的自动合并例外不覆盖 `agent/v07-*` 分支。
- 本计划不包含：lab 的 P8 及之后的新功能；宿主源码改动（只读、只用公开扩展点）；发版（发版另行决定，见 §12）。

## 2. 总目标

把 lab 里已定稿的 Super-Agent 带进插件，并让它在真实宿主里按 lab 的同一组验收工作：

1. 协议 1.x 与核心逻辑迁入 `src/`，通过本仓库全部静态、覆盖率、复杂度与架构门禁。
2. 宿主适配器把端口接到真实 DSH：`sessionController`、事件日志落盘、看门狗定时器、审批信号、git 合并、面板 SSE。
3. 五个新工具注册进宿主，KI-49 的工具数规则按 §4.4 调整，transcripts 随决策更新。
4. 面板挂进宿主：右侧 Cowork 面板（计划、主题、工作项列表、项目记忆、活动、收件箱）、右侧栏文档标签、左侧主区工作室。
5. 视觉回归成为正式通道：lab 的 Playwright 脚本与 darwin / linux 截图基线进入本仓库，darwin 在 heavy、linux 在托管 CI 运行（§4.7）。
6. 首屏按需加载：Excalidraw、React Flow、CodeMirror、图表渲染不进首屏包（§4.8）。
7. 顺带清掉迁回路径上的两件遗留：`theme.ts` 暗色兜底选择器 bug（L1）与 Excalidraw 依赖告警（L2 先调研再定）。

### 2.1 基线与目标

| 指标 | 基线 | V0.7 目标 | 度量来源 |
|---|---|---|---|
| lab 核心与协议的规则用例 | lab：645 / 645（`tests/rules`、`tests/core`） | 迁入后同一组期望值全部通过，条数不减 | `npm test` |
| 迁入模块的行覆盖 | lab 未度量 | 每个 owner 为 `unit` 的文件 100%，`coverage-debt.json` 仍为空 | `test:coverage` |
| 迁入代码的复杂度新增项 | lab 未度量 | `fallow:audit` 引入 0、恶化 0 | `code-health` job |
| e2e 与截图 | lab @ `f1e8c2b`：243 个用例，312 张基线（darwin 156 + linux 156，约 25 MB）；冻结时重计 | 同一组脚本在本仓库全部通过；每个界面每种状态亮 / 暗 × 宽 / 窄齐全 | `visual` / `visual-linux` 通道 |
| 首屏 `client.js` | 本仓库 15.9 MB（单文件 cjs）；lab 拆包后首屏 3.4 MB | ≤ 4 MB，重型引擎按需加载 | 构建产物大小守卫 |
| 每 cowork 会话的工具定义 | 26 个，19308 B | 按 §4.4 的新预算；实测写入守卫 | `tool-schema-budget` 守卫 |
| 每步完整录制次数 | 沿用 V0.4 | ≤ 2；无代码返工时为 1 | 交付台账 |

## 3. 总体完成标准

### G1. 前置满足

- §6.1 表中的条件全部成立；lab 冻结标签存在，冻结时 lab 的 `npm run check` 与 `npm run e2e` 全绿。

### G2. 协议与核心原样落地

- `src/protocol/` 与 lab 冻结标签逐文件对比只有 §4.2 允许的差异（路径前缀、JSDoc 补全、只被测试使用的导出私有化）；`PROTOCOL_VERSION` 不变或按 §4.1 升版。
- lab `tests/rules/*.test.ts` 的期望值原样保留；转写为 `.test.mjs` 只改语法与导入路径。

### G3. 架构与门禁

- 新目录进入 `tests/guards/architecture.test.mjs` 的层次表，并各有一个合成反例；`check`、`check:self-test`、`typecheck`、`fallow:*`、导出基线全绿。
- 每个新 `src/**` 文件属于一个旅程；新增不变量各有检查与负向控制。

### G4. 真实宿主

- keyless E2E 覆盖：导入计划 → 派发到主题 → 主题上报 → 评审 → 合并；看门狗在宿主睡眠 / 重启后不误判；收件箱决定回到主题。
- `test:host-smoke` 证明新工具、路由、定时器的注册都由 disposer 拥有，卸载后无残留。

### G5. 面板与视觉

- `visual`（darwin，heavy）与 `visual-linux`（托管 CI）两条通道阻塞；浏览器覆盖率下限为新 TSX 补齐。
- 首屏包大小守卫生效。

### G6. 切换与清理

- 默认值切到新界面；存量 `.dsh-cowork/` 数据经 `store/migration.ts` 升级且可回读；被取代的模块、工具与文档删除或标为历史；决策记录落地到 `implemented/`。

## 4. 契约设计

### 4.1 lab 冻结与单一归宿

- L0 在 lab 打标签 `freeze/v0.7`（协议版本写在标签说明里）。迁回期间以该标签为唯一来源；L3–L13 的 PR 描述写明来源标签与 lab 路径。
- 冻结后：已迁入的模块只在本仓库修改；lab 的同名文件在该步合并当天加一行头注释指向本仓库路径，不再修改。尚未迁入的模块在 lab 仍可修 bug，修后移动冻结标签并在下一步 PR 中写明增量。
- 协议版本：迁回过程只改路径与 JSDoc，不改形状，版本不动。§4.3 的术语对齐改名属于主版本变更（`2.0.0`，D2 已获用户同意），**在 lab 冻结前完成**，让 lab 的界面、用例与基线同步改名（D2 已定）。

### 4.2 目录映射与层次

本仓库的层次规则见 [architecture.test.mjs](../../../tests/guards/architecture.test.mjs)。lab 代码按依赖方向落位：

| lab | 本仓库 | 层 | 说明 |
|---|---|---|---|
| `src/protocol/*.ts` | `src/protocol/*.ts` | 契约叶子 | 浏览器包与各层都可导入；加入 `CONTRACT_MODULES`（按目录登记），不依赖 Node / DOM |
| `src/ports/*.ts` | `src/domains/plan/ports.ts`（合并为一个文件） | domain | 端口只是类型；合并可减少只被一个模块使用的导出 |
| `src/core/` 计划、调度、看门狗等 | `src/domains/plan/**` | domain | 纯函数与事件投影；只导入其他 domain 与纯叶子 |
| `src/core/` 工作项、批注、图表、画布、工作室、决策记录 | `src/domains/document/**`（名称随 D2） | domain | 与现有 `src/domains/artifact/` 的关系由 D1 定 |
| 事件日志、KV（lab 内存实现） | `src/store/plan-events.ts`、`src/store/plan-kv.ts` | store | 原子追加 `.dsh-cowork/events.jsonl`；schema 版本进 `store/migration.ts` |
| 宿主端口实现（lab 无） | `src/platform/plan-host.ts` 等 | platform | `sessionController`、`ctx.interval`、审批信号、git、SSE |
| 工具入口 | `src/tools/plan.ts`、`src/tools/task.ts`、`src/tools/document.ts` | tools | 经 `src/app/tools.ts` 注册，disposer 拥有 |
| 面板路由与 SSE | `src/panel/plan-api.ts`、`src/panel/document-api.ts` | panel | 实现 `PanelRoutes`；SSE 事件名 `cowork.plan.events` |
| `web/src/panel/**` | `src/client/plan/**`、`src/client/document/**`、`src/client/studio/**` | client | 只导入契约与 `src/client/ui/` |
| `web/src/shared/**` | 不迁 | — | 它本来就是本仓库 `src/client/ui/` 与 `theme.ts` 的副本；迁回时改回直接导入，lab 的副本丢弃 |
| `web/src/kit/kit-styles.ts` 的 `cwl-*` | 并入 `src/client/ui/styles.ts` | client | 与 `cwk-*` 合并，去掉重复规则 |
| `skills/decision-record/` | `cordis.patch.yml` 声明的插件 skills | 插件资源 | 与 `.agents/notes/` 的模板测试一起迁 |
| `tests/rules/*.test.ts`、`tests/core/*.test.ts` | `tests/domains/plan/*.test.mjs` 等 | unit | 只改语法与导入；期望值不变 |
| `e2e/*.spec.ts` 与 `__screenshots__/` | `tests/visual/**` | visual | 见 §4.7 |

新增目录在 `tests/guards/architecture.test.mjs` 登记时，每条新规则同时加一个会被拒绝的合成坏图（高敏感，用户批准）。

### 4.3 术语对齐

lab 的词和本仓库 [glossary](../../glossary.md) 有三处冲突；D2 已定：在 lab 冻结前改名，协议升 `2.0.0`：

| lab 的词 | 本仓库已有含义 | 冲突 | 建议 |
|---|---|---|---|
| work item（工作项：Markdown / 图表 / 画布文档） | `work item` = 主题的隔离 checkout（`cowork_work_item_create`）；界面上「工作项」又指 artifact 文档 | 同词两义，本仓库内部已有漂移 | 文档统一叫 `document`（界面仍叫「工作项」），checkout 保持 `work item checkout`；lab 的 `WorkItem*` 类型与 `cowork_work_item` 工具改名 |
| plan（计划 › Feature › 任务） | `plan request`：请用户批准一份计划文件 | 同词两义 | lab 的计划保留 `plan`；`plan request` 在 glossary 里改称「计划文件审批」并互相链接 |
| inbox（统一收件箱） | `inbox` = 旧 master 收件箱；`request inbox` = 右侧请求收件箱 | 三个收件箱 | lab 收件箱取代 `request inbox`（D1），旧 `inbox.json` 在 L14 迁移后删除 |

改名在 lab 里做（同步界面、用例、基线），协议升 `2.0.0`，然后才打冻结标签。

### 4.4 工具与 KI-49

- 新工具五个：`cowork_plan`、`cowork_plan_submit`、`cowork_task_report`、`cowork_message`、`cowork_work_item`（D2 改名后为 `cowork_document`）。合计 31 个。
- 门禁表 `TOOL_ACCESS` 同时套到现有 26 个工具的入口：子代理（`delegationDepth ≥ 1`）只能调 `cowork_plan_submit`。这堵住「子代理经 `cowork_project_init takeOver` 抢走 master」的已知漏洞，单列为 L8 的一项并带回归测试。
- KI-49 调整（D3，用户 2026-12-06 定）：守卫从「固定 26 个」改为「数量与字节两条上限，均取 L8 实测值」，每次新增仍要显式提高并写理由；同时在 L14 退役被新层取代的旧工具（候选：`cowork_request_plan`、`cowork_decision_propose`、`cowork_topic_report` 中与 `cowork_task_report` 重叠的部分），切换后数量回落。KNOWN_ISSUES 的 KI-49 行改写为新规则与重估条件。
- 工具定义变化会改变 transcripts：`transcripts:record --decision <迁回决策记录> --reason ...`，决策记录引用 INV-COST-1。

### 4.5 测试转写与不变量

- 转写：用 Node 自带的 `module.stripTypeScriptTypes` 把 `.test.ts` 转成 `.test.mjs`，再把导入改到本仓库路径；转写脚本放在会话的临时目录，不入库（入库的 `tools/*.mjs` 都要有归属）。转写前后逐文件比对 `it` / `test` 名称与期望值。
- 规则用例迁入 `tests/domains/plan/`、`tests/domains/document/`；端口实现的测试在 `tests/platform/`、`tests/store/`，用真实 git 与临时目录。
- 旅程：新增 `J-PLAN`（导入或规划 → 调度 → 上报 → 评审 → 合并）、`J-WATCH`（看门狗、对账、睡眠与重启）、`J-DOC`（文档批注、建议、图表与画布、工作室）。每个新 `src/**` 文件归一个旅程。
- 不变量：每个旅程至少一条 `high`（调度不越过依赖与人工门；租约丢失必回收；建议不覆盖用户改动），检查用 `unit` + `mutation` 控制，真实宿主部分加 keyless E2E + `fault` 控制。`invariant-delta` 只允许新增。

### 4.6 视觉回归的运行方式

lab 的 e2e 在模拟宿主壳里驱动面板。本仓库保留两层，各自回答不同的问题：

1. **组件层视觉通道（`visual`）**：lab 的 Playwright 脚本与基线原样迁入 `tests/visual/`，驱动对象换成本仓库构建出的面板包；宿主外壳与数据来自测试夹具 `tests/visual/harness/`（由 lab 的 `host-sim.ts` 与内存适配器改写，只在测试中加载，决定点 D5）。它证明「迁回后外观与交互和 lab 定稿一致」。
2. **真实宿主层（现有 `test:browser`）**：在 `tests/browser/scenarios/` 新增计划、文档、工作室的 DOM / ARIA / HTTP 检查与 TSX 覆盖率，不做像素比对。它证明「挂进宿主后能用」。

截图以组件层为准；真实宿主的截图只作为评审附件。

### 4.7 截图基线与 CI

| 项 | 规则 |
|---|---|
| 依赖 | 新增 `@playwright/test`，版本与现有 `playwright` 1.65.1 一致 |
| 存放 | `tests/visual/__screenshots__/<spec>/<arg>-<platform>.png`，沿用 lab 的模板与 `maxDiffPixelRatio: 0.002` |
| 存储 | 普通 git，不用 LFS（D4，用户 2026-12-06 定）。只提交当前基线；测试产生的实际截图、差异图与过期截图只留本地（gitignored），不提交。只有有意的界面改动才更新基线，控制仓库增长 |
| darwin | `visual` gate 进入门禁图的 `heavy` 与 `record` 聚合，在 self-hosted heavy Mac 上阻塞运行（heavy 已安装 Chromium） |
| linux | `visual-linux` 进入 `ci.yml` 的新 job，固定容器 `mcr.microsoft.com/playwright:v1.65.1-noble`，阻塞；只在改动命中 `src/client/**`、`tests/visual/**` 或构建脚本时运行，docs-only 跳过 |
| 生成 | darwin 基线在 heavy Mac 上 `--update-snapshots` 生成；linux 基线由一次手动 dispatch 的 workflow 在同一容器里生成并作为 artifact 下载提交。lab 云端生成的 linux 基线不直接复用（字体与渲染环境不同） |
| 更新 | 只有有意的界面改动才更新基线；PR 描述列出改动的基线路径与原因；评审逐张看 diff 图 |
| 负向控制 | `check:self-test` 加一个合成像素偏移的反例，证明比对会变红 |
| 登记 | `tools/gates/graph.mjs`、`tools/workflow.json` 的 `src/client/**` surface 加 `gates:heavy/visual`；`docs/testing.md` 的分层表加一行 |

这一步改 `.github/**`、`tools/**`、`docs/testing.md`，属于高敏感，单独成 PR（L9），合并前要用户批准。

### 4.8 前端按需加载

- 现状：`scripts/build/build-client.mjs` 输出单个 cjs `lib/client.js`（15.9 MB）。lab 已改成 ESM + `splitting`，首屏 3.4 MB。
- 前提：宿主的 client-modules 加载器能否加载插件的 ESM 入口并按相对路径取 chunk，Excalidraw 字体能否经插件资源路由下发。L0 探针先回答（P2）。
- 方案 A（探针通过）：构建改为 ESM 拆包，chunk 进 `lib/client/`，`package.json` 的 `files` 与 `pack:check` 同步；首屏只含面板骨架、计划列表与收件箱。
- 方案 B（不通过）：保留单入口，重型引擎改为经插件 HTTP 路由按需 `import()` 绝对 URL；仍不通过则保持单文件，在 KNOWN_ISSUES 登记并给出重估条件。
- 守卫：`tests/guards/client-bundle-size.test.mjs` 把首屏入口上限定在 4 MB，超出即红。

### 4.9 依赖告警

lab 的 12 个告警全部来自 `@excalidraw/excalidraw` 0.18.1 自带的 `mermaid-to-excalidraw` 2.2.2 与 lab 新增的 3.6.0（nanoid、lodash-es、chevrotain 一组、langium、@mermaid-js/parser、katex、mermaid）。按用户决定（2026-12-06）：先调研，再定是否随本仓库一起换 Excalidraw 版本。L2 的调研回答四个问题，结论写进迁回决策记录：

1. 本仓库届时的 Excalidraw 版本与 `npm audit` 结果（本仓库现已在用 0.18.1，告警可能已经存在）；
2. 上游是否已发布修复版本，升级是否改动我们用到的 API（`Excalidraw`、`serializeAsJSON`、场景元素字段、暗色滤镜）；
3. `mermaid-to-excalidraw` 是否有与 Excalidraw 新版本匹配、且子图解析可用的版本；
4. 这些代码是否接触外部输入（目前只渲染本地文档）。

可能的结论：插入 L2b「升级 Excalidraw」（在 L12 之前，单独 PR，带画布基线更新）；或接受现状并登记 KI（写明重估条件）。不使用 `overrides` 强升间接依赖，除非调研证明上游长期不修且该版本已在同组合上测过。

## 5. 步骤总表

| 步骤 | 主题 | 主要产物 | 敏感 | 依赖 |
|---|---|---|---|---|
| L0 | 前置核对、lab 整改与宿主探针 | lab 冻结标签；探针结论；迁回决策记录（proposed） | 否 | V0.5、V0.6 出口 |
| L1 | 暗色兜底选择器 bug | `theme.ts` 修复与回归测试 | 否 | 无（可提前） |
| L2 | 依赖告警调研 | 决策记录中的结论；必要时插入 L2b | 否 | L0 |
| L3 | 协议 1.x 迁入 | `src/protocol/`、契约守卫登记、设计文档 | 是（守卫） | L0 |
| L4 | 核心 A：计划、调度与看门狗 | `src/domains/plan/**` 与规则用例 | 否 | L3 |
| L5 | 核心 B：文档、批注、工作室、决策记录 | `src/domains/document/**` 与规则用例 | 否 | L3 |
| L6 | 事件日志与存储适配器 | `src/store/plan-*.ts`、schema 版本 | 否 | L4 |
| L7 | 宿主适配器 | `src/platform/plan-*.ts`、keyless E2E | 是（`tests/e2e`） | L4、L5、L6 |
| L8 | 工具注册与 KI-49 | `src/tools/*`、门禁表、工具预算守卫、transcripts | 是（守卫） | L7 |
| L9 | 视觉回归通道 | `tests/visual/` 骨架、`visual` / `visual-linux` | 是（CI、门禁图） | L3 |
| L10 | 面板路由、SSE 与按需加载 | `src/panel/*-api.ts`、构建拆包、大小守卫 | 是（守卫） | L7、L0（P2） |
| L11 | 面板挂载 A：Cowork 面板 | 计划（DAG / 列表 / 甘特）、主题、项目记忆、活动、收件箱 | 否 | L9、L10 |
| L12 | 面板挂载 B：文档标签与工作室 | 右侧栏文档标签、批注层、图表、画布、转为画布、左侧主区工作室 | 否 | L11；L2b（如有） |
| L13 | 端到端验收 | 真实宿主旅程、视觉通道全量、证据录制 | 是（`tests/e2e`） | L8、L11、L12 |
| L14 | 切换、数据迁移与清理 | 默认值切换、存量数据迁移、旧模块与旧工具退役、决策记录落地 | 是（守卫） | L13 |

## 6. 调度 DAG

### 6.1 前置依赖（V0.5、V0.6）

V0.5、V0.6 是 CI 与 Agent 调度等非功能工作，V0.7 以它们的产出为工作环境。两份计划尚未成文（V0.5 目前只是 [KNOWN_ISSUES](../../KNOWN_ISSUES.md) 里的归属标签），所以 V0.7 不引用它们的出口条件，只以下表为开工门槛；它们成文后，表中条件若有冲突以它们为准并回改本表。V0.7 不复制它们的规则，只列出开工前必须成立的条件：

| 条件 | 来自 | 为什么 V0.7 需要 |
|---|---|---|
| V0.5、V0.6 的最后一个 PR 已合并，`main` 绿，降载开关处于正常位置 | V0.5、V0.6 | V0.7 的 15 个 PR 都要在完整门禁下走；不在开关切换期间开工 |
| KI-91、KI-94 已结算（core-only PR 的 heavy 短路与时长） | V0.5 | L3–L6 都是 core-only PR，heavy 是否必跑直接决定每步时长 |
| KI-95（第二个宿主版本）至少有计划 | V0.5（发版前） | L13 的真实宿主验收要写清覆盖了哪个宿主版本 |
| 门禁图、`workflow.json`、`gate-artifact` 的接口在 V0.6 后稳定 | V0.5、V0.6 | L9 要往门禁图和 CI 里加两条通道，基于最新接口写 |
| Agent 调度规则（团队、轮换、并行）已更新到 `docs/agent-teams.md` | V0.6 | §6.2 的并行波次按当时的团队规则执行 |

不依赖 V0.5、V0.6、可以先做的：L0 的 lab 侧整改（在 lab 仓库，轻流程）与 L1（独立 bug-fix，决定点 D6）。

注意区分两种「调度」：V0.6 的 Agent 调度是开发本仓库时用的流程；V0.7 迁入的调度器是插件给用户的功能。两者不共享代码，`AGENTS.md`「No multi-orchestrator」继续适用。

### 6.2 依赖图与波次

```mermaid
flowchart LR
  pre[V0.5 / V0.6 出口] --> L0
  L1
  L0 --> L2 --> L2b[L2b 可选]
  L0 --> L3
  L3 --> L4 --> L6 --> L7
  L3 --> L5 --> L7
  L3 --> L9
  L7 --> L8
  L7 --> L10
  L9 --> L11
  L10 --> L11 --> L12
  L2b -.-> L12
  L8 --> L13
  L12 --> L13 --> L14
```

| 波次 | 步骤 | 合并顺序 | 理由 |
|---|---|---|---|
| V1 | L0；L1 可同时 | L1 → L0 | L1 不碰迁回文件；L0 只写决策记录 |
| V2 | L2 ‖ L3 | L2 → L3 | L2 只写文档 |
| V3 | L4 ‖ L5 ‖ L9 | L9 → L5 → L4 | 文件所有权不相交；L9 高敏感需批准，先合；L4 最大，最后合 |
| V4 | L6 → L7 | 串行 | L7 需要真实宿主，独占 heavy |
| V5 | L8 ‖ L10 | L8 → L10 | L8 改守卫与 transcripts，先合 |
| V6 | L11 → L12 | 串行 | 都改 `src/client/**` 与基线 |
| V7 | L13 → L14 | 串行 | 验收后才切换 |

并行规则、worktree 与后合并者的处理沿用当时的交付协议（[github-workflow §4.0](../../github-workflow.md#40-唯一交付顺序v04) 及 V0.6 的更新）；任何波次都可以退化为串行。

### 6.3 文件所有权

共享登记文件（`package.json`、`package-lock.json`、`docs/README.md`、`docs/KNOWN_ISSUES.md`、`docs/glossary.md`、`tests/acceptance/journeys.json`、`tests/acceptance/invariants.json`、`tools/coverage-map.json`、`tools/export-baseline.json`）允许并行追加，由后合并者解决冲突。

| 步骤 | 主要路径 |
|---|---|
| L1 | `src/client/theme.ts`、`tests/client/theme.test.mjs` |
| L3 | `src/protocol/**`、`tests/guards/architecture.test.mjs`、`docs/plan/v0.7/design/super-agent/**` |
| L4 | `src/domains/plan/**`、`tests/domains/plan/**` |
| L5 | `src/domains/document/**`、`tests/domains/document/**` |
| L6 | `src/store/plan-*.ts`、`src/store/migration.ts`、`tests/store/plan-*` |
| L7 | `src/platform/plan-*.ts`、`src/app/apply.ts`、`src/app/config.ts`、`tests/platform/plan-*`、`tests/e2e/**`（新场景） |
| L8 | `src/tools/{plan,task,document}.ts`、`src/app/tools.ts`、`src/platform/tool-model.ts`、`tests/guards/tool-schema-budget.test.mjs`、`tests/acceptance/transcripts/**`、`src/platform/presets.ts` |
| L9 | `tests/visual/**`、`.gitignore`、`.github/workflows/{ci,heavy}.yml`、`tools/gates/**`、`tools/workflow.json`、`docs/testing.md` |
| L10 | `src/panel/{plan,document}-*.ts`、`scripts/build/build-client.mjs`、`scripts/release/pack-check.mjs`、`tests/guards/client-bundle-size.test.mjs` |
| L11 | `src/client/plan/**`、`src/client/ui/**`、`tests/visual/` 对应 spec 与基线、`tests/browser/scenarios/plan-*` |
| L12 | `src/client/document/**`、`src/client/studio/**`、`src/client/index.tsx`、`tests/visual/` 对应 spec 与基线、`tests/browser/scenarios/document-*` |
| L14 | 被取代的 `src/domains/artifact/**`、`src/store/{inbox,request-store}.ts` 等（按 D1）、`src/store/migration.ts`、`.agents/skills/client-ui-ux/references/cowork-ui.md`、`docs/routing.md`、`docs/glossary.md`、`.agents/notes/**` |

## 7. 分步计划

### L0. 前置核对、lab 整改与宿主探针

不改本仓库产品代码。三部分：

1. **前置核对**：逐条确认 §6.1；不成立的条件写进本计划 §12 并停下问用户。
2. **lab 侧整改**（在 lab 仓库按 lab 规则做，推 lab `main`）：
   - 术语对齐（D2）的改名与协议 `2.0.0`；P7 已定的「修订并进阅读视图」落地。
   - 用 `node --test --experimental-test-coverage` 度量 `src/core`、`src/protocol` 的行覆盖，补用例到 100%（未覆盖的分支若是死代码就删）。
   - 用本仓库的 `fallow` 配置对 lab 跑一次 `fallow health`，把超过本仓库阈值的函数在 lab 里拆分。
   - 列出只被测试使用的导出，在 lab 里改为模块私有或标注迁回后的消费者。
   - 合并 `src/ports/` 为一个文件；删除 PlanStore 上被 `plan-submit.ts` 取代的 `applyPatch` 占位（lab protocol.md §7 已标「迁回前删除」）。
   - 全部完成、`npm run check` 与 `npm run e2e` 全绿后打标签 `freeze/v0.7`。
3. **宿主探针**（只读宿主源码与公开扩展点，不改宿主）：

| 编号 | 问题 | 影响 |
|---|---|---|
| P1 | 宿主左侧主区有没有插件可注册的插槽（Chat / Cowork 标签）；没有时工作室放哪 | L12 |
| P2 | client-modules 加载器能否加载 ESM 入口与相对 chunk；Excalidraw 字体能否经插件资源路由下发 | L10（§4.8） |
| P3 | 宿主内嵌 Chromium 版本是否支持 CSS Custom Highlight 与容器查询（lab 批注层与窄屏布局依赖它们） | L11、L12 |
| P4 | 插件能否订阅 `approval/asked` / `approval/decided`，能否读到会话最近的工具调用（`recentToolCalls` 的数据源） | L7（看门狗 R1–R10） |
| P5 | 宿主 `MarkdownText` 的块级元素是否带 `data-source-line-start/end`（批注层定位依赖） | L12 |
| P6 | 现有 `cowork_checkout_merge` 与 isolation 域能否作为 `MergeHost` 的实现（R5 合并锁） | L7 |

产物：迁回决策记录 `.agents/notes/proposed/architecture/<date>-super-agent-migration.md`（一份，覆盖目录映射、术语、KI-49、视觉通道、按需加载、依赖告警与探针结论）；探针没有通过的项登记 KNOWN_ISSUES，写明归属步骤。

### L1. 暗色兜底选择器 bug

- 现象：`src/client/theme.ts` 的 `COWORK_THEME_SCOPE` 是 `.cw-root, .cwi-viewer, .cwi-list, .cwk-root`，暗色块写成 `` `body[data-ds-dark-theme] ${COWORK_THEME_SCOPE}` ``，只有第一个选择器带 `body[...]` 前缀。宿主不发布 `--dsw-*` 别名时，`.cwi-viewer`、`.cwi-list`、`.cwk-root` 在亮色下也拿到暗色兜底（lab P0 实测复现，本仓库 `main` @ `af35473` 仍在）。
- 修法：对作用域里的每个选择器分别加前缀。
- 测试：`tests/client/theme.test.mjs` 加一条断言暗色块里每个选择器都以 `body[data-ds-dark-theme]` 开头，并先在修复前看到它变红。生成的 CSS 只有暗色选择器一行变化，单元测试已锁住它，不另加浏览器检查。
- 证据：源码改动集（`test:coverage`、`typecheck`、`build`、`test:host-smoke`），`test:browser` 由该 PR 的 heavy 在同一 head 上运行。

### L2. 依赖告警调研

按 §4.9 的四个问题调研；只改文档（决策记录与 KNOWN_ISSUES）。结论为「升级」时插入 L2b：单独 PR 升级 `@excalidraw/excalidraw` 与相关依赖，更新本仓库现有画布查看器与浏览器检查；L12 带入 lab 的画布界面时按新版本适配，画布基线在 L12 一并生成。

### L3. 协议 1.x 迁入

- `src/protocol/` 原样迁入；补齐每个模块与非显然导出的 JSDoc；`PROTOCOL_VERSION` 保持冻结值。
- `tests/guards/architecture.test.mjs` 把 `src/protocol/` 登记为契约叶子，加一个「协议导入 Node 模块」的合成反例。
- lab `docs/protocol.md` 的结构与取舍迁到 `docs/plan/v0.7/design/super-agent/protocol.md`（设计记录，登记 `publish.json` 与设计索引）；字段说明不复制，链接源码。
- 证据：`check`、`check:self-test`、`typecheck`、`test:coverage`（类型文件无需报告，常量需覆盖）。

### L4. 核心 A：计划、调度与看门狗

- 迁入：计划存储与投影、校验、补丁计算与入库、提案与批准模式、重规划、调度器、路由器、派发轮、上报处理、编排器、看门狗、对账、会话巡检、审批跟踪、消息总线、收件箱操作、运行参数、计划观测、合并许可与合并流程、插话分流。
- 规则用例按 §4.5 转写；每个文件 100% 行覆盖；新增 `J-PLAN`、`J-WATCH` 旅程与不变量。
- 本仓库现有 `src/domains/routing/` 的结构化匹配与 lab 路由器的「≥ 4 分且领先 ≥ 1」是同一条规则的两个实现：L4 让 lab 路由器调用现有 `router-model.ts`，或证明二者等价后由 L14 删去一份，不能留两个归宿。
- PR 估计 > 6000 行；评审按模块分批进行，仍是一个 PR。

### L5. 核心 B：文档、批注、工作室、决策记录

- 迁入：文字锚点、文档（D2 改名后）与工具处理、图表源码映射、画布场景、工作室、决策记录、活动流。
- 与现有 `src/domains/artifact/`（`anchor.ts`、`merge.ts`、`state.ts`）对照：同一能力只留一个归宿。L5 先并存，在决策记录里列出逐函数的取代关系，供 L14 删除。
- 决策记录的骨架与本仓库 `.agents/notes/*/TEMPLATE.md` 的对应关系由测试锁定（lab 已有）。
- 新增 `J-DOC` 旅程与不变量。

### L6. 事件日志与存储适配器

- `EventLog`：`.dsh-cowork/events.jsonl` 原子追加，`seq` 项目内单调，崩溃后截断不完整的末行；`KvStore` 用现有 `atomic-json.ts`。
- `store/migration.ts` 登记新的 schema 版本；读到更高版本时拒绝写入。
- 测试用真实文件系统与临时目录，覆盖并发追加、截断恢复、版本拒绝。

### L7. 宿主适配器

- `SessionHost`：主题只经 `sessionController.create` 创建（AGENTS.md「Topic = native DSH session」）；`session/list` 冷恢复按 lab P2-a 探针的结论处理（冷会话 `running:false`，不据此判 silent_idle）；steer 注入；`recentToolCalls` 与审批信号按 P4 的结论接。
- `Ticker` / `Clock`：看门狗用 `ctx.interval` 与 storageDomain；需要 master 判断的定时用 `ctx.schedule`；唤醒宽限按 lab `watchdogTickMode`。
- `MergeHost`：按 P6 的结论接现有 isolation 域与合并锁。
- `PanelPublisher`：经宿主 webserver 推 SSE。
- 所有注册由 disposer 拥有，`tests/guards/dev-gate.test.mjs` 证明卸载无残留；`Config` 加显式开关 `superAgent`（默认关），见 D1。
- keyless E2E 新场景：导入计划 → 派发 → 上报 → 评审 → 合并；宿主重启后对账；审批挂起告警。`tests/e2e/**` 高敏感。

### L8. 工具注册与 KI-49

- 注册五个新工具（§4.4），参数与结果类型来自 `src/protocol/tools.ts`；失败带稳定错误码（`tool-model.ts`）。
- `TOOL_ACCESS` 套到全部工具入口；回归测试：子代理调 `cowork_project_init takeOver` 被拒。
- 按 D3 改写 `tool-schema-budget` 守卫与 KNOWN_ISSUES KI-49；preset 提示词加计划与上报的段落；`transcripts:record` 带决策记录。
- 证据：源码改动集 + `transcripts:check` + `test:e2e`。

### L9. 视觉回归通道

- 按 §4.7 建 `tests/visual/`（Playwright 配置、`harness/`、一个 `shell` spec 及其两平台基线）、截图输出目录的 `.gitignore`、门禁图两条 gate、`ci.yml` 新 job、`heavy.yml` 消费、`workflow.json` 标记、`docs/testing.md` 一行、`check:self-test` 反例。
- 其余 spec 随 L11、L12 迁入，各自带基线。
- 高敏感：合并前用户批准；按当时规则开一次 heavy 验证窗口。

### L10. 面板路由、SSE 与按需加载

- `src/panel/*-api.ts` 实现 lab `PanelRoutes` 的全部路由与 `cowork.plan.events` SSE；断线重连「先快照、再从 seq 续传」。
- 按 P2 结论实施 §4.8 的方案 A 或 B；构建大小守卫；`pack:check` 覆盖新产物路径。
- `test:host-smoke` 证明路由需要认证、未认证请求被拒。

### L11. 面板挂载 A：Cowork 面板

- 迁入计划（DAG / 列表 / 甘特 + 运行观测与详情条）、主题、项目记忆（含决策记录与项目级运行参数默认）、活动、统一收件箱（宽屏右侧一列）。新增依赖 `@xyflow/react`（版本随 lab）。
- `web/src/shared` 的导入改回 `src/client/ui/`；`cwl-*` 样式并入 `styles.ts`；遵守 [.agents/skills/client-ui-ux/references/](../../../.agents/skills/client-ui-ux/references/README.md)：颜色只走 `--cwk-*`、字重 ≤ 500、圆角只用规定档位。
- 视觉 spec 与基线；浏览器通道检查与覆盖率下限。开关 `superAgent` 关时旧面板不变。

### L12. 面板挂载 B：文档标签与工作室

- 右侧栏文档标签（阅读 / 编辑 / 源码，建议在阅读视图内显示）、批注层、CodeMirror 块内编辑、图表（预览 / 分栏 / 源码、双向定位）、画布（查看 / 编辑、按元素建议与合并、缩略图）、转为画布（新增 `@excalidraw/mermaid-to-excalidraw`，版本由 L2 定）。
- 左侧主区工作室按 P1 的结论挂载；P1 不通过时的落点写在决策记录里。
- 画布暗色继续用整体反相（lab 决策 D2 驳回了逐元素换色）。

### L13. 端到端验收

- 在 heavy Mac 上跑全部视觉 spec（darwin）与 CI 上的 `visual-linux`；真实宿主 keyless E2E 全部场景；`test:browser` 全量。
- 以 lab 的 ee194f02 场景为真实宿主验收脚本，写成 keyless E2E；live 评测按当时规则可选。
- 评审通过后跑一次 `gates record`，提交证据。

### L14. 切换、数据迁移与清理

- `superAgent` 默认改为开，再删去开关（Config 不留永久分支）。
- 按 D1 的结论迁移存量 `.dsh-cowork/` 数据（artifacts、requests、inbox.json），迁移可重复执行、可回读；删除被取代的模块、工具与守卫中的旧条目。
- 更新 `.agents/skills/client-ui-ux/references/cowork-ui.md`、`docs/routing.md`、`docs/glossary.md`、`.agents/skills/write-docs/references/plain-language.md`；迁回决策记录移到 `implemented/architecture/` 并改写为现在时。
- 证据：完整 `record`；`invariant-delta` 中被删除的不变量必须由新不变量取代并在决策记录里列出对应关系。

## 8. 每一步的执行协议

沿用当时的交付协议（V0.4 E1 起，V0.5、V0.6 的更新优先）。本计划只加以下几条：

1. PR 描述按 [pr-description](../../../.agents/skills/pr-description/SKILL.md)，另写明 lab 来源标签与路径、与冻结标签的逐文件差异摘要。
2. 迁入代码的 PR 不夹带行为改动；发现 lab 的 bug，先在 PR 里加会变红的用例，再修，并在描述里单列。
3. 改界面的 PR 列出新增与更新的基线路径；评审看 diff 图，不只看通过与否。
4. 每步合并当天，在 lab 对应文件头加指向本仓库的注释（§4.1）。
5. 遗留问题当步解决；解决不了的登记 KNOWN_ISSUES，归属写到 L 步骤或「V0.7 之后」。

## 9. 最终检查集

L14 合并后在 heavy Mac 上运行并记录：

```sh
npm run gates -- record
npm run verify:evidence
npm run verify:release
npm run check
npm run check:self-test
npm run invariant-delta -- --base <V0.7 起点>
npm run change-scope -- --base <verified-base>
```

并确认：

- 视觉通道两平台全部通过，基线数量不少于 lab 冻结时；
- 工具数与字节在 D3 定下的上限内，transcripts 与决策记录一致；
- 首屏包 ≤ 4 MB（或方案 B / KI 已登记）；
- lab 冻结标签之后，lab 里已迁入的文件没有新的提交。

缺失宿主、Chromium 或任何阻塞通道时写 `blocked`，不写通过。

## 10. 失败模式与处理

- **迁入后门禁大面积变红**：L0 已在 lab 里预先跑覆盖率、复杂度与导出检查；仍有红项时在 lab 改、移动冻结标签，而不是在本仓库加例外。
- **lab 与本仓库两边同时改同一模块**：§4.1 的单一归宿规则；评审发现 lab 在冻结后改了已迁入文件即退回。
- **视觉基线在 CI 环境不稳定**：固定容器镜像与字体；不稳定时找状态依赖（动画、时钟、字体加载），不调大阈值、不加重试（[testing.md 的 flake 政策](../../testing.md#flake-policy)）。
- **基线累积使仓库变慢**：只在有意改界面时更新基线，一次 PR 只重写相关 spec；仍不够时再评估 LFS 或把 linux 基线移到 CI artifact 缓存，需用户决定。
- **宿主扩展点不够（P1–P6 不通过）**：不改宿主；在决策记录里写替代落点，登记 KI，向用户说明缺什么。
- **新旧路径并存期间行为冲突**：开关关闭时新层不注册任何工具、定时器与路由；守卫断言这一点。
- **数据迁移损坏用户数据**：迁移前备份到 `.dsh-cowork/backup/<version>/`；迁移幂等；失败时保持旧版本可读。

## 11. 风险与回滚

- **规模**：约 1.2 万行核心与协议、1 万行界面、9 千行用例、312 张基线（lab @ `f1e8c2b`）；拆成 15 个 PR 后每个仍可能超出单会话上下文。按当时的轮换规则换会话，L4、L11、L12 可按模块再拆提交，不再拆 PR。
- **仓库体积**：基线约 25 MB，每次界面改动都会累积；按 D4 不用 LFS，靠「只提交当前基线、证据截图留本地、只在有意改界面时更新」控制。
- **每步可独立回滚**：L3–L13 都在开关后面，revert 不影响旧界面；L14 是唯一的切换点，回滚 = 恢复开关并保留迁移备份。
- **依赖增加**：`@xyflow/react`、`@excalidraw/mermaid-to-excalidraw`、`@playwright/test` 三个；每个在 PR 里写明它替代了多少自写代码（AGENTS.md「Prefer owned or maintained code」）。
- **重估触发**：任一步的门禁连续两种证据形态都不过；探针 P1–P6 中两项以上不通过；或 V0.5、V0.6 的出口迟迟不成立。出现时先改本计划再继续。

## 12. 明确假设与待定事项

假设：

- lab 冻结时协议为 2.0.0（D2 改名后），e2e 全绿，darwin 与 linux 基线齐全。
- 本仓库 Excalidraw 0.18.1、React 18.3.1、TypeScript ^5.9、esbuild 0.28.2 与 lab 一致；L2 可能改变 Excalidraw 版本。
- heavy Mac 具备 `dsh`、Chromium；托管 CI 可以拉取 Playwright 容器镜像。
- 本计划不发版；L14 之后是否发 0.3.0 另行决定。

决定点（2026-12-06）：

| 编号 | 问题 | 结论 |
|---|---|---|
| D1 | 新层与现有收件箱、artifact、路由、活动是替换还是长期并存 | **已定**：先并存在 `superAgent` 开关后，L14 替换并迁移数据 |
| D2 | 术语冲突（work item / plan / inbox）是否在 lab 冻结前改名，协议升 2.0.0 | **已定**：在 lab 冻结前改名；文档统一叫 `document`，checkout 保留 `work item checkout` |
| D3 | KI-49 工具数规则怎么改 | **已定**：改成数量与字节两条实测上限（L8），L14 退役被取代的旧工具后收紧上限 |
| D4 | 截图基线是否用 Git LFS | **已定**：不用 LFS；后续优先在本地工作，e2e 证据截图只留本地（§4.7） |
| D5 | lab 的模拟宿主壳与内存适配器能否作为测试夹具进入 `tests/visual/harness/` | **已定**：保留，只在测试中加载 |
| D6 | L1 暗色 bug 是否不等 V0.5、V0.6，现在单独修 | **已定**：现在修；已随本计划在 [PR #143](https://github.com/leigangzhang/dsh-cowork/pull/143) 交付 |
