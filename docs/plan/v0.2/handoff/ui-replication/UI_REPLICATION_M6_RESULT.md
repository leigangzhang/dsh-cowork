# UI 复刻 M6 结果：B2–B5 迁移与宿主 token 补课

> 归档记录：本文只用于追溯，不是当前 UI 规则；截图和 manifest 已清理，证据见 PR #89 / Git 历史。

Status: result（2026-11-29；B2/B3/B4/B5 收口记录。规则、缺口与阶段清单见 [design-baseline](./UI_REPLICATION_DESIGN_BASELINE_HANDOFF.md)，上一批见 [M5 结果](./UI_REPLICATION_M5_RESULT.md)）

M6 把收件箱与查看器 ⋯ 菜单迁到 [src/client/ui/](../../../../../src/client/ui) 的共享原语，补齐收件箱/查看器/项目记忆的运行态矩阵与 before 基线，并按宿主 0.2.1-rc.2 的源码核实半径、elevation 与强调色 token。T1（模型紫）没有宿主 token，继续退化。

## 1 交付与提交链

| 提交 | 角色 |
|---|---|
| `d7fa1b2` `test(ui): capture the inbox, viewer and memory surfaces` | 采集 lane 扩展：`--interface`、三类界面入口、固定短回复 |
| `f850da6` `feat(ui): migrate the inbox cards to shared primitives` | B2：`inbox.tsx`、`ui/field.tsx`、`ui/chip.tsx` |
| `a45c4af` `feat(ui): migrate the viewer overflow menu to the shared Menu` | B4：`viewer-header.tsx`、`work-item/styles.ts`、样式基线 |
| `5d89406` `fix(ui): align the theme radius scale and menu elevation with the host` | B5：`theme.ts`、`ui/styles.ts`、theme 测试、导出基线 |
| `41a679b` `fix(ui): return Escape to the viewer menu from its trigger` | 菜单首项聚焦 + 触发器的 Esc 路径 |
| `6f8a383` `docs(ui-replication): record the inbox/viewer migrations and host token audit` | `components.md`、`token-mapping.md` |
| `230146c` `test(browser): pin the fixture notification order` | 通知时间戳错开，删除随机 id 的排序抖动 |
| `c7fc485` `test(ui): ratchet the browser floors after B2/B4` | floor：menu 100/100、viewer-header 98.16/92.31 |
| `9f68864` `docs(known-issues): close the token and inbox migration issues` | KI-67/KI-68 删除，KI-65/KI-70 更新 |
| `930de42` `test(ui): isolate the panel capture from the viewer session` | 面板单独一轮页面，避免会话标题改名污染暗色格 |
| `b3fb2cc` `test(ui): keep the viewer capture in the seeded session` | 选中种子会话、按需重开面板、状态图移到默认格之后 |
| `4807fa4` `docs(ui-replication): re-capture the before matrix in the seeded session` | 最终 before（head=`d7fa1b2` + lane/fixture 补丁） |
| `49aa202` `refactor(ui): keep the inbox panel inside the complexity gate` | 状态块拆成 `InboxErrorRelay`/`InboxPlaceholder` |
| `06cd01e` `test(ui): ratchet the inbox function floor after the status split` | inbox function floor 91.89 |
| `dd3922e` `refactor(test): keep the capture lane inside the complexity gate` | 采集 lane 拆分；`fallow audit` introduced/worsened 归零 |
| `5d1123b` `docs(ui-replication): re-capture the after matrix on the refactored lane` | 最终 after（head=`dd3922e`，porcelain 空，39 张） |
| `34fe9df` `docs(ui-replication): bind the M6 evidence to the refactored lane head` | 证据 head 回写 |
| `239889b` `test(ui): bring the viewer into frame at 390 and fix the review findings` | 390 查看器遮挡修复 + 评审文档项；`assertViewerSurface` 增加遮挡检查 |
| `eb8d228` `docs(ui-replication): re-capture the before matrix with the viewer in frame` | 最终 before（head=`d7fa1b2` + lane/fixture 补丁，390 格已修） |
| `0b747e1` `docs(ui-replication): re-capture the after matrix with the viewer in frame` | 最终 after（head=`eb8d228`，porcelain 空，39 张） |
| `3ffb997` `test(e2e): re-record release evidence at the M6 closeout head` | 中间 E2E 记录（head=`34fe9df`；被后续 390 修复轮取代） |
| `b407a59` · `9a91ffb` | 结果记录的 390 修复与像素差回写 |
| `db1de44` `refactor(test): split the viewer occlusion assertion below the CRAP gate` | 遮挡断言拆成小函数，`fallow audit` 回到 introduced/worsened 0 |
| `da6df7b` `test(e2e): re-record release evidence after the lane assertion refactor` | 评审轮 E2E 记录（head=`db1de44`；被 CI 解锁轮取代） |
| `5b93771` `refactor(tools): split the style guard below the complexity thresholds` | `check-ui-style.mjs` 四个超阈值函数拆成小助手；`check-invariants.mjs` 自检箭头拆成命名控制 |
| `395da54` `chore(health): refresh the fallow health baseline (shrink-only)` | 只减不增的基线刷新（4 个文件退出、0 个新增、5 个计数下降 + 1 个严重度降级；CLI 3.43.0） |
| `7b0cc84` `docs: close KI-72 and record the code-health unblock` | 结果记录与 KI-72 关闭 |
| `67a520a` `test(e2e): re-record release evidence after the guard and baseline refresh` | 最终 E2E 记录（head=`7b0cc84`、dirty=false、6 scenarios / 153 checks） |
| 本记录 | `docs(ui-replication): close B2–B5 and write the result back` |

