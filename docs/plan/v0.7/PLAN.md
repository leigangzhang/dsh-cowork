# dsh-cowork PLAN-V0.7：Super-Agent 从 lab 迁回

- 文档状态：V0.7，产品迁回计划；2026-12-06 初稿；2026-12-12 用户定截图基线与探针安排；2026-12-13 按 V0.6 §7 X2 修订（§11 记录重估）
- 日期：2026-12-06（初稿）；2026-12-13（修订）
- 关系：产品范围仍由 [PLAN-V0.2](../v0.2/PLAN.md) 拥有，本计划在其上新增「计划 › Feature › 任务」调度层与新面板；验证契约由 [PLAN-V0.3](../v0.3/PLAN.md) 拥有；交付协议、门禁图与并行规则由 [PLAN-V0.4](../v0.4/PLAN.md) 拥有；V0.5 已交付；V0.6 的 X2 即本修订，[PLAN-V0.6](../v0.6/PLAN.md) 的 X3 验收合并后 V0.6 才交付（开工条件见 §6.1）。本文件只拥有迁回的范围、拆分、顺序、验收与迁回期间的临时规则
- 来源：原型仓库 `leigangzhang/dsh-cowork-lab`（本机 `~/Workspace/dsh-cowork-lab`）的 `freeze/v0.7` 标签（提交 `ad1531a`，协议 `2.0.0`，2026-12-13）；lab 交接文档 `docs/handoff/P0.md`–`P8.md`、`probes.md`、`migration.md`、`merge-interface.md`、`exports.md`、`antigravity.md`；本仓库 `main` @ `6395959`（X2 修订时的基线）
- 执行方式：L0–L14（L11、L12 各分 a/b），每步一个会话、一个 `agent/v07-l<N>-<slug>` 分支和一个 PR；按 §6 的波次执行。L1 已随本计划在 [PR #143](https://github.com/leigangzhang/dsh-cowork/pull/143) 中交付

## 1. 决策与优先级

- **迁回的是定稿，不是原型。** lab 的协议（`src/protocol/`）与核心（`src/core/`、`src/ports/`）按正式质量写成，原样迁入；原型壳（`web/src/host/`）、内存适配器（`src/adapters/memory/`）与演示种子不进产品代码。它们中能复用的部分只作为测试夹具进入 `tests/`（§4.6，决定点 D5）。
- **一次走完本仓库的完整流程。** lab 不跑的门禁在这里全部生效：`check`、`check:self-test`、100% 行覆盖、`fallow:health` / `fallow:audit` 零新增、导出基线、`noUnused*`、架构方向守卫、不变量目录、`invariant-delta`、transcripts、heavy 与 `gate-artifact`。不申请豁免；过不了按 [AGENTS.md](../../../AGENTS.md)「Closing the gate」报告，不绕过。
- **能在 lab 里便宜做完的整改已经在 V0.6 X1 做完。** 覆盖率、复杂度、导出私有化、术语改名与端口合并已在 lab 完成；本计划只按 §6.1 核对出口，并承接 `docs/handoff/exports.md` 的消费者清单。
- **新旧并存，最后切换。** 新调度层与新面板先在显式 `Config` 开关后面落地，旧界面与旧数据路径照常工作；验收通过后由 L14 一次切换默认值、迁移存量数据并删除被取代的模块（D1）。
- **协议冻结跟随迁回。** lab 已在 X1 打 `freeze/v0.7` 标签；已迁入的模块下一次修改只在本仓库发生，lab 不再改这些文件（§4.1）。
- **宿主探针已提前完成。** 2026-12-12 用户决定把 P1–P6 从 L0 提前；结论见 lab `docs/handoff/probes.md`。P1、P2、P5、P6 不通过，替代落点写进 L7、L10、L12a、L12b，本修订即 §11 的重估结果。
- **不放宽任何既有契约。** 现有不变量、严重度规则、evidence-only 规则、负向控制与复现语义不变；新增行为以新增不变量与旅程表达。
- 高敏感路径与合并前批准沿用 [PLAN-V0.4 §1](../v0.4/PLAN.md#1-决策与优先级)；[AGENTS.md](../../../AGENTS.md) 的自动合并例外不覆盖 `agent/v07-*` 分支。
- 本计划不包含：lab 的 P9 及之后的新功能（`freeze/v0.7` 已含 P8）；宿主源码改动（只读、只用公开扩展点）；发版（发版另行决定，见 §12）。

## 2. 总目标

把 lab 里已定稿的 Super-Agent 带进插件，并让它在真实宿主里按 lab 的同一组验收工作：

1. 协议 `2.0.0` 与核心逻辑迁入 `src/`，通过本仓库全部静态、覆盖率、复杂度与架构门禁。
2. 宿主适配器把端口接到真实 DSH：`sessionController`、事件日志落盘、看门狗定时器、审批信号、git 合并、面板 SSE。
3. 五个新工具在 29 个工具的基线上注册进宿主，KI-49 的工具数规则按 §4.4 调整（L8 后 34 个）。
4. 面板挂进宿主：右侧 Cowork 面板（计划的 DAG / 列表 / 甘特、主题页与收件箱、项目记忆、活动）、右侧栏文档标签与批注、全局主区工作室。
5. 视觉回归成为正式通道：lab 的 Playwright 脚本进入本仓库，darwin 基线只留在本地、不入 git，在 heavy 上阻塞运行（§4.7）。
6. 首屏按需加载：Excalidraw、React Flow、CodeMirror、图表渲染不进首屏包；按 P2 的结论用 CJS closure chunk（§4.8）。
7. 顺带清掉迁回路径上的两件遗留：`theme.ts` 暗色兜底选择器 bug（L1）与 Excalidraw 依赖告警（L2 先调研再定）。

### 2.1 基线与目标

| 指标 | 基线 | V0.7 目标 | 度量来源 |
|---|---|---|---|
| lab 规则与核心用例 | `freeze/v0.7`：1143 / 1143（`tests/rules` + `tests/core`，138 个文件），另有 ee194f02 场景 1 条（L13） | 迁入后同一组期望值全部通过，条数不减 | `npm test` |
| 迁入模块的行覆盖 | lab：`src/core`、`src/protocol` 100% | 每个 owner 为 `unit` 的文件 100%，`coverage-debt.json` 仍为空 | `test:coverage` |
| 迁入代码的复杂度新增项 | lab：超阈值 0 | `fallow:audit` 引入 0、恶化 0 | `code-health` job |
| e2e 与截图 | `freeze/v0.7`：299 个 e2e 用例；216 张基线（darwin，约 23 MB，只在本地，不入 git） | 同一组脚本在本仓库全部通过；每个界面每种状态亮 / 暗 × 宽 / 窄齐全（darwin） | `visual`（darwin） |
| 首屏 `client.js` | 本仓库 15.9 MB（单文件 cjs）；lab 拆包后 `web/dist/app.js` 4.1 MB | ≤ 4 MB，重型引擎按需加载；超出时按 §4.8 与 §12 D10 | 构建产物大小守卫 |
| 每 cowork 会话的工具定义 | 29 个，21433 B | L8 后 34 个，字节取实测并写入守卫；L14 退役旧工具后回落 | `tool-schema-budget` 守卫 |
| 每步完整录制次数 | 沿用 V0.4 | ≤ 2；无代码返工时为 1 | 交付台账 |

## 3. 总体完成标准

### G1. 前置满足

- §6.1 表中的条件全部成立；lab `freeze/v0.7` 存在，冻结时 lab 的 `npm run check` 1144 / 1144 与 `npm run e2e` 299 / 299 全绿。

### G2. 协议与核心原样落地

- `src/protocol/` 与 lab 冻结标签逐文件对比只有 §4.2 允许的差异（路径前缀、JSDoc 补全、只被测试使用的导出私有化）；`PROTOCOL_VERSION` 保持 `2.0.0`。
- lab `tests/rules/*`、`tests/core/*` 的期望值原样保留；转写为 `.test.mjs` 只改语法与导入路径。

### G3. 架构与门禁

- 新目录进入 `tests/guards/architecture.test.mjs` 的层次表，并各有一个合成反例；`check`、`check:self-test`、`typecheck`、`fallow:*`、导出基线全绿。
- 每个新 `src/**` 文件属于一个旅程；新增不变量各有检查与负向控制。

### G4. 真实宿主

- keyless E2E 覆盖：导入计划 → 派发到主题 → 主题上报 → 评审 → 合并；看门狗在宿主睡眠 / 重启后不误判；收件箱决定回到主题。
- `test:host-smoke` 证明新工具、路由、定时器的注册都由 disposer 拥有，卸载后无残留。

### G5. 面板与视觉

- `visual`（darwin，heavy）阻塞；浏览器覆盖率下限为新 TSX 补齐；截图基线只在本地、不入 git，不设 `visual-linux`。
- 首屏包大小守卫生效。

### G6. 切换与清理

- 默认值切到新界面；存量 `.dsh-cowork/` 数据经 `store/migration.ts` 升级且可回读；被取代的模块、工具与文档删除或标为历史；L14 退役旧工具后工具数回落；决策记录落地到 `implemented/`。

## 4. 契约设计

### 4.1 lab 冻结与单一归宿

- X1 已在 lab 打标签 `freeze/v0.7`（提交 `ad1531a`，协议 `2.0.0`，2026-12-13）。迁回期间以该标签为唯一来源；L3–L13 的 PR 描述写明来源标签与 lab 路径。
- 冻结后：已迁入的模块只在本仓库修改；lab 的同名文件在该步合并当天加一行头注释指向本仓库路径，不再修改。尚未迁入的模块在 lab 仍可修 bug，修后移动冻结标签并在下一步 PR 中写明增量。
- 协议版本：X1 已把术语改名与 `2.0.0` 做完；迁回过程只改路径与 JSDoc，不改形状，版本不动。

### 4.2 目录映射与层次

本仓库的层次规则见 [architecture.test.mjs](../../../tests/guards/architecture.test.mjs)。lab 代码按依赖方向落位：

| lab | 本仓库 | 层 | 说明 |
|---|---|---|---|
| `src/protocol/*.ts` | `src/protocol/*.ts` | 契约叶子 | 浏览器包与各层可导入；登记 `CONTRACT_MODULES`（按目录），不依赖 Node / DOM |
| `src/ports/index.ts` | `src/domains/plan/ports.ts`（单文件） | domain | X1 已把 lab 的 9 个端口文件合并为一个；端口只是类型 |
| `src/core/` 计划、调度、看门狗等 | `src/domains/plan/**` | domain | 纯函数与事件投影；只导入其他 domain 与纯叶子 |
| `src/core/` 工作项、批注、图表、画布、工作室、决策记录 | `src/domains/document/**`（名称随 D2） | domain | 与现有 `src/domains/artifact/` 的关系由 D1 定 |
| 事件日志、KV（lab 内存实现） | `src/store/plan-events.ts`、`src/store/plan-kv.ts` | store | 原子追加 `.dsh-cowork/events.jsonl`；schema 版本进 `store/migration.ts` |
| 宿主端口实现（lab 无） | `src/platform/plan-host.ts` 等 | platform | `sessionController`、`ctx.interval`、审批信号、git、SSE |
| 工具入口 | `src/tools/plan.ts`、`src/tools/task.ts`、`src/tools/document.ts` | tools | 经 `src/app/tools.ts` 注册，disposer 拥有 |
| 面板路由与 SSE | `src/panel/plan-api.ts`、`src/panel/document-api.ts` | panel | 实现 `PanelRoutes`；SSE 事件名 `cowork.plan.events` |
| `web/src/panel/**` | `src/client/plan/**`、`src/client/document/**`、`src/client/studio/**` | client | 只导入契约与 `src/client/ui/` |
| `web/src/shared/**` | 不迁 | — | 它与本仓库 `src/client/ui/`、`theme.ts` 重复；迁回时改回直接导入，丢弃 lab 副本 |
| `web/src/kit/kit-styles.ts` 的 `cwl-*` | 并入 `src/client/ui/styles.ts` | client | 与 `cwk-*` 合并，去掉重复规则 |
| `skills/decision-record/` | `cordis.patch.yml` 声明的插件 skills | 插件资源 | 与 `.agents/notes/` 的模板测试一起迁 |
| `tests/rules/*`、`tests/core/*`（138 个文件，1143 条） | `tests/domains/plan/*.test.mjs` 等 | unit | 只改语法与导入；期望值不变 |
| `e2e/*.spec.ts` | `tests/visual/**` | visual | spec 迁移；`__screenshots__/` 只在本地，不入 git（§4.7） |

新增目录在 `tests/guards/architecture.test.mjs` 登记时，每条新规则同时加一个会被拒绝的合成坏图（高敏感，用户批准）。

### 4.3 术语对齐

D2 已定并在 X1 完成：lab 已改名，协议 `2.0.0`。下表保留为迁回时的词义对照：

| lab 的词 | 本仓库已有含义 | 冲突 | 迁回后的用法 |
|---|---|---|---|
| work item（工作项：Markdown / 图表 / 画布文档） | `work item` = 主题的隔离 checkout（`cowork_work_item_create`）；界面上「工作项」又指 artifact 文档 | 同词两义，本仓库内部已有漂移 | 文档统一叫 `document`（界面仍叫「工作项」），checkout 保持 `work item checkout`；lab 已把 `WorkItem*` 类型与 `cowork_work_item` 工具改名 |
| plan（计划 › Feature › 任务） | `plan request`：请用户批准一份计划文件 | 同词两义 | lab 的计划保留 `plan`；`plan request` 在 glossary 里改称「计划文件审批」并互相链接 |
| inbox（统一收件箱） | `inbox` = 旧 master 收件箱；`request inbox` = 右侧请求收件箱 | 三个收件箱 | lab 收件箱取代 `request inbox`（D1），并入主题页；旧 `inbox.json` 在 L14 迁移后删除 |

### 4.4 工具与 KI-49

- 新工具五个：`cowork_plan`、`cowork_plan_submit`、`cowork_task_report`、`cowork_message`、`cowork_document`（D2 已在 lab 改名）。基线是 29 个 / 21433 B；L8 后为 34 个。
- 门禁表 `TOOL_ACCESS` 同时套到现有 29 个工具的入口：子代理（`delegationDepth ≥ 1`）只能调 `cowork_plan_submit`。这堵住「子代理经 `cowork_project_init takeOver` 抢走 master」的已知漏洞，单列为 L8 的一项并带回归测试（R3，`INV-COST-1`）。
- KI-49 现状：守卫固定 29 个工具、21433 B（2026-12-09 更新）。L8 改为「34 个 + 实测字节」两条上限，每次新增仍要显式提高并写理由；提高预算须用户批准。L14 退役被新层取代的旧工具（候选：`cowork_request_plan`、`cowork_decision_propose`、`cowork_topic_report` 中与 `cowork_task_report` 重叠的部分），切换后数量回落并收紧上限。KI-49 行改写为数量与字节两条上限、实测数字与重估条件。
- 工具定义变化会改变 transcripts：`transcripts:record --decision <迁回决策记录> --reason ...`，决策记录引用 INV-COST-1。

### 4.5 测试转写与不变量

- 转写：用 Node 自带的 `module.stripTypeScriptTypes` 把 `.test.ts` 转成 `.test.mjs`，再把导入改到本仓库路径；转写脚本放在会话的临时目录，不入库（入库的 `tools/*.mjs` 都要有归属）。转写前后逐文件比对 `it` / `test` 名称与期望值（1143 条，138 个文件）；导入 `web/src` 的用例随对应面板步骤迁入。
- 规则用例迁入 `tests/domains/plan/`、`tests/domains/document/`；端口实现的测试在 `tests/platform/`、`tests/store/`，用真实 git 与临时目录。
- 旅程：新增 `J-PLAN`（导入或规划 → 调度 → 上报 → 评审 → 合并）、`J-WATCH`（看门狗、对账、睡眠与重启）、`J-DOC`（文档批注、附件、建议、图表与画布、工作室）。每个新 `src/**` 文件归一个旅程。
- 不变量：每个旅程至少一条 `high`（调度不越过依赖与人工门；租约丢失必回收；建议不覆盖用户改动），检查用 `unit` + `mutation` 控制，真实宿主部分加 keyless E2E + `fault` 控制。`invariant-delta` 只允许新增。
- 变异范围：迁入的 domain 自动进入 `mutation` 门禁；新增不变量的 `unit` 检查同时受 `mutation` 门禁约束（V0.6 M2 / M3 已把 owner 文件上的按改动运行改为阻断）。

### 4.6 视觉回归的运行方式

lab 的 e2e 在模拟宿主壳里驱动面板。本仓库保留两层，各自回答不同的问题：

1. **组件层视觉通道（`visual`）**：lab 的 Playwright 脚本迁入 `tests/visual/`，驱动对象换成本仓库构建出的面板包；宿主外壳与数据来自测试夹具 `tests/visual/harness/`（由 lab 的 `host-sim.ts` 与内存适配器改写，只在测试中加载，决定点 D5）。它证明「迁回后外观与交互和 lab 定稿一致」。
2. **真实宿主层（现有 `test:browser`）**：在 `tests/browser/scenarios/` 新增计划、文档、工作室的 DOM / ARIA / HTTP 检查与 TSX 覆盖率，不做像素比对。它证明「挂进宿主后能用」。

截图以组件层为准；真实宿主的截图只作为评审附件。

设计稿与偏差清单：lab 的 `design/`、`visual/` 与设计稿图片不迁入。界面验收按 lab `docs/handoff/antigravity.md` §4.1 的例外表 E1–E20 逐项对照：例外只放过表里写明的数值、位置或项目，格式、颜色、字号、布局仍按表外规则一致；该表只作验收说明，不复制成新阈值。新增或扩大偏差须用户同意。

### 4.7 截图基线与 heavy

| 项 | 规则 |
|---|---|
| 依赖 | 新增 `@playwright/test`，版本与现有 `playwright` 1.65.1 一致 |
| 存放 | 本地目录（L9 定具体路径），模板沿用 `tests/visual/__screenshots__/<spec>/<arg>-darwin.png` 与 `maxDiffPixelRatio: 0.002` |
| 存储 | 不入 git，也不用 LFS（D4，2026-12-12 用户定）。只保留当前基线；实际截图、差异图与过期截图只留本地 |
| darwin | `visual` gate 进入门禁图的 `heavy` 与 `record` 聚合，在 self-hosted heavy Mac 上阻塞运行 |
| linux | 不设 `visual-linux`，不新增 CI 视觉 job（D4） |
| 同步 | 两台 Mac 用同一套本地基线目录同步（lab 现用 `npm run shots`）；L9 定本仓库的命令与目录 |
| 生成 | darwin 基线在 heavy Mac 上 `--update-snapshots` 生成；不接受云端生成的基线 |
| 更新 | 只有有意的界面改动才更新基线；PR 描述列出改动的基线路径、原因与 compare 图；评审逐张看 diff |
| 负向控制 | `check:self-test` 加一个合成像素偏移的反例，证明比对会变红 |
| 登记 | `tools/gates/graph.mjs`、`tools/workflow.json` 的 `src/client/**` surface 加 `gates:heavy/visual`；`docs/testing.md` 的分层表加一行；`heavy.yml` 如按门禁图执行则不改 CI |

这一步改 `tools/**`、`docs/testing.md` 与可能的 `heavy.yml`，属于高敏感，单独成 PR（L9），合并前要用户批准。

### 4.8 前端按需加载

- 现状：`scripts/build/build-client.mjs` 输出单个 cjs `lib/client.js`（15.9 MB）。lab 已改成 ESM + `splitting`，冻结时首屏 `web/dist/app.js` 4.1 MB。
- P2 结论：加载器执行 classic script，只接受 CJS closure factory；ESM 入口不行，chunk 只认 `client.<name>.js`，用 `require.async` 加载；宿主 asset 路由不下发 woff2，全量 13 MB 超 6 MiB 预算。
- 方案 A'（采用）：保留 CJS closure factory，把每个重型引擎做成 `client.<name>.js` chunk，主 bundle 用 `require.async` 加载；每个 chunk `external: react`，共享宿主单例。esbuild 不支持 CJS 的 `splitting`，构建改用 rolldown / tsdown 或手写多入口 + 相同 banner/footer。L10 先用一个人造 chunk 验证加载、注册、materialize 与 HMR。
- 方案 B（不作为默认）：重型引擎自带 React 并自建 root，经插件 HTTP 路由按绝对 URL `import()`。它拿不到宿主 cordis / store / theme，需一次真实挂载试验；不成立时不采用。
- 方案 C（退路）：保持单文件，在 KNOWN_ISSUES 登记并给出重估条件。首屏维持 15 MB 级；只在 A' 的构建成本不可接受时用。
- 字体：三个选项之一——只带拉丁字体（约 0.4 MB）、对 Xiaolai 做子集化（体积需实测）、放宽 `pack:check` 预算（要评审）。默认只带拉丁字体，画布中文用手写体之外的回退；是否保留 Xiaolai 待用户确认（§12 D9）。全量 13 MB 与 6 MiB packed 预算不可兼得；宿主 asset 白名单扩展不在 V0.7。
- 守卫：`tests/guards/client-bundle-size.test.mjs` 把首屏入口上限定在 4 MB，超出即红。lab 的 4.1 MB 是 `web/dist/app.js` 的观测值；L10 按 A' 拆后实测入口，若仍超 4 MB，按 §11 重估并登记 KI，提高上限须用户批准（§12 D10）。

### 4.9 依赖告警

lab 的 12 个告警全部来自 `@excalidraw/excalidraw` 0.18.1 自带的 `mermaid-to-excalidraw` 2.2.2 与 lab 新增的 3.6.0（nanoid、lodash-es、chevrotain 一组、langium、@mermaid-js/parser、katex、mermaid）。按用户决定（2026-12-06）：先调研，再定是否随本仓库一起换 Excalidraw 版本。L2 回答四个问题并写进迁回决策记录：本仓库届时的 Excalidraw 版本与 `npm audit` 结果（现已在用 0.18.1，告警可能已经存在）；上游是否已发布修复版本、升级是否改我们用的 API（`Excalidraw`、`serializeAsJSON`、场景元素字段、暗色滤镜）；`mermaid-to-excalidraw` 是否有匹配新版本且子图解析可用的版本；这些代码是否接触外部输入（目前只渲染本地文档）。

可能的结论：插入 L2b「升级 Excalidraw」（在 L12b 之前，单独 PR）；或接受现状并登记 KI（写明重估条件）。不使用 `overrides` 强升间接依赖，除非调研证明上游长期不修且该版本已在同组合上测过。

## 5. 步骤总表

产物与检查见 §7 各步。

| 步骤 | 主题 | 敏感 | 依赖 |
|---|---|---|---|
| L0 | 前置核对、宿主探针结论与迁回决策记录 | 否 | V0.6 出口 |
| L1 | 暗色兜底选择器 bug（已交付） | 否 | 已交付 |
| L2 | 依赖告警调研 | 否 | L0 |
| L2b | 升级 Excalidraw（可选，L2 决定） | 否 | L2 |
| L3 | 协议 `2.0.0` 迁入 | 是（守卫） | L0 |
| L4 | 核心 A：计划、调度与看门狗 | 否 | L3 |
| L5 | 核心 B：文档、批注、工作室、决策记录 | 否 | L3 |
| L6 | 事件日志、存储与批注附件 | 否 | L4 |
| L7 | 宿主适配器与合并适配 | 是（`tests/e2e`） | L4、L5、L6 |
| L8 | 工具注册与 KI-49 | 是（守卫） | L7 |
| L9 | 视觉回归通道（darwin） | 是（门禁图） | L3 |
| L10 | 面板路由、SSE、附件与按需加载 | 是（守卫） | L7、L0（P2） |
| L11a | 面板挂载 A1：计划三视图 | 否 | L9、L10 |
| L11b | 面板挂载 A2：主题、记忆、活动 | 否 | L11a |
| L12a | 面板挂载 B1：文档与批注 | 否 | L11b |
| L12b | 面板挂载 B2：图表、画布、工作室 | 否 | L12a；L2b（如有） |
| L13 | 端到端验收 | 是（`tests/e2e`） | L8、L12b |
| L14 | 切换、数据迁移与清理 | 是（守卫） | L13 |

## 6. 调度 DAG

### 6.1 前置依赖（V0.6 出口）

V0.6 的 S1–S2、T1–T6、M1–M7、X0–X1 已完成，X2 随本修订，X3 在其后。下表是 V0.7 的开工门槛；L0 与 V0.6 X3 各核对一次，不成立的条件写进 §12 并停下问用户。

| 条件 | 来自 | 为什么 V0.7 需要 |
|---|---|---|
| V0.6 的最后一个 PR（X3）已合并，`main` 绿，降载开关处于正常位置 | V0.6 | V0.7 剩下的 16 个步骤都要在完整门禁下走；不在开关切换期间开工 |
| X1 的 `freeze/v0.7` 标签存在（`ad1531a`，协议 `2.0.0`，2026-12-13），冻结时 lab `check` 1144 / 1144、`e2e` 299 / 299 全绿 | V0.6 X1 | 迁回的唯一来源与期望值基线 |
| T2 合并锁、T6 合并到 main、T4 能力表已合并 | V0.6 | L7 的 `MergeHost` 复用合并锁与合并路径；L8 在能力表上加工具 |
| `mutation` 门禁在门禁图中（`pr`、`record`、`heavy` 阻断） | V0.6 M2 / M3 | §4.5 的变异范围与 §9 的 `test:mutation` 有执行点 |
| KI-95 已有书面计划（取得第二个宿主版本的方式与时间点） | V0.6 X2 | L13 的真实宿主验收要写清覆盖了哪个宿主版本 |
| 门禁图、`workflow.json`、`gate-artifact` 的接口与 Agent 调度规则在 V0.6 后稳定 | V0.6 | L9 往门禁图加 `visual`；§6.2 的波次按当时团队规则执行 |

L0 于 2026-12-13 逐条核对，六条全部成立；命令、结果与 PR 号见 [L0_PREREQ_HANDOFF.md](./handoff/L0_PREREQ_HANDOFF.md)。

KI-91 已在 V0.5 C3 关闭，不再作为条件；KI-94 转为 L3 的补记项（首个自动路径 core-only PR 的 push→gate-artifact 时长），不阻塞开工。

不依赖 V0.6 出口、已经完成的：L0 的宿主探针（2026-12-12 提前做完）与 L1（PR #143）。

注意区分两种「调度」：V0.6 的 Agent 调度是开发本仓库时用的流程；V0.7 迁入的调度器是插件给用户的功能。两者不共享代码，`AGENTS.md`「No multi-orchestrator」继续适用。

### 6.2 依赖图与波次

```mermaid
flowchart LR
  pre[V0.6 出口] --> L0
  L1
  L0 --> L2 --> L2b[L2b 可选]
  L0 --> L3
  L3 --> L4 --> L6 --> L7
  L3 --> L5 --> L7
  L3 --> L9
  L7 --> L8
  L7 --> L10
  L9 --> L11a
  L10 --> L11a
  L11a --> L11b --> L12a --> L12b
  L2b -.-> L12b
  L8 --> L13
  L12b --> L13 --> L14
```

| 波次 | 步骤 | 合并顺序 | 理由 |
|---|---|---|---|
| V1 | L0 | — | L1 已交付；L0 只写决策记录与登记探针结论 |
| V2 | L2 ‖ L3 | L2 → L3 | L2 只写文档 |
| V3 | L4 ‖ L5 ‖ L9 | L9 → L5 → L4 | 文件所有权不相交；L9 高敏感需批准，先合；L4 最大，最后合 |
| V4 | L6 → L7 | 串行 | L7 需要真实宿主，独占 heavy |
| V5 | L8 ‖ L10 | L8 → L10 | L8 改守卫与 transcripts，先合 |
| V6 | L11a → L11b → L12a → L12b | 串行 | 都改 `src/client/**` 与基线；界面规模约为原估计两倍，拆成四步；L2b（如有）在 L12b 前合并 |
| V7 | L13 → L14 | 串行 | 验收后才切换 |

并行规则、worktree 与后合并者的处理沿用当时的交付协议（[agent-teams.md 的共同规则](../../agent-teams.md#rules-that-hold-in-every-mode) 及 V0.6 的更新）；任何波次都可以退化为串行。

### 6.3 文件所有权

共享登记文件（`package.json`、`package-lock.json`、`docs/README.md`、`docs/KNOWN_ISSUES.md`、`docs/glossary.md`、`tests/acceptance/journeys.json`、`tests/acceptance/invariants.json`、`tools/coverage-map.json`、`tools/export-baseline.json`、`src/client/index.tsx`）允许并行追加，由后合并者解决冲突。

| 步骤 | 主要路径 |
|---|---|
| L2b | `package.json`、`package-lock.json`、现有画布查看器、`tests/browser/**` |
| L3 | `src/protocol/**`、`tests/guards/architecture.test.mjs`、`docs/plan/v0.7/design/super-agent/**` |
| L4 | `src/domains/plan/**`、`tests/domains/plan/**` |
| L5 | `src/domains/document/**`、`tests/domains/document/**` |
| L6 | `src/store/plan-*.ts`（含附件落盘与清理）、`src/store/migration.ts`、`tests/store/plan-*` |
| L7 | `src/platform/plan-*.ts`、`src/domains/isolation/{merge-lock,merge-main}.ts`、`src/tools/isolation.ts`、`src/app/apply.ts`、`src/app/config.ts`、`tests/platform/plan-*`、`tests/e2e/**`（新场景） |
| L8 | `src/tools/{plan,task,document}.ts`、`src/app/tools.ts`、`src/platform/tool-model.ts`、`tests/guards/tool-schema-budget.test.mjs`、`tests/acceptance/transcripts/**`、`src/platform/presets.ts` |
| L9 | `tests/visual/**`（基线不入 git）、`.gitignore`、`tools/gates/**`、`tools/workflow.json`、`docs/testing.md`、`.github/workflows/heavy.yml`（如需） |
| L10 | `src/panel/{plan,document}-*.ts`、`scripts/build/build-client.mjs`、`scripts/release/pack-check.mjs`、`tests/guards/client-bundle-size.test.mjs`、`src/client/**`（批注失败展示与重试、错误文案、断线降级）及对应 `tests/browser` 场景 |
| L11a | `src/client/plan/**`（计划三视图）、`src/client/ui/styles.ts`、`tests/visual/` 对应 spec 与本地基线、`tests/browser/scenarios/plan-*` |
| L11b | `src/client/plan/**`（主题、记忆、活动）、`tests/visual/` 对应 spec 与本地基线、`tests/browser/scenarios/topic-*` |
| L12a | `src/client/document/**`、`src/client/ui/**`、`tests/visual/` 对应 spec 与本地基线、`tests/browser/scenarios/document-*` |
| L12b | `src/client/studio/**`、`src/client/document/**`（图表、画布）、`src/client/index.tsx`、`tests/visual/` 对应 spec 与本地基线、`tests/browser/scenarios/{studio,document}-*` |
| L14 | `src/tools/**`、`tests/guards/**`、被取代的 `src/domains/artifact/**`、`src/store/{inbox,request-store}.ts` 等（按 D1）、`src/store/migration.ts`、`.agents/skills/client-ui-write/references/cowork-ui.md`、`docs/subsystems/routing.md`、`docs/glossary.md`、`.agents/notes/**` |

## 7. 分步计划

### L0. 前置核对、宿主探针结论与迁回决策记录

不改本仓库产品代码。三部分：

1. **前置核对**：逐条确认 §6.1；不成立的条件写进本计划 §12 并停下问用户。
2. **宿主探针**：已在 2026-12-12 提前完成（用户决定），只读宿主源码与公开扩展点，不改宿主。结论以 lab `docs/handoff/probes.md` 为准；下表是结论与落点，L7、L10、L12a、L12b 按它实现。probes.md §10 的未核实项在对应步骤用实测补齐，不重跑已完成的静态读码。

| 编号 | 问题 | 结论 | 影响 | 替代落点 |
|---|---|---|---|---|
| P1 | 主区有没有可注册的 Chat / Cowork 标签槽；没有时工作室放哪 | **不通过**：单个面板，没有全局标签槽；可注册 `main` 与 `sidebar.panellist`，或用会话级 `conversation.view` | L12b | 工作室挂全局主面板 `main` 与 `sidebar.panellist`（默认，§12 D8）；精确的 Chat / Cowork 标签条需宿主改动，V0.7 不做，登记 KI |
| P2 | 加载器能否加载 ESM 入口与相对 chunk；Excalidraw 字体能否经插件资源路由下发 | **不通过**：只接受 classic script 与 CJS closure factory，chunk 只认 `client.<name>.js`；字体 woff2 被 package asset 路由 404，全量 13 MB 超 6 MiB 预算 | L10、L12b | §4.8 方案 A'（CJS chunk）；字体默认只带拉丁字体（§12 D9） |
| P3 | 内嵌 Chromium 是否支持 CSS Custom Highlight 与容器查询 | **通过**：Chromium 152；Custom Highlight 自 105、容器查询自 106 | L11a、L12a | 无 |
| P4 | 能否订阅审批事件并读到最近的工具调用 | **通过**：事件可订阅；`recentToolCalls` 要自建 `session/event` fold 与 `sessionQuery` 补种；`writtenPaths` 拿不到 bash 写的路径 | L7 | 适配器自建 fold；`forbid_path` 的 bash 缺口写进 L7 决策记录 |
| P5 | 宿主 `MarkdownText` 的块级元素是否带 `data-source-line-start/end` | **不通过**：宿主不输出行锚点 | L12a | 文档标签自带 markdown-it 渲染，保留行锚点契约；宿主聊天消息的批注不做 |
| P6 | T2、T6 的合并锁与合并到 main 能否直接作为 `MergeHost` 的实现 | **不通过**：锁与合并语义在 `cowork_checkout_merge` 工具内部，面向 checkout 分支；`MergeHost` 是非阻塞拿锁、合任意 head、返回冲突列表，需新平台层与 8 项对齐 | L7 | 抽锁原语为 lease，新增按 `expectedHead` 合并到 main 的 domain 函数（`src/domains/isolation/merge-main.ts`；`merge-lock.ts` 只放锁原语，`src/tools/isolation.ts` 改用它）；门禁 / 评审归属与触发者待用户确认（§12 D7） |

3. **迁回决策记录**：产物 `.agents/notes/proposed/architecture/<date>-super-agent-migration.md`（一份，覆盖目录映射、术语、KI-49、视觉通道、按需加载、依赖告警与上表结论）；四个不通过的探针各登记一行 KNOWN_ISSUES，归属写到 L7、L10、L12a、L12b；P4 的 bash 写路径缺口写进 L7 决策记录，不登记为探针失败。

### L1. 暗色兜底选择器 bug

已交付（[PR #143](https://github.com/leigangzhang/dsh-cowork/pull/143)）：`COWORK_THEME_SCOPE` 的每个选择器分别加 `body[data-ds-dark-theme]` 前缀，`tests/client/theme.test.mjs` 锁定暗色块。本计划不再排期。

### L2. 依赖告警调研

按 §4.9 的四个问题调研；只改文档（决策记录与 KNOWN_ISSUES）。结论为「升级」时插入 L2b：单独 PR 升级 `@excalidraw/excalidraw` 与相关依赖，更新本仓库现有画布查看器与浏览器检查；L12b 带入 lab 的画布界面时按新版本适配，画布基线在 L12b 一并生成。

### L3. 协议 `2.0.0` 迁入

- `src/protocol/` 原样迁入；补齐每个模块与非显然导出的 JSDoc；`PROTOCOL_VERSION` 保持冻结值 `2.0.0`。
- `tests/guards/architecture.test.mjs` 把 `src/protocol/` 登记为契约叶子，加一个「协议导入 Node 模块」的合成反例。
- lab `docs/protocol.md` 的结构与取舍迁到 `docs/plan/v0.7/design/super-agent/protocol.md`（设计记录，登记 `publish.json` 与设计索引）；字段说明不复制，链接源码。
- 从本步起记录 core-only PR 的 push→gate-artifact 时长（KI-94）；C3 的 dispatch 样本已记录，不回退 E7 豁免。
- 证据：`check`、`check:self-test`、`typecheck`、`test:coverage`（类型文件无需报告，常量需覆盖）。

### L4. 核心 A：计划、调度与看门狗

- 迁入：计划存储与投影、校验、补丁计算与入库、提案与批准模式、重规划、调度器、路由器、派发轮、上报处理、编排器、看门狗、对账、会话巡检、审批跟踪、消息总线、收件箱操作、运行参数、计划观测、合并许可与合并流程、插话分流。
- 承接 R8 阶段 2：两步调用的 `needs_choice`、画像随交接更新、误投撤回；与 lab 路由器统一为一份实现（先判断后投递，`needs_choice` 不靠事后重投）。
- 承接 R3 的核心与端口：lab `src/ports/index.ts` 的类型并入 `src/domains/plan/ports.ts`；CLI 部分按 T1 裁决不做。
- 规则用例按 §4.5 转写；每个文件 100% 行覆盖；新增 `J-PLAN`、`J-WATCH` 旅程与不变量；`J-WATCH` 覆盖 KI-74、KI-75 的评审挂起与中止终止路径。
- 本仓库现有 `src/domains/routing/` 的结构化匹配与 lab 路由器的「≥ 4 分且领先 ≥ 1」是同一条规则的两个实现：本步让 lab 路由器调用现有 `router-model.ts`，或证明二者等价后由 L14 删去一份，不能留两个归宿。
- PR 估计 > 6000 行；评审按模块分批进行，仍是一个 PR。

### L5. 核心 B：文档、批注、工作室、决策记录

- 迁入：文字锚点、文档（D2 改名后）与工具处理、图表源码映射、画布场景、工作室、决策记录、活动流；按协议实现批注附件的引用与校验（单个 2 MB、每条 6 个上限）。
- 承接 R13：T5 的回复 id 归一不重做；本步做统一投递生命周期（`failed` 带 `code` 与 `retryable`）与超时。`INV-COMM-2` 现为 holds 但只覆盖讨论串回复。
- 与现有 `src/domains/artifact/`（`anchor.ts`、`merge.ts`、`state.ts`）对照：同一能力只留一个归宿。本步先并存，在决策记录里列出逐函数的取代关系，供 L14 删除。
- 决策记录的骨架与本仓库 `.agents/notes/*/TEMPLATE.md` 的对应关系由测试锁定（lab 已有）。
- 新增 `J-DOC` 旅程与不变量。

### L6. 事件日志、存储与批注附件

- `EventLog`：`.dsh-cowork/events.jsonl` 原子追加，`seq` 项目内单调，崩溃后截断不完整的末行；`KvStore` 用现有 `atomic-json.ts`。
- 承接 R2：幂等投递键（KI-23）、外部改写检测（`INV-STATE-1`）、迁移报告写成事件（KI-19）。
- 批注附件（协议 `2.0.0` 已定义引用）：本步定落盘位置（在 `.dsh-cowork/` 内、按文档分目录）与清理规则（文档删除、解除引用、启动扫描），沿用单个 2 MB、每条 6 个上限；迁移与清理由事件记录。
- `store/migration.ts` 登记新的 schema 版本；读到更高版本时拒绝写入。
- 测试用真实文件系统与临时目录，覆盖并发追加、截断恢复、版本拒绝、附件上限与清理。

### L7. 宿主适配器与合并适配

- `SessionHost`：主题只经 `sessionController.create` 创建（AGENTS.md「Topic = native DSH session」）；`session/list` 冷恢复按 lab P2-a 探针的结论处理（冷会话 `running:false`，不据此判 silent_idle）；steer 注入；`recentToolCalls` 与审批信号按 P4 的结论接（`session/event` fold、`sessionQuery` 补种、`approval/asked` 的 `command` 用 `callId` 回查）。
- `SessionHost` 的 `archived`、`queuedMessageIds`、`totalTokens` 在 P4 未展开，本步一并核对来源（workspace registry、session state `queue`、token meter）；拿不到时收窄端口字段并写进决策记录。
- P4 的 `writtenPaths` 对 bash 不完整：本步决定 `forbid_path` 收窄到 fs 工具（写进规则文案）或做 worktree diff；决定写进决策记录。
- `Ticker` / `Clock`：看门狗用 `ctx.interval` 与 storageDomain；需要 master 判断的定时用 `ctx.schedule`；唤醒宽限按 lab `watchdogTickMode`。
- `MergeHost`：复用 T2 的锁原语与 T6 的合并语义，但不直接包 `cowork_checkout_merge`。把 `withMergeLock` 与锁路径抽成可持有的 lease（非阻塞 `tryAcquire`，同一 task 重入返回 true），新增按 `expectedHead` 合并到 main 的 domain 函数；适配器补齐 main 检出、工作树干净、`MERGE_HEAD`、head 未移动等前置条件，返回 `refused` 或冲突；非冲突失败的结果类型与门禁 / 评审归属、触发者都按 §12 D7 定。8 项对齐见 probes.md §7。
- 合并路径改变：本步的 invariant delta 写明 `INV-SAFE-1`、`INV-FLOW-1` 由哪条检查保持或由哪条新不变量取代；D7 定之前不写合并实现。
- 承接 R9 阶段 2：每主题一个克隆与分支、主题会话以克隆为工作目录、`direct-change` 知会卡片；`taskId → clone/branch` 的映射在派发时写入平台状态。
- `PanelPublisher`：经宿主 webserver 推 SSE。
- 所有注册由 disposer 拥有，`tests/guards/dev-gate.test.mjs` 证明卸载无残留；`Config` 加显式开关 `superAgent`（默认关），见 D1。
- keyless E2E 新场景：导入计划 → 派发 → 上报 → 评审 → 合并；宿主重启后对账；审批挂起告警。`tests/e2e/**` 高敏感。

### L8. 工具注册与 KI-49

- 注册五个新工具（§4.4），参数与结果类型来自 `src/protocol/tools.ts`；失败带稳定错误码（`tool-model.ts`）。
- 在 T4 的能力表上加新工具；补 R12 的 A6（工具结果 `next` 字段）；A5 的 live 回放由 L13 承接。
- `TOOL_ACCESS` 套到全部 34 个工具入口；回归测试：子代理调 `cowork_project_init takeOver` 被拒（R3，`INV-COST-1`）。
- 按 D3 改写 `tool-schema-budget` 守卫与 KNOWN_ISSUES KI-49：从 29 个 / 21433 B 提高到 34 个 / 实测字节；提高预算须用户批准。preset 提示词加计划与上报的段落；`transcripts:record` 带决策记录。
- 证据：源码改动集 + `transcripts:check` + `test:e2e`。

### L9. 视觉回归通道（darwin）

- 按 §4.7 建 `tests/visual/`（Playwright 配置、`harness/`、一个 `shell` spec 及其 darwin 本地基线）、截图输出目录的 `.gitignore`、门禁图的 `visual` gate、`workflow.json` 标记、`docs/testing.md` 一行、`check:self-test` 反例。
- 只做 darwin；不建 `visual-linux`、不新增 CI 视觉 job。基线只在本地，L9 定目录与两台 Mac 的同步命令。
- 其余 spec 随 L11a、L11b、L12a、L12b 迁入，各自带本地基线。
- 高敏感：合并前用户批准；按当时规则开一次 heavy 验证窗口。

### L10. 面板路由、SSE、附件与按需加载

- `src/panel/*-api.ts` 实现 lab `PanelRoutes` 的全部路由与 `cowork.plan.events` SSE；断线重连「先快照、再从 seq 续传」。
- 批注附件：加上传与读取路由，沿用单个 2 MB、每条 6 个上限；路由要认证、按 `documentId` 校验成员，路径守卫覆盖落盘目录。
- 承接 R10：面板操作以用户身份执行，错误码映射成中文文案。承接 R13：批注类失败的面板展示、重试与系统回复。承接 R11：SSE、断线降级与 2 秒预算；承接 R7：压缩与 sourcemap 开关及产物加载检查。
- 按 P2 实施 §4.8 的方案 A'：先用一个人造 chunk 验证 `require.async('./client.<name>.js')` 的加载、注册、materialize 与 HMR，再做完整的 CJS chunk 构建；构建大小守卫；`pack:check` 覆盖新产物路径。
- `test:host-smoke` 证明路由需要认证、未认证请求被拒。

### L11a. 面板挂载 A1：计划三视图

- 迁入计划页：DAG / 列表 / 甘特三视图、运行观测与详情条（含带待处理数的「收件箱」入口）。计划页不再有收件箱、通知与主题栏（用户定，`antigravity.md` §4.1 E15、E16；收件箱并入 L11b 的主题页）。
- 新增依赖 `@xyflow/react`（版本随 lab）。
- `web/src/shared` 的导入改回 `src/client/ui/`；`cwl-*` 样式并入 `styles.ts`；遵守 [client-ui-write references](../../../.agents/skills/client-ui-write/SKILL.md)：颜色只走 `--cwk-*`、字重 ≤ 500、圆角只用规定档位。
- 视觉 spec 与本地基线；浏览器通道检查与覆盖率下限。L11a–L12b：开关 `superAgent` 关时旧面板不变。

### L11b. 面板挂载 A2：主题、记忆、活动

- 迁入主题页（收件箱卡片在主题页内展开、分组、排序；没有独立的收件箱列表页）、项目记忆（含决策记录与项目级运行参数默认）、活动流。
- 通知与处理结果按时间混排在主题页收件箱的待处理卡片之后；没有单独的通知区、通知计数和未读圆点。
- 视觉 spec 与本地基线；浏览器通道检查与覆盖率下限。

### L12a. 面板挂载 B1：文档与批注

- 右侧栏文档标签（阅读 / 编辑 / 源码，建议在阅读视图内显示）、批注层、CodeMirror 块内编辑、批注附件的上传与读取界面。
- 按 P5：文档正文由插件自带 markdown-it 渲染，保留 `data-source-line-start/end` 契约；宿主聊天消息的批注不做。
- 按 P3：CSS Custom Highlight 与容器查询可直接使用，不准备降级方案。
- 视觉 spec 与本地基线；浏览器通道检查与覆盖率下限。

### L12b. 面板挂载 B2：图表、画布、工作室

- 图表（预览 / 分栏 / 源码、双向定位）、画布（查看 / 编辑、按元素建议与合并、缩略图）、转为画布（新增 `@excalidraw/mermaid-to-excalidraw`，版本由 L2 定）。
- 左侧主区工作室按 P1 的结论挂到全局主面板 `main` 加 `sidebar.panellist`（默认，§12 D8）；会话级 `conversation.view` 只用于跟会话走的工作项查看器，不用于项目级工作室。
- 画布字体按 §4.8 的默认只带拉丁字体；是否保留 Xiaolai 待用户确认（§12 D9）。画布暗色继续用整体反相（lab 决策 D2 驳回了逐元素换色）。
- 图表、画布、工作室各带视觉 spec 与本地基线；界面按 §4.6 的例外表逐项对照。

### L13. 端到端验收

- 在 heavy Mac 上跑全部视觉 spec（darwin，本地基线）；真实宿主 keyless E2E 全部场景；`test:browser` 全量。
- 以 lab 的 ee194f02 场景为真实宿主验收脚本，写成 keyless E2E；live 评测按当时规则可选，R12 A5 的 live 回放在此做。
- 宿主版本按 KI-95 行：取得第二个版本后，floor 与 latest 各跑一遍真实宿主旅程；未取得时证据只写「宿主 0.2.1-rc.2，floor 与 latest 同一二进制」，附 host matrix 警告，不写「最新宿主已验证」。
- 评审通过后跑一次 `gates record`，提交证据。

### L14. 切换、数据迁移与清理

- `superAgent` 默认改为开，再删去开关（Config 不留永久分支）。
- 按 D1 的结论迁移存量 `.dsh-cowork/` 数据（artifacts、requests、inbox.json、批注附件），迁移可重复执行、可回读；删除被取代的模块、工具与守卫中的旧条目；工具数回落并收紧 `tool-schema-budget` 上限。
- 承接 R4：写清 `INV-FLOW-2`、`INV-FLOW-3` 由新层不变量取代的对应表；对应 `J-WATCH` 检查通过后关闭 KI-74、KI-75。
- 更新 `.agents/skills/client-ui-write/references/cowork-ui.md`、`docs/subsystems/routing.md`、`docs/glossary.md`、`.agents/skills/write-docs/references/plain-language.md`；迁回决策记录移到 `implemented/architecture/` 并改写为现在时。
- 证据：完整 `record`；`invariant-delta` 中被删除的不变量必须由新不变量取代并在决策记录里列出对应关系。

## 8. 每一步的执行协议

沿用当时的交付协议（V0.4 E1 起，V0.5、V0.6 的更新优先）。本计划只加以下几条：

1. PR 描述按 [pr-description](../../../.agents/skills/pr-description/SKILL.md)，另写明 lab 来源标签 `freeze/v0.7` @ `ad1531a`、lab 路径、与冻结标签的逐文件差异摘要。
2. 迁入代码的 PR 不夹带行为改动；发现 lab 的 bug，先在 PR 里加会变红的用例，再修，并在描述里单列。
3. 改界面的 PR 列出新增与更新的本地基线路径、compare 图与 §4.6 的偏差对照；评审看 diff 图，不只看通过与否。
4. 每步合并当天，在 lab 对应文件头加指向本仓库的注释（§4.1）。
5. 遗留问题当步解决；解决不了的登记 KNOWN_ISSUES，归属写到 L 步骤或「V0.7 之后」。
6. 提高工具预算、首屏上限或其他阈值前取得用户批准；PR 写旧值、新值与实测依据。

## 9. 最终检查集

L14 合并后在 heavy Mac 上运行并记录：

```sh
npm run gates -- record
npm run verify:evidence
npm run verify:release
npm run check
npm run check:self-test
npm run test:mutation
npm run invariant-delta -- --base <V0.7 起点：X3 合并后的提交>
npm run change-scope -- --base <verified-base>
```

并确认：

- `visual`（darwin）全部通过；本地基线 216 张，数量不少于 lab 冻结时；仓库中没有基线文件。
- L8 后工具数与字节在 D3 定下的上限内；L14 退役旧工具后数量回落并重新记录；transcripts 与决策记录一致。
- 首屏包 ≤ 4 MB（或方案 C / 提高上限的 KI 已登记并经用户批准）。
- 第二个宿主版本取得后，floor 与 latest 各有一条真实宿主证据；未取得时证据只写单一版本（KI-95）。
- lab 冻结标签之后，lab 里已迁入的文件没有新的提交。

缺失宿主、Chromium 或任何阻塞通道时写 `blocked`，不写通过。

## 10. 失败模式与处理

- **迁入后门禁大面积变红**：X1 已在 lab 里预先跑覆盖率、复杂度与导出检查；仍有红项时，对尚未迁入的文件在 lab 改并移动冻结标签，对已迁入的文件在本仓库修，不加例外。
- **lab 与本仓库两边同时改同一模块**：§4.1 的单一归宿规则；评审发现 lab 在冻结后改了已迁入文件即退回。
- **视觉基线在两台 Mac 间不一致**：固定浏览器版本与字体，找状态依赖（动画、时钟、字体加载），不调大阈值、不加重试（[testing.md 的 flake 政策](../../testing.md#flake-policy)）。
- **本地基线丢失或不同步**：基线不入 git，按 L9 的目录与同步命令恢复；只在有意改界面时更新，不靠重新生成掩盖差异。
- **CJS chunk 加载不成立**：退回方案 C（单文件）并登记 KI，写明重估条件；不把 ESM 产物硬塞进宿主加载器。
- **宿主扩展点不够（P1、P2、P5、P6 不通过）**：不改宿主；替代落点已写进 L7、L10、L12a、L12b；实现中发现新缺口时补登 KI 并向用户说明缺什么。
- **`MergeHost` 双重门禁或绕过不变量**：门禁 / 评审归属与触发者先按 §12 D7 定，不在两条路径上同时做；定之前不写合并实现。
- **第二个宿主版本拿不到**：L13 按 KI-95 只写单一版本覆盖，不写「最新宿主已验证」；用户批准安装 Node ≥24.9 或改系统环境后再补。
- **新旧路径并存期间行为冲突**：开关关闭时新层不注册任何工具、定时器与路由；守卫断言这一点。
- **数据迁移损坏用户数据**：迁移前备份到 `.dsh-cowork/backup/<version>/`；迁移幂等；失败时保持旧版本可读。

## 11. 风险与回滚

- **规模**：核心、协议与端口约 1.8 万行，`web/src/panel` 约 2.9 万行，规则与核心用例 1143 条；界面规模约为初稿估计的两倍，所以 L11、L12 各拆两步。拆成 17 个步骤（L1 已交付，剩 16 个 PR）后每个仍可能超出单会话上下文。按当时的轮换规则换会话，L4、L11a、L11b、L12a、L12b 可按模块再拆提交，不再拆 PR。
- **仓库体积**：216 张基线约 23 MB，只留本地（§4.7）。
- **每步可独立回滚**：L3–L13 都在开关后面，revert 不影响旧界面；L14 是唯一的切换点，回滚 = 恢复开关并保留迁移备份。
- **依赖增加**：`@xyflow/react`、`@excalidraw/mermaid-to-excalidraw`、`@playwright/test` 三个；每个在 PR 里写明它替代了多少自写代码（AGENTS.md「Prefer owned or maintained code」）。
- **重估触发**：任一步的门禁连续两种证据形态都不过；探针 P1–P6 中两项以上不通过；或 V0.6 出口迟迟不成立。出现时先改本计划再继续。
- **2026-12-13 已触发一次**：P1、P2、P5、P6 不通过，本修订即重估结果（落点见 L0 的表）。开 V0.7 前需用户确认；不确认则停在 L0 之前，不改宿主、不降级验收。

## 12. 明确假设与待定事项

假设：

- lab `freeze/v0.7` @ `ad1531a`，协议 `2.0.0`；`npm run check` 1144 / 1144、`npm run e2e` 299 / 299 全绿；截图基线 216 张、只 darwin、只在本地。
- 本仓库 Excalidraw 0.18.1、React 18.3.1、TypeScript ^5.9、esbuild 0.28.2 与 lab 一致；L2 可能改变 Excalidraw 版本。
- heavy Mac 具备 `dsh`、Chromium；当前宿主只有 0.2.1-rc.2，第二个版本的取得方式与时间点见 KI-95 行；安装 Node ≥24.9 或改系统环境须用户批准。
- 本计划不发版；L14 之后是否发 0.3.0 另行决定。

决定点（2026-12-06 初定，2026-12-12、2026-12-13 增补；D7–D10 于 2026-12-13 按用户授权采用计划建议默认定稿）：

| 编号 | 问题 | 结论 |
|---|---|---|
| D1 | 新层与现有收件箱、artifact、路由、活动是替换还是长期并存 | **已定**：先并存在 `superAgent` 开关后，L14 替换并迁移数据 |
| D2 | 术语冲突（work item / plan / inbox）是否在 lab 冻结前改名，协议升 2.0.0 | **已定**：在 X1 完成改名；文档统一叫 `document`，checkout 保留 `work item checkout` |
| D3 | KI-49 工具数规则怎么改 | **已定**：改成数量与字节两条实测上限（L8），L14 退役被取代的旧工具后收紧上限 |
| D4 | 截图基线是否用 Git LFS | **已定（2026-12-12 改）**：不用 LFS，基线不入 git，只保留本地；只做 darwin，不设 `visual-linux`；两台 Mac 用同一套本地目录同步 |
| D5 | lab 的模拟宿主壳与内存适配器能否作为测试夹具进入 `tests/visual/harness/` | **已定**：保留，只在测试中加载 |
| D6 | L1 暗色 bug 是否不等 V0.5、V0.6，现在单独修 | **已定**：现在修；已随本计划在 [PR #143](https://github.com/leigangzhang/dsh-cowork/pull/143) 交付 |
| D7 | `MergeHost` 的门禁与评审由谁给、谁能触发合并 | **已定（2026-12-13 用户授权采用建议默认）**。建议默认：适配器从宿主评审与门禁账本填入 `MergeRequest`，保留宿主 `refused` 检查，两层都过才合并；触发仍走 `cowork_checkout_merge` 的 master 限制，lab 许可的主题自合并到 L14 放开；非冲突失败按抛出 |
| D8 | 工作室挂在哪里 | **已定（2026-12-13 用户授权采用建议默认）**。建议默认：全局主面板 `main` 加 `sidebar.panellist`（P1）；若产品坚持与 Chat 并排的全局标签条，需要宿主新增主区标签槽，V0.7 不做 |
| D9 | 画布字体怎么处理 | **已定（2026-12-13 用户授权采用建议默认）**。建议默认：只带拉丁字体（约 0.4 MB），中文手写体回退；保留 Xiaolai 需子集化实测，放宽 `pack:check` 预算需单独评审 |
| D10 | 首屏入口上限是否提高 | **已定（2026-12-13 用户授权采用建议默认）**。建议默认：保持 4 MB；L10 按方案 A' 拆包后实测，若仍超出，登记 KI 并申请新上限，不先改数字 |
