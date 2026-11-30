# UI 复刻 M5 结果：B1 面板 tab 骨架与主题列表迁移

Status: result（2026-11-29；B1 收口记录。规则、缺口与阶段清单见 [design-baseline.md](../design/ui-replication/design-baseline.md)，下一批见 [M4 交接](UI_REPLICATION_M4_HANDOFF.md)）

B1 把面板 tab 行与主题列表迁到 [src/client/ui/](../../src/client/ui/) 的共享原语，交付 before/after 运行态矩阵与重录的 E2E 证据。B2 收件箱、B4 查看器菜单、B5 宿主 token 不在本批。

## 1 交付与提交链

| 提交 | 角色 |
|---|---|
| `16d8ad0` `feat(ui): migrate the panel tab strip and topic list to shared primitives` | 迁移实现：`panel.tsx`、`list.tsx`、`styles.ts`、`ui/button.tsx`、`ui/menu.tsx`、`ui/empty-state.tsx`、两个客户端测试、样式基线、`components.md` |
| `3e6d80c` `docs(ui-replication): capture the M5 panel migration evidence` | 12 张 after 图 + `manifest-after.json`（head=`16d8ad0`） |
| `36af674` `test(ui): ratchet the frozen baseline entry count` | 守卫字面量 19→18 |
| `b400dfc` `refactor(ui): keep the M5 batch inside the code-health gates` | code-health 修复：拆分截图脚本、注册 `npm run ui:capture`、`TopicStates` 回缩、panel 去重 |
| `6491fec` `fix(ui): align the thread-list coverage floor and lift the archive label contrast` | thread-list floor 对齐 + 归档菜单项对比度 |
| `b452e87` `docs(ui-replication): recapture the M5 after matrix on the contrast fix head` | after 重拍（head=`6491fec`；仅 menu-open 变化） |
| `dd69852` `fix(ui): lift the restore label contrast in the light menu` | 恢复菜单项对比度 |
| `d4a4d3c` `test(e2e): re-record release evidence for the restore contrast fix` | 最终 E2E 记录（head=`dd69852`） |
| 本记录 | `docs(ui-replication): close the B1 panel migration and write the result back` |

历史备注：`3b508ca`、`ce594e2`、`3188f28`、`ccdf91f` 是更早的 E2E 记录，均已被后续提交取代（未 reset/amend），不作为当前证据。

