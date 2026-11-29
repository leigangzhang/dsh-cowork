# UI 复刻 M3：样式守卫

Status: plan（2026-11-28；M0 定形，M3 执行）

## 目标

把 [token-mapping.md](token-mapping.md) 与 [components.md](components.md) 的规则变成 `npm run check` 里会红、会绿、且自测证明过能红的守卫。

完成判据：在样式模块里插入一处裸 hex，`npm run check` 变红并指出文件与行；删掉又变绿。到不了这一步，规则就只是文章。

## 规则

### 1 落点

- 规则与数据在 `tools/style-guard.mjs`；`tools/check-invariants.mjs` 新增一个 `client-style-guard` 项调用它，与现有 `source-hygiene` 同级。
- `tools/style-guard.mjs` 必须被认领：加进 `tools/workflow.json` 的 `workflow` surface patterns，或在守卫测试里 import。仓库规则是"每个 `tools/*.mjs` 都被某个 workflow surface 或 script/test import 认领"，漏了会红。
- 不放进 `doc-gate-engine.mjs`：那是文档门禁，加一个新的 check kind 要同时改引擎、自测与 `docs/kinds.json`，成本高于收益。
- 正反用例进 `npm run check:self-test`。

### 2 覆盖范围

| 范围 | 覆盖 | 说明 |
|---|---|---|
| `src/client/**` 下 6 个样式模块 | 是 | 由 ``grep -rl 'CSS = `' src/client`` 枚举：[styles.ts](../../../src/client/styles.ts)、[annotation-styles.ts](../../../src/client/annotation-styles.ts)、[work-item/styles.ts](../../../src/client/work-item/styles.ts)、[reading-styles.ts](../../../src/client/work-item/reading-styles.ts)、[rail-styles.ts](../../../src/client/work-item/rail-styles.ts)、[attachment-styles.ts](../../../src/client/work-item/attachment-styles.ts) |
| TSX 内联 `style={{}}` | 否（M3 不覆盖） | 现状 6 处，都是布局值（定位、尺寸、`textAlign`、flex gap），没有颜色；混进守卫会让规则边界不清。改成"内联样式出现颜色值时红"作为后续项 |
| `src/**` 非 client 目录 | 否 | 没有样式 |

范围写进守卫的常量并打印在报告里：只报被检查的文件数，不让人以为全仓都查过了。

### 3 拒绝项

| id | 拒绝 | 现状存量 | 修法 |
|---|---|---|---|
| C1 | 值位置的裸 hex（`#rrggbb`/`#rgb`），`var(--token, #hex)` 里的 fallback 除外 | 164 | 换成宿主 token；确实没有 token 的登记 T 缺口 |
| C2 | `rgba()` / `rgb()` / `hsl()` / `white` / `black` 字面量 | 5 处 `rgba(` | 用 `color-mix()` 配 token，或登记例外 |
| C3 | 字重 > 500（含 650/750 这类非百位值） | 70 | 改 500 及以下；强调靠颜色与字号 |
| C4 | 圆角字面 px（`4 < r < 99`） | 64 | 用宿主半径刻度；4px 及以下的小细节、`999px` 胶囊不在此列 |
| C5 | `!important` | 0 | 改选择器特异性 |
| C6 | 自造 `--dsw-*` 名字 | 0 | 项目只用 `--cw-*` / `--cwi-*` 薄层别名 |
| C7 | 同一规则块里中性 `border` 与 `box-shadow` 同时出现（抬升面应 `border: 0` + elevation） | 未统计 | 删中性边框，或改用 elevation token |
| C8 | 全圆（`50%` 或 `999px`）未在同一规则块配对 `corner-shape: round` | 未统计 | 补配对；宿主不支持时仍写，靠 `@supports` 降级 |

C7/C8 是形状检测，不是视觉判断：它只证明"这两条声明出现在一起"，是否真的构成抬升面仍归评审（[review-acceptance.md](review-acceptance.md)）。

