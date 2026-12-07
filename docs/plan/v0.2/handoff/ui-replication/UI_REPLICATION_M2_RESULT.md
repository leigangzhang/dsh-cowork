# UI 复刻 M2 结果：样式守卫与存量基线

> 归档记录：本文只用于追溯，不是当前 UI 规则；截图和 manifest 已清理，证据见 PR #89 / Git 历史。

Status: result（2026-11-28；M2 实施记录。规则本体见 [design/ui-replication/style-guard.md](./UI_REPLICATION_STYLE_GUARD_HANDOFF.md) 与 [token-mapping.md](./UI_REPLICATION_TOKEN_MAPPING_HANDOFF.md)）

## 1 交付

| 交付物 | 内容 |
|---|---|
| [tools/check-ui-style.mjs](../../../../../tools/check-ui-style.mjs) | 八条规则（计划 C1–C6 全部 gated，另加 `bare-hover`/`reduced-motion`/`focus-visible`）+ 基线棘轮 + 报告；`--print-baseline` 按当前树重算冻结点并保留已评审理由 |
| [tools/ui-style-baseline.json](../../../../../tools/ui-style-baseline.json) | 19 条冻结项 / 191 处存量违规；每条含 `count`、逐选择器 `selectors`、前 3 条样本、`reason`、`owner`、`retireWhen` |
| [tools/check-invariants.mjs](../../../../../tools/check-invariants.mjs) | 新增 `client-style-guard` 项（与 `source-hygiene` 同级），并在 `--self-test` 里加 10 组反例/正例 |
| [tests/guards/ui-style.test.mjs](../../../../../tests/guards/ui-style.test.mjs) | 22 个契约测试：每条规则含合法/非法样例、棘轮四个方向、真实树与 CLI |
| [tools/workflow.json](../../../../../tools/workflow.json) | `workflow` surface 认领守卫与基线数据（仓库要求每个 `tools/*.mjs` 有 owner） |

## 2 规则与计划 id

计划编号见 [style-guard.md](./UI_REPLICATION_STYLE_GUARD_HANDOFF.md) §3；C7/C8 在该节写明 defer 理由（C7 等 elevation token T2，C8 等宿主 `corner-shape` 能力核实），不冒充已覆盖。

| id | 计划 id | 拒绝 | 不拒绝 |
|---|---|---|---|
| `raw-color` | C1、C2 | 值位置的裸 `#hex` / `rgb()` / `rgba()` / `hsl()` / `white` / `black` | `var(--token, #hex)` 的 fallback；`tokens.*` 与 `theme.*`（仅此规则豁免） |
| `radius` | C4 | 任何非 token 的 `border-radius` 字面值（含 `999px`、`50%`、`≤4px`） | `0` 复位、纯 `var()` 组合 |
| `font-weight` | C3 | 字重 > 500（含 `650`/`750`、`bold`/`bolder`） | `≤500`、`normal`、`lighter`、`var()` |
| `important` | C5 | 任何声明里的 `!important` | — |
| `dsw-token` | C6 | 声明自造 `--dsw-*` 名字 | 使用 `var(--dsw-…)`、`--cwk-*` 别名 |
| `bare-hover` | `:hover` 无同签名 `:focus-visible` / `:focus-within` 对偶 | 模块内声明了共享焦点环（如 `.cw-root :focus-visible`）时，该模块的 hover 视为已覆盖 |
| `reduced-motion` | 有 `transition` / `animation` 但无 `@media (prefers-reduced-motion: reduce)` 块 | `transition: none/0s`；无动效模块 |
| `focus-visible` | `src/client/ui` 下渲染可聚焦元素却无焦点环挂钩的组件 | 组件自身有**解析出的焦点规则块且带声明**；硬编码类在组件层样式表的规则按完整类名命中；声明 `className` prop（环由调用方样式表拥有）。注释或说明文字里出现 `focus-visible` 不算 |

