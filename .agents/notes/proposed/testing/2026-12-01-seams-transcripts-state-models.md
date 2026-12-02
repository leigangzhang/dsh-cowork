# Proposal: 接缝、transcript 与状态模型

Status: proposed
Date: 2026-12-01
Class: testing

## Problem

V3 把证据变成可执行的生命周期：每个 `passing` 检查有精确 check 名、负向控制和 release 证据，状态由证据重算。但矩阵里三个通道仍然是空的，已知缺陷只能靠文字登记：

- **两条真实接缝没有可执行测试。** `INV-UI-1` 的 `inbox-actor`（L3：主区停在别的主题时，收件箱卡片返回 403 `inbox/not-member`）和 `INV-COMM-2` 的 `artifact-reply-in-thread`（H1：派发批次里是回复 id，`cowork_artifact_reply` 只接受根批注 id，重试 5 次后 `failed`）都是 `missing`，`src/client/api.ts → src/panel/inbox-api.ts` 与 `src/platform/artifact-dispatch.ts → src/tools/artifact.ts` 这两条接缝没有测试证明生产者和消费者真的能对上。
- **prompt 与工具集没有快照。** `INV-COST-1` 的 `tools-by-role`（H4、L11：每个角色挂载约 70 个工具，reviewer 能看到合并与路由工具，master 能看到 `dev_*`）和 `INV-COMM-1` 的 `preset-promises-match-tools`（H3、L9：master 承诺"结果回来后我再同步"，但通知通道不可用）都是 `missing`；预设提示词和工具 schema 发生变化时，没有任何自动检查会提醒。
- **状态机没有枚举/幂等测试。** topic、work-item、review、inbox 的合法状态与转换只由分散的单元测试和 E2E 间接覆盖；L5（没有放弃工作项的工具，模型手工改 `index.json`）与 L6（用户验收通过后工作项仍是 `active`，主题可带着未合并工作项归档）只能以文字 KI 存在，无法被 reproduction 捕获。
- **V3 的 lane/负控契约只覆盖 unit 与 keyless-e2e。** `seam` 的 `passing` 检查会被规则拒绝（没有负控 kind）；`transcript` 不在 `LANES` 中；release 证据生成器只测 unit 与 keyless-e2e 两条 lane。不扩展这套管道，V4 的新检查无法进入 release 证据。

## Proposal

V4 只补接缝、transcript 与状态模型三个通道及其证据管道；不修复产品行为（`src/**` 不动），H1/L3/L5/L6/H2/H4 仍以 reproduction 存在，修复留给 R10/R13/R2/R3/R4。

### 1. lane 与负向控制扩展

- `tools/invariant-rules.mjs` 的 `LANES` 增加 `transcript`；`CONTROL_KINDS` 增加 `mutation`，并保留 `unit-mutation` 作为已落地 8 条检查的迁移源。
- `negativeControl.kind` 与 lane 的对应改为：
  - `unit`、`seam` → `mutation`（node:test 元测试，`tests/acceptance/negative/<check id>.test.mjs`）；
  - `keyless-e2e`、`browser`、`live`、`transcript` → `fault`（各 lane 自己的 fault 注册表）；
  - `budget` → `budget-fixture`。
- 同一个 V4 PR 把现有 8 条 `unit-mutation` 迁成 `mutation`，同步 `tests/acceptance/negative/support.mjs` 的 kind 校验与 8 个元测试；不保留两套 kind。
- `tools/invariant-checks.mjs` 校验：`seam` 的 passing 检查必须有 `mutation` 控制；`transcript` 引用必须解析到 suite/claim 注册表；`fault` 必须在该 lane 的注册表中且 `expectedFailure` 等于 fault 的 check 名。

### 2. 接缝检查（H1/L3）

新增 `tests/acceptance/seams/`，检查只替换宿主、模型、网络、时钟；生产方与消费方使用真实模块：

- `tests/acceptance/seams/inbox-actor.test.mjs`：用真实 `src/panel/inbox-api.ts` 路由、真实 `src/store` 和真实 `src/client/api.ts` 请求形状，让主区会话不是卡片的 topic 成员，断言返回 `403 inbox/not-member`。这是当前错误行为的 reproduction，`expectedFailure` 为 `inbox/not-member`。
- `tests/acceptance/seams/artifact-reply.test.mjs`：用真实 `src/platform/artifact-dispatch.ts` 派发批次和真实 `src/tools/artifact.ts` 回复工具，批次里放回复批注 id，断言工具返回 `artifact/reply-missing` 且批次停在 `failed`。reproduction，`expectedFailure` 为 `artifact/reply-missing`。
- 目录 `tests/acceptance/invariants.json`：`INV-UI-1` 与 `INV-COMM-2` 各新增一条 reproduction；同名 check 保持 `missing`（修复落地前不得标 `passing`），`status` 按证据重算为 `violated`。
- `tests/acceptance/seams/` 的测试文件登记到 `tests/acceptance/negative/` 的 mutation 体系之外；它们是 reproduction，不需要 `negativeControl`，转为 passing 时（R10/R13 交付）必须补 `mutation` 控制。

