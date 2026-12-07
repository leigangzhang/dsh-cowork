# R1 核心闭环验收矩阵交接

- 日期：2026-11-30
- 上级交接：[REDESIGN_HANDOFF.md](./REDESIGN_HANDOFF.md)
- 依据：[核心闭环验收矩阵提案](../../../../.agents/notes/proposed/testing/2026-11-30-core-loop-acceptance-matrix.md)
- 分支：`agent/redesign-r1-acceptance`
- 前置：R0 已合并（P6 的结论决定 `restart-recovery` 能否在本步实现）；阶段 2 的输入见 [个人主页项目侦察记录](./REDESIGN_R1_HOMEPAGE_RECON.md)
- 产出：矩阵文件、守卫测试、两到三个新 keyless 场景、`docs/plan/v0.3/handoff/REDESIGN_R1_RESULT.md`

本文件规定实施顺序、种子数据和停点。字段语义和验收条目以提案为准。

## 阶段 1：矩阵与守卫

### 1.1 矩阵行

> 本步以 [不变量验证框架](../../../../.agents/notes/proposed/testing/2026-11-30-invariant-first-verification.md) 的第 1、2 阶段为准：下面的行作为 `checks` 挂在对应不变量之下，写入 `tests/acceptance/invariants.json`；单独的 `core-loop-matrix.json` 不再建立。下面的 JSON 示例只说明矩阵行的字段含义，不代表 `invariants.json` 的完整结构。本步只登记现状、编写会失败的检查，不修复任何行为。

字段示例（矩阵行写入 `tests/acceptance/invariants.json` 中对应不变量的 `checks`）：

```json
{
  "formatVersion": 1,
  "checks": [
    {
      "id": "route-resolved-match",
      "branch": "唯一命中已解决主题：不投递旧主题，新建主题并返回 resolvedMatch",
      "level": "unit",
      "evidence": ["tests/tools/route.test.mjs#an explicit resolved topic returns resolved_match and never prompts the old topic"],
      "source": "plan"
    }
  ]
}
```

- `evidence` 中每一项的格式为 `<测试文件>#<用例名>`，或者 `e2e:<场景 id>`。
- `level` 取 `evidence` 中最强的一级：`keyless-e2e` 强于 `unit`，`unit` 强于 `none`。
- `level: none` 的行必须带 `ki`，例如 `"ki": "KI-23"`；`source: homepage` 的行，如果暂时无法复现，也可以写 `"ki": null`，同时带 `observed` 字段说明观察条件。

### 1.2 种子行

下表是写入矩阵的起点。证据已核对到 2026-11-30 的 `main`（`0252a18`）。执行时如果用例改名，以当时的源码为准，并在结果文档中注明。

| id | 分支 | 现有证据 | level |
|---|---|---|---|
| `route-focus` | 会话局部性命中焦点主题，不调用模型 | `tests/tools/route.test.mjs#layer 1 reuses the focus topic and never calls the model` | unit |
| `route-structured` | 结构化匹配到唯一候选 | `tests/tools/route.test.mjs#layer 2 reuses a clear structured winner` | unit |
| `route-model` | 1–3 个候选时由模型兜底 | `tests/tools/route.test.mjs#needs_model sends at most three candidates and reuses the model choice` | unit |
| `route-new` | 没有命中时新建主题 | `tests/tools/route.test.mjs#a no-hit route creates a topic with the cowork-topic preset and both activities`；`e2e:master-chain` | keyless-e2e |
| `route-resolved-match` | 命中已解决主题时新建主题，并返回 resolvedMatch | `tests/tools/route.test.mjs#an explicit resolved topic returns resolved_match and never prompts the old topic` | unit |
| `review-pass` | 评审通过，主题交接，master 合并，`main` 不移动 | `e2e:review-merge` | keyless-e2e |
| `review-needs-revision` | needs_revision 回到主题，修复后重新请求 | `e2e:review-revision` | keyless-e2e |
| `review-reject` | reject：主题 blocked，写入 review-reject 收件箱 | `e2e:review-revision` | keyless-e2e |
| `merge-gate` | 未通过评审、head 已移动、clone 不干净时拒绝合并 | `tests/domains/isolation/work-item-merge.test.mjs` 中的三个用例：`a work item without a passed review cannot be merged`、`a head that moved after the review is refused without merging`、`a dirty work-item clone is refused before the merge` | unit |
| `merge-protected` | `main` 与 detached HEAD 是受保护的合并目标 | `tests/domains/isolation/work-item-merge.test.mjs#main and a detached HEAD are protected merge targets` | unit |
| `merge-conflict` | 冲突时保留 clone，报告冲突文件 | `tests/domains/isolation/work-item-merge.test.mjs#a conflicting merge keeps the clone and reports the conflict files` | unit |
| `inbox-four-kinds` | 授权、提问、计划、用户评审四类请求可以在面板中处理 | `e2e:topic-panel` | keyless-e2e |
| `restart-review-pending` | 评审 pending 时宿主重启，verdict 仍能落盘 | 无 | none（ki 待登记） |
| `inbox-redelivery` | 投递成功、`deliveredAt` 落盘前崩溃，重放后重复投递 | 无 | none，`KI-23` |
| `merge-cross-process` | 两个进程同时合并同一仓库 | 无 | none，`KI-26` |