扫描口径是文本解析（CSS 模板字符串 → 规则块 → 声明），不启动浏览器；报告格式固定为 `文件:行 · 规则 id · 选择器 · 声明 — 问题 + 修法`。样式模块的判定是"赋值了 `*_CSS` 常量且含模板字符串"，允许 `PANEL_CSS = CWK_CSS + \`…\`` 这种拼接——否则 M1 前缀了共享组件表后，两张主样式表会静默漏检。

## 3 基线是棘轮，不是豁免

- 新增违规：红，并指向新增那一行（按 `file+rule+selector` 计数，插入到已有类别的规则不会甩锅给邻近冻结行）。
- 违规减少：必须同提交下调 `count`，否则红（`baseline count=N but the tree holds M`）。
- 选择器改名/删除：红，并点名该选择器。
- 缺 `reason` / `owner` / `retireWhen`、通配 `file: "*"`、`count` 与逐选择器之和不一致：红。

刷新方式：`node tools/check-ui-style.mjs --print-baseline > tools/ui-style-baseline.json`。它保留仍存在的 `file+rule` 的已评审理由，只重算计数与选择器表；新出现的类别理由为空，结构校验会立刻判红，防止顺手把新违规洗白。

基线刷新过两次：M1（`ad05523`）落地后，亮色 `--cwi-*` 色阶迁到 `theme.ts`，`work-item/styles.ts` 的 `raw-color` 从 33 降到 7（剩下字面阴影与 `#fff`）；t18（`524ffd5`）把计划 C3 的字重规则接进守卫，5 个文件共 70 处 `font-weight > 500` 按迁移前计数冻结（`styles.ts` 14、`attachment-styles.ts` 5、`rail-styles.ts` 15、`reading-styles.ts` 8、`work-item/styles.ts` 28）。两次刷新后条目 14 → 19、违规 121 → 191；每次都保持"删违规同提交降计数"，不是整体重置。

## 4 计数与 style-guard.md §6 的差异

| 规则 | 本守卫 | style-guard.md §6 | 差异原因 |
|---|---|---|---|
| `radius` | 101 | 64 | §6 只数 `4 < r < 99` 的 `border-radius`；本守卫按 C4 数全部非 token 字面量（含 `999px`、`50%`、`≤4px`） |
| `raw-color` | 16 | 164（grep 上界） | §6 的上界把 `var(--token, #hex)` 的 fallback 也算进去；本守卫排除 fallback，且亮色色阶已随 M1 进 `theme.ts` |
| `font-weight` | 70 | 70 | 口径一致：> 500，含非百位值与 `bold` |
| `important` | 0 | 0 | 一致 |
| `dsw-token` | 0 | 0（C6 的 `--dsw-*` 同名口径） | 一致 |
| `bare-hover` | 3 | 未统计 | 共享焦点环的模块整体豁免，所以 `.cw-*` 面板的 28 处 hover 不再计数 |
| `reduced-motion` | 1 | 未统计 | 4 个含动效模块已有该块，只剩 `rail-styles.ts` |

逐条 191 处会变成一堵无人复核的墙，因此按 `file+rule` 聚合并保留逐选择器计数与样本；聚合阈值来自 §6 的"超过 150 条再聚合"。

## 5 守卫能红（实测）

在 [work-item/reading-styles.ts](../../../../../src/client/work-item/reading-styles.ts) 的 `.cwi-md-pre` 里插入 `color: #ff00aa;` 后 `npm run check` exit 1，输出：

```text
src/client/work-item/reading-styles.ts:40 · raw-color · .cwi-md-pre · color: #ff00aa — new violation; the baseline is not a waiver. Fix: use a host token (…)
```

删除后 exit 0。新增三类的红也在临时目录实测（复制守卫 + 空基线，不动 `src/client`）：`font-weight: 650`、`!important`、`--dsw-alias-new` 三条各报一行，exit 1：