### 3. transcript 快照（H3/H4/L9/L11）

- 新增 `tests/acceptance/transcripts/suites.mjs`：静态声明 suite 与 claim（如 `presets#role-tool-isolation`、`presets#master-no-unsolicited-followup`），供契约层校验引用，作用与 E2E 的 check ledger 相同。
- 新增 `scripts/evidence/transcripts.mjs`：
  - `--check`：打包当前 `lib/`，启动临时 DSH 宿主，为 `cowork-master`、`cowork-topic`、`cowork-reviewer` 各建一个会话，捕获 system prompt（有界原文 + SHA-256）、可见工具名、每个工具 schema 的 SHA-256、角色；与 `tests/acceptance/transcripts/snapshots.json` 比较，漂移时非零退出。
  - `--record --decision <path> --reason <text>`：只在漂移被明确接受时更新快照；快照记录 `formatVersion`、`decision`、`reason`、`updatedAt`、三个 preset 的 prompt 哈希/长度、工具名与 schema 哈希。
  - `--fault <id>`：为 passing transcript 检查注入捕获层 fault（隐藏一个工具、改写一行 prompt），注册在 `tests/acceptance/transcripts/faults.mjs`；`--json <path>` 输出每条 claim 的 `{id, passed, detail}`。
- 新增 `npm run transcripts:check`、`npm run transcripts:record`；`tests/guards/transcripts.test.mjs` 校验快照 schema、`decision` 路径存在且提到 `INV-COST-1` 或 `INV-COMM-1`、suite/claim 与快照 preset 集合一致，并证明漂移比较函数在合成改动能变红。
- `tests/acceptance/invariants.json`：
  - `INV-COST-1` 新增 transcript reproduction `role-tool-isolation`（当前 reviewer 可见 `cowork_checkout_merge` 或 `cowork_route`；`expectedFailure` 为工具名片段）；
  - `INV-COMM-1` 新增 transcript reproduction `master-no-unsolicited-followup`（master prompt 出现"我再同步/再通知"类承诺；`expectedFailure` 为该承诺片段）；
  - `tools-by-role`、`preset-promises-match-tools` 保持 `missing`；`master-claims-live` 保持 `live` lane 的 `missing`，V4 不伪造 live 证据。
- transcript 是真实宿主通道：`npm run check` 只校验结构、引用与快照 decision；`transcripts:check` 与 release 证据在 heavy/release lane 运行。快照变化不是 evidence-only 路径，必须重录 release 证据。

### 4. 状态机枚举与属性测试

新增 `tests/acceptance/properties/`，用真实 domain 模块与临时 store 做确定性枚举（不使用随机数；需要覆盖组合时固定种子）：

- `tests/acceptance/properties/topic-workitem.test.mjs`：topic 状态（active/idle/resolved）与 work-item 状态（active/reviewing/merged/abandoned）的合法转换、状态字段一致性、resolve/reopen 幂等；`abandoned` 只能由旧文档读入、没有公开 producer；用户验收不推进 work-item、主题可带着未合并工作项归档 → 这两处分别成为 reproduction `workitem-abandon-missing`、`acceptance-does-not-advance-workitem`（L5、L6，挂 `INV-FLOW-3`）。
- `tests/acceptance/properties/review.test.mjs`：pending → pass/needs_revision/reject 的投影（reviewStatus、awaitingReview、blocked、work-item 状态、收件箱 kind），重复 verdict 的幂等性；通过的检查挂 `INV-FLOW-2`。
- `tests/acceptance/properties/inbox.test.mjs`：pending → skipped/approved/passed 等 resolve 动作的幂等性与状态字段一致，重复 resolve 不产生第二条记录；通过的检查挂 `INV-NOISE-1`/`INV-FLOW-2`。
- `tests/acceptance/properties/store.test.mjs`：外部直接改写 `index.json` 后读取不到检测事件 → reproduction `external-edit-undetected`（L5，挂 `INV-STATE-1`）。
- 新增的 passing 检查全部配 `mutation` 元测试（`tests/acceptance/negative/`）；reproduction 用 `expectedFailure` 固定当前错误行为，runner 只为 unit/seam 的测试文件提供匹配。

