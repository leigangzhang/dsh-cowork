# UI 复刻 M2 结果：样式守卫与存量基线

Status: result（2026-11-28；M2 实施记录。规则本体见 [design/ui-replication/style-guard.md](../design/ui-replication/style-guard.md) 与 [token-mapping.md](../design/ui-replication/token-mapping.md)）

## 1 交付

| 交付物 | 内容 |
|---|---|
| [tools/check-ui-style.mjs](../../tools/check-ui-style.mjs) | 五类规则 + 基线棘轮 + 报告；`--print-baseline` 按当前树重算冻结点并保留已评审理由 |
| [tools/ui-style-baseline.json](../../tools/ui-style-baseline.json) | 14 条冻结项 / 121 处存量违规；每条含 `count`、逐选择器 `selectors`、前 3 条样本、`reason`、`owner`、`retireWhen` |
| [tools/check-invariants.mjs](../../tools/check-invariants.mjs) | 新增 `client-style-guard` 项（与 `source-hygiene` 同级），并在 `--self-test` 里加 9 组反例/正例 |
| [tests/guards/ui-style.test.mjs](../../tests/guards/ui-style.test.mjs) | 19 个契约测试：五类规则各含合法/非法样例、棘轮四个方向、真实树与 CLI |
| [tools/workflow.json](../../tools/workflow.json) | `workflow` surface 认领守卫与基线数据（仓库要求每个 `tools/*.mjs` 有 owner） |

## 2 五类规则

| id | 拒绝 | 不拒绝 |
|---|---|---|
| `raw-color` | 值位置的裸 `#hex` / `rgb()` / `rgba()` / `hsl()` / `white` / `black` | `var(--token, #hex)` 的 fallback；`tokens.*` 与 `theme.*`（仅此规则豁免，其余四类照查） |
| `radius` | 任何 `border-radius` 字面值（含 `999px`、`50%`、`≤4px`） | `0`、纯 `var()` 组合 |
| `bare-hover` | `:hover` 无同签名 `:focus-visible` / `:focus-within` 对偶 | 模块内声明了共享焦点环（如 `.cw-root :focus-visible`）时，该模块的 hover 视为已覆盖 |
| `reduced-motion` | 有 `transition` / `animation` 但无 `@media (prefers-reduced-motion: reduce)` 块 | `transition: none/0s`；无动效模块 |
| `focus-visible` | `src/client/ui` 下渲染可聚焦元素却无焦点环挂钩的组件 | 组件自身写 `:focus-visible`；硬编码类在组件层样式表有焦点规则；声明 `className` prop（环由调用方样式表拥有） |

扫描口径是文本解析（CSS 模板字符串 → 规则块 → 声明），不启动浏览器；报告格式固定为 `文件:行 · 规则 id · 选择器 · 声明 — 问题 + 修法`。样式模块的判定是"赋值了 `*_CSS` 常量且含模板字符串"，允许 `PANEL_CSS = CWK_CSS + \`…\`` 这种拼接——否则 M1 前缀了共享组件表后，两张主样式表会静默漏检。

## 3 基线是棘轮，不是豁免

- 新增违规：红，并指向新增那一行（按 `file+rule+selector` 计数，插入到已有类别的规则不会甩锅给邻近冻结行）。
- 违规减少：必须同提交下调 `count`，否则红（`baseline count=N but the tree holds M`）。
- 选择器改名/删除：红，并点名该选择器。
- 缺 `reason` / `owner` / `retireWhen`、通配 `file: "*"`、`count` 与逐选择器之和不一致：红。

刷新方式：`node tools/check-ui-style.mjs --print-baseline > tools/ui-style-baseline.json`。它保留仍存在的 `file+rule` 的已评审理由，只重算计数与选择器表；新出现的类别理由为空，结构校验会立刻判红，防止顺手把新违规洗白。

本基线在 M1（`ad05523`）落地后刷新过一次：亮色 `--cwi-*` 色阶迁到 `theme.ts` 后，`work-item/styles.ts` 的 `raw-color` 从 33 降到 7（剩下的是字面阴影与 `#fff`），其余 13 条不变。迁移前该文件按旧基线红，这是棘轮设计在工作，不是缺陷。

## 4 计数与 style-guard.md §6 的差异