改动在源码层面对应 [theme.ts](../../src/client/theme.ts) 之外的四处扩展：[ui/button.tsx](../../src/client/ui/button.tsx) 增加 tab 语义 props 与 `buttonRef`、[ui/menu.tsx](../../src/client/ui/menu.tsx) 增加 `id`/`style`/`data`/`onKeyDown`/`menuRef` 与 `MenuItem` 的 `className`/`data`、[ui/empty-state.tsx](../../src/client/ui/empty-state.tsx) 增加 `data`、[src/client/styles.ts:415-433](../../src/client/styles.ts#L415-L433) 把菜单表面交还共享层并保留双类名选择器。

## 2 量化指标

### 2.1 样式违规（`node tools/check-ui-style.mjs`；基线 `tools/ui-style-baseline.json`）

| 范围 | 迁移前 | 迁移后 | 变化 |
|---|---|---|---|
| 冻结条目 | 19 | 18 | −1（`src/client/styles.ts` 的 `raw-color` 条目消失） |
| 冻结违规数 | 191 | 188 | −3 |
| `radius` | 101 | 99 | −2（其中 `styles.ts` 28→26） |
| `raw-color` | 16 | 15 | −1（`styles.ts` 1→0） |
| `font-weight` / `bare-hover` / `reduced-motion` | 70 / 3 / 1 | 70 / 3 / 1 | 0 |

`src/client/ui/styles.ts` 与 `theme.ts` 不在基线里：新代码零违规。守卫输出：`baseline 18 entries freeze 188 existing violations` · `ui-style-guard: ok`。

### 2.2 Browser lane 覆盖（`npm run test:browser`，HEAD `d4a4d3c`）

| 文件 | line | function | floor |
|---|---|---|---|
| `panel.tsx` | 96.26% | 97.5% | 95.89 / 97.37 |
| `list.tsx` | 100% | 92% | 100 / 90.91 |
| `ui/menu.tsx` | 100% | 100% | 45 / 25 |
| `ui/button.tsx` | 100% | 100% | — |
| `work-item/thread-list.tsx` | 99.3% | 70.59% | 99.3 / 70.59（本批对齐，见 §3） |

lane 整体 63 counted / 64 reported，page error 0。

### 2.3 截图矩阵

[assets/m5/](../design/ui-replication/assets/m5/) 下 12 张 before + 12 张 after + 两份 manifest，全部为真实宿主（DSH 0.2.1-rc.2）+ Chromium、`deviceScaleFactor=2`、`zh-CN`/`Asia/Shanghai`/`reducedMotion=reduce`。

| 格 | before | after | 一致 |
|---|---|---|---|
| 1280 亮 | [before](../design/ui-replication/assets/m5/panel-1280-light-before.png) | [after](../design/ui-replication/assets/m5/panel-1280-light-after.png) | 是 |
| 1024 亮 | [before](../design/ui-replication/assets/m5/panel-1024-light-before.png) | [after](../design/ui-replication/assets/m5/panel-1024-light-after.png) | 是 |
| 768 亮 | [before](../design/ui-replication/assets/m5/panel-768-light-before.png) | [after](../design/ui-replication/assets/m5/panel-768-light-after.png) | 是 |
| 390 亮 | [before](../design/ui-replication/assets/m5/panel-390-light-before.png) | [after](../design/ui-replication/assets/m5/panel-390-light-after.png) | 是 |
| 1280 暗 | [before](../design/ui-replication/assets/m5/panel-1280-dark-before.png) | [after](../design/ui-replication/assets/m5/panel-1280-dark-after.png) | 是 |
| 1024 暗 | [before](../design/ui-replication/assets/m5/panel-1024-dark-before.png) | [after](../design/ui-replication/assets/m5/panel-1024-dark-after.png) | 是 |
| 768 暗 | [before](../design/ui-replication/assets/m5/panel-768-dark-before.png) | [after](../design/ui-replication/assets/m5/panel-768-dark-after.png) | 是 |
| 390 暗 | [before](../design/ui-replication/assets/m5/panel-390-dark-before.png) | [after](../design/ui-replication/assets/m5/panel-390-dark-after.png) | 是 |
| 1280 亮 · 菜单打开 | [before](../design/ui-replication/assets/m5/panel-1280-light-menu-open-before.png) | [after](../design/ui-replication/assets/m5/panel-1280-light-menu-open-after.png) | **否**（§5） |
| 1280 亮 · 筛选生效 | [before](../design/ui-replication/assets/m5/panel-1280-light-filter-active-before.png) | [after](../design/ui-replication/assets/m5/panel-1280-light-filter-active-after.png) | 是 |
| 1280 亮 · 已解决展开 | [before](../design/ui-replication/assets/m5/panel-1280-light-resolved-expanded-before.png) | [after](../design/ui-replication/assets/m5/panel-1280-light-resolved-expanded-after.png) | 是 |
| 1280 亮 · tab 焦点 | [before](../design/ui-replication/assets/m5/panel-1280-light-tab-focus-before.png) | [after](../design/ui-replication/assets/m5/panel-1280-light-tab-focus-after.png) | 是 |

before 与 after 各 12 张、sha256 两两不同；before↔after 11/12 逐字节相同，唯一差异是菜单打开态（`74b33b50` → `1d6bf8bb`，见 §5）。manifest：[manifest-before.json](../design/ui-replication/assets/m5/manifest-before.json)（head=`859d9fc`、`porcelain` 2 行未跟踪项、`srcClientDirty=[]`）与 [manifest-after.json](../design/ui-replication/assets/m5/manifest-after.json)（head=`6491fec`、`porcelain=[]`、`srcClientDirty=[]`）。

### 2.4 对比度（真实宿主 `getComputedStyle` + 向上合成有效背景，WCAG 2.x；正文阈值 4.5、焦点 3）

| 文本 | 亮色 | 暗色 |
|---|---|---|
| 标题 | 18.9 | 15.03 |
| 摘要 / 时间 | 5.8 | 10.42 |
| tab 选中 / 未选中 | 18.9 / 5.8 | 17.45 / 12.11 |
| 分组标题 | 5.8 | 12.11 |
| 归档菜单项 | 5.4885 | 5.4013 |
| 恢复菜单项 | 4.9477 | 9.0794 |
| 焦点环 | 18.9 | 17.45 |

### 2.5 缩放（CSS 视口仿真，1024×720 与 853×600 × 亮/暗）

`document.scrollingElement.scrollWidth === innerWidth`（无横向滚动）；tab、刷新、首卡 open、⋯ 均在视口内且 `elementFromPoint` 命中；header / tab 行 / body 无重叠。

### 2.6 文件预算

| 文件 | 行数（base→head） | 字节（base→head） | 备注 |
|---|---|---|---|
| [panel.tsx](../../src/client/panel.tsx) | 771 → 836 | 31,576 → 34,102 | 越 30 KB 警戒、未到 50 KB 硬顶（遗留风险） |
| [styles.ts](../../src/client/styles.ts) | 1,325 → 1,320 | 31,062 → 31,946 | 删掉菜单项盒模型规则，增加对比度注释 |
| [list.tsx](../../src/client/list.tsx) | 419 → 449 | 14,387 → 15,605 | 原语替身与分状态渲染抽出后行数上升 |
| [ui/styles.ts](../../src/client/ui/styles.ts) | 109 | 3,263 | 共享组件表，本批未改 |

## 3 本批的两处修复

- **thread-list floor 对齐**：`tools/coverage-browser-floors.json` 的 `src/client/work-item/thread-list.tsx` 由 100 / 92.31 改为 99.3 / 70.59。该文件本批未改；M1/M4 的已审记录（[M4 结果 §1.3](UI_REPLICATION_M4_RESULT.md)）与 base 工作树复现都得到 99.3 / 70.59，旧 floor 从未可达，layered 与 gaps 因此一直红。本次是把 floor 对齐到已审数据，不是降低覆盖；升回 100 / 92.31 需要补 thread-list 场景，属后续覆盖任务。
- **菜单项对比度**：归档项由宿主 `state-error-primary` 改为 `color-mix(in srgb, var(--cwk-danger) 88%, var(--cwk-ink))`，恢复项由 `state-success-primary`（真实宿主解析为 `#22c55e`）改为 `color-mix(in srgb, var(--cwk-success) 62%, var(--cwk-ink))`。实测亮色 4.4976 / 2.2786 → 5.4885 / 4.9477，暗色 4.77 / 6.8913 → 5.4013 / 9.0794；无裸 hex，字号、字重与布局未动。恢复项不出现在任何截图状态中，重放 12/12 与 tracked after 相同，证明没有其他视觉变化。

## 4 可复现性与截图命令

```sh
node scripts/evidence/ui-capture.mjs --phase before --out docs/design/ui-replication/assets/m5
node scripts/evidence/ui-capture.mjs --phase after  --out docs/design/ui-replication/assets/m5
```

同一命令也注册为 `npm run ui:capture`（[package.json:77](../../package.json#L77)）。`scripts/**` 归 [tools/workflow.json](../../tools/workflow.json) 的 `source` surface 覆盖，因此不新增 workflow surface 条目；命令写在这里与 design-baseline 即可。

- **固定工作根** `/tmp/cowork-ui-capture-work`：面板会画出仓库路径，随机临时名会让 before/after 出现与 UI 无关的像素差。重放到该目录以外的 `--out`（如 `/tmp/cowork-m5-restore-check`）逐像素一致（12/12 sha256）。
- **manifest 的两项非不变量**：`generatedAt` 每次不同；`porcelain` 记录拍摄开始时的树，不是结束时的。除这两项外键序与取值稳定。
- **`--phase` 的脏树门**：`srcClientDirty` 只在 `before` 阶段拦截（before 必须来自未改 UI 的树）；`after` 按定义就在迁移后的树上拍，脏树只记录不拦截。本批修改脚本后重拍 before，12 个 sha256 与修正前完全相同，`srcClientDirty` 仍为空。
- **12 张图均由脚本内的新会话生成**：截图前重建工作根、脚本化模型与 fixture，不复用上一次的宿主状态。

## 5 有意差异

- 菜单表面归一化：卡片菜单的边框、填充、圆角、阴影、内边距与字号改由共享 `.cwk-menu` / `.cwk-menu-item` 提供——padding 3→4、项内边距 `0 9`→`5 8`、项高 28→24、字号 12→11.5、项圆角 5→8、边框/阴影换 token。这是面板菜单与查看器菜单共用一套表面的直接结果。
- `--cwk-radius-xs` 在真实宿主解析为 8px（宿主 `--dsw-radius-sm=8px`）：菜单项圆角由 5px 变 8px。
- 其余 11 格与 before 逐像素相同。

## 6 验证

| 命令 | 结果 |
|---|---|
| `npm run check` | exit 0，31 PASS，`check-invariants: ok` |
| `npm run test:coverage` | exit 0，136/136 测试文件；owner map 102 文件 line 100.00%（37357/37357） |
| `npm run typecheck` | exit 0（host + client） |
| `npm run build` | exit 0，`lib/client.js` 15552 KB |
| `npm run test:browser` | exit 0，63 counted / 64 reported，page error 0（覆盖见 §2.2） |
| `npm run test:coverage:layered -- --base 859d9fc` | exit 0，140 files，line 99.70%（43837/43968），report `ok=true`、`failures=[]` |
| `npm run coverage:gaps -- --base 859d9fc` | exit 0，`missing covers: none`（`panel.tsx` 22 行 changed-uncovered 仅 informational） |
| `npm run coverage:check` | exit 0 |
| `npm run check:self-test` | exit 0，10 check kinds + 45 negative controls |
| `npm run check:clean` | exit 0，613 文件 |
| `npm test` | exit 0，1897/1897（host-free 契约门，HEAD `3188f28`；此后只有样式、证据与文档改动） |
| `npm run test:e2e` | exit 0，6 scenarios / 153 checks；记录 `tests/e2e/evidence/0.2.0.json`（artifact.head=`dd69852`、`dirty=false`） |
| ui-capture 重放 | exit 0，12 images，12/12 sha256 与 tracked after 相同 |
| `npm run fallow:audit -- --base 859d9fc` | exit 0，verdict `pass`，`No issues in 43 changed files`，introduced / worsened 全零 |
| `node tools/check-ui-style.mjs` | exit 0，18 entries / 188 处，`ok` |
| `node --test tests/guards/ui-style.test.mjs` | exit 0，22/22 |
| `npm run gate-artifact -- --base 859d9fc`（HEAD `d4a4d3c`） | exit 0，`diff.sha256=21108393ac3be9c1af6dc84b32baffcdded11563bd491f52248752dd4ee6baad`、`diff.bytes=6751214`、`porcelain=[]`、scope committed 43 / staged 0 / unstaged 0 / untracked 0 |

`npm run fallow:health` 在本批为 exit 1（167 above threshold，gate observed=9）；同命令在 base `859d9fc` 上同样 exit 1、observed=9 → 既有 gate defect，本批 delta=0，见 [KI-72](../KNOWN_ISSUES.md)。

## 7 未运行项与未检查项

- **B2 收件箱 / B4 查看器菜单 / B5 宿主 token**：不在本批。
- **收件箱、项目记忆、工作项的 before/after**：只有主题页做了；它们的运行态截图与 before 基线随 B2 / 后续批次采集（[KI-65](../KNOWN_ISSUES.md)）。
- **loading / error notice 状态**：未采集。要制造概览/收件箱读失败需要 mock API；这两个状态的行为由 browser 场景覆盖。空态已用临时探针实测。何时补：随 B2 或下一轮 UI 批次前。
- **wide 模式（面板内容宽 ≥620px 的两列布局）**：未采集。1280 画板下宿主机侧栏内容宽约 575px，进入 narrow；B1 未改两列容器，wide 两列与收件箱列随 B2 采集，browser lane 的 1440 场景已断言 wide 行为。
- **真实浏览器 zoom**：未检查。缩放结论来自 CSS 视口仿真（1024×720、853×600），不是浏览器 zoom。
- **其余文本色**（receipt ok/error 等）：未逐项测量对比度。
- **24 张图的逐张人工视觉复核**：由评审任务执行，本记录只覆盖 sha256、尺寸、清单与重放一致性。

## 8 遗留风险

- **分支既有 code-health 红**：PR #89 的 `code-health` 还有 5 条 introduced complexity（`tools/check-ui-style.mjs`，来自更早的提交），且 `fallow:health` 在 base 即红。本批 delta 为 0（`fallow:audit --base 859d9fc` exit 0），需要一次独立的维护 PR 刷新 health 基线或拆分该守卫，见 [KI-72](../KNOWN_ISSUES.md)。
- **`panel.tsx` 体积**：34,102 B，越过 30 KB 警戒线（距 50 KB 硬顶仍有约 17 KB）。
- **并发清理偶发 ENOTEMPTY**：`store-v2.test.mjs` 的并发清理在 t17/t19 各见一次，重跑即绿；未复现、未核实根因，见 [KI-73](../KNOWN_ISSUES.md)。
- **CWK_CSS 双内联**：共享组件表同时内联进面板表与 work-item 表，后者挂载在后；面板内用单类 `.cw-*` 选择器会输给 `.cwk-*`。B4 迁查看器菜单时必须先确认这段顺序，否则菜单会被定位到视口外。

## 9 下一批

按 [M4 交接](UI_REPLICATION_M4_HANDOFF.md) 的 backlog：B2 收件箱、B4 `viewer-header.tsx` 菜单迁移与 `menu.tsx` floor 上调（已实测 100/100，floor 仍 45/25，随 B4 上调）、B5 宿主 token 补课（T1/T2/T3，含真实宿主半径刻度与 `theme.ts` 的 `xs`/`pill` 映射风险）。截图补齐（B3 剩余三界面与窄屏暗色格）随 B2 一起做。
