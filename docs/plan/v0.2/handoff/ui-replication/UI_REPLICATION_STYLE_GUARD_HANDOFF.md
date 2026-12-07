# UI 复刻 M3：样式守卫

> 归档记录：本文只用于追溯，不是当前 UI 规则；截图和 manifest 已清理，证据见 PR #89 / Git 历史。

Status: plan（2026-11-28；M0 定形，M2 已实现并于 2026-11-28 与实现对齐；规则本体仍以此为准，实现见 [tools/check-ui-style.mjs](../../../../../tools/check-ui-style.mjs)）

## 目标

把 [token-mapping.md](./UI_REPLICATION_TOKEN_MAPPING_HANDOFF.md) 与 [components.md](./UI_REPLICATION_COMPONENTS_HANDOFF.md) 的规则变成 `npm run check` 里会红、会绿、且自测证明过能红的守卫。

完成判据：在样式模块里插入一处裸 hex，`npm run check` 变红并指出文件与行；删掉又变绿。到不了这一步，规则就只是文章。

## 规则

### 1 落点

- 规则与数据在 [tools/check-ui-style.mjs](../../../../../tools/check-ui-style.mjs) 与 [tools/ui-style-baseline.json](../../../../../tools/ui-style-baseline.json)；`tools/check-invariants.mjs` 新增一个 `client-style-guard` 项调用它，与 `source-hygiene` 同级。
- 守卫与基线数据都必须被认领：两者都写进 `tools/workflow.json` 的 `workflow` surface patterns，测试也 import 守卫。仓库规则是"每个 `tools/*.mjs` 都被某个 workflow surface 或 script/test import 认领"。
- 不放进 `doc-gate-engine.mjs`：那是文档门禁，加一个 check kind 要同时改引擎、自测与 `tools/kinds.json`，成本高于收益。
- 正反用例进 `npm run check:self-test`，契约用例在 [tests/guards/ui-style.test.mjs](../../../../../tests/guards/ui-style.test.mjs)。

### 2 覆盖范围

| 范围 | 覆盖 | 说明 |
|---|---|---|
| `src/client/**` 下赋值 `*_CSS` 常量的 `.ts` 模块 | 是 | 判定是"赋值了 `*_CSS` 且含模板字符串"，允许 `PANEL_CSS = CWK_CSS + \`…\`` 这类拼接。当前 8 个：[styles.ts](../../../../../src/client/styles.ts)、[annotation-styles.ts](../../../../../src/client/annotation-styles.ts)、[theme.ts](../../../../../src/client/theme.ts)、[ui/styles.ts](../../../../../src/client/ui/styles.ts)、[work-item/styles.ts](../../../../../src/client/work-item/styles.ts)、[reading-styles.ts](../../../../../src/client/work-item/reading-styles.ts)、[rail-styles.ts](../../../../../src/client/work-item/rail-styles.ts)、[attachment-styles.ts](../../../../../src/client/work-item/attachment-styles.ts) |
| `src/client/ui/**/*.tsx` 组件 | 是（焦点环规则） | 见 §3 的 `focus-visible` |
| `tokens.*` / `theme.*` | 只豁免 `raw-color` | 文件名即"这里是 token 家"的声明；字重、半径、`!important`、`--dsw-*`、hover、动效照查 |
| TSX 内联 `style={{}}` | 否（M3 不覆盖） | 现状都是布局值（定位、尺寸、`textAlign`、flex gap），没有颜色；改成"内联样式出现颜色值时红"作为后续项 |
| `src/**` 非 client 目录 | 否 | 没有样式 |

范围打印在报告里：只报被检查的文件数与被排除的两条，不让人以为全仓都查过了。

### 3 拒绝项

`guard id` 是报告里打印的规则名，`plan id` 是本文件的编号；状态 `gated` = 已在 `npm run check` 里红，`deferred` = 明确不做并写明触发条件。