历史备注：`1d3cf83`、`a89eb3e` 的 before 图分别暴露了通知排序抖动与跨会话只读两个采集缺陷；`f2bd887`、`bcfd441` 的 after 图早于复杂度门修复，`731ac4b`/`8777610` 是中间 E2E 记录。它们均已被后续提交重拍/重录，不作为当前证据。

## 2 迁移结果

### 2.1 B2：收件箱

[inbox.tsx](../../../../../src/client/inbox.tsx) 的控件全部改由共享原语渲染，映射表与保留的钩子见 [components.md §1.2](./UI_REPLICATION_COMPONENTS_HANDOFF.md)。本轮新增两个向后兼容的变体：`Field` 的 `as?: 'div' | 'label'`（收件箱的 `.cw-req-field` 用自身文字命名被包裹控件）与 `Chip` 的 `accent` tone（「推荐」标记）。多行评论框、单选/复选行与状态行不在原语表内，保留原生控件/文本节点。

| 文件 | 行数（base→head） | 字节（base→head） |
|---|---|---|
| [inbox.tsx](../../../../../src/client/inbox.tsx) | 669 → 700 | 24,124 → 25,120 |
| [ui/field.tsx](../../../../../src/client/ui/field.tsx) | 64 → 92 | 1,861 → 2,712 |
| [ui/chip.tsx](../../../../../src/client/ui/chip.tsx) | 35 → 35 | 1,293 → 1,304 |

状态块在 `49aa202` 拆成 `InboxErrorRelay`（错误 + 重试）与 `InboxPlaceholder`（loading/empty 文案），`InboxPanel` 因此回到复杂度门内；渲染标记不变。视觉结果：收件箱 9 格 before/after **逐字节相同**（含通知状态），见 §2.2。浏览器场景 63 counted / page error 0；`inbox.tsx` line 100%，function 91.89%（floor 由实测值固定，见 §3.2）。

### 2.2 B3：三界面矩阵与 before 基线

assets/m6/（截图已清理，证据见 PR #89 / Git 历史） 下 58 张 PNG（before 19 + after 39）与两份 manifest：

| 界面 | before | after | 一致 |
|---|---|---|---|
| 面板 | 复用 M5 的 after 图（在 `d7fa1b2` 重放 12/12 sha256 相同） | 12 张，独立一轮页面 | 11/12 逐字节相同；仅菜单打开态变化（§2.4） |
| 收件箱 | 9 张 | 9 张 | **9/9 逐字节相同**（B2 无视觉变化） |
| 查看器 | 10 张 | 10 张 | 10/10 全部变化（B4 菜单表面、B5 纸面 R16→R12） |
| 项目记忆 | — | 8 张 | 未改动，before 会是重复像素，故不采 |

