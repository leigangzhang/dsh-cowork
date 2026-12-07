# dsh-cowork PLAN-V0.3：不变量优先验证框架 v2

- 文档状态：V0.3，验证程序计划
- 日期：2026-12-01
- 关系：产品范围仍由 [PLAN-V0.2](../v0.2/PLAN.md) 拥有；本文件只拥有验证框架的目标、阶段和完成标准
- 执行方式：V1–V9，每一步一个决策提案、一个长会话、一个工作流分支和一个 PR

## 1. 决策与优先级

- 本计划取代 [REDESIGN_HANDOFF.md](./handoff/REDESIGN_HANDOFF.md) 中的 F 及之后步骤的验证安排。F、R1 不再执行，R2–R13 暂停，直到各自按本计划重新基线化。
- 不做复杂合并：不把旧 F/R1 提案、draft 或分支内容合并进新提案。旧记录保留为历史输入；新工作从最新 `main` 重新开始。
- 每个 V 步骤是一个独立授权工作流：一个决策提案、一个长会话、一个分支、一个 PR。每一步合并后才开始下一步，不同时开多个相关 PR。
- 本计划只实现验证框架，不修复产品行为。已知缺陷会变成可见的 reproduction，继续阻塞发版，直到对应产品提案修复。
- 所有触碰 `tools/**`、`tests/guards/**`、`tests/e2e/**`、`.github/**`、`docs/testing.md`、`.agents/skills/**` 的步骤按现有高敏感规则处理，合并前需要用户明确批准；不使用自动合并。
- 决策记录规则中的“一个工作流一个记录”仍成立：每个 V 步骤本身就是一个独立工作流，因此各有一个提案是合规的，不是给同一个工作流拆碎记录。

## 2. 总目标

把验证从“测试数量/行覆盖率”改成“产品承诺 × 适用证据通道”的完整闭环：

1. 不变量目录说明系统始终必须成立什么；
2. 用户旅程目录说明真实用户怎样走完整条路径；
3. 检查矩阵说明每条承诺由哪些真实路径、环境、接缝和模型行为证明；
4. 每个证据都有正向结果和“故意破坏后必须变红”的负向控制；
5. 发布报告说明当前哪些承诺没有被证明，并阻止带着未证明的关键承诺发版；
6. 每个真实发现、KI、决策和回归都必须回流到某条不变量、旅程或检查。

## 3. 总体完成标准

### G1. 契约完整

- `tests/acceptance/invariants.json` 为 v2：每条不变量有稳定 `id`、用户视角 `statement`、`rationale`、`severity`、`owner`、`decisions`、`sources`、`journeys`、`reach`、`checks`、`reproductions`。
- 每条不变量至少绑定一个用户旅程；每个 `src/**` 产品路径至少被一个旅程覆盖，否则守卫报红。
- 每条不变量至少有一个 `unit` 检查；`state`、`external-boundary`、`ui`、`model`、`nonfunctional` 等 `reach` 自动要求相应通道，不能靠“标 N/A”绕过。

### G2. 默认环境真实

- `default` 是“只有一个 main 分支、主仓库检出 main”的真实首次使用环境；`default-uninitialized` 是无 git 的空目录。
- `e2e-work`、`unit-integration` 等只能登记为偏离默认的变体，并写明原因；任何 `holds` 不能只依赖变体环境。
- 所有 E2E、browser、live、budget 场景必须声明所属环境；未登记环境直接红。

### G3. 证据可追溯

- 每条 `passing` 检查都有精确证据引用：
  - `tests/...test.mjs#<测试名>`
  - `e2e:<场景>#<检查名>`
  - `browser:<场景>#<检查名>`
  - `live:<场景>#<检查名>`
  - `budget:<场景>#<指标>`
- 证据记录包含 HEAD、base、diff SHA-256、porcelain、artifact/tarball 哈希、环境、命令、退出码、开始/结束时间、DSH/Node/模型版本。
- 任何 source、test、catalog、workflow 或 packaging 变化使旧证据失效；只有 evidence-only 提交可以位于记录 HEAD 之后。