### 4 例外文件

`tools/style-guard-exceptions.json`，每项：

```json
{
  "file": "src/client/work-item/styles.ts",
  "selector": ".cwi-chip",
  "declaration": "font-weight: 600",
  "rule": "C3",
  "reason": "存量：与设计稿字重一致，M2 收敛时一并改",
  "owner": "ui-replication",
  "retireWhen": "M2 原语落地后该声明被删除"
}
```

规则：

- 只登记存量；新写的违规行不许进例外（守卫对新增行仍红，例外按 `file`+`selector`+`declaration` 精确匹配）。
- 禁止 `file: "*"`、禁止按目录豁免、禁止只写 `rule` 不写 `selector`。
- 每项必须有 `retireWhen`；没有退休触发的例外就是永久豁免，评审直接判红。
- 例外文件是数据不是文档：它不进 `docs/publish.json`。

### 5 守卫必须能红

- 自测给一组违规样本（每个 C 规则一条）断言红，一组合规模本断言绿。
- 正反用例跑在 `npm run check:self-test`；不允许通过删除用例、放宽例外或跳过文件来变绿。
- 报告格式固定：`文件:行 · 规则 id · 声明 · 修法`，同一输入两次输出一致（无随机顺序）。

### 6 基线

2026-11-28 的存量计数，冻结进例外文件后按文件递减，不整体刷新。样式模块以 ``grep -rl 'CSS = `' src/client`` 枚举（当前 6 个）。

```sh
grep -rho '#[0-9a-fA-F]\{3,8\}' $(grep -rl 'CSS = `' src/client) | wc -l                       # 164，上界：含 var() fallback
grep -rho 'font-weight: [0-9]\+' $(grep -rl 'CSS = `' src/client) | awk -F': ' '$2>500' | wc -l   # 70
grep -rho 'border-radius: [0-9]\+px' $(grep -rl 'CSS = `' src/client) | awk -F': ' '$2+0>4 && $2+0<99' | wc -l  # 64
grep -rho 'rgba\?(\|hsla\?(' $(grep -rl 'CSS = `' src/client) | wc -l                            # 5
grep -rho '!important' $(grep -rl 'CSS = `' src/client) | wc -l                                  # 0
```

C1 的 164 是 grep 上界（它把 `var(--token, #hex)` 的 fallback 也算进去）；精确违规集由守卫首跑给出，那一份结果才是例外文件的来源。其余三项是精确值，首跑必须与之一致，不一致先对账再改基线。

## 验收清单

- [ ] 插入一处裸 hex 后 `npm run check` 红，输出含文件、行、规则 id、修法；删除后绿。两次命令与 exitCode 都记录。
- [ ] `npm run check:self-test` 覆盖 C1–C8 的正反用例。
- [ ] 例外文件每项都有 `reason`/`owner`/`retireWhen`，没有通配条目，且每项都能被守卫精确匹配到行（匹配不到即红）。
- [ ] 首跑计数与 §6 基线一致（164/50/86/5/0）。
- [ ] 报告列出被检查的文件数与被排除的范围（TSX 内联样式、非 client 目录）。
- [ ] `tools/style-guard.mjs` 被 workflow surface 或测试 import 认领（`npm run check` 的 tools owner 检查绿）。
- [ ] 文档与 [design-baseline.md](design-baseline.md) G5 同步：G5 关闭时补上守卫命令与证据路径。
- [ ] `npm run check` 通过。

## 未决

- 是否需要在浏览器 lane 里对 C7/C8 做渲染态复核：守卫只能看声明形状，"抬升面真的没有双边框"要靠截图；M3 先不接，等 M4 的评审流程定形再决定。
- 例外文件的规模（164+50+86+5 条）能否按文件聚合：先按精确项写，若条目超过 150 条再引入按文件的 `allow: ["C3"]` 形式；聚合会降低精度，需要评审同意。
