# UI 复刻 M1 结果：token 层与公共组件试点迁移

Status: result（2026-11-28；M1 实施记录。规则本体见 [design/ui-replication/token-mapping.md](../design/ui-replication/token-mapping.md) 与 [components.md](../design/ui-replication/components.md)）

## 1 交付

| 交付物 | 内容 |
|---|---|
| [src/client/theme.ts](../../src/client/theme.ts) | `COWORK_ALIASES`（18 个语义角色 → 宿主 `--dsw-alias-*`）、`COWORK_DARK_OVERRIDES`（暗色 fallback）、`COWORK_THEME_CSS`（角色块 + 暗色块 + 半径块） |
| [src/client/ui/styles.ts](../../src/client/ui/styles.ts) | `CWK_CSS` = 别名层 + 组件规则；按角色取色（`aliasVar`/`darkVar`），零裸色值、零字面半径 |
| `src/client/ui/{button,icon-button,chip,card,menu,skeleton,empty-state,field,tooltip}.tsx` | 九个原语，props 契约按 components.md |
| 迁移 | `work-item/list.tsx`（卡片、chip、过滤、搜索、骨架、空/错态）、`thread-list.tsx`（头部、排序菜单、更早、已解决行）、`thread-card.tsx`（卡片根、锚点 chip、模型徽章、引用、投递重试、动作行）、`rail.tsx`（抽屉关闭、返回列表） |
| token 迁移 | `work-item/styles.ts` 的 `--cwi-*` 亮色 hex 块改为 `var(--cwk-*)` 别名，删除 `body[data-ds-dark-theme]` 覆盖块；`styles.ts` 内联同一别名层 |

`--cwk-*` 别名层被内联进面板与查看器两张样式表，而不是第三个 `<style>` 标签：两个界面各自必须在场，且没有哪个界面能证明自己负责挂载一个共享标签。

## 2 迁移前后差异（逐条）

浏览器 lane 的 6 个场景全部通过（下 §4），配色由 token 决定；以下差异是 **有意的**，逐条记录：

1. **亮色取值来源改变。** 工作项亮色不再用本地 hex（`#101828` 等），改为同名宿主别名；宿主发布别名时以宿主值为准，这是 G3 的关闭方式。
2. **`--cwi-model-border`** `#e9e4ff` → `var(--cwk-borderSoft)`：附件"模型生成"徽章边框由紫调中性化为主题边框色。
3. **行号槽** `--cwi-gutter` `#fbfcfd` → 纸面色；`--cwi-gutter-line` `#f1f3f6` → 分隔线色。
4. **选中边与引用块**（`--cwi-selected-border`、`--cwi-quote-border`）改为 `color-mix(accent, surface)`，不再写死浅蓝。
5. **阴影** `#10182808` → `color-mix(ink 5%, transparent)`，暗色由 dark 块给出。
6. **批注栏排序**：`按位置排序` 由 `span` 变为按钮（同类名 `cwi-rail-sort`，新增 `cwk-menu-trigger` 与 `data-testid="cwi-rail-sort"`），点开是 `Menu`；默认顺序不变，行为增量只有"按时间排序"。
7. **图标按钮**：`clear`（×）等经 `IconButton` 渲染，多一个 `title`（悬停文案），多一层 `span.cwk-tip`；无布局变化。
8. **错误/空态**：加上 `role="alert"` / 默认无 role，元素与类名不变。
9. **卡片的 `data-*`** 全部保留（`data-artifact-id`、`data-status`、`data-thread-id`、`data-selected`、`data-summary` …），`data-testid` 一字未改。

## 2.1 运行态截图（M1 试点两界面）

真实宿主 + Chromium 采集，放在 [assets/m1/](../design/ui-replication/assets/m1/)：

| 文件 | 界面 | 视口 | 主题 | 状态 |
|---|---|---|---|---|
| [work-item-list-1280-light.png](../design/ui-replication/assets/m1/work-item-list-1280-light.png) | WorkItemList | 1280×900 | 亮 | Cowork 面板工作项 tab，`wide` 宽度模式（面板 575px），1 张卡「浏览器交付物 · 需反馈」 |
| [work-item-list-1024-light.png](../design/ui-replication/assets/m1/work-item-list-1024-light.png) | WorkItemList | 1024×900 | 亮 | 同上，面板 343px，`narrow` 模式 |
| [work-item-list-768-light.png](../design/ui-replication/assets/m1/work-item-list-768-light.png) | WorkItemList | 768×900 | 亮 | 同上，面板 311px |
| [work-item-list-390-light.png](../design/ui-replication/assets/m1/work-item-list-390-light.png) | WorkItemList | 390×844 | 亮 | 同上，面板占满宽度（389px） |
| [work-item-list-1280-dark.png](../design/ui-replication/assets/m1/work-item-list-1280-dark.png) | WorkItemList | 1280×900 | 暗 | 同上第一行 |
| [comment-rail-1280-light.png](../design/ui-replication/assets/m1/comment-rail-1280-light.png) | CommentRail | 1280×900 | 亮 | 查看器 + 右栏 336px 并排，批注 1 条 |
| [comment-rail-1024-light.png](../design/ui-replication/assets/m1/comment-rail-1024-light.png) | CommentRail | 1024×900 | 亮 | 同上 |
| [comment-rail-768-light.png](../design/ui-replication/assets/m1/comment-rail-768-light.png) | CommentRail | 768×900 | 亮 | 右栏改底部抽屉（`data-drawer="true"`） |
| [comment-rail-390-light.png](../design/ui-replication/assets/m1/comment-rail-390-light.png) | CommentRail | 390×844 | 亮 | 同上，抽屉覆盖正文 |
| [comment-rail-1280-dark.png](../design/ui-replication/assets/m1/comment-rail-1280-dark.png) | CommentRail | 1280×900 | 暗 | 同 1280 亮色行 |