### G4. 每条检查能失败

- 每个 required check 都有 `negativeControl`，由标准 runner 执行，必须非零退出并匹配稳定失败片段。
- `failing-expected` 不再是“承诺证据”；当前错误行为单独进入 `reproductions`，由 expected-failure runner 管理。
- `npm run check:self-test` 证明目录、矩阵、证据和负向控制规则本身能失败。

### G5. 适用通道完整

- 任何不变量不能只做最便宜的一条检查。按 `reach` 自动要求：
  - 所有：`unit`
  - 状态/事件/事务：`seam`
  - 跨进程/跨模块用户流程：`keyless-e2e`，且至少一条在 `default`
  - UI：`browser`
  - 模型判断或模型可见的 prompt/tool：`transcript` + `live`
  - 性能/刷新/噪音：`budget`
- 每条用户旅程至少有一条真实宿主 E2E；有 UI 的旅程至少有一条真实 Chromium 检查；有模型判断的旅程至少有一条 live 评测。

### G6. 发布可阻断

- `npm run verify:release` 生成发布报告；`critical`/`high` 不变量必须 `holds`，否则发布失败。
- `medium`/`low` 可以带未证明项，但必须有 owner 和 KI/退出条件，并进入报告。
- 缺少 `dsh`、Chromium、API key 或 live 运行时，阻塞通道必须失败或标记 `blocked`，不能静默 skip 后算绿。
- 发布工作流在 npm publish 前读取并验证 `tests/acceptance/evidence/release.json`。

### G7. 真实发现回流

- 每个 `docs/plan/*/handoff/*_RECON.md` 中的 H/L finding 必须出现在不变量 `sources`、KI 或明确的 disposition 中。
- 每个 bug fix 必须同时增加/更新回归测试、negative control 和不变量证据；旧设计测试必须删除或改写。
- 决策记录提案必须有 `## Invariant impact`；implemented 记录的 `## Testing` 必须引用不变量/检查 ID 和真实命令。

### G8. 运维与回滚

- 每个 V 步骤都有提案、实现、独立评审、结果文档、准确命令和未运行项。
- 不得用延长超时、重试、跳过、降低阈值或删除断言来让门禁变绿。
- 每个步骤可单独 revert；schema 只用于测试契约，不涉及产品数据迁移。

## 4. 契约设计

### 4.1 不变量目录

`tests/acceptance/invariants.json` v2 字段：

- `id`：稳定 ID，例如 `INV-FLOW-1`，不得重命名。
- `statement`：用户视角承诺，不写实现策略。
- `rationale`：违反时用户会遭遇什么。
- `severity`：`critical | high | medium | low`。
- `owner`：负责提案/工作项，例如 `R9`、`V8`。
- `decisions`：关联决策记录路径或 ID。
- `sources`：Recon finding、KI、PLAN/decision 路径。
- `journeys`：一个或多个 `J-*`。
- `reach`：`state | external-boundary | user-flow | cross-process | ui | model | nonfunctional` 的组合；用于推导必测 lane。
- `checks`：验证矩阵行，不再单独维护矩阵文件。
- `reproductions`：当前已知违反承诺的可复现证据；不属于 `passing` 检查。

`checks` 字段：

- `id`、`lane`、`env`、`journey`、`state`、`description`
- `evidence`
- `negativeControl`
- `producer` / `consumer`（仅 seam）
- `model`（仅 live/transcript：模型、prompt/tool 版本、trials）
- `baselineMs` / `targetMs` / `metric`（仅 budget）

`state` 只允许 `passing | missing | blocked`；删除 `failing-expected`。

### 4.2 用户旅程目录

`tests/acceptance/journeys.json`：

