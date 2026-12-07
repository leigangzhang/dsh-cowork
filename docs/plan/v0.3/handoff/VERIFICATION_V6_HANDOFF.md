# V6 恢复与并发旅程交接

- 日期：2026-12-02
- 上级计划：[PLAN-V0.3](../PLAN.md)
- 决策记录：[2026-12-02-recovery-and-concurrency-journeys](../../../../.agents/notes/implemented/testing/2026-12-02-recovery-and-concurrency-journeys.md)
- 上一阶段：[V5 结果](./VERIFICATION_V5_RESULT.md) · [V5 决策](../../../../.agents/notes/implemented/testing/2026-12-02-core-product-journeys.md)
- 起始分支：`agent/verification-v6-v8-scaffold`（含本交接与 V6/V7/V8 提案）；执行时从它创建 `agent/verification-v6-recovery`
- 基线：`main` `a687cda`（PR #108 合并后的最新 main）；scaffold 提交见 `git log`
- 产出：V6 代码与文档改动、`docs/plan/v0.3/handoff/VERIFICATION_V6_RESULT.md`、迁移到 `implemented/testing/` 的 V6 决策记录
- 并行关系：V6 与 [V7](./VERIFICATION_V7_HANDOFF.md)、[V8](./VERIFICATION_V8_HANDOFF.md) 可并行实现；三者串行审查与合并

本文件只拥有 V6 的执行顺序、文件边界、停点和检查；承诺与验收以[决策记录](../../../../.agents/notes/implemented/testing/2026-12-02-recovery-and-concurrency-journeys.md)为准，程序目标以 [PLAN-V0.3](../PLAN.md) V6 为准。

## 开始前

1. 拿到本分支后，确认提案与交接提交是当前 HEAD 的祖先；在它之上创建 `agent/verification-v6-recovery`，不要从 V5 的旧分支重做。
2. 阅读 [PLAN-V0.3](../PLAN.md) 的 V6、§4（契约设计）、[V6 决策记录](../../../../.agents/notes/implemented/testing/2026-12-02-recovery-and-concurrency-journeys.md)、[V5 结果](./VERIFICATION_V5_RESULT.md)、[V5 决策](../../../../.agents/notes/implemented/testing/2026-12-02-core-product-journeys.md)、[当前不变量目录](../../../../tests/acceptance/invariants.json)、[旅程目录](../../../../tests/acceptance/journeys.json)、[环境登记](../../../../tests/acceptance/environments.json)、[E2E manifest](../../../../tests/e2e/manifest.json)、[场景上下文](../../../../tests/e2e/support/context.mjs)、[fixture](../../../../tests/e2e/support/fixture.mjs)、[宿主会话](../../../../scripts/evidence/dsh-host-session.mjs)、[testing.md](../../../testing.md)、[KNOWN_ISSUES.md](../../../KNOWN_ISSUES.md) 中 KI-23/KI-26/KI-74/KI-75。
3. 运行 `npm run change-scope -- --base a687cda` 与 `npm run gate-artifact -- --base a687cda`，确认起始分支只多了 V6/V7/V8 的提案与交接。
4. 运行 `npm test`、`npm run check`、`npm run test:e2e` 建立本地基线；`test:e2e` 需要 `dsh`，缺失时按 blocked 报告，不 skip 冒充通过。
5. 本步骤不修改 `src/**` 产品行为；必须改产品才能完成的检查按停点处理，登记 reproduction 或 KI，不顺手修复。
6. 起始状态：20 条 passing、17 条 reproduction、10 `violated` / 4 `unverified`；10 个 keyless 场景、190 个 checks；`release.json` 在代码 HEAD `e290480` 记录（合并后 main 的 evidence 需要在本步骤最终 HEAD 重录）。

## 冻结的边界

### inScope