```text
src/client/probe-styles.ts:2 · font-weight · .a · font-weight: 650 — new violation; …
src/client/probe-styles.ts:3 · important · .b · color: var(--x) !important — new violation; …
src/client/probe-styles.ts:4 · dsw-token · .c · --dsw-alias-new: var(--y) — new violation; …
```

`tests/guards/ui-style.test.mjs` 另有一个 CLI 用例：把守卫与空基线复制到临时目录，跑出 exit 1 并断言 `file:line · rule` 与修法都在输出里。

## 6 验证

收口提交：`fb9d71e`（守卫与基线）、`0600d53`（结果文档补实测数据）、`524ffd5`（t18 修复：C3/C5/C6 接入、C4 口径与文档对齐、焦点环判定收紧）、`60aabae`（按 524ffd5 重录的 E2E 证据）。

| 命令 | 结果 |
|---|---|
| `npm run check` | exit 0；`PASS client-style-guard (8 style modules · 9 component files … ; baseline 19 entries)` |
| `npm run check:self-test` | exit 0；`PASS project-rules: 45 negative controls`（含 10 组 UI guard 用例） |
| `npm test` | exit 0；1897/1897 |
| `npm run test:e2e -- --record` | exit 0；6 场景 153 检查，`tests/e2e/evidence/0.2.0.json` 已按 `524ffd5` 重录提交 |

`npm test` 首跑有 1 例失败：`docs-only classification follows the shared path classifier at the merge base`（[tests/guards/publish-gate.test.mjs:322](../../../../../tests/guards/publish-gate.test.mjs#L322)）。该用例在独立临时仓库里自建 git 历史，不读本任务的改动；随后两次连跑均 1894/1894 通过，按偶发处理并如实记录。`npm run test:coverage` 未跑：t3 的改动面按 [tools/workflow.json](../../../../../tools/workflow.json) 的 workflow surface 只需 `check` / `check:self-test` / `check:clean`，而 `npm test` 已包含在干净临时副本里跑 `check-invariants` 的 `check:clean` 用例。

## 7 未覆盖与未决

- **TSX 内联 `style={{}}`、非 `src/client` 源**不进守卫；报告会打印这两条排除项与被检查的文件数，不让人以为全仓查过。
- **token 文件的颜色值**由文件名（`tokens.*` / `theme.*`）豁免；这是命名约定，不是路径白名单，改名的评审责任在评审者。
- **`--cwi-radius` / `-sm` / `-xs`（12/8/4px）仍是字面值**：它们不是 `border-radius` 声明，本守卫不查；M2 原语收敛时应改为宿主刻度或登记 T3。
- **两处 `outline: none`**：`.cwi-search-input:focus-visible` 有 `box-shadow` 环补偿，`.cwi-composer textarea:focus-visible` 只有 border 变色；后者是否够用属评审判断，守卫不判。
- **渲染态形状**（抬升面是否同时有边框与阴影、焦点环对比度）只能看截图，归 [review-acceptance.md](./UI_REPLICATION_REVIEW_ACCEPTANCE_HANDOFF.md) §3；G1 仍开着。
- **`focus-visible` 的文本边界**：通用包装组件把 `className` 透传给调用方样式表，环由 calling sheet 拥有，因此该规则只能证明"硬编码了交互却没有环"这一种失败；环本身的有无由 `bare-hover` 在样式表层收口。
- **计划与实现的对应关系**：[style-guard.md](./UI_REPLICATION_STYLE_GUARD_HANDOFF.md) §3 现在是唯一映射表（C1–C6 gated、C7/C8 deferred 并写明触发条件），§1/§4/§5/§6/验收清单已改成实际文件名与棘轮数据模型，文档与实现不再各说一套。
- **C7/C8 未实现**：抬升面（中性 border + box-shadow）与全圆 `corner-shape` 配对仍是评审判断，触发条件写在 §3；实现前不得声称守卫覆盖这两类。
- **`focus-visible` 的边界收紧**：组件只有在真的解析出焦点规则块（带声明）或硬编码类命中组件层焦点规则时才通过；注释或说明文字里提到 `focus-visible` 不再算数。
