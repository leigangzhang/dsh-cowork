# UI 复刻 M1：宿主 token 映射

> 归档记录：本文只用于追溯，不是当前 UI 规则；截图和 manifest 已清理，证据见 PR #89 / Git 历史。

Status: plan（2026-11-28；M0 定形，M1 执行）

## 目标

让四个界面只消费 DeepSeek Harness 宿主公开的 token，把设计稿色值降级为"宿主没有该 token 时的 fallback"，并让亮暗两主题走同一组别名。

完成判据：工作项那个 `--cwi-*` 亮色 hex 色阶（[src/client/work-item/styles.ts:38-70](../../../../../src/client/work-item/styles.ts#L38-L70)）不再自带颜色，暗色覆盖块（[:73-100](../../../../../src/client/work-item/styles.ts#L73-L100)）只剩没有别名的项；四个界面在亮色下也随宿主主题切换。

## 规则

### 1 token 层级

| 层 | 前缀 | 特性样式可以用 | 依据 |
|---|---|---|---|
| 静态色板 | `--dsw-static-*` | 不直接用 | [deepseek-harness-ui.md](./UI_REPLICATION_SOURCE_STUDY_RESULT.md) §2.2 |
| 语义别名 | `--dsw-alias-*` | 唯一色源 | 同上 |
| 具体面材质 | `--dsw-specific-*` | 只在宿主已定义该面的地方用（如 `--dsw-specific-sidebar-fill`） | 同上 |
| 排版/字号 | `--dsh-content-font-size*`、`--ds-font-family-*`、`--dsw-font-markdown-*` | 字号、行高、字体族的唯一来源 | §2.2、[visual-acceptance.md](../../design/work-item/visual-acceptance.md) §1 |

`--dsw-*` 是宿主拥有的命名空间：项目不得新造 `--dsw-` 名字。项目自己的薄层别名只有 `--cw-*`（面板）与 `--cwi-*`（工作项），并且每个都必须写明它映射到哪个宿主 token。

### 2 映射表

行取自现有两个色阶与实测消费点；"现状"列是迁移前的代码事实，"目标"列是 M1 的落点。

| 设计语义 | 现状（工作项别名） | 目标宿主 token | 说明 |
|---|---|---|---|
| 主文字 | `--cwi-ink` `#101828` | `--dsw-alias-label-primary` | 暗色已这样映射 |
| 次要文字 | `--cwi-muted` `#475467` | `--dsw-alias-label-secondary` | 同上 |
| 辅助文字 | `--cwi-soft` `#98a2b3` | `--dsw-alias-label-tertiary` | 同上 |
| 边框 | `--cwi-border` `#e4e7ec` | `--dsw-alias-border-l2` | 0.5px hairline |
| 分隔线 | `--cwi-border-soft` `#eef0f3` | `--dsw-alias-border-l1` | |
| 纸面/卡片面 | `--cwi-surface` `#fff` | `--dsw-alias-bg-layer-1` | |
| 次级面 | `--cwi-surface-muted` `#f2f4f7` | `--dsw-alias-interactive-bg-hover`（fallback `--dsw-alias-bg-layer-2`） | 浅色三层都是白，次级面必须用 overlay 填充才可见（[src/client/styles.ts:33-39](../../../../../src/client/styles.ts#L33-L39)） |
| 画布底 | `--cwi-page` `#eef1f5` | `--dsw-alias-bg-document-preview` | 暗色已用 |
| 强调 | `--cwi-accent` `#175cd3` | `--dsw-alias-state-business-primary` | 与暗色一致；不用 `brand-primary` 是待实测项，见"未决" |
| 强调底色 | `--cwi-accent-soft` `#eff8ff` | `--dsw-alias-state-business-tertiary` | |
| 成功 / 底色 | `--cwi-success` / `--cwi-success-soft` | `--dsw-alias-state-success-primary` / `-tertiary` | |
| 警告 / 底色 | `--cwi-warn` / `--cwi-warn-soft` | `--dsw-alias-state-warn-primary` / `-tertiary` | |
| 错误 / 底色 | `--cwi-danger` / `--cwi-danger-soft` | `--dsw-alias-state-error-primary` / `-tertiary` | |
| 模型回复（紫） | `--cwi-model` `#6941c6` / `--cwi-model-soft` | 无专用别名：暂用 `--dsw-alias-state-business-primary` / `-tertiary` | T1 未关闭：宿主 0.2.1-rc.2 的 `--dsw-*` 清单里没有 model/agent/purple 别名，静态色板也没有紫色。两主题都把"模型"显示成蓝色，登记为 token 缺口 T1 |
| 行号槽 | `--cwi-gutter` / `--cwi-gutter-line` | `--dsw-alias-bg-layer-1` / `--dsw-alias-border-l1` | |
| 选中边 | `--cwi-selected-border` | `--dsw-alias-state-business-primary` | |
| 引用块 | `--cwi-quote-bg` / `--cwi-quote-border` | `--dsw-alias-bg-layer-2` / `--dsw-alias-border-l2` | |
| 阴影 | `--cwi-shadow`（本界面仍自有） | `--dsw-elevation-prominent` / `-panel` / `-soft` | T2 已核实；共享菜单用 prominent，见 §5 |
| 圆角 | 字面 px（存量见 [style-guard.md](./UI_REPLICATION_STYLE_GUARD_HANDOFF.md) §6） | `--dsw-radius-xs` … `--dsw-radius-panel` | T3 已核实：宿主刻度 xs 4 / sm 8 / md 12 / lg 16 / xl 20 / panel 28；`theme.ts` 一步一角色，删掉 `pill` |
| 行内代码/代码块 | 已用 | `--dsw-alias-markdown-inline-code` / `--dsw-alias-markdown-code-block` | 保持 |

### 3 fallback 写法

- 只允许 `var(--dsw-alias-x, <设计稿值>)` 这一种形态；裸 `#rrggbb`、`rgba()`、`hsl()`、`white`、`black` 出现在任何声明值位置都算违规。
- fallback 的目的是"宿主没有这个别名时仍然可读"，不是"顺手登记设计色"。新代码不许为了让守卫通过而补 fallback。
- 迁移完成后，颜色声明里不应再有 `body[data-ds-dark-theme]` 覆盖块：别名由宿主按主题解析。仅当某项没有别名（阴影、模型紫）时才保留主题分支。

### 4 与几何、排版的关系

- 字号只取 `--dsh-content-font-size*`；设计稿的 8.5–11px 不照搬成产品字号（[visual-acceptance.md](../../design/work-item/visual-acceptance.md) §1）。
- 字重 ≤500；现有超过 500 的声明由 [style-guard.md](./UI_REPLICATION_STYLE_GUARD_HANDOFF.md) 冻结为存量例外，新增行即红。
- 半径、边框、海拔按 [deepseek-harness-ui.md](./UI_REPLICATION_SOURCE_STUDY_RESULT.md) §2.3：R4/R8/R12/R16/R20/R28 刻度、0.5px 中性边框、抬升面 `border: 0` + elevation。
- 两主题都要过 WCAG AA：正文 ≥ 4.5:1、大字 ≥ 3:1、焦点环与背景 ≥ 3:1（[visual-acceptance.md](../../design/work-item/visual-acceptance.md) §2.2）。

### 5 缺 token 的处理

宿主没有对应语义时（T1 模型紫），保留 fallback 并登记在本文"token 缺口"表，写明退休触发条件。不得自造宿主命名空间的名字，也不得为此新增第三套前缀。

### 5.1 实测记录（B5，2026-11-29）

来源：本机安装的宿主包 `@deepseek-ai/dsh-client-ui-theme@0.2.1-rc.2/lib/client.js`（`dsh 0.2.1-rc.2`），逐字提取 `:root` / `body[data-ds-dark-theme]` 声明；`grep -rho -- '--dsw-[a-z0-9-]*'` 覆盖宿主全部客户端包。

| 族 | 宿主 token | 实测值 |
|---|---|---|
| 半径 | `--dsw-radius-xs/sm/md/lg/xl/panel` | 4 / 8 / 12 / 16 / 20 / 28 px |
| 海拔 | `--dsw-elevation-stroke`、`-panel`、`-prominent`、`-soft` | stroke `0 0 0 .5px var(--dsw-elevation-stroke-color)`，stroke-color 取 `alias-border-l4`；panel/prominent/soft 各带两层低透明度阴影 |
| 强调（亮） | `--dsw-alias-state-business-primary` → `--dsw-static-deepseek-500` | `#4176e6` |
| 强调（暗） | `--dsw-alias-state-business-primary` → `--dsw-static-deepseek-400` | `#7aaaff` |
| brand（亮/暗） | `--dsw-alias-brand-primary` | `#0f1115` / `#f9fafb`（近黑/近白，是品牌填充与反色文字，不是强调色） |
| 模型紫 | 无 | 全部 `--dsw-*` 名称与静态色板都没有 model/agent/purple/violet 别名；T1 保持退化 |

结论文档化在 [design-baseline](./UI_REPLICATION_DESIGN_BASELINE_HANDOFF.md) §6。

**token 缺口**：

| id | 缺什么 | 现状处理 | 退休触发 |
|---|---|---|---|
| T1 | 模型回复的紫族别名 | 退化到 business 族（`#4176e6` / `#7aaaff`） | 宿主提供 model/agent 别名，或产品决定不再区分模型色 |
| T2 | 阴影 / elevation token 名 | **已核实**：共享菜单用 `--dsw-elevation-prominent`，fallback 是已评审的本地阴影；查看器其余自有阴影按守卫基线冻结 | 宿主改 elevation 材质时 |
| T3 | 完整 `--dsw-radius-*` 刻度 | **已核实并修正**：`theme.ts` 一步一角色（xs→xs … panel→panel），删掉 `pill`；全圆角控件用已评审字面量，不映射到任何宿主档 | 宿主新增全圆角档时 |

## 验收清单

- [ ] 映射表每一行都有目标宿主 token、fallback 值和消费位置（文件 + 选择器）。
- [ ] 四个界面的样式模块新增/改动行 0 处裸 hex/颜色函数/`white`/`black`；由 [style-guard.md](./UI_REPLICATION_STYLE_GUARD_HANDOFF.md) 的守卫输出证明。
- [ ] 命中验证：在浏览器 DevTools 把 `--dsw-alias-label-primary` 改成显眼色，四界面文字跟着变；不变的项逐个登记为命中 fallback 并说明原因。
- [ ] 亮暗两主题各界面至少一张 1280×900 运行态截图（口径见 [review-acceptance.md](./UI_REPLICATION_REVIEW_ACCEPTANCE_HANDOFF.md)）。
- [ ] 工作项的亮色 hex 色阶已删除；`body[data-ds-dark-theme]` 颜色块只剩 T1/T2/T3 登记项。
- [ ] 对比度实测：正文、状态文字、焦点环各取一处，两主题都达 AA。
- [ ] 没有新增 `--dsw-*` 名字；`--cw-*`、`--cwi-*` 每个别名都能指到宿主 token 或缺口 id。
- [ ] `npm run check` 通过；[design-baseline.md](./UI_REPLICATION_DESIGN_BASELINE_HANDOFF.md) 的 G3 标记为已关闭（补上证据路径）。

## 未决

- **已决**：强调色继续用 `--dsw-alias-state-business-primary`。实测 business 是 `#4176e6`/`#7aaaff`，brand 是 `#0f1115`/`#f9fafb`——brand 是近黑/近白的品牌填充与反色文字，用作强调会在亮色下变成黑色链接；不改。
- T1 仍是开放缺口；T2/T3 已按 §5.1 的宿主源码关闭，残留的自有阴影登记在守卫基线而不是本文。
