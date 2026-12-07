# Decision: 单一门禁图与调度器

Status: implemented
Date: 2026-12-03
Class: architecture

## Problem

V0.4 之前，同一批检查分散在 workflow 与本地脚本里：`.github/workflows/ci.yml`、`pre-merge.yml`、`heavy.yml` 各自手写命令，`record` 又用另一份串行清单。结果是同一个 gate 在一次交付中运行多次，本地与 CI 的选择不一致，某条通道改名后还有一处旧命令会静默通过。V9 的一次交付需要 109 分钟才能完成“测试 + 证据”两段，V8 的完整录制做了 4 次；PLAN-V0.4 §7 E4 要求把检查清单、排班规则和运行日志收拢到一张图。

## Decision

- [tools/gates/graph.mjs](../../../../tools/gates/graph.mjs) 是唯一清单：`GATES` 声明每个 gate 的命令、`needs`、`after`、资源与 `allowFailure`，`MODES` 声明 `quick`、`pr`、`record`、`ci-unit`、`pre-merge`、`heavy`；E10 之后增加 `nightly`。`RESOURCES` 固定 `host: 1`、`live: 1`，`releaseLane` 是发布阻塞通道的唯一来源。
- [tools/gates/runner.mjs](../../../../tools/gates/runner.mjs) 在运行前校验图：依赖名、环、未知资源和测试 gate 的 retries 都直接拒绝。调度按声明顺序选择就绪 gate，受 `--max`（默认 `min(cpu, 6)`）与资源上限约束；`exclusive` gate 单独运行；`needs` 的失败或跳过向下游传播 `skipped` 并写原因；`after` 只排序、不传播失败；fail-fast 用独立进程组终止运行中的整组进程。
- [tools/gates/cli.mjs](../../../../tools/gates/cli.mjs) 提供唯一入口：`npm run gates -- <mode> [--base <ref>] [--affected] [--no-fail-fast] [--max <n>] [--skip <id,...>] [--dry-run]`，以及 `npm run gates -- report --since <ref>`。`--skip` 记为 `skipped`，`--affected` 未选中的 gate 记为 `not-selected`，两者都不显示为通过。
- 每次运行写 `.dsh-cowork/gates/<runId>.json`，含 `formatVersion`、`runId`、`mode`、`argv`、`failFast`、`identity`（`headSha`、`baseSha`、`diffSha256`、`porcelain`）、`gates[]`（`id`、`state`、`exitCode`、起止时间、`durationMs`、`skipReason`、`reusedFrom`）、`summary` 与 `duplicates[]`。`duplicates` 只报告同一 `headSha` + `diffSha256` 下重复运行的 gate，不阻断。
- `record` 聚合 = `pr` 全部（含 `layered`）+ `negative`、`reproduce`、`live`、`budget`、`release-build`、`compose`。E10 之后 `record` 还包含 `host-smoke-floor`、`e2e-floor`。`verify` 是 `STANDALONE_GATES`，不在 `record` 内；R1 的顺序是 record → 提交 evidence-only → `npm run verify:evidence`。compose 必需的 build、unit、budget lane 由 [tools/gates/record-lanes.mjs](../../../../tools/gates/record-lanes.mjs) 从本轮已完成 gate 派生，不重跑通道。
- [.github/workflows/ci.yml](../../../../.github/workflows/ci.yml)、[pre-merge.yml](../../../../.github/workflows/pre-merge.yml)、[heavy.yml](../../../../.github/workflows/heavy.yml) 只调用聚合：`gates -- ci-unit`、`gates -- pre-merge`、`gates -- heavy --base <base> --commands-file <path>`。heavy 通过触发它的运行 id 和固定 commit SHA 下载 `ci-unit-coverage` 工件，用 `check-unit` 校验身份；缺失或不一致时本地跑 `test:coverage` 并写明原因。`scripts/ci/heavy-contract.mjs` 与 [tools/release-gate.mjs](../../../../tools/release-gate.mjs) 从 `MODES.heavy` 和 `releaseLane` 派生命令表与阻塞通道。
- [tools/workflow.json](../../../../tools/workflow.json) 的代码类 surface 用 `gates:<mode>` 或 `gates:<mode>/<gate>` 记号声明证据；[docs/testing.md](../../../../docs/testing.md) 的命令表改为聚合表，`npm run check` 校验每个记号指向存在的聚合。
- E16 修了两个观测 gate 的顺序：[tools/gates/graph.mjs](../../../../tools/gates/graph.mjs) 给 `e2e-bash` 设 `after: ['build']`，给 `coverage-gaps` 设 `after: ['browser', 'layered']`；`coverage-gaps` 在 `HEAVY_GAP_REPORT` 非空时把报告写盘，Heavy Comment 的 gap 段由 `publisher` 读回。
- 度量：V0.4 中 `gates pr` 的最大耗时是 277,879 ms（4m38s，R1）；`gates record` 分别为 R1 7m42s、W4 E7 5m02s、R2 274,410 ms、W5 319,313 ms、V0.4 收尾 360,901 ms；收尾账本 `duplicates=[]`，`gates report --since abe2c9b` 共 29 次运行。来源：[交付台账](../../../../docs/plan/v0.4/handoff/ENGINEERING_REDUCED_LOAD_HANDOFF.md)、PR #119、#124、#125。