- `tests/e2e/support/context.mjs`（重启/第二宿主/并发辅助）
- `tests/e2e/support/fixture.mjs`（冲突、空目录、并发 fixture 的只读/写辅助）
- `tests/e2e/support/host-client.mjs`（重连、第二宿主 client）
- `tests/e2e/support/faults.mjs`（新增 crash/并发 fault，必要时）
- `tests/e2e/support/scripted-model.mjs`（仅在恢复/并发场景需要的 hold/故障通道）
- `tests/e2e/scenarios/index.mjs`
- `tests/e2e/scenarios/restart-review-pending.mjs`（新增）
- `tests/e2e/scenarios/inbox-redelivery.mjs`（新增；无法诚实构造时只登记 blocked）
- `tests/e2e/scenarios/merge-cross-process.mjs`（新增；无法诚实构造时只登记 blocked）
- `tests/e2e/scenarios/merge-conflict.mjs`（新增）
- `tests/e2e/scenarios/first-use.mjs`（新增，`default-uninitialized`）
- `tests/e2e/scenarios/host-restart.mjs`（仅在需要复用重启辅助时）
- `tests/e2e/manifest.json`（新场景、`journeys`、`env`）
- `tests/e2e/coverage-debt.json`（仅删除被新场景覆盖的条目；不得新增）
- `tests/acceptance/invariants.json`（恢复/并发行与状态）
- `tests/acceptance/environments.json`（新增冲突/并发环境；`budget` 与 V8 共享时只改 V8 拥有的字段）
- `tests/acceptance/evidence/release.json`（最终 HEAD 重新生成）
- `tests/acceptance/reproductions/index.mjs`（仅当恢复场景需要新 runner 时）
- `tests/acceptance/negative/**`（新增 passing 检查的 mutation 元测试）
- `tests/guards/e2e-coverage.test.mjs`、`tests/guards/invariants.test.mjs`
- `tools/invariant-catalog.mjs`、`tools/invariant-catalog-selftest.mjs`、`tools/invariant-checks.mjs`、`tools/invariant-evidence.mjs`（仅恢复/并发规则需要的部分）
- `tools/workflow.json`（新场景/命令的 surface）
- `scripts/evidence/e2e.mjs`（仅第二宿主/重启/并发需要的接线）
- `scripts/evidence/negative-controls.mjs`（仅新控制 runner）
- `scripts/evidence/verification-report.mjs`（仅恢复/并发证据接线）
- `docs/testing.md`、`docs/plan/v0.3/handoff/VERIFICATION_V6_RESULT.md`、`docs/plan/README.md`、`docs/README.md`
- 本交接（仅修正链接）

### outOfScope

- 所有 `src/**` 产品行为：跨进程锁、评审恢复、收件箱幂等、合并冲突修复属于 R4/R5/R9，不在 V6。
- `reach` → 必测 lane 自动推导（V9）、浏览器旅程（V7）、live/budget（V8）。
- 新增、删除或重命名不变量；改变任何 `statement`；重命名旅程 id。
- 新增或删除 lane；改变 reproduction runner 的语义（除非浏览器/预算 lane 由 V7/V8 引入，V6 不重复定义）。
- 把任何 reproduction 改成 passing，除非对应产品修复在同一 PR（V6 不包含）。
- 修改 V7/V8 的提案、交接与它们拥有的文件；共享文件按“只改自己需要的行”处理。

## 执行顺序

### 1. 环境与 harness

1. 在 `tests/e2e/support/context.mjs` 提供场景可用的重启/第二宿主入口：同一 `DSH_HOME`、新 origin、新 client；第二宿主使用独立临时根与端口，失败/超时路径必须停止全部子进程。
2. `tests/e2e/support/fixture.mjs` 暴露冲突与空目录的创建/清理辅助；空目录使用既有 `createUninitializedFixture`，冲突使用 `createConflictFixture`。
3. `tests/acceptance/environments.json` 登记冲突/并发环境（若需要 variant，写明 reason，并保持 `default` 与 `budget` 的既有语义）；`budget` 字段归 V8，V6 不改它的 fixture。
4. `scripts/evidence/e2e.mjs` 仅在必要时扩展 `--keep`/cleanup/第二宿主接线；场景超时与清理语义不变。

### 2. 重启恢复（KI-74）

1. 新增 `tests/e2e/scenarios/restart-review-pending.mjs`（keyless、`default`、`journeys: ["J-WORK-ITEM"]`）：主题创建工作项、请求评审，reviewer 回合开始后重启宿主（保留 `DSH_HOME`）；断言请求文件仍 `pending`、主题 `reviewStatus` 仍为 `pending`、没有 verdict、reviewer 不再运行。
2. 这是当前行为的 reproduction：片段必须来自外部状态（例如 `still pending`），在 `INV-FLOW-2` 登记 reproduction，删除同名 missing check；`status` 由证据重算为 `violated`。
3. 如果真实宿主无法在重启后读到请求文件（例如会话/文件不可读），按停点登记 blocked + KI，不伪造。

### 3. 投递与跨进程（KI-23/KI-26）

1. `inbox-redelivery`：先尝试在真实宿主上构造“prompt 成功、`deliveredAt` 落盘前崩溃/写失败”的窗口；能稳定构造时新增场景并登记 reproduction，断言重放后的重复投递或幂等行为来自外部状态。
2. 无法诚实构造时登记 `blocked` + KI，写清退出条件与所需产品能力；不得用日志、固定 sleep 或重试冒充证据。
3. `merge-cross-process`：在同一个 fixture 上启动第二个真实宿主/进程执行同一工作项的 `cowork_checkout_merge`，断言 `main` 不变、工作项不被重复合并、结果可解释。当前进程内锁不覆盖跨进程，按真实结果登记 reproduction（KI-26）或 blocked；不修改产品锁。

### 4. 冲突与首次使用