- 视口/参数：1280×900、1024×900、768×900、390×844 × 亮/暗，`deviceScaleFactor=2`、`zh-CN`/`Asia/Shanghai`、`reducedMotion=reduce`；固定工作根 `/tmp/cowork-ui-capture-work`。
- 状态：面板 4 个（菜单、筛选、已解决展开、tab 焦点）；收件箱 1 个（通知）；查看器 2 个（菜单亮/暗）。
- before manifest：head=`d7fa1b2`、`srcClientDirty=[]`，`porcelain` 记录两项补丁（采集 lane 与 fixture 时间戳）；after manifest：head=`eb8d228`、`porcelain=[]`、`srcClientDirty=[]`。
- 采集命令：

```sh
# after（当前树）
node scripts/evidence/ui-capture.mjs --phase after --interface all \
  --out docs/plan/v0.2/design/ui-replication/assets/m6
# before（d7fa1b2 工作树 + 同两项补丁）
node scripts/evidence/ui-capture.mjs --phase before --interface inbox,viewer \
  --out docs/plan/v0.2/design/ui-replication/assets/m6
```

查看器 390 格在 `239889b` 修正：宿主的右侧栏在 390px 会盖住会话区，原来的四张图其实拍到了工作项列表面板；lane 现在在该宽度收起右侧栏、拍完恢复，并要求 `cwi-viewer` 是视口中心真正命中的元素（否则直接失败）。

采集过程修掉四处不稳定性：通知时间戳与随机事件 id 的排序抖动（`230146c`）、查看器在重载页面里新建第二个会话导致跨会话只读（`b3fb2cc`）、面板暗色格被会话标题改名污染（`930de42`）、菜单状态关闭后的焦点环泄漏到默认格（`b3fb2cc`）。脚本化模型的回复固定为短文本，截图不发布 agent prompt。

### 2.3 B4：查看器 ⋯ 菜单

[viewer-header.tsx](../../../../../src/client/work-item/viewer-header.tsx) 的触发按钮改为 `Button`，浮层改为 `Menu`/`MenuItem`。查看器样式表只保留 `.cwi-menu` 的 `right/top/z-index`；边框、填充、半径、阴影、项内距、字号与 hover/focus 规则全部交回共享层。打开后首项聚焦，Esc 由共享 Menu 处理并把焦点归还触发按钮；菜单打开时文档级 Esc 兜底，指针在外点关闭。

| 指标 | 值 |
|---|---|
| [viewer-header.tsx](../../../../../src/client/work-item/viewer-header.tsx) | 7,235 → 8,228 B |
| [work-item/styles.ts](../../../../../src/client/work-item/styles.ts) | 36,435 → 36,026 B |
| `ui/menu.tsx` 浏览器覆盖 | 100% line / 100% function（floor 45/25 → 100/100） |
| `viewer-header.tsx` 浏览器覆盖 | 98.16% line / 92.31% function（floor 95.33/90.91 → 98.16/92.31） |
| 菜单打开态像素差 | 38,275 px（before/after，1280 亮；含菜单表面与评论时间标签） |

### 2.4 B5：宿主 token 补课

来源：本机安装的 `@deepseek-ai/dsh-client-ui-theme@0.2.1-rc.2/lib/client.js`（`dsh 0.2.1-rc.2`），逐字读取 `:root`/`body[data-ds-dark-theme]` 声明；token 名在全宿主客户端包内 grep。完整记录见 [token-mapping §5.1](./UI_REPLICATION_TOKEN_MAPPING_HANDOFF.md)。

