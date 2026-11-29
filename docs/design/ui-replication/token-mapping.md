# UI 复刻 M1：宿主 token 映射

Status: plan（2026-11-28；M0 定形，M1 执行）

## 目标

让四个界面只消费 DeepSeek Harness 宿主公开的 token，把设计稿色值降级为"宿主没有该 token 时的 fallback"，并让亮暗两主题走同一组别名。

完成判据：工作项那个 `--cwi-*` 亮色 hex 色阶（[src/client/work-item/styles.ts:38-70](../../../src/client/work-item/styles.ts#L38-L70)）不再自带颜色，暗色覆盖块（[:73-100](../../../src/client/work-item/styles.ts#L73-L100)）只剩没有别名的项；四个界面在亮色下也随宿主主题切换。

## 规则

### 1 token 层级

| 层 | 前缀 | 特性样式可以用 | 依据 |
|---|---|---|---|
| 静态色板 | `--dsw-static-*` | 不直接用 | [deepseek-harness-ui.md](../../deepseek-harness-ui.md) §2.2 |
| 语义别名 | `--dsw-alias-*` | 唯一色源 | 同上 |
| 具体面材质 | `--dsw-specific-*` | 只在宿主已定义该面的地方用（如 `--dsw-specific-sidebar-fill`） | 同上 |
| 排版/字号 | `--dsh-content-font-size*`、`--ds-font-family-*`、`--dsw-font-markdown-*` | 字号、行高、字体族的唯一来源 | §2.2、[visual-acceptance.md](../work-item/visual-acceptance.md) §1 |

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
| 次级面 | `--cwi-surface-muted` `#f2f4f7` | `--dsw-alias-interactive-bg-hover`（fallback `--dsw-alias-bg-layer-2`） | 浅色三层都是白，次级面必须用 overlay 填充才可见（[src/client/styles.ts:33-39](../../../src/client/styles.ts#L33-L39)） |
| 画布底 | `--cwi-page` `#eef1f5` | `--dsw-alias-bg-document-preview` | 暗色已用 |
| 强调 | `--cwi-accent` `#175cd3` | `--dsw-alias-state-business-primary` | 与暗色一致；不用 `brand-primary` 是待实测项，见"未决" |
| 强调底色 | `--cwi-accent-soft` `#eff8ff` | `--dsw-alias-state-business-tertiary` | |
| 成功 / 底色 | `--cwi-success` / `--cwi-success-soft` | `--dsw-alias-state-success-primary` / `-tertiary` | |
| 警告 / 底色 | `--cwi-warn` / `--cwi-warn-soft` | `--dsw-alias-state-warn-primary` / `-tertiary` | |
| 错误 / 底色 | `--cwi-danger` / `--cwi-danger-soft` | `--dsw-alias-state-error-primary` / `-tertiary` | |
| 模型回复（紫） | `--cwi-model` `#6941c6` / `--cwi-model-soft` | 无专用别名：暂用 `--dsw-alias-state-business-primary` / `-tertiary` | 暗色已这样退化，两主题因此都把"模型"显示成蓝色；这是 G3 之外的已知视觉差异，登记为 token 缺口 T1 |
| 行号槽 | `--cwi-gutter` / `--cwi-gutter-line` | `--dsw-alias-bg-layer-1` / `--dsw-alias-border-l1` | |
| 选中边 | `--cwi-selected-border` | `--dsw-alias-state-business-primary` | |
| 引用块 | `--cwi-quote-bg` / `--cwi-quote-border` | `--dsw-alias-bg-layer-2` / `--dsw-alias-border-l2` | |
| 阴影 | `--cwi-shadow` | 无别名：保留 fallback，或改宿主 elevation | 未核实宿主 elevation token 名，M1 实测 |
| 圆角 | 字面 px（存量见 [style-guard.md](style-guard.md) §6） | `--dsw-radius-sm` 等宿主刻度 | 完整刻度未核实；`--dsw-radius-sm` 是已确认使用的唯一一个 |
| 行内代码/代码块 | 已用 | `--dsw-alias-markdown-inline-code` / `--dsw-alias-markdown-code-block` | 保持 |

### 3 fallback 写法

- 只允许 `var(--dsw-alias-x, <设计稿值>)` 这一种形态；裸 `#rrggbb`、`rgba()`、`hsl()`、`white`、`black` 出现在任何声明值位置都算违规。
- fallback 的目的是"宿主没有这个别名时仍然可读"，不是"顺手登记设计色"。新代码不许为了让守卫通过而补 fallback。
- 迁移完成后，颜色声明里不应再有 `body[data-ds-dark-theme]` 覆盖块：别名由宿主按主题解析。仅当某项没有别名（阴影、模型紫）时才保留主题分支。

### 4 与几何、排版的关系

- 字号只取 `--dsh-content-font-size*`；设计稿的 8.5–11px 不照搬成产品字号（[visual-acceptance.md](../work-item/visual-acceptance.md) §1）。
- 字重 ≤500；现有超过 500 的声明由 [style-guard.md](style-guard.md) 冻结为存量例外，新增行即红。
- 半径、边框、海拔按 [deepseek-harness-ui.md](../../deepseek-harness-ui.md) §2.3：R4/R8/R12/R16/R20/R28 刻度、0.5px 中性边框、抬升面 `border: 0` + elevation。
- 两主题都要过 WCAG AA：正文 ≥ 4.5:1、大字 ≥ 3:1、焦点环与背景 ≥ 3:1（[visual-acceptance.md](../work-item/visual-acceptance.md) §2.2）。

### 5 缺 token 的处理

宿主没有对应语义时（T1 模型紫、阴影、完整半径刻度），保留 fallback 并登记在本文"token 缺口"表，写明退休触发条件。不得自造宿主命名空间的名字，也不得为此新增第三套前缀。

**token 缺口**：

| id | 缺什么 | 现状处理 | 退休触发 |
|---|---|---|---|
| T1 | 模型回复的紫族别名 | 退化到 business 族 | 宿主提供 model/agent 别名，或产品决定不再区分模型色 |
| T2 | 阴影 / elevation token 名 | 保留字面阴影 | M1 在宿主 `ui-theme` 样式表核实后替换 |
| T3 | 完整 `--dsw-radius-*` 刻度 | 只确认 `--dsw-radius-sm`；其余按字面 fallback | 同上 |

## 验收清单

- [ ] 映射表每一行都有目标宿主 token、fallback 值和消费位置（文件 + 选择器）。
- [ ] 四个界面的样式模块新增/改动行 0 处裸 hex/颜色函数/`white`/`black`；由 [style-guard.md](style-guard.md) 的守卫输出证明。
- [ ] 命中验证：在浏览器 DevTools 把 `--dsw-alias-label-primary` 改成显眼色，四界面文字跟着变；不变的项逐个登记为命中 fallback 并说明原因。
- [ ] 亮暗两主题各界面至少一张 1280×900 运行态截图（口径见 [review-acceptance.md](review-acceptance.md)）。
- [ ] 工作项的亮色 hex 色阶已删除；`body[data-ds-dark-theme]` 颜色块只剩 T1/T2/T3 登记项。
- [ ] 对比度实测：正文、状态文字、焦点环各取一处，两主题都达 AA。
- [ ] 没有新增 `--dsw-*` 名字；`--cw-*`、`--cwi-*` 每个别名都能指到宿主 token 或缺口 id。
- [ ] `npm run check` 通过；[design-baseline.md](design-baseline.md) 的 G3 标记为已关闭（补上证据路径）。

## 未决

- 强调色用 `--dsw-alias-state-business-primary` 还是 `--dsw-alias-brand-primary`：现有暗色映射用前者（[work-item/styles.ts:83](../../../src/client/work-item/styles.ts#L83)），默认沿用；M1 开工时用编辑器实测两者在两个主题下的实际色值再定，不接受凭印象选择。
- T2/T3 需要读宿主 `ui-theme` 的样式表才能确认名字；本仓库看不到那份源码，标"未核实"。