### 5. 证据管道

- `tests/acceptance/reproductions/index.mjs`：unit 与 seam 共用 node:test 路径（evidence 仍是 `<file>#<test>`），transcript reproduction 读取 `transcripts --json` 的 claim detail 并匹配 `expectedFailure`；browser/live/budget reproduction 仍然返回 unsupported。
- `scripts/evidence/verification-report.mjs`：seam 与 unit 一起按 test file 运行（checks 行按 lane 分开）；transcript 运行 `transcripts.mjs --json` 并记录 claim 结果；新增的 command 进入 `commands[]`。
- `tools/invariant-evidence.mjs`：`checks[]` 行接受 `seam`/`transcript` lane；`negativeControl.kind` 校验接受 `mutation`；**不**放宽 summary/负控/freshness 规则。
- `npm run check`、`check:self-test`、`verify:negative`、`reproduce`、`evidence:record`、`verify:evidence` 全部覆盖新 lane；`tools/workflow.json` 增加 transcripts 命令与 `tests/acceptance/properties|seams|transcripts/**` 的 surface。

### 6. 不做

- 不修复 H1/L3/L5/L6/H2/H4；不把任何 reproduction 改成 passing，除非对应产品修复在同一 PR（V4 不包含）。
- 不实现 `reach` → 必测 lane 的自动推导（留给 V9），不新增 live/budget 检查（V8），不重写浏览器旅程（V7）。
- 不引入新依赖；transcript 复用现有 DSH 宿主管线与 `scripts/evidence/dsh-host-session.mjs`。

## Invariant impact

不新增、放宽或删除任何 `statement`；只补证据与状态：

- `INV-UI-1`：新增 L3 seam reproduction `inbox-actor`；`inbox-actor` check 保持 `missing`，`status` 由证据重算为 `violated`。
- `INV-COMM-2`：新增 H1 seam reproduction `artifact-reply-in-thread`；check 保持 `missing`，`status` 重算为 `violated`。
- `INV-COST-1`：新增 transcript reproduction `role-tool-isolation`（H4/L11）；`tools-by-role` 保持 `missing`，`status` 重算为 `violated`。
- `INV-COMM-1`：新增 transcript reproduction `master-no-unsolicited-followup`（H3/L9）；`preset-promises-match-tools` 保持 `missing`，`master-claims-live` 保持 live `missing`，`status` 重算为 `violated`。
- `INV-FLOW-3`：新增 property checks（topic/work-item 状态与字段一致性）以及 L5/L6 reproductions；通过检查按 `mutation` 负控计证。
- `INV-FLOW-2`、`INV-NOISE-1`：新增 review/inbox 状态与幂等 property checks（passing）。
- `INV-STATE-1`：新增外部改写检测 reproduction（L5）。
- 其余不变量不变；`INV-SAFE-1`、`INV-PERF-1` 保持 `unverified`。

## Alternatives considered

**把 seam 和 transcript 检查塞进现有的 unit/keyless-e2e lane。** seam 测试确实用 node:test，但它证明的是两个真实模块之间的接缝，不是单模块行为；混进 unit 会让 `reach` 与负控的 lane 归属失真。transcript 需要真实宿主，更不能伪装成 keyless E2E：它的证据是 prompt/tool 快照，不是一次业务流程。独立 lane 让负控、报告和 release 命令各自可命名。

**只写一个 `transcripts:check` 脚本，不进入不变量目录。** 快照会变成没有 owner 的脚本产物：没有 check 名、没有负控、没有 reproduction 语义，也无法进入 release 证据与状态重算。V4 把它纳入同一套 check/negative/reproduction 契约。

**现在就把 H1/L3/L5/L6 修掉，让检查直接变绿。** 产品修复属于 R10/R13/R2/R4/R9，会扩大 V4 的范围并把两个工作流混在一个 PR；V4 的职责是先把错误行为固定成可执行证据，修复落地时删除 reproduction 并恢复同名 passing 检查。

**用 fake/stub 模块测 seam。** 只替换宿主、模型、网络、时钟，生产方和消费方保持真实，是 seam 的定义；替换任一侧都会证明一个不存在的接缝。V4 用注入端口而不是替换模块。

**让 transcript 快照自动更新。** 自动更新会把漂移变成静默变更；V4 要求 `--decision` 显式接受，并由 guard 校验 decision 引用，保持"变更必须显式更新并关联决策记录"。