| 项 | 结论 | 代码动作 |
|---|---|---|
| T2 elevation | `--dsw-elevation-stroke/-panel/-prominent/-soft` 存在，stroke 取 `alias-border-l4` | 共享菜单改用 `--dsw-elevation-prominent`，保留已评审 fallback |
| T3 半径 | xs 4 / sm 8 / md 12 / lg 16 / xl 20 / panel 28 | `theme.ts` 一步一角色；删除 `pill`（宿主无全圆角档） |
| 强调色 | `state-business-primary` = `#4176e6`（亮）/ `#7aaaff`（暗）；`brand-primary` = `#0f1115`/`#f9fafb`，是近黑/近白品牌填充 | 继续用 business 族，不改 |
| T1 模型紫 | 全部 `--dsw-*` 名称与静态色板无 model/agent/purple/violet 别名 | 保留 business 退化，T1 仍开放 |

可见影响（全部发生在查看器与菜单，面板默认格不变）：

- 纸面/查看器容器 `--cwi-radius` 由宿主 `radius-lg`（16px）解析改为 `radius-md`（12px），与 [visual-acceptance](../../design/work-item/visual-acceptance.md) 的「纸面圆角 12px」一致。1280 默认格差约 3.6k px（亮 3,633 / 暗 3,588），集中在四角圆角与评论栏的相对时间标签；后者随拍摄时刻变化，不是本批 UI 变化。
- `--cwi-radius-xs` 的实际解析值由 8px（原映射到 `radius-sm`）改为 4px（`radius-xs`），消费它的小徽章（`.cwi-kind`、`.cwi-type-chip`、`.cwi-inline-code`、`.cwi-diagram-error-snippet`、`.cwi-anchor-chip`）因此 R8→R4。查看器截图能看到 `.cwi-type-chip`；**工作项列表/批注栏没有 before/after，这项标未检查**，随 [KI-65](../../../../KNOWN_ISSUES.md) 的下一轮截图补证。
- 共享菜单外框 R8→R12、项 R8 不变（原先 `xs` 被错误映射到 8px，修正后显式用 `sm`）；阴影由本地 `color-mix` 改为宿主 elevation。面板菜单打开态差 18,368 px（逻辑坐标 1146,482–1279,554）。
- 样式守卫：冻结条目 18 不变，违规 188→186（radius 99→98、raw-color 15→14，均来自删除查看器菜单自有规则）。

## 3 量化

### 3.1 样式守卫

`node tools/check-ui-style.mjs`：18 entries / 186 violations，`ok`。

| 规则 | M5 后 | M6 后 |
|---|---|---|
| radius | 99 | 98 |
| raw-color | 15 | 14 |
| font-weight | 70 | 70 |
| bare-hover | 3 | 3 |
| reduced-motion | 1 | 1 |

`src/client/ui/**` 与 `theme.ts` 不在基线里，新代码零违规。

### 3.2 Browser lane 覆盖（`npm run test:browser` 在 `49aa202` 上 63 counted / 64 reported、page error 0；最终 layered 在 `da6df7b` 上按同一 floors 通过）

| 文件 | line | function | floor（M6 后） |
|---|---|---|---|
| [inbox.tsx](../../../../../src/client/inbox.tsx) | 100% | 91.89% | 100 / 91.89 |
| [ui/menu.tsx](../../../../../src/client/ui/menu.tsx) | 100% | 100% | 100 / 100 |
| [ui/field.tsx](../../../../../src/client/ui/field.tsx) | 100% | 100% | 100 / 100 |
| [ui/chip.tsx](../../../../../src/client/ui/chip.tsx) | 100% | 100% | 100 / 100 |
| [viewer-header.tsx](../../../../../src/client/work-item/viewer-header.tsx) | 98.16% | 92.31% | 98.16 / 92.31 |

`49aa202` 之后只改了采集脚本、证据、文档与 floors；最终 `npm run test:coverage:layered -- --base 59807cc` 在 `da6df7b` 上重跑 browser lane（head 相同、porcelain 空、dirty=false）并复用同一 floors。

### 3.3 截图一致性

- 面板：与 M5 的 after 图 11/12 sha256 相同，唯一变化是菜单打开态（§2.4）。
- 收件箱：9/9 sha256 相同。
- 查看器：10/10 不同，差异范围分别是四角圆角与相对时间标签（默认态）与菜单表面（打开态）；时间标签随拍摄时刻变化。
- 项目记忆：8 张 after，未改动；不采 before 的原因见 §2.2。运行态截图里会话区的时钟标签随拍摄时间变化，项目记忆只作 as-is，不做逐像素对比。