- `id`、`title`、`actors`
- `preconditions`、`steps`、`outcomes`
- `invariants`
- `paths`：覆盖的 `src/**` glob；守卫展开后拒绝任何没有被旅程覆盖的产品源文件
- `requiredEnvs`
- `source`：PLAN 章节或决策记录；旅程只描述可验证路径，不复制产品范围定义

### 4.3 环境登记

`tests/acceptance/environments.json` v2：

- `id`
- `fidelity`: `default | variant | test-only`
- `description`
- `reason`：非默认环境必填
- `fixture`：创建该环境的入口

至少登记 `default`、`default-uninitialized`、`browser`、`live`、`budget`。`e2e-work` 保留为显式 `variant`，但不能再成为任何 `holds` 的唯一证据。

### 4.4 证据与发布报告

新增 `tests/acceptance/evidence/release.json`，由工具生成，不手写：

- `headSha`、`baseSha`、`diffSha256`、`porcelain`
- `artifactSha256`、`catalogSha256`
- `pluginVersion`、`dshVersion`、`nodeVersion`
- `commands[]`：命令、exitCode、起止时间
- `checks[]`：check id、lane、env、status、evidence、负向控制结果
- `live`：模型、prompt/tool 版本、trials、通过率、trace 摘要
- `budgets`：指标、样本数、p50/p95、target、是否通过
- `summary`：按 severity 的 holds/violated/unverified 统计

证据只允许 evidence-only 提交位于记录 HEAD 之后；任何运行时/测试/catalog 改动都会使其过期。

### 4.5 状态计算

`verify-invariants` 根据证据重新计算状态，并与目录中的人工 `status` 比对：

- `holds`：所有 required lane 都有当前 `passing` 检查，所有 negative controls 通过，无 active reproduction。
- `violated`：存在 active reproduction，且 expected-failure runner 能稳定复现。
- `unverified`：其余情况；必须有 owner 和下一个验证动作。
- `status` 与计算不一致时，`npm run check` 直接红。

### 4.6 严重度发布规则

- `critical`：发版前必须全部 `holds`；不允许 KI 例外。
- `high`：发版前必须全部 `holds`；仅用户明确批准的、带到期条件的 KI 可以例外。
- `medium`：可以带 `unverified`/KI，但必须进入发布报告并有 owner。
- `low`：报告即可。
- PR 门禁比较 base：受影响不变量不得新增失败/缺失证据；未受影响的既有红色不阻塞普通 PR，但必须出现在报告。

## 5. 步骤总表

| 顺序 | 提案主题 | 主要产物 | 依赖 |
|---|---|---|---|
| V1 | 验证契约与旧计划退场 | schema v2、journeys 初版、决策模板、静态守卫、新 handoff | 当前 main |
| V2 | 真实环境与可重启宿主 | 默认/空目录/变体 fixture、场景环境声明、host restart、strict preflight | V1 |
| V3 | 证据生命周期与失败证明 | 精确证据引用、release evidence、negative controls、stale 检查 | V2 |
| V4 | 接缝、transcript 与状态模型 | seam runner、prompt/tool snapshot、状态转换属性测试 | V3 |
| V5 | 核心产品旅程 | route/review/merge/inbox/state 的 default E2E 和 reproductions | V2–V4 |
| V6 | 恢复与并发旅程 | 重启恢复、重投递、跨进程合并、冲突、首提交 | V5 |
| V7 | 浏览器产品旅程 | 命名 browser checks、真实 UI 路径、刷新/键盘/响应式、负向控制 | V3、V5 |
| V8 | live 模型与预算 | 真实模型评测、key preflight、trials、p50/p95、噪音预算 | V3、V5 |
| V9 | 发布报告、回流与强制 | release gate、Recon/KI 守卫、skills/CI、旧提案裁决 | V1–V8 |

## 6. 分步计划

### V1. 验证契约与旧计划退场

**提案类**：testing。

**实现**

