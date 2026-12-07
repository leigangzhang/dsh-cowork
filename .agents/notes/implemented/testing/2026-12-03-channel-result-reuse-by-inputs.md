# Decision: 通道结果按输入复用

Status: implemented
Date: 2026-12-03
Class: testing

## Problem

`gates record` 在 V0.4 早期对每个通道无条件重跑。一次交付通常有两次录制（评审前、合并 `origin/main` 后），第二次的树只比第一次多一个 merge commit，但 typecheck、unit-coverage、build、host-smoke、e2e、browser、live 等分钟级通道仍全部重跑。V8 一次交付完整录制 4 次、V9 3 次；PLAN-V0.4 §7 E6 要求在输入未变时复用祖先 HEAD 的通过结果，并让 `verify:evidence` 能判断复用是否过期。

## Decision

- [tools/gates/graph.mjs](../../../../tools/gates/graph.mjs) 为每个 gate 声明 `inputs`：决定该通道结果的显式路径，包含通道自己的 runner 和它实际导入的共享模块（例如 `scripts/evidence/lane-result.mjs`、`dsh-host-session.mjs`、`evidence-sanitize.mjs`、`tests/e2e/support`）。`tests/guards/gates-graph.test.mjs` 用 TypeScript 解析器递归 runner 的静态与动态 import 闭包，漏一个模块即报 `gate: path`。
- 复用键 = gate id + `inputs` 内容哈希 + `lib/` 构建产物哈希 + DSH 版本 + Node 版本（`live` 另加模型版本）。版本字段缺失、构建产物哈希缺失、输入集合为空都拒绝复用。
- [tools/gates/record-lanes.mjs](../../../../tools/gates/record-lanes.mjs) 在键相同、原运行通过且原 HEAD 是当前 HEAD 祖先、工作树干净时复用：账本记 `state: 'reused'` 与 `reusedFrom: { runId, headSha, gateId }`，lane copy 以当前 HEAD 和 diff 作为被声称的树、保留原测量窗口与结果。[scripts/evidence/evidence-compose.mjs](../../../../scripts/evidence/evidence-compose.mjs) 把同一个 `reusedFrom` 写进 `release.json` 的 command 记录。
- 不复用：`budget`（环境敏感）；任何测试文件变化后的 `negative`；工作树不干净时全部通道；原 HEAD 不是祖先。`live` 只在 prompt、工具、transcript 输入和模型版本都未变时复用。失败或跳过的结果永不复用。
- [tools/invariant-evidence.mjs](../../../../tools/invariant-evidence.mjs) 的 `reuseFreshnessProblems` 对每条复用记录检查：原 HEAD 到当前 HEAD 之间变化的路径与该通道 `inputs` 不相交，否则该通道过期。这是 V0.3 G3 之上的增量校验，不替代 G3。
- `layered` 在 `pr`、`record`、`heavy` 中设 `DSH_COVERAGE_MERGE_ONLY=1`，只合并 standalone lane，不重跑 unit/browser；复用 `unit-coverage`、`browser` 时 [tools/gates/record-lanes.mjs](../../../../tools/gates/record-lanes.mjs) 把 `coverage/unit.json`、`coverage/client.json` 的 identity 重绑到当前 HEAD；sidecar 缺失或无法绑定时 fail closed。
- evidence-only 路径（`tests/acceptance/evidence/`、`docs/`、`.agents/notes/`）不参与复用新鲜度与复用键，避免 evidence 提交本身把每个通道判成 stale；真实测试路径变化仍然会令 `negative` 等通道过期。
- 度量：E6 最终录制 run `f63e79fa` 在 head `2c7acd7` 为 103,291 ms，复用 `typecheck`、`unit-coverage`、`build`、`host-smoke`、`e2e`、`transcripts`、`browser`、`reproduce`、`live`；E7 录制 run `08d3c049` 为 301,530 ms，复用 6 个通道；`layered` merge-only 为 504 ms，此前同 HEAD 重跑为 138–176 s。来源：E6 会话 `session-00bdd944-c772-4636-8554-14ec7852387f` seq 2063/2108（103,291 ms ≈ 台账 1m43s）、PR #132、#131 与 [docs/testing.md](../../../../docs/testing.md) 的重录口径。

## Invariant impact