1. 新增 `merge-conflict.mjs`：真实冲突 fixture，评审通过后合并；断言冲突拒绝、clone 保留、冲突文件可读、`main` 与其 HEAD 不变、工作项未 merged。该行为当前成立，登记 passing 检查并配一条 mutation 负控（把 fixture 改成无冲突，检查必须红）。
2. 新增 `first-use.mjs`（`default-uninitialized`）：真实宿主在未 `git init` 的空目录执行 `cowork_project_init`，断言仓库状态、面板 overview 与后续工具行为；失败按 reproduction 登记，不 skip。
3. 把 `review-initial-commit`（H10）绑定到 `J-WORK-ITEM` 的首次使用路径；如能在真实宿主稳定构造空树 base，补一条 keyless-e2e reproduction，否则保留 unit 证据并写明未覆盖层次。

### 5. 证据、文档与收口

1. `npm run evidence:record` 在最终代码 HEAD 重录 `release.json`；状态由证据重算。
2. 写 `docs/plan/v0.3/handoff/VERIFICATION_V6_RESULT.md`：实际改动、命令与结果、未运行项、恢复/并发覆盖、reproduction/blocked 变化、对 V7–V9 的影响、回滚、范围增量。
3. 在 `docs/plan/README.md` 与 `docs/README.md` 登记 V6；把 V6 提案移入 `implemented/testing/` 并按 implemented 骨架改写。
4. 由独立 reviewer 在最终 HEAD 评审；V6 触碰 `tests/e2e/**`、`tests/acceptance/**`、`tools/**`，按高敏感规则处理：完成检查后停下等待用户批准，不自动合并。

## 并行与合并协议

- V6、V7、V8 各自一个分支、一个 PR；实现可并行，审查与合并串行。
- 共享文件（`tests/acceptance/invariants.json`、`evidence/release.json`、`tests/e2e/manifest.json`、`tools/invariant-*.mjs`、`tools/workflow.json`、`docs/plan/README.md`、`docs/README.md`）只改自己需要的行；先合并者不改别人的行。
- 后合并者在最新 main 上 rebase，重跑受影响 lane，用最终代码 HEAD 重录 `release.json`；不手工编辑证据，不沿用旧 verdict。
- 合并顺序建议：V6 → V7 → V8；如果 V7/V8 先合并，V6 rebase 后重复同样的证据重录。任何冲突导致 head 变化都要新的独立评审。

## 验收映射

- 提案 A1：重启 harness、第二宿主与失败清理。
- 提案 A2：`restart-review-pending` reproduction 与 `INV-FLOW-2` 行。
- 提案 A3：`inbox-redelivery` reproduction 或 blocked + KI。
- 提案 A4：`merge-cross-process` reproduction 或 blocked + KI。
- 提案 A5：`merge-conflict` passing 检查与负控。
- 提案 A6：`default-uninitialized` 场景与 H10 绑定。
- 提案 A7：manifest/目录/环境/命令与新 lane 证据。
- 提案 A8：release 证据、状态重算、`verify:evidence`、无 `src/**`、文档与独立评审。

## 检查

至少运行并记录：

```sh
npm run change-scope -- --base a687cda
npm run check
npm run check:self-test
npm test
npm run test:coverage
npm run check:clean
npm run verify:negative
npm run reproduce
npm run test:e2e
npm run transcripts:check
npm run evidence:record
npm run verify:evidence
npm run typecheck
npm run build
npm run test:host-smoke
npm run fallow:health
npm run fallow:audit -- --base a687cda
```

本步骤改到 `tests/e2e/**`、`tests/acceptance/**`、`tools/**`、`scripts/evidence/**` 与 `docs/**`；PR 的 heavy lane 还会运行 layered coverage、browser 与 host-bash。任何需要在 `src/**` 增加行为才能通过的检查，按停点处理，不绕过。

## 停点

- 收件箱崩溃窗口无法在不改产品的前提下稳定构造：登记 `blocked` + KI 与退出条件，不伪造 reproduction。
- 跨进程合并需要修改产品锁或宿主能力：停下，登记 blocked + KI，把修复留给 R5；不扩大 V6。
- 第二宿主无法在同一 fixture 上重启/重连，或启动两个宿主导致端口/DSH_HOME 冲突无法清理：停下汇报，先修 harness，不把 flake 当绿。
- 冲突/首次使用只能在变体环境运行：记录 reason，不把变体标成 `default`，也不让 `holds` 只依赖变体。
- 共享文件冲突需要修改 V7/V8 拥有的规则或证据：停下，先协调提案，不静默扩大范围。
- 状态重算暴露新行没有可执行证据：登记 `blocked`/`unverified` + owner，不回退规则。
- 门禁在如实证据下无法通过，或需要改动 `src/` 才能过：停下汇报，不绕过。

## 交付

1. 结果文档与决策记录迁移，按 V1–V5 的同一流程。
2. 独立 reviewer 在最终 HEAD 评审；实现者不自行终审。
3. PR 描述按 [pr-description](../../../../.agents/skills/pr-description/SKILL.md) 写清恢复/并发覆盖、负控与 reproduction 结果、release 接入与未运行项。
4. V6 属高敏感步骤：检查全绿后停下等待用户批准，不自动合并。