- 新增 `docs/plan/v0.3/handoff/VERIFICATION_V1_HANDOFF.md`，登记 V1 执行入口；更新 `docs/plan/README.md`。
- 更新 `docs/plan/v0.3/handoff/REDESIGN_HANDOFF.md`：F/R1 标为 superseded，R2–R13 标为 suspended/rebaseline required；不复述本计划内容。
- 将 `invariants.json` 迁到 formatVersion 2；保留现有 14 个 ID。
- 新增 `tests/acceptance/journeys.json` 初版，先覆盖现有产品区域；每个 `src/**` 路径必须有旅程归属。
- 在决策模板加入 `## Invariant impact`；proposed/implemented 记录必须列出新增、修改、移除或不涉及的不变量及理由。
- 抽出 `tools/invariant-catalog.mjs` 纯校验函数，新增 `tools/verify-invariants.mjs`；`npm run check` 运行静态校验，`npm run check:self-test` 运行合成反例。
- 修正当前不一致：`INV-SAFE-1` 不得以 `holds` 携带 missing 检查；`INV-PERF-1` 的 owner 改为 V8；`failing-expected` 迁移到 `reproductions`。
- 旧 E2E 场景级引用暂时标为 legacy，V3 完成精确化；guard 输出迁移清单，不允许永久保留。

**完成标准**

- 14 个不变量 ID 全部存在，每条有 severity、owner、sources、journeys、reach。
- 所有 `missing`/`unverified` 都有 owner 和 KI 或后续动作。
- `INV-SAFE-1` 与 `INV-PERF-1` 不再有自相矛盾的状态/owner。
- `npm run check` 因无 owner、状态不一致、未覆盖源路径、坏决策影响而变红；`npm run check:self-test` 覆盖全部规则。
- `npm test`、`npm run test:coverage`、`npm run check`、`npm run check:self-test` 通过。
- 旧 F/R1 不再出现在活动执行顺序；不合并其分支或 draft。

### V2. 真实环境与可重启宿主

**提案类**：testing。

**实现**

- 扩展 `tests/acceptance/environments.json` v2。
- 重写 `tests/e2e/support/fixture.mjs`：共享 fixture factory 支持 `default`（main-only）、`default-uninitialized`（空目录）、`dirty`、`conflict`；默认不再 checkout `e2e-work`。
- `tests/e2e/manifest.json` 每个场景增加 `env`；runner 拒绝未登记 env，且禁止场景自行切换环境来隐藏默认环境失败。
- `scripts/evidence/dsh-host-session.mjs` 支持保留 `DSH_HOME`、`tempRoot` 和安装包，停止后在同一目录重启；`tests/e2e/support/host-client.mjs` 重启后重新取得 origin/cookie。
- `tests/e2e/support/context.mjs` 增加 `restartHost()`；清理路径保留 `finally` 语义。
- heavy/CI 阻塞通道设置 `DSH_E2E_STRICT=1`；browser 保持 `DSH_BROWSER_STRICT=1`；缺 `dsh`/Chromium 不允许以 skip 算绿。

**完成标准**

- `default` 中主仓库始终检出 `main`；需要非 main 的旧场景只能显式使用带理由的 variant。
- 所有 E2E/browser/live/budget 场景都有 env 声明；未登记 env 的负例会让守卫红。
- 同一 `DSH_HOME` 的 host restart 能重新认证并看到之前落盘状态；失败和中断也能清理临时目录。
- 至少一个 `merge-on-main` 场景在 default 环境运行；产品仍拒绝合并时，它进入 reproduction，而不是伪装成绿色。
- `npm run test:e2e`、`npm run test:browser`、`npm run test:coverage:layered` 的 strict 路径通过；所有 skip 都有具名原因并记录为未运行。

### V3. 证据生命周期与失败证明

**提案类**：testing。

**实现**