| plan id | guard id | 拒绝 | 状态 | 现状存量 | 修法 |
|---|---|---|---|---|---|
| C1 | `raw-color` | 值位置的裸 hex（`#rrggbb`/`#rgb`） | gated | 见 §6 | 换成宿主 token；确实没有 token 的登记 T 缺口 |
| C2 | `raw-color` | `rgba()` / `rgb()` / `hsl()` / `white` / `black` 字面量 | gated（与 C1 合并为一条规则） | 见 §6 | 用 `color-mix()` 配 token，或登记例外 |
| C3 | `font-weight` | 字重 > 500（含 `650`/`750` 与非百位值、`bold`/`bolder`） | gated | 70 | 改 500 及以下；强调靠颜色与字号 |
| C4 | `radius` | **任何非 token 的 `border-radius` 字面量**（`0` 复位除外；`999px`、`50%`、`≤4px` 都在内） | gated | 见 §6 | 用宿主半径刻度；未确认的刻度登记 T3 |
| C5 | `important` | `!important` | gated | 0 | 改选择器特异性 |
| C6 | `dsw-token` | 声明自造 `--dsw-*` 名字（使用 `var(--dsw-…)` 不算） | gated | 0 | 项目只用 `--cwk-*` 薄层别名 |
| C7 | — | 同一规则块里中性 `border` 与 `box-shadow` 同时出现（抬升面应 `border: 0` + elevation） | deferred | 未统计 | 见下方 defer 理由 |
| C8 | — | 全圆（`50%` 或 `999px`）未在同一规则块配对 `corner-shape: round` | deferred | 未统计 | 见下方 defer 理由 |

另有两条不属 C1–C8、由实现补上的规则：

| guard id | 拒绝 | 修法 |
|---|---|---|
| `bare-hover` | `:hover` 无同签名 `:focus-visible` / `:focus-within` 对偶（模块已声明共享焦点环时整体豁免） | 补对偶规则；hover 只是增强 |
| `reduced-motion` | 模块内有 `transition` / `animation` 却无 `@media (prefers-reduced-motion: reduce)` 块 | 补降级块 |
| `focus-visible` | `src/client/ui` 下渲染可聚焦元素却无焦点环挂钩的组件 | 组件自身写真实焦点规则、硬编码类在组件层样式表有焦点规则，或声明 `className` prop |

**C7 defer 理由**：判据要求"抬升面 = `border: 0` + elevation"。宿主 elevation token 名已在 B5 核实（[token-mapping.md](./UI_REPLICATION_TOKEN_MAPPING_HANDOFF.md) §5.1），但把 C7 写成"中性 `border` + elevation token 同时出现即红"还需要规则块级检测与一份新基线；本批不动这条规则，留作后续。[ui/styles.ts](../../../../../src/client/ui/styles.ts) 的共享菜单已经是 `border` 保留 0.5px 分隔 + `--dsw-elevation-prominent`，与宿主 `Menu.module.css` 的材质一致。

**C8 defer 理由**：`corner-shape: round` 是宿主尚未验证的能力；在宿主不支持时要求每个全圆规则块配对，会产出无法落地的红。触发条件是 [deepseek-harness-ui.md](./UI_REPLICATION_SOURCE_STUDY_RESULT.md) 里确认 `corner-shape` 可用（G-缺口登记后），届时连同 `@supports` 降级写法一起加。

C7/C8 若实现，也只是形状检测而非视觉判断：它只证明"这两条声明出现在一起"，是否真的构成抬升面仍归评审（[review-acceptance.md](./UI_REPLICATION_REVIEW_ACCEPTANCE_HANDOFF.md)）。

### 4 存量基线（棘轮）

数据在 `tools/ui-style-baseline.json`，结构：

```json
{
  "version": 1,
  "why": "为什么冻结、计数口径、聚合理由",
  "entries": [
    {
      "file": "src/client/work-item/styles.ts",
      "rule": "font-weight",
      "count": 28,
      "selectors": { ".cwi-search-toggle": 1, ".cwi-group-title": 1 },
      "samples": ["L83 .cwi-search-toggle · font-weight: 600"],
      "reason": "存量：查看器的 28 处字重 > 500……",
      "owner": "ui-replication",
      "retireWhen": "M2 控件原语收敛把字重降到 500 后 count 归零"
    }
  ]
}
```

规则：

- **棘轮，不是豁免。** 新增违规按 `file`+`rule`+`selector` 定点判红，并指向新增那一行；插入到已有类别的规则不会甩锅给邻近冻结行。
- **减少必须同提交下调 `count`**，否则"baseline count=N but the tree holds M"判红。违规清空后整条删除。
- **选择器改名/删除**判红并点名该选择器，迫使迁移与基线一起改。
- 每项必须有 `reason`/`owner`/`retireWhen`；缺一项即红。禁止 `file: "*"`、禁止通配选择器。
- `count` 必须等于 `selectors` 各项之和；条目按 `file`+`rule` 唯一。
- 刷新：`node tools/check-ui-style.mjs --print-baseline > tools/ui-style-baseline.json`，保留仍存在条目的已评审理由，只重算计数、选择器表与样本；新出现的类别理由为空，结构校验立即判红，防止顺手洗白。
- 基线是数据不是文档：它不进 `tools/publish.json`。