| 规则 | 本守卫 | style-guard.md §6 | 差异原因 |
|---|---|---|---|
| `radius` | 101 | 64 | §6 只数 `4 < r < 99` 的 `border-radius`；本守卫连 `999px`、`50%`、`≤4px` 一起数 |
| `raw-color` | 16 | 164（grep 上界） | §6 的上界把 `var(--token, #hex)` 的 fallback 也算进去；本守卫排除 fallback，且亮色色阶已随 M1 进 `theme.ts` |
| `bare-hover` | 3 | 未统计 | 共享焦点环的模块整体豁免，所以 `.cw-*` 面板的 28 处 hover 不再计数 |
| `reduced-motion` | 1 | 未统计 | 4 个含动效模块已有该块，只剩 `rail-styles.ts` |

逐条 121 处会变成一堵无人复核的墙，因此按 `file+rule` 聚合并保留逐选择器计数与样本；聚合阈值来自 §6 的"超过 150 条再聚合"。

## 5 守卫能红（实测）

在 [work-item/reading-styles.ts](../../src/client/work-item/reading-styles.ts) 的 `.cwi-md-pre` 里插入 `color: #ff00aa;` 后 `npm run check` exit 1，输出：

```text
src/client/work-item/reading-styles.ts:40 · raw-color · .cwi-md-pre · color: #ff00aa — new violation; the baseline is not a waiver. Fix: use a host token (…)
```

删除后 exit 0。`tests/guards/ui-style.test.mjs` 另有一个 CLI 用例：把守卫与空基线复制到临时目录，跑出 exit 1 并断言 `file:line · rule` 与修法都在输出里。

## 6 验证

收口提交：`fb9d71e`（守卫与基线）、`666ec23`（E2E 证据）。

| 命令 | 结果 |
|---|---|
| `npm run check` | exit 0；`PASS client-style-guard (8 style modules · 9 component files … ; baseline 14 entries)` |
| `npm run check:self-test` | exit 0；`PASS project-rules: 44 negative controls`（含 9 组 UI guard 用例） |
| `npm test` | exit 0；1894/1894 |
| `npm run test:e2e -- --record` | exit 0；6 场景 153 检查，`tests/e2e/evidence/0.2.0.json` 已重录提交 |

`npm test` 首跑有 1 例失败：`docs-only classification follows the shared path classifier at the merge base`（[tests/guards/publish-gate.test.mjs:322](../../tests/guards/publish-gate.test.mjs#L322)）。该用例在独立临时仓库里自建 git 历史，不读本任务的改动；随后两次连跑均 1894/1894 通过，按偶发处理并如实记录。`npm run test:coverage` 未跑：t3 的改动面按 [tools/workflow.json](../../tools/workflow.json) 的 workflow surface 只需 `check` / `check:self-test` / `check:clean`，而 `npm test` 已包含在干净临时副本里跑 `check-invariants` 的 `check:clean` 用例。

## 7 未覆盖与未决

- **TSX 内联 `style={{}}`、非 `src/client` 源**不进守卫；报告会打印这两条排除项与被检查的文件数，不让人以为全仓查过。
- **token 文件的颜色值**由文件名（`tokens.*` / `theme.*`）豁免；这是命名约定，不是路径白名单，改名的评审责任在评审者。
- **`--cwi-radius` / `-sm` / `-xs`（12/8/4px）仍是字面值**：它们不是 `border-radius` 声明，本守卫不查；M2 原语收敛时应改为宿主刻度或登记 T3。
- **两处 `outline: none`**：`.cwi-search-input:focus-visible` 有 `box-shadow` 环补偿，`.cwi-composer textarea:focus-visible` 只有 border 变色；后者是否够用属评审判断，守卫不判。
- **渲染态形状**（抬升面是否同时有边框与阴影、焦点环对比度）只能看截图，归 [review-acceptance.md](../design/ui-replication/review-acceptance.md) §3；G1 仍开着。
- **`focus-visible` 的文本边界**：通用包装组件把 `className` 透传给调用方样式表，环由 calling sheet 拥有，因此该规则只能证明"硬编码了交互却没有环"这一种失败；环本身的有无由 `bare-hover` 在样式表层收口。
- **命名漂移**：[style-guard.md](../design/ui-replication/style-guard.md) §1/§4 写的是 `tools/style-guard.mjs` 与 `tools/style-guard-exceptions.json`，实际交付按 t3 合同叫 `tools/check-ui-style.mjs` 与 `tools/ui-style-baseline.json`；M3 里程碑应把这处文档命名改到实际文件名。