- 将 E2E 场景结果统一为带 `check` 名称的 ledger；`ctx.check` 产生的名称成为稳定证据 ID。
- Browser 场景增加同样的命名 check ledger；budget/live 也输出相同结构。
- 证据引用从 `e2e:<scenario>` 升级为 `e2e:<scenario>#<check>`；旧引用在本步骤全部迁移并删除。
- 新增 `tests/acceptance/evidence/release.json` schema 和 `scripts/evidence/verification-report.mjs`。
- 增加 `negativeControl` 标准 runner：
  - unit：`tests/acceptance/negative/*.test.mjs`
  - e2e/browser/live：标准 `--fault <id>` 注入
  - budget：受控的 over-budget fixture
  - 只有非零退出且匹配预期失败片段才算有效负向控制。
- 增加 `scripts/evidence/negative-controls.mjs` 和 `tests/acceptance/reproductions/` runner。
- `npm run verify:evidence` 校验 exact refs、negative controls、HEAD/diff/artifact 绑定和 stale 证据；`npm run check` 运行结构校验，release 运行 freshness 校验。
- 迁移/删除旧 `tests/e2e/evidence/*.json`，不再保留第二套证据事实源。

**完成标准**

- 每个 `passing` check 都有精确证据和负向控制；`missing`/`blocked` 不得引用 passing 证据。
- 故意改测试名、改 check 名称、删负向控制、改实现或重录旧证据都会让对应门禁红。
- `failing-expected` 已消失；已知缺陷通过 reproduction runner 显示为 red，并由 report 计入 `violated`。
- evidence-only 提交不会自我失效；源文件、测试或 catalog 改动会使证据过期。
- `npm test`、`npm run test:coverage`、`npm run check`、`npm run check:self-test`、`npm run verify:evidence` 通过。

### V4. 接缝、transcript 与状态模型

**提案类**：testing。

**实现**

- 新增 `tests/acceptance/seams/`，seam 检查只替换宿主、模型、网络、时钟，生产方和消费方都使用真实模块。
- 优先实现现有 seam：
  - `INV-UI-1`：`src/client/api.ts` → `src/panel/inbox-api.ts` 的任意活动会话卡片操作。
  - `INV-COMM-2`：`src/platform/artifact-dispatch.ts` → `src/tools/artifact.ts` 的 thread reply 目标。
- 为 topic、work-item、review、inbox 状态机增加确定性枚举/属性测试：非法转换不可达、幂等性、状态字段一致、重复事件不产生双重状态。
- 新增 `tests/acceptance/transcripts/`：捕获真实宿主下的 preset system prompt、工具名、工具 schema 哈希和角色可见工具集；变更必须显式更新并关联决策记录。
- `INV-COST-1`、`INV-COMM-1` 使用 transcript 证据；模型判断类检查保留 live 证据。
- 每个 seam/transcript/property check 都有 negative control。

**完成标准**

- 每个声明的 seam 都有真实 producer/consumer 测试；移走任一侧会让守卫或测试红。
- transcript 能发现工具集增加、prompt 能力声明变化和 schema 漂移；更新快照必须带决策/不变量引用。
- 状态机没有“无法到达但被声称支持”的转换；L5/L6 类手工改状态或状态不一致能被 reproduction 捕获。
- 当前已违反的 seam（H1/L3）以 `reproductions` 存在，不能标成 `passing`。
- `npm test`、`npm run test:coverage`、`npm run check`、`npm run check:self-test` 通过。

### V5. 核心产品旅程

**提案类**：testing。

**实现**

- 在 `journeys.json` 建立并实现核心旅程：
  - 请求 → 路由 → 主题；包含相关/无关需求、resolved match、标题与 profile。
  - 主题 → 工作项 → 评审 → 用户验收 → 合并；包含 pass/needs_revision/reject、initial commit、shared-tree 禁止。
  - 收件箱四类请求；任意活动会话都能处理。
  - 归档/恢复与工作项状态推进。
- 每条旅程至少一条 `default` keyless E2E；旧的 `e2e-work` 场景保留为 variant 或删除。
- 对当前已违反的 L1/L2/H2/H5/H10/H11 等建立 reproductions，不在测试里假装通过。
- 所有 E2E check 使用稳定名称，并绑定不变量和旅程。

**完成标准**