### 3.4 对比度

本批没有改文本、强调或焦点颜色：菜单文本仍是 `--cwk-ink`，hover 仍是 `surfaceMuted`，焦点环仍是 2px accent；变化只有半径、elevation 与焦点行为。M5 §2.4 的共享菜单项与焦点环实测（亮色 5.4885 / 4.9477 / 18.9，暗色 5.4013 / 9.0794 / 17.45）仍适用。**未重测**：新增的查看器菜单项与纸面正文没有单独测量对比度。

### 3.5 缩放

未重测。M5 的 CSS 视口仿真结论（1024×720、853×600 无横向滚动、无重叠）覆盖的是面板；本批新增的收件箱/查看器/项目记忆没有做 125%/150% 缩放检查。

### 3.6 文件预算

| 文件 | 行数（base→head） | 字节（base→head） | 备注 |
|---|---|---|---|
| [inbox.tsx](../../../../../src/client/inbox.tsx) | 669 → 700 | 24,124 → 25,120 | 低于 30 KB 警戒线 |
| [viewer-header.tsx](../../../../../src/client/work-item/viewer-header.tsx) | 209 → 241 | 7,235 → 8,228 | 小文件 |
| [ui/styles.ts](../../../../../src/client/ui/styles.ts) | 109 → 98 | 3,263 → 2,834 | 删掉暗色阴影块 |
| [theme.ts](../../../../../src/client/theme.ts) | 139 → 150 | 5,266 → 5,751 | 半径表扩到 6 档 |
| [work-item/styles.ts](../../../../../src/client/work-item/styles.ts) | 403 → 402 | 36,435 → 36,026 | 删掉菜单自有表面 |

## 4 验证

| 命令 | 结果 |
|---|---|
| `npm run check` | exit 0，31 PASS，`check-invariants: ok` |
| `npm run check:self-test` | exit 0，10 check kinds + 45 negative controls |
| `npm run check:clean` | exit 0，675 文件 |
| `npm test` | exit 0，1897/1897 |
| `npm run test:coverage` | exit 0，136/136 测试文件；owner map 102 文件 line 100.00%（37356/37356） |
| `npm run typecheck` | exit 0（host + client） |
| `npm run build` | exit 0（layered 的 build 阶段），`lib/client.js` 15,552 KB |
| `npm run test:browser` | exit 0，63 counted / 64 reported，page error 0（head `49aa202`） |
| `npm run test:coverage:layered -- --base 59807cc` | exit 0，140 counted files，line 99.71%（43882/44011）；`ok=true`、`failures=[]`，head `da6df7b`、porcelain 空；browser lane 同 head、dirty=false |
| `npm run coverage:gaps -- --base 59807cc` | exit 0，`missing covers: none`；`viewer-header.tsx` 93/96/97 是 informational 的 changed-uncovered |
| `npm run coverage:check` | exit 0 |
| `npm run test:e2e` | exit 0，6 scenarios / 153 checks；记录 `tests/e2e/evidence/0.2.0.json`（artifact.head=`7b0cc84`、dirty=false） |
| `npm run fallow:audit -- --base ffd53e3`（PR base） | exit 0；`complexity_introduced=0`、`complexity_worsened=0`（19 条 inherited 被排除）；`scripts/ci/fallow-gate.mjs` 通过 |
| `npm run fallow:health` | exit 0；162 above threshold（10,058 analyzed），refreshed baseline 全部匹配（4 个文件退出、0 个新增、5 个计数下降 + 1 个严重度降级；总 finding 255→223） |
| `npm run gate-artifact -- --base 59807cc` | exit 0，head=`67a520a`、`diff.sha256=552e80ae317872d711c262610a32b9a95f4e8127c8f492eb53cbbac65ab07eea`、`diff.bytes=15,492,169`、`porcelain=[]` |
| `node tools/check-ui-style.mjs` | exit 0，18 entries / 186 处，`ok` |
| `node --test tests/client/theme.test.mjs` | exit 0，4/4 |
| `node --test tests/client/inbox-model.test.mjs` | exit 0 |
| ui-capture 重放 | after 39 张（head `eb8d228`，390 格为收起右栏后的查看器）；before 19 张（head `d7fa1b2` + 两项补丁） |