种子行描述的是 2026-11-30 的现有行为，作为重构前的基线。其中 `review-*`、`merge-protected`、`route-focus` 三类行会被 R4、R9、R8 改写：对应步骤交付时，在同一个 PR 中更新这些行的分支描述和证据。

`restart-review-pending` 目前没有对应的 KI。在 [KNOWN_ISSUES.md](../../../KNOWN_ISSUES.md) 中新增一条，说明影响和重估条件，然后在矩阵里引用它。

### 1.3 守卫

新增 `tests/guards/core-loop-matrix.test.mjs`，断言以下内容，并为每一条提供一个合成反例，证明它会失败：

- 每个 `<文件>#<用例名>` 中的文件存在，且文件里有一个以该名称注册的 `test(...)`（按字面量匹配）。
- 每个 `e2e:<id>` 都出现在 [tests/e2e/manifest.json](../../../../tests/e2e/manifest.json) 中，并且 `mode` 为 `keyless`。
- `level` 与 `evidence` 一致；`level: none` 的行带有 `ki`，或者带 `observed` 字段且 `source` 为 `homepage`。
- 行 `id` 不重复。

矩阵放在 `tests/acceptance/`，而不是 `tests/e2e/`：[tools/workflow.json](../../../../tools/workflow.json) 的 `e2e` 面覆盖 `tests/e2e/**/*`，放在那里的话，每次只改矩阵都会被当作 E2E 改动，要求重新录制证据。`tests` 面的 `tests/**/*` 已经覆盖新文件和守卫，`npm test` 会自动执行守卫。

## 阶段 2：个人主页项目的观察

输入是 [个人主页项目侦察记录](./REDESIGN_R1_HOMEPAGE_RECON.md)「对验收矩阵的输入」一节，以及之后真实宿主测试补充的观察。每一条按下面的格式加入矩阵：

```json
{
  "id": "homepage-<短名>",
  "branch": "<一句话：做了什么、期望什么、实际什么>",
  "level": "none",
  "evidence": [],
  "source": "homepage",
  "ki": null,
  "observed": "<宿主版本、插件版本、触发条件、能否复现>"
}
```

- **能用单元测试复现的**：补一个失败的测试。如果修复很小（一个函数以内），可以在本步修复；否则登记 KI，修复留给后续步骤。
- **无法复现的**：保留 `level: none`，`observed` 写清楚条件。

## 阶段 3：补 keyless 场景

按 [testing.md](../../../testing.md) 和现有场景（例如 [review-merge.mjs](../../../../tests/e2e/scenarios/review-merge.mjs)）的写法新增场景，并在 manifest 与 [tests/e2e/scenarios/index.mjs](../../../../tests/e2e/scenarios/index.mjs) 中登记：

1. **`route-resolved-match`**：初始化项目，创建主题，然后在面板中归档该主题；master 路由一条只匹配这个主题的需求。
   - 断言：返回 `resolvedMatch`；新建了一个主题；旧主题的会话没有收到 prompt。
2. **`merge-conflict`**：工作项和 `main` 修改同一行，评审通过后 master 合并。
   - 断言：返回 `checkout/merge-conflict`；clone 保留；`main` 的 HEAD 不变；主仓库工作区干净，没有停在合并中途。
   - 冲突后主题和工作项的状态以现有实现为准，由场景断言固定下来，并写进结果文档。
3. **`restart-recovery`**：只有在 R0 P6 的改动清单可以在本步完成时才实现；否则矩阵中这一行保持 `none`，并在结果文档中说明。

新增场景后，矩阵中对应行的 `level` 升为 `keyless-e2e`。

## 检查

- 阶段 1、2：`npm test`、`npm run test:coverage`、`npm run check`。
- 阶段 3：再加上 `npm run test:e2e` 和 `npm run check:self-test`。
  - 如果 R6 尚未落地，按现有规则用 `npm run test:e2e -- --record` 重新录制证据。
- 交付前运行 `npm run change-scope -- --base <verified-base>`，按 AGENTS.md 选择最终证据集。

## 验收

以提案中的 A1–A4 为准。结果文档需要列出：

- 矩阵最终的行数，以及按 `level` 的分布；
- 每个 `none` 行对应的 KI；
- 来自个人主页项目的条目各自的处理结果。

## 停点

- **全部阶段合并后**，按总交接的规则，停下汇报，等待确认。