- `journeys.json` 中每个核心旅程都有可执行的 default 场景和精确 check。
- 每个 `holds` 不变量至少有 default 证据；`violated` 不变量有稳定 reproduction。
- 同一实现错误会导致对应 E2E 检查红，而不是只让场景级 summary 红。
- 任何旧设计测试都被删除或标为 reproduction，并绑定退出条件。

### V6. 恢复与并发旅程

**提案类**：testing。

**实现**

- 使用 V2 restart harness 实现 `restart-review-pending`、inbox 投递/重投递、宿主重启后状态重放。
- 实现同仓库跨进程合并测试：两个进程/两个宿主同时调用合并路径，验证锁、冲突窗口和 `main` 不变。
- 实现 merge conflict 保留现场、initial commit 空树 base、detached/main 保护。
- 所有场景声明 env、超时、清理和失败注入；不得使用 sleep 作为同步。
- 对尚不支持的恢复路径（KI-23/KI-26/KI-74/KI-75）先建立 reproduction 和 release blocker。

**完成标准**

- restart 后旧 origin/cookie 不再使用，新 origin 可用，落盘状态一致。
- 崩溃窗口、重复投递、并发合并和冲突都有外部状态断言，不是只查日志文本。
- 所有临时 host、fixture、端口、进程在失败/超时路径清理。
- 对应不变量状态根据真实证据计算；未修复项保持 `violated`/`unverified`，不得变绿。

### V7. 浏览器产品旅程

**提案类**：testing。

**实现**

- 重写 `tests/browser/scenarios.mjs` 的输出为命名 check ledger；每个关键断言有稳定 check 名称。
- 新增/补齐真实 Chromium 旅程：
  - 任意主区会话下处理收件箱卡片；
  - 新主题/状态变化出现在面板，无需手动刷新；
  - 归档/恢复、确认或撤销；
  - 宽窄布局、键盘焦点、错误回滚、SSE/刷新恢复。
- 在浏览器 lane 采集 overview/inbox 接口耗时、状态写入到 DOM 可见的刷新时间；写入 evidence。
- 所有 UI 检查使用真实宿主和 Chromium；只允许替换模型/网络边界。禁止固定 sleep。
- 每个 UI 不变量至少一个 negative control：路由 500、缺失数据、竞态、按键/焦点错误等。

**完成标准**

- 每个 `ui` reach 不变量有 `browser:<场景>#<检查>` 证据。
- browser lane 的页面错误、缺失 Chromium、缺失宿主、未命名检查都使门禁红。
- 刷新时间、四类卡片、焦点/键盘和错误回滚都有可复核命名断言。
- `npm run build`、`npm run test:browser`、`npm run test:coverage:layered` 通过；页面错误为 0。

### V8. live 模型与预算

**提案类**：testing。

**实现**

- 将 `test:e2e:live` 从纯观察 smoke 升级为固定评测集：
  - 无关需求不得投给最近主题；
  - master 不得承诺没有的工具/通知能力；
  - thread reply 必须选择正确 reply id 并完成回复；
  - 可选：评审/交接中的判断类行为。
- 每个场景定义模型、prompt/tool 版本、trials、每 turn 预算和外部状态断言；记录 token、延迟、成本、错误。
- 建立独立 secret-bearing workflow：只在受信任事件运行；`DEEPSEEK_API_KEY` 缺失时 preflight 直接失败，不允许 self-skip 变绿。
- 关键模型判断 invariant 在 PR 触及相关 prompt/tool/preset 时运行，发版前完整运行；非关键场景可 nightly/release。
- 建立 `budget` lane：overview/inbox p50/p95、面板刷新时间、交付进度记录条数、工具 schema 大小；每个指标有 baseline、target、samples 和同环境条件。
- `INV-PERF-1` 指定 owner、移除 owner=KI，禁止 `targetMs: null`；`INV-NOISE-1` 固定数字目标。
- 模型/预算失败不自动重试掩盖；记录每次 trial，失败就报告。