## Acceptance criteria

- [A1] 每条声明的 seam 都有真实 producer/consumer 测试；移除任一侧的模块或改错调用形状会让对应测试红 — `tests`
- [A2] H1/L3 以 reproduction 存在（`artifact/reply-missing`、`inbox/not-member` 片段），对应 check 保持 `missing`，不变量状态为 `violated` — `tests`
- [A3] transcript 捕获在真实宿主上运行并写出 prompt/工具名/schema 哈希/角色快照；快照漂移时 `transcripts:check` 非零退出 — `workflow`
- [A4] 快照更新必须带 `--decision <path>` 与理由，guard 拒绝缺失/失效的 decision 引用；suite/claim 注册表与快照一致 — `workflow`
- [A5] `INV-COST-1`/`INV-COMM-1` 用 transcript reproduction 固定 H3/H4/L9/L11 当前行为；`tools-by-role`、`preset-promises-match-tools` 保持 `missing`，`master-claims-live` 保持 live `missing` — `tests`
- [A6] topic、work-item、review、inbox 状态机有确定性枚举/属性测试：合法转换可达、非法转换不可达、状态字段一致、重复事件不产生双重状态 — `tests`
- [A7] L5/L6 以 reproduction 固定（`workitem-abandon-missing`、`acceptance-does-not-advance-workitem`、`external-edit-undetected`），`npm run reproduce` 执行并通过 — `tests`
- [A8] 每个新增 `passing` 检查都有 `mutation` 负向控制；8 条既有 `unit-mutation` 迁到 `mutation`；`npm run verify:negative` 全绿 — `workflow`
- [A9] release 证据包含 seam/transcript/property 行；`evidence:record` 运行新 lane，`verify:evidence` 与状态重算接受新 lane，`npm run check` 结构校验红/绿正确 — `tests`
- [A10] `npm test`、`npm run test:coverage`、`npm run check`、`npm run check:self-test`、`npm run verify:negative`、`npm run reproduce`、`npm run verify:evidence` 通过；没有 `src/**` 行为改动 — `tests`
- [A11] 结果文档、决策记录迁移与 handoff/README 索引更新；`change-scope` 不含 `src/**` — `plan-docs`

## Risks

- **state machine 枚举变成第二套业务规则。** 属性测试只枚举真实 domain 模块暴露的转换与字段，不复制产品规则；若测试需要手写一张与源码不同的转换表，就是设计错误的信号。
- **transcript 快照体积与稳定性。** 只保存 prompt 哈希/长度、工具名与 schema 哈希、claim 结果；完整 prompt 不进入快照。宿主版本、DSH 补丁版本变化会使快照漂移，这是目的，但需要 `--decision` 的明确接受。
- **transcript 需要真实宿主，CI 成本上升。** `transcripts:check` 只在 heavy/release 与 `evidence:record` 运行，`npm run check` 与普通单测不启动宿主；缺 `dsh` 时按 strict 规则失败，不静默跳过。
- **seam 测试可能被迫复制 E2E 的账本。** 只测两个已知接缝；如果出现第三个接缝再抽公共 harness，不为假想接缝预建框架。
- **新增 lane 会扩大负控矩阵。** 只有真正 `passing` 的检查需要负控；reproduction 以 `expectedFailure` 计证，不为 reproduction 伪造 fault。
- **重估条件：** 若某个 seam/reproduction 在不改产品代码时无法构造真实测试，登记 `blocked` + KI 并写退出条件；若 transcript 快照无法在本地稳定复现（宿主版本漂移），记录漂移并停下，不把自动更新当作修复。

## Delivery stages

1. **lane/负控管道**：`transcript` lane、`mutation` kind 迁移、规则的 counterexample、release 报告/状态重算接受新 lane — 让新检查有合法归属。
2. **两条 seam reproduction**：H1/L3 测试、目录 reproduction 行、reproduction runner 支持 seam — 让已知接缝缺陷可执行。
3. **transcript 捕获与快照**：suites/claims、capture 脚本、快照 guard、H3/H4/L9/L11 reproduction、workflow surface — 让 prompt/tool 漂移可检测。
4. **状态机属性测试**：topic/work-item/review/inbox/store 枚举与幂等测试、L5/L6 reproduction、mutation 负控 — 让状态转换有确定性证据。
5. **证据与收口**：重录 `release.json`、运行全部检查、结果文档、决策记录移入 implemented、独立评审、高敏感 PR 等待用户批准。
