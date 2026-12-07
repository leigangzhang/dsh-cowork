# Decision: 用宿主 token、共享原语、可执行守卫与运行态证据闭环承载 UI 复刻

Status: implemented
Date: 2026-11-29
Class: architecture

## Problem

dsh-cowork 的面板、主题列表、收件箱、工作项查看器与批注栏长期各自维护样式和控件。M0 校准后发现四类结构性漂移：

- 同一语义有多套实现：tab、按钮、卡片、徽章、菜单、三态占位在面板与工作项里各写一遍；工作项亮色还保留本地 `--cwi-*` hex 色阶，暗色才走宿主 token，导致亮暗主题不是同一套语义。
- 设计源互相覆盖：`PLAN-V0.2.md` 的界面段落是历史阶段计划，`docs/plan/v0.2/design/<feature>/assets/*.png` 是交互稿导出，只有 `src/client/**` 才是当前渲染事实。没有成文权威顺序时，后续改动会把“旧计划”或“设计稿”当成 as-is 验收源。
- 规则只存在于 prose：裸 hex、字面圆角、过高字重、缺失焦点对偶和动效降级都没有门禁；评审也没有统一的证据分级、截图矩阵、finding 格式与判红条件。测试全绿不能证明视觉关系成立，截图好看也不能证明交互正确。
- 一次性修完不可审查：四个界面、九个共享原语、脚本化截图、E2E 证据与宿主 token 补课同时改动时，任何晚发现的守卫问题都会迫使整条证据链重录。M5 批次因此产生 14 个提交、5 次 E2E 重录和 3 轮全量验证；M6 又补了收件箱/查看器矩阵与 code-health 解锁。主要成本不是迁移代码，而是晚发现门禁后的重复取证。