## Invariant impact

不改变产品承诺。[tests/acceptance/invariants.json](../../../../tests/acceptance/invariants.json) 的 statement、severity、journeys、reach 与检查状态均未因本决策改变；门禁图只决定交付证据什么时候、以什么身份运行，`release.json` 的字段和判定语义保持 V0.3 契约。图校验本身新增一条项目规则，但不是产品不变量。

## Alternatives considered

**保留各 workflow 与本地脚本里的手写命令清单。** 否决：E5 的目标就是消除手抄清单；任何 gate 改名都要求人同时改三处，漏一处只会在运行时静默通过，而守卫无法知道旧命令是否仍是权威。

**保留 `record()` 单体，把函数拆小。** 否决：单体录制无法产出可复用的通道结果，也没有账本可供 `report`、`duplicates` 和后续的 `reusedFrom` 使用；E4 需要的是输入，不是更小的函数。

**把 `verify:evidence` 放进 `record` 聚合。** 否决：R1 的顺序是先录制、提交 evidence-only 变更，再在提交后的 HEAD 上 verify；放进聚合会让 verify 绑定录制前的树，evidence 提交本身又会改变 HEAD。

**用更长的超时或重试修复 `e2e-bash`、`coverage-gaps` 在 fresh heavy 上先红。** 否决：根因是观测 gate 与它们的输入并发启动，不是时间不够；E16 改为 `after` 边后，顺序在 `--dry-run` 里可验证，重试只会掩盖缺陷。

**只保留一个 `heavy` 总入口，不为 `quick`、`pr`、`ci-unit` 分级。** 否决：CI 的 `ci-unit` 与本地 `quick` 的资源、耗时和触发条件不同；分级模式让每个消费方选最小完整集，而不是在总入口里传一堆开关。

## Consequences

- 同一批检查现在只有一个命令清单；改一个 gate 的名字或依赖，图校验、workflow 守卫和 `workflow.json` 记号三处会一起变红，而不是只在一份 YAML 里漂移。
- 账本让重复运行、跳过原因、复用来源和排队时长第一次成为可查的事实；`report --since` 可以直接生成交付台账的耗时。
- `record` 仍是长通道：V0.4 的完整录制在 4m34s–7m42s 之间。图只保证同一次运行里每个 gate 至多一次，不保证跨交付复用；复用是 E6 的职责。
- `gates` 目前是本地入口，CI 的 `pr-gate` 是否执行聚合由 `.github/workflows/ci.yml` 决定；workflow 的触发条件、可信源准备、fork 过滤和 `HEAVY_AUTO` 条件不在本决策范围内。
- 当新的检查无法用 `needs`/`after` 表达，或一个 gate 需要独立于图运行（如 `verify`）时，应增加 `STANDALONE_GATES` 或扩展图字段，而不是在 workflow 里再写一条命令。

## Testing

- [A1] `npm run gates -- pr --dry-run` 选中 11 个 gate、3 层；`record --dry-run` 末层是 `compose` 且不含 `verify`；`tools/gates/self-test.mjs` 的依赖名、环、未知资源、测试 retries 四个反例在 `check:self-test` 中失败 — `tests/guards/gates-graph.test.mjs`, `tests/guards/gates-cli.test.mjs` — `tests`
- [A2] 调度器在临时仓库夹具中证明就绪顺序、`needs` 传播、`after` 不传失败、`allowFailure`、资源上限、`exclusive`、fail-fast 终止进程组、`--max`、`--skip` 与账本 — `tests/guards/gates-runner.test.mjs` — `tests`
- [A3] `record` 的 lane 派生不重跑通道；删除任一必需 lane 或报告时 compose 以具名原因失败；`verify` 不在 record 内 — `tests/guards/gates-record.test.mjs` — `tests`
- [A4] CI、pre-merge、heavy 的 YAML 只出现聚合命令；重命名 heavy gate 或伪造未知 `gates:` 记号会让守卫变红 — `tests/guards/ci-workflow.test.mjs`, `tests/guards/heavy-workflow.test.mjs`, `tools/check-invariants.mjs` — `ci-workflow`
- [A5] `heavy --dry-run` 显示 `e2e-bash` 在 `build` 之后、`coverage-gaps` 在 `browser` 与 `layered` 之后（layer 3） — `tests/guards/gates-graph.test.mjs`, `tests/guards/gates-cli.test.mjs` — `tests`
- [A6] 账本 `duplicates` 在 V0.4 收尾的 `gates record` 中为空，`report --since abe2c9b` 读到 29 次运行 — `docs/plan/v0.4/handoff/ENGINEERING_REDUCED_LOAD_HANDOFF.md` — `plan-docs`
