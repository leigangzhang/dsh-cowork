# UI 复刻 M3 结果：评审与验收流程落地

> 归档记录：本文只用于追溯，不是当前 UI 规则；截图和 manifest 已清理，证据见 PR #89 / Git 历史。

Status: result（2026-11-28；M3 实施记录。规则本体见 [review-acceptance.md](./UI_REPLICATION_REVIEW_ACCEPTANCE_HANDOFF.md)、[ui SKILL.md](../../../../../.agents/skills/client-ui-review/SKILL.md)、[code-review](../../../../../.agents/skills/code-review/SKILL.md)、[pr-description](../../../../../.agents/skills/pr-description/SKILL.md)、[agent-teams.md](../../../../agent-teams.md)）

## 1 交付（`77f4ffa`）

| 文件 | 变更点 |
|---|---|
| [ui/SKILL.md](../../../../../.agents/skills/client-ui-review/SKILL.md) | How 段重写：impact-scope 6 行表（局部文案 / 布局 / 共享原语 / 全局样式 / 行为变样式不变 / 全面评审 → 最小检查范围 + 额外证据）、八步评审顺序、finding 四段格式（位置 · 可观察关系 · 复现条件 · 必改）+ checked-clean/defect/not-checked 三分类、7 项可勾验收清单；PLAN-V0.2 明确只作历史 |
| [code-review/SKILL.md](../../../../../.agents/skills/code-review/SKILL.md) | 证据步骤新增 UI 子项「缺 `test:browser` 或缺 reviewed 截图 = finding」；代码健康清单、Verification、Anti-patterns 各一条；需求读取步骤把 UI 依据从 PLAN-V0.2 移到代码与 `docs/plan/v0.2/design/<feature>/` |
| [pr-description/SKILL.md](../../../../../.agents/skills/pr-description/SKILL.md) | Testing / Evidence / Verification 三处要求 `src/client/**` 附 browser 结果 + 矩阵截图；缺项即 finding，不进 ready-for-review |
| [.agents/skills/README.md](../../../../../.agents/skills/README.md) | code-review 与 ui 两行索引补上 UI evidence / impact scope 的指路措辞 |
| [agent-teams.md](../../../../agent-teams.md) | R10 新增两条：UI evidence 是评审输入（缺 browser 运行、缺矩阵格、拿设计稿冒充 as-is 都是 finding）；UI 验收不来自 PLAN-V0.2 |
| [review-acceptance.md](./UI_REPLICATION_REVIEW_ACCEPTANCE_HANDOFF.md) | §3 换成四界面共用截图矩阵（1280×900 / 1024×900 / 768×900 / 390×844 × 亮暗 × `deviceScaleFactor=2` × 状态集）+ 容差表（布局盒 ±2px、文字基线/图标中心/边框 ±1px、125%/150% 不得溢出）+ WCAG AA（4.5:1 / 3:1）；§4 评审顺序改成分档表；新增 §5 finding 格式；§7 判红补第 8/9/10 条（缺 browser 结果或缺 reviewed 截图、矩阵缺格未登记、拿 PLAN-V0.2 当验收依据）；§9 交付物要求附 `test:browser` 实跑结果 |

章节因此重排：原 §5 覆盖记录 → §6，原 §6 判红 → §7，原 §7 结论语言 → §8，原 §8 交付物 → §9。

## 2 E2E 证据（`ed7fe2d`）

`.agents/skills/**` 不在 `isEvidenceNeutralPath` 的放行清单里（只放行 `tests/e2e/evidence/`、`README.md`、`docs/`、`.agents/notes/`），所以 M3 提交后 `e2e-catalog` 必然变红，必须重录：

| 项 | 值 |
|---|---|
| 命令 | `npm run test:e2e -- --record` |
| 结果 | `PASS e2e: 6 scenarios, 153 checks, plugin 0.2.0 on DSH 0.2.1-rc.2` |
| 记录头 | `artifact.head = 77f4ffa`，`dirty = false`（录制时工作区干净） |
| 提交 | `tests/e2e/evidence/0.2.0.json`（V3 已删除该旧证据文件） |

## 3 验证

| 命令 | 结果 |
|---|---|
| `npm run check` | exit 0，`check-invariants: ok`（skill-record / skill-trigger / markdown-links / e2e-catalog / coverage-contract 全 PASS） |
| `npm run check:self-test` | exit 0，`self-test ok: 10 check kinds + empty corpus`，`PASS project-rules: 45 negative controls` |
| `git diff --name-only 77f4ffa -- src tools` | 空：`src/**`、`tools/**` 零改动 |

## 4 未运行项

- `npm test`、`npm run test:coverage`、`npm run typecheck`、`npm run build`、`npm run test:browser`：M3 只改 skill 与 docs，按 [tools/workflow.json](../../../../../tools/workflow.json) 的 `agent-skills` / `plan-docs` surface，证据是 `npm run check` + `npm run check:self-test`；本次没有任何 `.ts`/`.tsx` 改动（上表第三行），所以四条代码检查不构成 M3 的证据缺口。
- 界面的运行态实拍：M3 不改界面，没有需要新拍的画面。

## 5 未决项

| 项 | 说明 |
|---|---|
| M4 试点迁移 | 未做：面板（`panel.tsx`/`inbox.tsx`/`list.tsx`）尚未迁到 `src/client/ui/**`；`menu.tsx` 打开态仍无场景驱动（floor 45/25）。 |
| before/after 矩阵 | 未采：M1 前没有运行态基线，矩阵里的"前"无图可比；从 M4 起每次可见改动都要留 before。 |
| 矩阵暗色格 | 目前只有 1280 暗色；1024/768/390 的暗色格按 [design-baseline.md](./UI_REPLICATION_DESIGN_BASELINE_HANDOFF.md) G1 一起排在 M4 前补。 |
| G1 剩余界面 | 主题页、收件箱、项目记忆仍只有交互稿导出，状态归 design-baseline 单一承载。 |
| 缺口状态的表述对齐（t9 观察） | review-acceptance §9 原写「G1/G2/G7 随本阶段关闭」，与 design-baseline 的 G1「部分关闭」冲突。已改为逐条陈述：G1 部分关闭（工作项两处已采集、其余三界面与 before/after 未做，不得写成全部关闭）、G2 未关闭（共用画板口径已有，面板/收件箱逐界面几何基线仍缺）、G7 规则已在 review-acceptance 落地但缺口行状态仍由 design-baseline 决定。 |
| 规则的可执行程度 | M3 的规则落在 skill 与 guide 上，靠评审人加载；`npm run check` 只能证明 skill 有骨架、触发词与可解析链接，不能证明它被加载过（[docs/AGENTS.md](../../../../AGENTS.md) 已把这条写成已知限制）。 |
| 强制点缺失 | 仓库没有 CI 检查"UI 改动是否附 browser 结果/截图"；M3 靠 code-review、pr-description、agent-teams 三处文字约束。要变成硬门禁需要新工具与 workflow surface，属后续任务。 |

## 6 关联

[M0 结果](./UI_REPLICATION_M0_RESULT.md) · [M1 结果](./UI_REPLICATION_M1_RESULT.md) · [M2 结果](./UI_REPLICATION_M2_RESULT.md) · 缺口总表 [design-baseline.md](./UI_REPLICATION_DESIGN_BASELINE_HANDOFF.md) §5