### 5 守卫必须能红

- 自测给每个 guard id 一组违规样本断言红、一组合规样本断言绿，跑在 `npm run check:self-test`；不允许通过删除用例、放宽基线或跳过文件来变绿。
- `tests/guards/ui-style.test.mjs` 另有契约用例：临时目录里复制守卫 + 空基线，断言 CLI exit 1 且输出含 `file:line · rule`。
- 报告格式固定：`文件:行 · 规则 id · 选择器 · 声明 — 问题。Fix: 修法`，同一输入两次输出一致（无随机顺序）。

### 6 基线计数（2026-11-28，M1 迁移后实测）

守卫口径（精确值，M6 后）：`radius` 98、`raw-color` 14、`font-weight` 70、`bare-hover` 3、`reduced-motion` 1，`important` 0、`dsw-token` 0；合计 186 处，18 条 `file`+`rule` 条目。M2 首次冻结时是 101/16/191/19，M5 删除菜单表面后降到 99/15/188/18，B4 删除查看器菜单自有规则后再降到本行。

与 M0 时代 grep 计数的关系：

```sh
grep -rho '#[0-9a-fA-F]\{3,8\}' $(grep -rl 'CSS' src/client --include='*.ts') | wc -l        # 164 上界：含 var() fallback
grep -rho 'font-weight: [0-9]\+' $(grep -rl 'CSS' src/client --include='*.ts') | awk -F': ' '$2>500' | wc -l   # 70，与守卫一致
grep -rho '!important' $(grep -rl 'CSS' src/client --include='*.ts') | wc -l                  # 0
```

- `font-weight` 与旧计数一致（70），说明 C3 的口径没变。
- `raw-color` 14 远小于 164 的上界：上界把 `var(--token, #hex)` 的 fallback 也算进去，而守卫排除 fallback；且亮色 `--cwi-*` 色阶已随 M1 迁进 `theme.ts`。
- `radius` 98 大于旧口径的 64：旧口径只数 `4 < r < 99` 的 px，守卫按 §3 C4 数全部非 token 字面量（含 `999px`、`50%`、`≤4px`）。
- `bare-hover` / `reduced-motion` 是 M0 未统计的新增口径：共享焦点环豁免后剩 3 处 hover，4 个含动效模块已有降级块，只剩 `rail-styles.ts`。

## 验收清单

- [x] 插入一处裸 hex 后 `npm run check` 红，输出含文件、行、规则 id、修法；删除后绿（2026-11-28 实测：`reading-styles.ts:40 · raw-color · .cwi-md-pre`，exit 1 → 还原 exit 0）。
- [x] `npm run check:self-test` 覆盖每个 guard id 的正反用例（45 negative controls）。
- [x] 基线每项都有 `reason`/`owner`/`retireWhen`，没有通配条目，且计数与逐选择器之和一致。
- [x] 计数与 §6 一致（98 / 14 / 70 / 3 / 1，186 处）。
- [x] 报告列出被检查的文件数与排除项（TSX 内联样式、非 client 目录）。
- [x] `tools/check-ui-style.mjs` 与 `tools/ui-style-baseline.json` 被 workflow surface 与测试认领。
- [x] 文档与 [design-baseline.md](./UI_REPLICATION_DESIGN_BASELINE_HANDOFF.md) G5 同步：G5 关闭时补上守卫命令与证据路径（M2 结果见 [UI_REPLICATION_M2_RESULT.md](./UI_REPLICATION_M2_RESULT.md)）。
- [x] `npm run check` 通过。

## 未决

- C7/C8 的落地条件写在 §3；实现前只做评审判断，不冒充守卫覆盖。
- 基线按 `file`+`rule` 聚合 + 逐选择器计数：147 → 186 处仍不逐条登记，理由与阈值（>150 条再聚合）保留在 `why` 里；若评审要求逐条，需要重写数据模型。
- 渲染态形状（抬升面是否真有双边框、焦点环与背景对比度）不能靠文本守卫证明，归 [review-acceptance.md](./UI_REPLICATION_REVIEW_ACCEPTANCE_HANDOFF.md) §3 的截图口径。