本记录综合 PR [#89](https://github.com/leigangzhang/dsh-cowork/pull/89) 的提交链、[UI 复刻设计基线快照](../../../../docs/plan/v0.2/handoff/ui-replication/UI_REPLICATION_DESIGN_BASELINE_HANDOFF.md)、四份子计划与 [M0–M6 交接/结果](../../../../docs/plan/README.md) 以及 M5/M6 两次执行会话，记录的是整个工作流级的选择；阶段事实和逐次命令结果由 handoff/result 承载，不在这里复制。

## Decision

把 UI 复刻定义为一条可执行的契约链，而不是一次像素修补：

1. **权威顺序固定为代码 → 功能设计记录 → 宿主 UI 报告 → PLAN 历史。** `src/client/**` 拥有当前渲染事实；`docs/plan/v0.2/design/<feature>/` 拥有该界面的设计决定；[来源研究](../../../../docs/plan/v0.2/handoff/ui-replication/UI_REPLICATION_SOURCE_STUDY_RESULT.md) 只拥有宿主设计系统的语义；PLAN 的界面段落只作历史，不能当验收源。交互稿永远只作目标对照，不能冒充运行态 as-is。

2. **颜色与几何先过 token 层。** [theme.ts](../../../../src/client/theme.ts) 用 18 个语义角色加半径角色，把 `--cwk-*` 映射到宿主 `--dsw-alias-*`；设计值只能作为宿主缺失时的 fallback。暗色由宿主 token 解析，项目不再维护平行暗色覆盖块；项目不得自造 `--dsw-*` 名字。半径按宿主刻度 xs 4 / sm 8 / md 12 / lg 16 / xl 20 / panel 28 一步一角色，共享菜单改用 `--dsw-elevation-prominent`。宿主没有模型紫 token，T1 继续退化到 business 族并保留登记，不伪造一个“看起来对”的紫色别名。

3. **交互原语收敛到 `src/client/ui/`，但不复制宿主组件。** 插件不能运行时 import 宿主 `ui-primitives`，所以复刻只共享宿主 CSS 变量、DOM 语义和交互契约。项目原语（Button、IconButton、Chip/Badge、Card、Menu、Skeleton、EmptyState、Field/Input、Tooltip）不持有产品状态、不 import 宿主服务；同一语义第三次出现才抽象。迁移必须保留原有类名、`data-*`、`data-testid` 与 ARIA，先证明行为等价，再谈视觉变化。样式仍是字符串常量加一次 `<style data-plugin-css>` 注入，不引入 Tailwind、组件库或运行时 CSS-in-JS。

4. **把规则变成会红的棘轮。** [check-ui-style.mjs](../../../../tools/check-ui-style.mjs) 接入 `npm run check`，拒绝裸色值、字面圆角、大于 500 的字重、`!important`、自造 `--dsw-*`、没有焦点对偶的 `:hover`、没有 reduced-motion 降级的动效，以及共享原语缺少焦点环。存量违规冻结在 [ui-style-baseline.json](../../../../tools/ui-style-baseline.json) 的 `file + rule + selector` 计数里：新增违规按行判红，修掉一处必须在同一提交下调计数；禁止通配条目、静默豁免和顺手洗白。C7（边框加阴影）与 C8（全圆角 `corner-shape`）明确 deferred，写清触发条件，不冒充已覆盖。守卫本身也必须通过复杂度门禁，不能一边治理 UI、一边新增 code-health 债。

5. **复刻批次的视觉验收使用运行态证据，并与产物身份绑定。** 该固定矩阵只约束已结束的 M0–M6 复刻批次：每个被改界面按 1280/1024/768/390 × 亮/暗 × DPR 2 采集，覆盖改动涉及的默认、打开、焦点、筛选、已展开、loading/empty/error 等状态；before 在改代码前从真实宿主采集，after 在代码冻结后从干净树采集。每张图和 manifest 记录 HEAD、脏树、视口、主题、locale、DPR 与 sha256。当前 UI 改动不再继承固定矩阵，按 [review.md](../../../skills/client-ui-review/references/review.md) 的影响范围选择检查；`src/client/**` 的渲染改动仍必须有 `npm run test:browser` 结果。实现者不能给自己的产物下最终结论；审查者必须能实际读图，不能读图的模型只能做静态审查。

6. **按可交付批次顺序迁移，不做一次性重写。** 顺序固定为：M0 设计源与缺口基线 → M1 token 层加共享原语试点 → M2 样式守卫 → M3 评审与验收流程 → M4 试点收口 → M5 面板 → M6 收件箱/查看器菜单/宿主 token 补课。先试点再写守卫，因为守卫要检查的规则必须先由真实迁移定形；先写守卫会把当前存量直接钉成制度。未迁移项用 G/KI 编号登记，不把“部分完成”写成“全部关闭”。

7. **证据按最终 head 收口，接受历史中间记录被取代。** 代码、截图、E2E 记录和 gate artifact 必须指向同一个可复现的干净 head；改过 `tools/**` 或 `.agents/skills/**` 后必须重录 E2E，改过 UI 后必须重拍受影响的 before/after。中间 head 的 E2E/截图保留在提交历史里，但不作为当前交付证据。基线刷新只减不增，默认走独立维护 PR；PR #89 中的刷新是用户明确要求“修到可 Merge”的一次授权例外，已在 [M6 结果](../../../../docs/plan/v0.2/handoff/ui-replication/UI_REPLICATION_M6_RESULT.md) §7 记录。

## Alternatives considered

**继续逐界面修 CSS，不建共享层。** 否决：M0 已证明问题不是单个色值，而是同一语义的第二套、第三套实现；逐点修只能消除当前症状，下一次界面扩展仍会复制一套。共享层至少把“同一语义一套实现”变成可检查的对象。

**直接复用宿主 `ui-primitives` 组件。** 否决：插件运行时不能 import 宿主组件，复制宿主源码则把宿主内部实现变成维护负担，升级宿主时没有稳定契约。只复用 CSS 变量、DOM 语义和交互契约，才能把耦合限制在公开 token 上。

**引入 Tailwind、组件库或运行时 CSS-in-JS。** 否决：存量样式是字符串常量注入，改技术栈会产生全仓格式化/构建 diff；本轮要证明的是视觉与交互契约，不是换样式工具。新增依赖也需要证明它能净减少自有代码和测试。

**先写守卫，再开始迁移。** 否决：守卫规则尚未被真实组件验证，先写会把当前 200 余处存量、错误的半径映射和本地 hex 固化成“合法基线”；M1 试点先暴露真实消费点，M2 才有稳定规则可冻结。代价是守卫晚一阶段落地，收益是基线不会制度化学错。

**一次性迁移四个界面并统一重写。** 否决：四个界面共享面板外壳但状态、数据和证据面不同；一次重写无法独立审查，任何共享原语扩展都会同时改多个界面。实际采用“试点 → 面板 → 收件箱/查看器”的批次，每批保留可回滚的绿色状态。

**用交互稿截图或单元测试代替运行态验收。** 否决：交互稿只证明设计意图，单元测试只证明逻辑状态；二者都不能证明真实宿主里的布局、主题、遮挡和键盘行为。M6 的 390px 查看器格曾实际拍到被侧栏遮住的列表面板，正是运行态断言才能发现的问题。

**只靠 reviewer 的文字结论，不强制截图和 browser 结果。** 否决：文字结论无法复核，也容易把“看起来差不多”写成通过。改为证据分级、截图矩阵、finding 四段格式和十条判红，并用 before/after sha256 与 browser 实跑结果绑定结论。

**立即把 UI 证据做成 CI 硬门禁。** 本轮否决：证据清单格式、截图成本和宿主运行环境尚未定形，仓促上 CI 会把本地重跑成本放大到每次 PR。当前先用 `test:browser` 加人工 reviewed 截图，CI 硬门禁登记为 KI-71；先让证据链稳定，再决定是否值得自动化。

## Consequences

- 四个界面的颜色、圆角、字重、hover/焦点和动效有了同一个检查面；新增 UI 代码进入共享层时天然受守卫约束。M6 结束时冻结违规为 18 条 / 186 处，`src/client/ui/**` 与 `theme.ts` 新代码零违规；M5 的 before/after 面板矩阵 11/12 逐字节相同，M6 收件箱 9/9 逐字节相同、查看器 10/10 有可解释差异。
- 组件迁移不再以“看起来一样”收口：类名、`data-*`、`data-testid`、ARIA 和键盘路径都保留，browser lane 的 63 counted / page error 0 成为行为证据；M6 把 `menu.tsx` 的 floor 从 45/25 提到 100/100，验证了打开态、Esc 与焦点归还。
- M0–M6 期间，设计源和验收口径有了单一入口：缺口状态以 [设计基线快照](../../../../docs/plan/v0.2/handoff/ui-replication/UI_REPLICATION_DESIGN_BASELINE_HANDOFF.md) §5 为准，评审规则以 [review-acceptance 快照](../../../../docs/plan/v0.2/handoff/ui-replication/UI_REPLICATION_REVIEW_ACCEPTANCE_HANDOFF.md) 为准，PR 不再用 PLAN 历史段落要求界面“改回旧样”。这些快照现已归档；当前缺口状态以 [KNOWN_ISSUES.md](../../../../docs/KNOWN_ISSUES.md) 为准，当前评审规则以 [review.md](../../../skills/client-ui-review/references/review.md) 为准。
- 复刻结束时仍有 G1/G4 部分关闭、G2/G6 开放；固定矩阵退役后，KI-65/KI-70 于 2026-11-29 关闭。当前仍开放的实现和工具项保留在 [KNOWN_ISSUES.md](../../../../docs/KNOWN_ISSUES.md)：项目记忆（KI-66）、UI evidence 的 CI 硬门禁（KI-71）和 `store-v2` 偶发 ENOTEMPTY（KI-73）。这些不否定本决策，但任何“UI 已全部复刻完成”的说法都不成立。
- 代价是宿主 token 与 DOM 结构耦合：T1 模型紫没有宿主 token，仍显示为蓝色；`CWK_CSS` 被面板与 work-item 两张表双内联，后挂载的 `.cwk-*` 会覆盖单类 `.cw-*`，新增样式必须先核对挂载顺序；`panel.tsx` 34,102 B 越过 30 KB 警戒线但未到 50 KB 硬顶。
- 证据链成本高：一次 UI 批次可能触发多次 E2E 重录、截图重拍和全量验证。M5/M6 的经验是：实现前先预检守卫、硬编码字面量、对比度和 coverage floor，代码冻结后再录最终证据；后续批次应把已知修复合并到一次冻结，而不是每修一行重录一次。
- 回滚是纯代码/文档/资产回退，没有数据迁移或持久化格式变更；按 UI 复刻提交范围做一次 revert 即可，回滚后需要重跑 `npm run build` 与相关证据。PR #89 已合并，合并后的回滚应使用新的 revert 提交，不改写已推送历史。
- 重新评估的触发条件：宿主提供模型紫或组件复用能力；宿主 token/DOM 结构发生破坏性升级；UI evidence 能稳定接入 CI 且成本低于人工复核；或下一次 UI 批次的证据重跑成本超过迁移本身。

## Testing

- [A1] `theme.ts` 的颜色角色只引用宿主 `--dsw-alias-*`，暗色由同一别名解析；新增样式不自造 `--dsw-*`，缺 token 的 T1 保留显式缺口 — `source`：[theme.ts](../../../../src/client/theme.ts)、[token-mapping 快照](../../../../docs/plan/v0.2/handoff/ui-replication/UI_REPLICATION_TOKEN_MAPPING_HANDOFF.md) §5.1。
- [A2] `src/client/ui/` 原语不持有产品状态、不 import 宿主服务；迁移调用点保留原有类名、`data-*`、`data-testid` 与 ARIA — `source`：[components 快照](../../../../docs/plan/v0.2/handoff/ui-replication/UI_REPLICATION_COMPONENTS_HANDOFF.md)、[src/client/ui/](../../../../src/client/ui/)。
- [A3] 守卫拒绝裸色值、字面圆角、字重 > 500、`!important`、自造 `--dsw-*`、无焦点对偶的 hover、无 reduced-motion 降级的动效；基线是逐 `file + rule + selector` 的棘轮，当前 18 条 / 186 处 — `tests`：[ui-style.test.mjs](../../../../tests/guards/ui-style.test.mjs)、`npm run check`、`npm run check:self-test`。
- [A4] 对当前 UI 改动，`src/client/**` 的渲染变化必须有 `npm run test:browser` 实跑结果，并按 [review.md](../../../skills/client-ui-review/references/review.md) 的影响范围选择复审状态；实现者不能给自己的产物下最终结论 — `browser`、`decisions`。
- [A5] 固定截图矩阵只属于已结束的 M0–M6 复刻批次；当前改动不继承该矩阵。历史矩阵证据已清理，追溯见 PR #89 / Git 历史 — `browser`、`decisions`。
- [A6] 收口命令在最终 head 上全绿：`npm run check`（31 PASS）、`npm run check:self-test`（10 kinds / 45 negative controls）、`npm test`（1897/1897）、`npm run test:coverage`（136/136 文件，owner map 102 文件 line 100%）、`npm run test:coverage:layered`（140 files、`ok=true`、`failures=[]`）、`npm run coverage:gaps`（missing covers: none）、`npm run typecheck`、`npm run build`、`npm run test:host-smoke`（5/5）— `tests`、`packaging`。
- [A7] `npm run test:e2e` 在最终 head 上为 6 scenarios / 153 checks，记录 `dirty=false`；`npm run fallow:audit` introduced/worsened 为 0，`npm run fallow:health` 162 条匹配刷新后的只减不增基线 — `tests`、`e2e`、`source`。
- [A8] PR #89 的最终身份可复核：最终证据 head `67a520a`（最后的代码/tools head `7b0cc84`）、`diff.sha256=552e80ae317872d711c262610a32b9a95f4e8127c8f492eb53cbbac65ab07eea`、`porcelain=[]`；`pr-gate`、`code-health`、`gate-artifact` 均通过，合并提交为 `7c658f7` — `ci-workflow`：[PR #89](https://github.com/leigangzhang/dsh-cowork/pull/89)。
- [A9] 复刻账本内的未完成项以设计基线快照 §5 与 KNOWN_ISSUES 对照；当前状态只以 [KNOWN_ISSUES.md](../../../../docs/KNOWN_ISSUES.md) 为准，当前评审规则以 [review.md](../../../skills/client-ui-review/references/review.md) 为准，不在本记录或 PR 描述中把部分关闭写成全部关闭 — `decisions`：[设计基线快照](../../../../docs/plan/v0.2/handoff/ui-replication/UI_REPLICATION_DESIGN_BASELINE_HANDOFF.md)、[KNOWN_ISSUES.md](../../../../docs/KNOWN_ISSUES.md)。
- [A10] 本记录落在 `.agents/notes/implemented/architecture/`，保留 `Problem / Decision / Alternatives considered / Consequences / Testing` 骨架，并通过 docs-only 的 `npm run check` — `decisions`。