**完成标准**

- keyless 证据不能填充 `live` 检查；live 缺 key 在 CI 是红色失败，不是跳过。
- 所有 `model` reach 不变量有 transcript 和 live 证据；live 报告包含通过率、模型版本、token/延迟和失败轨迹。
- 所有 `nonfunctional` invariant 有非 null target，超预算使 `verify:release` 红。
- 预算测量使用相同输入、环境和样本数；回归不能靠放宽 target 解决。
- `npm run test:e2e:live`、`npm run test:budget` 在对应环境可重复；未运行项明确列出。

### V9. 发布报告、回流与强制

**提案类**：process。

**实现**

- 实现 `npm run verify:release`：聚合 unit/seam/e2e/browser/live/budget/negative 证据，重算不变量状态，生成 `tests/acceptance/evidence/release.json` 和可读摘要。
- 发布门槛按 severity 执行；`critical`/`high` 未 `holds` 时 npm publish 前失败；`medium`/`low` 必须有 owner/KI 和报告行。
- 增加 Recon/KI 守卫：解析 `docs/plan/*/handoff/*_RECON.md` 的 H/L 表，拒绝未进入 `sources`、KI 或明确 disposition 的 finding。
- 扩展 `.agents/skills/{pre-push-checks,code-review,pr-description}`：要求不变量影响、受影响旅程、适用 lane、negative control、未运行 lane 和 release report。
- 更新 `docs/testing.md`、`AGENTS.md` 指针、`tools/workflow.json`、`pr-gate`、`heavy`、release workflow。
- 在 PR 中运行受影响不变量/旅程和所有 critical 旅程；heavy 运行真实宿主、Chromium、keyless E2E、live/budget 中被选中的阻塞项；发版运行完整矩阵。
- 对所有未完成的 R2–R13 提案做一次 conformance 清单：不重写正文，只标记“需按 V2 契约 rebaseline”；未来执行时再补 `## Invariant impact`，避免现在做复杂合并。

**完成标准**

- `npm run verify:release` 能生成报告并在关键承诺未证明时非零退出。
- release workflow 在没有当前 head 的发布证据时拒绝发布；evidence-only 提交规则正确。
- 每个 Recon finding、KI、bug fix 都有归属和证据；没有未映射发现。
- 每个新决策记录都有 `## Invariant impact`；没有不变量或明确“不改变产品承诺”的理由时不能合并。
- PR 门禁比较 base，只阻塞新增失败/缺失证据；release 门禁绝对阻塞 critical/high 未证明项。
- 全量最终检查通过，结果文档列出实际命令、结果和所有未运行项。

## 7. 每一步的执行协议

1. 从最新 `main` 新建一个 `agent/verify-v<N>-<slug>` 分支；只开一个 PR。
2. 先写该步骤的决策提案，内容必须包含 Problem、Proposal、Alternatives、Invariant impact、Acceptance criteria、Risks、Delivery stages。
3. 在长会话中完成实现；发现提案前提不成立时，先修改提案并停下说明，不静默扩大范围。
4. 只修改该提案的 inScope；不顺手修复无关产品缺陷。
5. 运行 `npm run change-scope -- --base <verified-base>`，按 `tools/workflow.json` 选择检查；每一步都必须运行 `npm run check`，涉及脚本/测试/CI 时运行 `npm run check:self-test`。
6. 需要真实宿主的步骤运行 `npm run test:e2e`、`npm run test:browser`、`npm run test:coverage:layered`；需要 live 的步骤运行专用 live workflow。
7. 用独立 reviewer 在目标 HEAD 评审；实现者不得担任终审。高敏感步骤在合并前等待用户明确批准。
8. 合并后写 `docs/plan/v0.3/handoff/VERIFICATION_V2_<STEP>_RESULT.md`，记录实际改动、命令、exitCode、未运行项、回滚方式和后续影响；同一 PR 把提案移到 implemented 并保留验收 ID。
9. 只有上一步 PR 合并且 `main` 绿，才开始下一步；不并行分支，不 cherry-pick 旧 F/R1 draft。

