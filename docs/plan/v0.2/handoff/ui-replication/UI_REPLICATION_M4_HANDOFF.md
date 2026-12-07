# UI 复刻 M4 交接：下一批迁移 backlog

> 归档记录：本文只用于追溯，不是当前 UI 规则；截图和 manifest 已清理，证据见 PR #89 / Git 历史。

Status: handoff（2026-11-28；M4 收口后交下一批；B1 于 M5、B2–B5 于 M6 完成。现状与缺口见 [M6 结果](./UI_REPLICATION_M6_RESULT.md) 与 [design-baseline](./UI_REPLICATION_DESIGN_BASELINE_HANDOFF.md)）

试点链路（WorkItemList + CommentRail）已收口：token 层、共享原语、样式守卫、评审流程四件都已落地。B1（面板 tab 骨架与主题列表）在 M5 完成，B2–B5 在 M6 完成。下表保留原依赖顺序与证据要求，状态列指向收口记录。

## 1 迁移批次

| # | 范围 | 为什么排这里 | 需要的证据 |
|---|---|---|---|
| B1 | 面板 tab 骨架 + 主题列表（`src/client/panel.tsx`、`src/client/list.tsx`） | **已完成（M5）**：同构复用生效，暴露并修掉 `cw-*`/`cwk-*` 双前缀与双内联顺序问题；结果见 [M5 结果](./UI_REPLICATION_M5_RESULT.md) | 交付证据同左，另附 assets/m5/（截图已清理，证据见 PR #89 / Git 历史） 12 格 before/after |
| B2 | 收件箱（`src/client/inbox.tsx`、`noise` 类卡片与请求卡） | **已完成（M6）**：`Card` 的 `as` 变体现在也用 `article`/`div`，`Field` 增加 `as="label"`、`Chip` 增加 `accent`；九格 before/after 逐字节相同 | 交付证据见 [M6 结果 §2.1–§2.3](./UI_REPLICATION_M6_RESULT.md) |
| B3 | 截图补齐：三界面 × §3 矩阵（含暗色 1024/768/390），并建立 before 基线 | **已完成（M6）**：收件箱/查看器 9+10 对 before/after，项目记忆 8 格 after（未改动） | 运行态实拍（真实宿主 + Chromium DPR2），tracked 路径；矩阵与复现见 [M6 结果 §2.3](./UI_REPLICATION_M6_RESULT.md) |
| B4 | `viewer-header.tsx` 的 ⋯ 菜单迁到 `Menu` 原语 | **已完成（M6）**：查看器只保留锚点偏移；打开后首项聚焦、Esc 归还触发按钮；既有 viewer 场景覆盖 | `npm run test:browser` 63 counted / page error 0；`menu.tsx` floor 45/25 → 100/100，见 [M6 结果 §3.2](./UI_REPLICATION_M6_RESULT.md) |
| B5 | 宿主 token 补课：T1 模型紫、T2 elevation、T3 完整半径刻度、强调色族实测 | **已完成（M6）**：T2/T3 关闭、T1 保留；实测值来自 `@deepseek-ai/dsh-client-ui-theme@0.2.1-rc.2` 源码 | 两主题截图 + token 名出处见 [M6 结果 §2.4](./UI_REPLICATION_M6_RESULT.md) 与 [token-mapping §5.1](./UI_REPLICATION_TOKEN_MAPPING_HANDOFF.md) |

不做的事：项目记忆实现（[KI-66](../../../../KNOWN_ISSUES.md)，另立工作流）；把 UI evidence 变成 CI 硬门禁（[KI-71](../../../../KNOWN_ISSUES.md)），需要先定证据清单格式。

## 2 每批的合同要点

- `inScope` 写死文件；共享原语若需扩展，把 `src/client/ui/**` 与 `tools/coverage-browser-floors.json` 一起写进合同（新文件必须登记 owner/floor，否则 `npm run test:coverage` 与 `check` 都红）。
- `verify` 至少 `npm run check` + `npm run test:browser`；动到 `.ts`/`.tsx` 再加 `test:coverage`/`typecheck`/`build`/`npm test`。
- 提交含 `.agents/skills/**` 或 `tools/**` 时，必须重录 `tests/e2e/evidence/0.2.0.json`（这两类路径不在 e2e 中性清单里，见 M1/M3 的先例）；纯 `docs/**` 不需要。
- 截图与 browser 结果缺一即按 [review-acceptance](./UI_REPLICATION_REVIEW_ACCEPTANCE_HANDOFF.md) §7 判红；矩阵缺格要写"未采集 + 原因 + 何时补"。

## 3 现已可复用的东西

- 主题层：[theme.ts](../../../../../src/client/theme.ts)（18 角色 + 半径，暗色只换 fallback）。
- 原语：[src/client/ui/](../../../../../src/client/ui) 九个组件 + `styles.ts`；props 契约见 [components.md](./UI_REPLICATION_COMPONENTS_HANDOFF.md)。
- 守卫：[tools/check-ui-style.mjs](../../../../../tools/check-ui-style.mjs)（C1–C6 + 焦点/动效规则，棘轮 18 条/186 处，`--print-baseline` 重算）。
- 截图 lane：[scripts/evidence/ui-capture.mjs](../../../../../scripts/evidence/ui-capture.mjs)（`npm run ui:capture`，`--interface` 选面板/收件箱/查看器/项目记忆；M5 12 格 + M6 58 张与各自 manifest，复现条件见 [M6 结果 §2.2](./UI_REPLICATION_M6_RESULT.md)）。
- 评审：ui skill 的 impact-scope 表与 finding 格式、review-acceptance 的矩阵与十条判红。
- 先例：[M1 采集脚本做法](./UI_REPLICATION_M1_RESULT.md)（真实宿主 + scripted model + `colorScheme` 仿真暗色；右栏图要先「收起右侧边栏」）。

## 4 收口状态

- 已完成：M0 设计源、M1 token+组件试点、M2 样式守卫、M3 评审验收流程、M4 试点收口与回写、M5 的 B1、M6 的 B2–B5。
- 仍开：KI-65（工作项列表/批注栏 before/after）、KI-66（项目记忆实现）、KI-70（工作项列表/批注栏窄屏暗色）、KI-71（UI evidence 无 CI 硬门禁）、KI-73（测试清理偶发 ENOTEMPTY），见 [KNOWN_ISSUES](../../../../KNOWN_ISSUES.md)。
