# UI 复刻 M4：评审与验收

Status: plan（2026-11-28；M0 定形，M4 执行）

## 目标

给四个界面一套共用的评审与验收规则：什么算证据、按什么顺序评审、什么情况直接判红、结论怎么写。工作项已有的验收清单（[visual-acceptance.md](../work-item/visual-acceptance.md) §9–§10）作为实例被沿用，本页拥有四界面共用的部分。

## 规则

### 1 独立审查

- 实现者不得给自己的产物下最终结论。AgentTeams 的门禁与评审角色归 [agent-teams.md](../../agent-teams.md)，PR 的审查与门禁归 [github-workflow.md](../../github-workflow.md)；本页只规定评审要产出什么。
- 评审者只读执行验证（重跑命令、重拍截图）；不能执行时，在结论里声明"静态审查"，不算通过。
- 一个被审产物一个结论；产物变了就重审，不复用旧结论。

### 2 证据分级

| 级 | 例子 | 能证明 | 不能证明 |
|---|---|---|---|
| 自动化元数据 | `npm run check`、[style-guard.md](style-guard.md) 的守卫、`npm run check:self-test` | token 与规则合法、文档可达 | 界面成立 |
| 行为 | `npm test`、`npm run test:coverage`、`npm run test:browser`、`npm run test:e2e`（带 exitCode） | 状态与交互逻辑 | 视觉关系 |
| 人工视觉 | 运行态截图 + 覆盖记录 | 整页关系、两主题、约束宽度 | 逻辑正确 |

三者不可互替：测试全绿不是视觉通过，截图好看也不是逻辑正确。缺哪级就写"未跑"。

### 3 截图口径

- 参数与画板沿用 [visual-acceptance.md](../work-item/visual-acceptance.md) §1：Chromium headless、`deviceScaleFactor=2`、1280×900 亮/暗各一套，窄屏 768×900；多状态拼接板每个状态保持 1280×900 内容比例。
- as-is 必须是运行态实拍；设计稿渲染图只能作目标对照（[design-baseline.md](design-baseline.md) §3）。
- before/after 必须同内容、主题、locale、视口、缩放、DPR、状态与内容锚点；before 在改代码前采集，含当时未提交的改动，不许事后用 fixture 补。
- 每张图要能被审查者按同一参数重拍（写明命令或脚本）。只截局部、看不到 tab/批注栏/footer 关系的图不能作整页证据。

### 4 评审顺序

对齐 → 空间分组 → 密度 → 层级 → 状态 → 组件选择 → 图标光学 → 几何（[deepseek-harness-ui.md](../../deepseek-harness-ui.md) §5.3）。

finding 写成可观察关系：位置（`path:line` 或截图坐标）+ 复现条件 + 必改项。"间距看起来不对""都用了 token"都不是 finding，也都不是通过理由。

### 5 覆盖记录

全面评审按"整页 → 组间 → 组内"三遍走，记录这张表：

| 列 | 内容 |
|---|---|
| 页面或弹层与入口 | 哪个界面、怎么到达 |
| 语义分组与跨组关系 | 组内 gap、组间 gap、共享轴 |
| 检查过的条件 | 两主题、390/768/1280、长内容、加载/空/错误/冲突 |
| 缺陷与 owner | finding 编号 + 负责方 |
| 修复后证据 | 截图或命令 |
| 未检查 | 明确列出 |

普通改动可以不出这张表，但必须报告"已检查无问题 / 缺陷 / 未检查"三类结果。

### 6 判红条件

任一命中即不许宣告通过：

1. 390px 出现重叠、裁切、页面级横向滚动或主操作不可达。
2. 只验一套主题；或暗色截图不是运行态。
3. 用设计稿渲染图冒充 as-is；或 before 是事后补的。
4. 通过放宽守卫、删断言、跳过用例、加永久例外换取绿色。
5. 验收清单项没有证据，结论仍写"通过"。
6. finding 没有位置或没有必改项。
7. 实现者给自己的产物下最终结论。

### 7 结论语言

每个界面按"通过 / 缺陷 / 未检查"逐项归类。缺项写清三件事：缺什么、为什么缺、下一步怎么验。不写"基本没问题"这类无法复核的句子。

### 8 交付物

- 每个界面一组运行态截图（亮/暗/768），加一条 as-is → 目标对照，目标引用该界面的设计记录与 [token-mapping.md](token-mapping.md) / [components.md](components.md)。
- 证据路径必须是被跟踪文件；不许链 `.dsh-cowork/`（gitignored，干净检出里不存在）。
- 结论进评审记录或 PR 描述，并回指 [design-baseline.md](design-baseline.md) 的缺口 id：G1（无运行态截图）、G2（缺共享基线）、G7（缺评审规则）随本阶段关闭。

## 验收清单

- [ ] 四界面各有亮/暗/768 运行态截图组，参数可复现，路径是被跟踪文件。
- [ ] 每界面有 as-is → 目标对照；before/after 口径一致。
- [ ] 每条 finding 有位置与必改项；reviewer 与实现者不是同一人。
- [ ] 全面评审有覆盖记录；普通改动有"已检查/缺陷/未检查"三类结论。
- [ ] 至少一条守卫或测试的失败记录（证明门禁真会红），与绿记录成对出现。
- [ ] 报告写明未跑项与原因；没有用测试绿替代视觉或端到端结论。
- [ ] `npm run check` 通过。

## 未决

- 截图落在哪：默认 `docs/design/ui-replication/assets/`（本功能目录只放本文档引用的资产）；若某张图属于某个 feature 界面，移到该 feature 的 `assets/` 并同步 [design/README.md](../README.md) 与 `docs/publish.json` 的分类。
- 是否新建验收记录模板：不新建。新增 `TEMPLATE.md` 要同时改 `docs/kinds.json` 与发布分类，收益不足；覆盖记录直接写进评审记录或 PR 描述。
- 390px 的"不可达主操作"需要真实触摸设备复核还是 Chromium 仿真足够：默认 Chromium 仿真，真机差异登记为未检查项，不冒充已验。
