# UI 复刻 M0 结果：设计源校准与 UI 规范文档

> 归档记录：本文只用于追溯，不是当前 UI 规则；截图和 manifest 已清理，证据见 PR #89 / Git 历史。

Status: result（2026-11-28 补齐；M0 交付记录。规则本体见 [design-baseline.md](./UI_REPLICATION_DESIGN_BASELINE_HANDOFF.md)）

本记录在 M1 之后补写：M0 交付时没有留下阶段结果文档，只有设计记录本身。下面的"当时"指 M0 的提交 `722f146`，"补齐时"指本次记录所在 head 的重跑结果。

## 1 产出

提交 `722f146`（M0）+ `859b234`（该提交引入 skill 后必须重录的 E2E 证据）。

| 交付 | 路径 |
|---|---|
| 设计源地图、四界面 as-is、截图口径、G1–G8 缺口 | [design-baseline.md](./UI_REPLICATION_DESIGN_BASELINE_HANDOFF.md) |
| 四个子计划（M1–M4 的规则归属） | [token-mapping.md](./UI_REPLICATION_TOKEN_MAPPING_HANDOFF.md) · [components.md](./UI_REPLICATION_COMPONENTS_HANDOFF.md) · [style-guard.md](./UI_REPLICATION_STYLE_GUARD_HANDOFF.md) · [review-acceptance.md](./UI_REPLICATION_REVIEW_ACCEPTANCE_HANDOFF.md) |
| 当前 UI 事实页 | [docs/ui.md](../../../../../.agents/skills/client-ui-write/references/cowork-ui.md) |
| 改 UI 的执行流程 | [ui SKILL.md](../../../../../.agents/skills/client-ui-write/SKILL.md) |
| 注册 | [docs/README.md](../../design/README.md) · [tools/kinds.json](../../../../../tools/kinds.json) · [tools/publish.json](../../../../../tools/publish.json) · [.agents/skills/README.md](../../../../../.agents/skills/README.md) · [docs/plan/README.md](../../../README.md) · [docs/plan/v0.2/design/README.md](../../design/README.md) |
| 该提交引入的 E2E 证据重录 | `tests/e2e/evidence/0.2.0.json`（V3 已删除该旧证据文件） |

M0 把权威顺序钉成规则（代码 > feature 设计记录 > 宿主参考 > PLAN-V0.2 仅历史），并把可度量基线交给后续守卫：hex 164（grep 上界）、字重 > 500 共 70、圆角 `4 < r < 99` 共 64、`rgba()` 5、`!important` 0。

## 2 验证

| 命令 | 当时（`859b234`） | 补齐时重跑（`0600d53`） |
|---|---|---|
| `npm run check` | exit 0 | exit 0，`check-invariants: ok` |
| `npm run check:self-test` | exit 0（10 kinds + 35 反例） | exit 0（10 kinds + 44 反例） |
| `node --test tests/guards/workflow.test.mjs` | 14/14 | — |
| `npm test` | 1867/1867 | 1894/1894 |
| `git diff --name-only 1646cdf..HEAD -- src/` | 空 | M0 提交内 src/** 为空（M1 起才有 src 改动） |

"当时"的数字来自 t1 的交付报告；补齐时的三项为本机重跑，两次都在干净工作区。

## 3 截图现状：G1 未关闭

四界面**没有运行态 as-is 截图**。`docs/plan/v0.2/design/<feature>/assets/*.png` 是可复现 HTML 交互稿的导出图，只作目标对照，不能当 as-is 证据；`design-baseline.md` §3 已按此标注，[review-acceptance.md](./UI_REPLICATION_REVIEW_ACCEPTANCE_HANDOFF.md) §3 把"设计稿渲染图冒充 as-is"列为判红条件。

采集规则已定（Chromium headless、DPR 2、1280×900 亮/暗 + 768 窄屏，before/after 同内容同状态），但采集本身未执行；M1/M2 的视觉结论来自浏览器 lane 的实跑断言，不是像素对比。

## 4 未决项

| id | 状态（截至补齐时） |
|---|---|
| G1 运行态截图缺失 | 仍开。采集是 M4 验收的前置 |
| G3 工作项亮色不吃宿主 token | M1 已关闭：`--cwi-*` 亮色改为 `--cwk-*` 别名、暗色覆盖块删除（[UI_REPLICATION_M1_RESULT.md](./UI_REPLICATION_M1_RESULT.md)） |
| T1 模型紫无宿主别名 | 仍开，退化到 business 家族 |
| T2 阴影/elevation token 名 | 未核实；M1 用 `color-mix(ink, transparent)` 过渡，宿主 token 名仍待查 |
| T3 完整 `--dsw-radius-*` 刻度 | 未核实；只确认 `--dsw-radius-sm`，其余用 `var()` fallback |
| G6 项目记忆只有 tab + 占位 | 仍开，属实现类工作，M4 试点候选 |
| 强调色别名族（brand-primary vs state-business-primary） | M1 沿用了既有暗色映射（business 家族），未做两主题实测对比 |

## 5 未运行项

- `npm run test:coverage`、`npm run typecheck`、`npm run build`、`npm run test:browser`：M0 是纯文档阶段，按仓库证据表只跑 `npm run check`；这四项在 M1/M2 才成为证据。
- 运行态截图采集（见 §3）。
- 宿主侧 token 名核对（T2/T3）：本仓库看不到宿主 `ui-theme` 源码，标"未核实"。
- 真实 E2E 之外的人工视觉评审：M0 没有可评审的运行态产物。

## 6 后续阶段

[M1 结果](./UI_REPLICATION_M1_RESULT.md) · [M2 结果](./UI_REPLICATION_M2_RESULT.md)。