不改变产品承诺。[tests/acceptance/invariants.json](../../../../tests/acceptance/invariants.json) 的 statement、severity、journeys、reach 与检查状态不变；复用只跳过输入未变的通道，`verify:evidence` 新增路径相交拒绝，使证据新鲜度比 V0.3 更严，而不是放宽。`budget` 永不复用；`release.json` 的既有字段与 evidence-only 规则不变。

## Alternatives considered

**只在完全相同的 HEAD 复用（不跨祖先）。** 否决：交付的第二次录制发生在 merge commit 之后，HEAD 必然变化；只允许同 HEAD 等于保留现状，E6 的收益为零。

**只按 gate id + HEAD 复用，不哈希 `inputs`。** 否决：一个 gate 的 runner 或共享模块可以在它自己的命令文件不变时改变；没有输入哈希，旧结果会被当作当前结果，`verify:evidence` 也无法判断过期。

**把 `budget` 也纳入复用。** 否决：预算通道的 p95 依赖机器负载和宿主，同一输入在不同时刻可能不同；账本和守卫都把它当作永不复用的例外。

**工作树不干净时也复用。** 否决：未提交改动不在任何 HEAD 的路径比较里，复用会把未测量的树当作已测量；干净工作树是复用的前置条件。

**在账本之外维护一份缓存。** 否决：复用来源必须能被 `verify:evidence` 和交付台账回查；账本已经是运行事实的唯一记录，再建缓存会出现第二份身份。

**保留 `record` 里的 layered 重跑。** 否决：t6 的实测发现 `layered` 在自身内重跑 unit+browser 要 138–176 s，复用失去意义；改为 merge-only 并重绑 sidecar，才有 504 ms 的结果。

## Consequences

- 第二次录制通常只重跑受 merge 影响的通道和 release-build/compose；E6 的 103,291 ms、E7 的 301,530 ms 都低于 V9 的多次完整录制。
- 复用的正确性依赖 `inputs` 完整。漏掉一个共享导入时，复用会静默复用旧结果；该风险由 import 闭包守卫、`verify:evidence` 的路径相交和“任何测试文件变化后 negative 重跑”三条共同限制，新共享模块必须在同一 PR 补进 `inputs`（E11 合并后的 `evidence-sanitize.mjs` 就是这样补的）。
- `reusedFrom` 的字段是 `{ runId, headSha, gateId }`；只写 `{ runId, headSha }` 的旧描述已不成立，compose 与 lane 校验都会拒绝。
- 复用让“≤ 5 分钟”成为可达的验收目标，但该目标属于 PLAN-V0.4 §7 E6 的完成标准；[docs/testing.md](../../../../docs/testing.md) 只记录重录口径（哪些通道重跑、`ledger.summary.totalMs` 怎么读），不再声明固定的五分钟上限。
- 当某个通道的输入无法用路径表达（例如外部服务状态）时，应把它标为 `reuse: 'never'` 或加入版本字段，而不是扩大输入集合到无关文件。

## Testing

- [A1] 同一复用键在同一 HEAD 与祖先 HEAD 复用；失败、跳过、脏工作树、非祖先 HEAD 均拒绝；`budget` 在合成图变异下也不复用 — `tests/guards/gates-reuse.test.mjs` — `tests`
- [A2] 改动某通道 `inputs` 中的文件后只重跑该通道；`verify:evidence` 对真实 git 范围报告该通道 stale — `tests/guards/gates-reuse.test.mjs`, `tests/guards/evidence-gate.test.mjs` — `tests`
- [A3] 每个 runner 的 import 闭包都在 `inputs` 中；去掉 `e2e` 的 `lane-result.mjs` 或 `browser` 的 `activity.ts` 让守卫变红 — `tests/guards/gates-graph.test.mjs` — `tests`
- [A4] `record` 的 `layered` 在 `pr`/`record`/`heavy` 中 merge-only，复用 coverage lane 时 sidecar 重绑到当前 HEAD；缺失或无法绑定则 fail closed — `tests/guards/gates-record.test.mjs`, `tools/gates/record-lanes.mjs` — `tests`
- [A5] evidence-only 路径不参与复用新鲜度；真实测试路径变化仍然让 `negative` 过期 — `tests/guards/evidence-gate.test.mjs`, `tests/guards/gates-reuse.test.mjs` — `tests`
- [A6] `release.json` 的 command 记录带 `reusedFrom: { runId, headSha, gateId }`；缺少任一字段被 compose 拒绝 — `tests/guards/evidence-compose.test.mjs`, `scripts/evidence/lane-result.mjs` — `tests`