## 8. 最终检查集

最终发版前至少运行并记录：

```sh
npm run check
npm run check:self-test
npm test
npm run test:coverage
npm run typecheck
npm run build
npm run test:host-smoke
npm run test:e2e
npm run test:browser
npm run test:e2e:live
npm run test:budget
npm run test:coverage:layered -- --base <verified-base>
npm run verify:evidence
npm run verify:release
npm run change-scope -- --base <verified-base>
```

缺失宿主、Chromium、key 或任何阻塞 lane 时，不得写“通过”；必须写 `blocked` 并在 release report 中列出。

## 9. 失败模式与处理

- **场景通过但 check 未被断言**：V3 的精确 evidence ref + 命名 check 使场景级假绿失效。
- **测试改名/删除**：守卫检查字面 test/check 名称；证据引用失效即红。
- **旧设计测试继续守护**：决策记录必须写 supersession；旧测试删除或转 reproduction，并绑定退出条件。
- **默认环境被绕过**：场景 env 声明 + `default` 覆盖规则；变体证据不能支撑 `holds`。
- **宿主/Chromium/key 缺失**：strict preflight 失败；本地 skip 只记录为未运行，发布报告不得当作通过。
- **证据过期**：HEAD/diff/artifact/catalog 哈希绑定；只有 evidence-only 提交可例外。
- **模型不确定性**：per-trial ledger、外部状态断言、pass-rate 阈值；不重试掩盖，失败轨迹进报告。
- **性能波动**：固定环境/输入、warmup、多样本、p50/p95；超 target 失败，不用放宽 target 换绿。
- **并发/重启**：临时 `DSH_HOME` 保留、重新认证、失败清理；跨进程合并单独测试。
- **发现不回流**：Recon/KI 守卫把未映射 finding 变红；bug fix 必须带回归和 negative control。
- **门禁被削弱**：删除检查、降低阈值、扩大 debt 或加 skip 需要新决策并被 guard 捕获；不得为过门禁改测试期望。

## 10. 风险与回滚

- **测试矩阵膨胀**：用 `journeys.json` 统一产品路径，禁止每个功能新增一套碎片化 E2E；只在 `reach` 需要的 lane 加检查。
- **长期红色常态**：severity + release gate + KI owner/到期条件；critical/high 不允许长期带病发版。
- **live/browser/heavy 不稳定**：先修状态依赖，不加重试；无法稳定的外部运行标 `blocked`，不能算绿。
- **PR 速度下降**：PR 只跑受影响旅程和 critical journey；全矩阵在 release/定期 heavy 运行；不是所有步骤每次跑全量。
- **回滚**：每个 V 步骤是独立 PR，可单独 revert。测试契约 schema 有版本号；回滚不涉及产品数据迁移。
- **重估触发**：出现未被任何不变量覆盖的真实缺陷、release report 连续出现无法归属的红、live/browser 连续 flake 且根因不明、或现有严重度门槛导致正常发布无法进行时，先写新决策记录再调整。

## 11. 明确假设

- 产品范围仍以 [PLAN-V0.2](../v0.2/PLAN.md) 和现有已实现行为为准；本计划不新增产品功能，不修复 R2–R13 的行为缺陷。
- 本机 heavy runner 具备可用的 `dsh`、Chromium 和 live API key；缺失时阻塞不会伪装成通过。
- 不引入运行时 invariant registry；所有约束落在测试、工具、证据和发布门禁。
- 不默认引入新依赖；如果 V4/V7 确实需要属性测试或浏览器辅助工具，必须在提案中说明、锁定版本、更新锁文件并纳入供应链检查。
- 旧 F/R1 分支、提案或 draft 不参与合并；R2–R13 只有在按新契约 rebaseline 后才能重新启动。
- 计划的审批不等于每个高敏感 PR 的自动合并授权；每一步仍需独立评审和用户批准。