采集口径与复现条件：

- 宿主：`dsh web`（`0.2.1-rc.2`）临时 profile，脚本化模型；Chromium `deviceScaleFactor=2`、locale `zh-CN`、时区 `Asia/Shanghai`；视口即画板（1280×900 / 1024×900 / 768×900 / 390×844），截图为整视口，含宿主外壳。
- 数据：`tests/browser/fixtures.mjs` 的 primary 工程（工作项「浏览器交付物」、1 条批注、状态「需反馈」），会话先发起一轮对话再切 tab。
- 场景差异：列表图保持右侧栏展开；右栏图先点「收起右侧边栏」把面板移出视口，让查看器占满宽度（否则 390px 下侧栏会盖住查看器，拍不到右栏）。这是两张图场景不同的唯一原因。
- 暗色：宿主跟随系统配色，用 `colorScheme: dark` 仿真后重载，`body[data-ds-dark-theme]` 生效；只采 1280 一档（其余宽度由亮色两档覆盖）。
- 十张图 sha256 两两不同，没有一张是另一张的重复帧。

口径仍是 [review-acceptance.md](../design/ui-replication/review-acceptance.md) §3 的"运行态实拍、非设计稿渲染图"；本轮没有 before/after 对照（M1 之前没有运行态基线，见 G1 剩余项）。

## 3 覆盖率登记

| 文件 | lane | 采用值 |
|---|---|---|
| `src/client/theme.ts`、`src/client/ui/styles.ts` | unit | 由 `tests/client/theme.test.mjs`、`tests/client/ui/ui-components.test.mjs` 全量执行 |
| 九个 `ui/*.tsx` | browser | 实测后登记：card 91/100，menu 45/25，其余 100/100 |

`menu.tsx` 的 floor 低于其余组件，原因写在明处：`Menu` 的**打开态**只有点击新增的排序触发器才可达，而 t2 不改浏览器场景（`tests/browser/**` 不在 inScope）。关闭态每次渲染都会执行，所以行覆盖 45.71%、函数覆盖 25%。补齐路径是 M2 把排序菜单写进场景，或把 `viewer-header` 的 ⋯ 菜单迁到同一原语后由既有场景覆盖。

## 4 验证

| 命令 | 结果 |
|---|---|
| `npm run test:coverage` | 未通过：`tests/guards/clean-check.test.mjs` 内嵌的 `npm run check` 红在 `client-style-guard`（原因见 §5，t3 所属） |
| `npm run typecheck` | 通过 |
| `npm run build` | 通过 |
| `npm run test:browser` | 通过：63 计分 / 64 报告，9 个 ui 文件按上表计分 |
| `npm test` | 1893 项中 3 项失败：`check:clean`（内嵌 `npm run check`）、`tests/guards/ui-style.test.mjs` 的 current-tree 与 CLI 两项；三者根因都是 §5 的 baseline 过期 |

## 5 与其他任务的边界

- `tools/ui-style-baseline.json` 未改动（按 t2 合同）。该基线按迁移前样式冻结，M1 删掉了 33 处裸色值与 2 处无配对的 hover，因此守卫报"baseline count matches nothing"；由 t3 在 t2 完成后刷新。在刷新前，`npm run check`、`npm test`、`npm run test:coverage` 都会因这一条而红，这不是 M1 代码的缺陷。
- 新增文件需要三处登记，其中两处已在 t2 合同内（`tools/coverage-map.json`、`tools/coverage-browser-floors.json`）；第三处 `scripts/evidence/client-coverage.mjs` 的 `CLIENT_BROWSER_TSX` 由 `tests/browser/coverage-map.test.mjs` 强制"等于 src/client 下全部 TSX"，不登记就红，因此一并加入。
- `src/**` 改动会让 `tests/e2e/evidence/0.2.0.json` 的 artifact.head 过期（`e2e-catalog` 红），恢复动作是 `npm run test:e2e -- --record`；该命令拒绝脏工作区（`git status --porcelain` 含未跟踪文件即拒绝）。t2 期间工作区里还有 t3 未提交的文件，因此重录要排在 t3 提交之后。顺序：t3 提交 → 重录 E2E → `npm run check` / `npm run test:coverage` / `npm test` 才算跑通。

## 6 未做

- 面板与收件箱界面（`src/client/panel.tsx`、`inbox.tsx`、`list.tsx`）未迁移：不在 t2 的 inScope。
- 视觉规则（尺寸、间距、字重）仍留在两张既有样式表；M1 只把颜色与半径收进别名层，M2 才收敛控件几何。
- 运行态 before/after 截图（G1）。