## 5 未运行与未检查

- **对比度**：查看器菜单项与纸面正文未单独测量（§3.4）；M5 的共享菜单实测被引用，不是本批新证据。
- **125%/150% 缩放**：新增三界面未做缩放检查（§3.5）。
- **loading / error / empty 状态截图**：收件箱与查看器仍只由 browser 场景覆盖，没有运行态截图。
- **wide 模式**（面板内容 ≥620px 的两列布局）：1280 画板下侧栏内容宽约 575px，仍进窄栏；未采集。
- **工作项列表/批注栏**：before/after 与窄屏暗色仍缺，见 [KI-65](../../../../KNOWN_ISSUES.md) / [KI-70](../../../../KNOWN_ISSUES.md)。
- **真实触摸设备**：390px 仍为 Chromium 仿真。
- **`npm run test:e2e:live` / `test:e2e:bash`**：观察性 lane，本批未跑。
- ~~`npm run fallow:health`~~：已随本轮 CI 解锁修复并实跑 exit 0（§4）。

## 6 有意差异

- 查看器纸面与容器圆角 16px→12px（T3 修正，回到设计值）。
- 小徽章（`.cwi-kind`/`.cwi-type-chip` 等）圆角 8px→4px（`xs` 修正）；工作项列表/批注栏的证据缺口见 §2.4。
- 共享菜单外框 8px→12px、项圆角保持 8px、阴影改为宿主 elevation；查看器菜单项内距 `6 8`→`5 8`、字号 11→11.5、圆角 5→8（与面板菜单统一）。
- 收件箱 9 格逐字节相同，没有有意差异。

## 7 遗留风险

- **T1 模型紫**：宿主没有该 token，模型标记继续显示为蓝色；登记在 [token-mapping](./UI_REPLICATION_TOKEN_MAPPING_HANDOFF.md) T1。
- **`inbox.tsx` function 覆盖 91.89%**：主函数与其状态块都被场景覆盖，line 仍是 100%；floor 按实测固定（§3.2）。未覆盖的是少数条件回调，补一个点击路径可继续上调。
- **`code-health` 已关闭**：PR base `main`（`ffd53e3`）上的 `fallow:audit` 为 0 introduced / 0 worsened，`fallow:health` exit 0（162 above threshold），CI 的 `code-health` 与 `pr-gate` 已 SUCCESS。守卫拆分见 `5b93771`，基线刷新见 `395da54`。
- **基线刷新的流程例外**：仓库规则要求基线刷新走独立维护 PR、逐条审阅，本轮按用户明确要求“修复 PR #89 遗留问题、直到可 Merge”在本 PR 内完成。刷新是**只减不增**的（4 个文件退出、0 个新增条目、5 个计数下降 + 1 个严重度降级，pinned fallow 3.43.0），并由独立评审逐项复核；这是规则的一次显式用户授权例外，不是新的默认做法。
- **`panel.tsx` 体积**：34,102 B（M5 记录），本批未改，仍越 30 KB 警戒。
- **采集 lane 的状态依赖**：截图对宿主会话标题、通知排序与焦点位置敏感，本批用四处补丁固定；后续改 fixture 或宿主栏行为时先重放 before/after。

## 8 下一批

- 工作项列表/批注栏的 before/after 与窄屏暗色格（[KI-65](../../../../KNOWN_ISSUES.md) / [KI-70](../../../../KNOWN_ISSUES.md)）。
- 项目记忆实现（[KI-66](../../../../KNOWN_ISSUES.md)），不在 UI 复刻范围内。
- wide 模式与 loading/error 状态截图；UI evidence 的 CI 硬门禁（[KI-71](../../../../KNOWN_ISSUES.md)）。
