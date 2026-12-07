# UI 复刻 M4 结果：试点迁移收口与设计源回写

> 归档记录：本文只用于追溯，不是当前 UI 规则；截图和 manifest 已清理，证据见 PR #89 / Git 历史。

Status: result（2026-11-28；M4 收口记录。规则与缺口状态见 [design-baseline.md](./UI_REPLICATION_DESIGN_BASELINE_HANDOFF.md)，下一步见 [M4 交接](./UI_REPLICATION_M4_HANDOFF.md)）

本节只收口 WorkItemList + CommentRail 这条试点链路：量化迁移前后违规数、browser 覆盖与截图一致项，并把结果回写进设计源。没有新增产品代码，本轮改动全部在 `docs/**`。

## 1 量化指标

### 1.1 样式违规（同一检测器：`moduleViolations`，对比 `ad05523^` 与收口 head）

| 模块 | 迁移前 | 迁移后 | 变化 |
|---|---|---|---|
| `src/client/work-item/styles.ts` | 95 | 69 | −26 |
| `src/client/styles.ts` | 43 | 43 | 0 |
| `src/client/work-item/rail-styles.ts` | 37 | 37 | 0 |
| `src/client/work-item/reading-styles.ts` | 22 | 22 | 0 |
| `src/client/work-item/attachment-styles.ts` | 16 | 16 | 0 |
| `src/client/annotation-styles.ts` | 4 | 4 | 0 |
| **合计** | **217** | **191** | **−26** |

按规则拆：`raw-color` 42 → 16（−26，就是工作项亮色 hex 块换成了 `--cwk-*` 别名）；`radius` 101、`font-weight` 70、`bare-hover` 3、`reduced-motion` 1 不变；`!important` 与自造 `--dsw-*` 为 0。

新增的 token/组件层（[theme.ts](../../../../../src/client/theme.ts) + [ui/](../../../../../src/client/ui) 十个文件）在守卫里 **0 违规**：颜色全部落 `var(--cwk-*)`/`var(--dsw-…, fallback)`，半径走 `var(--cwk-radius-*)`；`ui-style-baseline.json` 里没有 ui/theme 条目（没有被冻结的新代码违规）。

### 1.2 冻结基线只减不增

`tools/ui-style-baseline.json` 在 M2 按 M1 提交重冻为 19 条 / 191 处（radius 101、font-weight 70、raw-color 16、bare-hover 3、reduced-motion 1）。M4 未改该文件（`git status --porcelain tools/` 为空），也没有新增条目——本次收口不引入新的存量违规，减少的 26 处已随 M2 的重冻落在基线里。

### 1.3 Browser lane 覆盖（`npm run test:browser`，收口 head）

| 文件 | line | function |
|---|---|---|
| `ui/button.tsx` · `chip` · `empty-state` · `field` · `icon-button` · `skeleton` · `tooltip` · `ui/styles.ts` | 100% | 100% |
| `ui/card.tsx` | 91.11% | 100% |
| `ui/menu.tsx` | 45.71% | 25% |
| `work-item/list.tsx`（已迁移） | 98.17% | 98.61% |
| `work-item/thread-list.tsx`（已迁移） | 99.3% | 70.59% |
| `work-item/thread-card.tsx`（已迁移） | 95.75% | 90% |
| `work-item/rail.tsx`（已迁移） | 97.64% | 94.44% |
| `panel.tsx` / `client/list.tsx` / `inbox.tsx`（未迁移） | 96.11 / 100 / 100% | 97.44 / 90.91 / 91.67% |

lane 整体：63 counted / 64 reported。`menu.tsx` 的 45.71/25 是打开态没有场景驱动（见 §4），其余 ui 原语满覆盖。

### 1.4 截图一致项

assets/m1/（截图已清理，证据见 PR #89 / Git 历史） 下 10 张运行态截图（真实 `dsh web 0.2.1-rc.2` + Chromium DPR 2），sha256 两两不同；场景与参数见 [M1 结果 §2.1](./UI_REPLICATION_M1_RESULT.md)。

矩阵按 review-acceptance §3 的口径计：两个界面 × 4 视口 × 2 主题 = 16 格，已填 10 格（每个界面 4 个亮色 + 1280 暗色），缺 6 格（1024/768/390 的暗色）。**没有 before/after**：M1 之前没有运行态基线，无法补拍"before"。

## 2 设计源回写

| 文档 | 回写内容 |
|---|---|
| [design-baseline.md](./UI_REPLICATION_DESIGN_BASELINE_HANDOFF.md) §2.3 | WorkItemList / CommentRail 的最终代码入口（含 `thread-list.tsx`、`thread-card.tsx`、`theme.ts`、`ui/styles.ts` 四行），标注已迁移到共享原语；`work-item/styles.ts` 行改写为「`--cwi-*` 是 `--cwk-*` 的薄别名，亮色 hex 与暗色覆盖块已删除」 |
| 同上 §2.3 截图 | as-is 换成 10 张运行态图；原交互稿导出改标「目标对照（非 as-is）」 |
| 同上 §4 | M0–M4 全部标已完成并链到各阶段结果 |
| 同上 §5 | G3/G5/G7/G8 标 **已关闭**；G1 **部分关闭**（三界面与 before/after 拆到 KI-65）；G2 未关闭（KI-65）；G4 部分关闭（KI-68）；G6 未关闭（KI-66） |
| 同上 §6 | 未决项改为指向 KI-65 / KI-67 / KI-68 |
| [KNOWN_ISSUES.md](../../../../KNOWN_ISSUES.md) | 新增 KI-65（截图与 before/after）、KI-66（项目记忆未实现）、KI-67（宿主 token 名与强调色族）、KI-68（面板块未迁移）、KI-69（menu 打开态）、KI-70（矩阵暗色格）、KI-71（UI evidence 无 CI 硬门禁） |

## 3 验证

| 命令 | 结果 |
|---|---|
| `npm run check` | exit 0，`check-invariants: ok` |
| `npm run check:self-test` | exit 0，`self-test ok: 10 check kinds + empty corpus`，`PASS project-rules: 45 negative controls` |
| `npm test` | exit 0，`tests 1897 / pass 1897 / fail 0` |
| `npm run typecheck` | exit 0（host + client 两遍） |
| `npm run build` | exit 0（`lib/client.js` 15550 KB + map） |
| `npm run test:coverage` | exit 0（136/136 测试文件；owner map 102 文件 line 100.00%） |
| `npm run test:browser` | exit 0（PASS 63 counted / 64 reported；ui 文件按 floor 计分，见 §1.3） |

## 4 未运行项

- `npm run test:e2e`：本任务只改 `docs/**`，属于 e2e 证据的中性路径（`isEvidenceNeutralPath` 放行 `docs/`），已记录的 `tests/e2e/evidence/0.2.0.json` 仍然对当前 head 有效，因此没有重录也没有重跑。
- before/after 截图对照：没有"before"，见 §1.4 与 KI-65。
- 界面实拍之外的人工视觉评审：本轮不改界面，没有可评审的运行态差异。
- 暗色 1024/768/390 格与另三个界面的截图：见 KI-65 / KI-70。

## 5 未决项

M4 之后仍开的问题全部落在 [KNOWN_ISSUES.md](../../../../KNOWN_ISSUES.md)：KI-65（截图范围与 before/after）、KI-66（项目记忆实现）、KI-67（宿主 token 名）、KI-68（面板块迁移）、KI-69（menu 打开态）、KI-70（暗色矩阵格）、KI-71（无 CI 硬门禁）。下一步排期见 [M4 交接](./UI_REPLICATION_M4_HANDOFF.md)。
