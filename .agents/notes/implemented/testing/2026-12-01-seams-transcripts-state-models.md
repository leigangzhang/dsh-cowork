# Decision: 接缝、transcript 与状态模型

Status: implemented
Date: 2026-12-01
Class: testing

## Problem

V3 把证据变成可执行的生命周期：每个 `passing` 检查有精确 check 名、负向控制和 release 证据，状态由证据重算。但矩阵里三个通道仍然是空的，已知缺陷只能靠文字登记：

- **两条真实接缝没有可执行测试。** `INV-UI-1` 的 `inbox-actor`（L3：主区停在别的主题时，收件箱卡片返回 403 `inbox/not-member`）和 `INV-COMM-2` 的 `artifact-reply-in-thread`（H1：派发批次里是回复 id，`cowork_artifact_reply` 只接受根批注 id，重试 5 次后 `failed`）都是 `missing`，`src/client/api.ts → src/panel/inbox-api.ts` 与 `src/platform/artifact-dispatch.ts → src/tools/artifact.ts` 这两条接缝没有测试证明生产者和消费者真的能对上。
- **prompt 与工具集没有快照。** `INV-COST-1` 的 `tools-by-role`（H4、L11：每个角色挂载约 70 个工具，reviewer 能看到合并与路由工具，master 能看到 `dev_*`）和 `INV-COMM-1` 的 `preset-promises-match-tools`（H3、L9：master 承诺"结果回来后我再同步"，但通知通道不可用）都是 `missing`；预设提示词和工具 schema 发生变化时，没有任何自动检查会提醒。
- **状态机没有枚举/幂等测试。** topic、work-item、review、inbox 的合法状态与转换只由分散的单元测试和 E2E 间接覆盖；L5（没有放弃工作项的工具，模型手工改 `index.json`）与 L6（用户验收通过后工作项仍是 `active`，主题可带着未合并工作项归档）只能以文字 KI 存在，无法被 reproduction 捕获。
- **V3 的 lane/负控契约只覆盖 unit 与 keyless-e2e。** `seam` 的 `passing` 检查会被规则拒绝（没有负控 kind）；`transcript` 不在 `LANES` 中；release 证据生成器只测 unit 与 keyless-e2e 两条 lane。不扩展这套管道，V4 的新检查无法进入 release 证据。

## Decision

V4 只补接缝、transcript 与状态模型三个通道及其证据管道；不修复产品行为（`src/**` 不动），H1/L3/L5/L6/H2/H4 仍以 reproduction 存在，修复留给 R10/R13/R2/R3/R4。

### 1. lane 与负向控制扩展

`tools/invariant-rules.mjs` 的 `LANES` 增加 `transcript`；`CONTROL_KINDS` 用 `mutation` 取代 V3 的 `unit-mutation`，并把 8 条既有检查一次迁完，不留两套 kind。负控 kind 与 lane 的对应是：`unit`、`seam` → `mutation`；`keyless-e2e`、`browser`、`live`、`transcript` → `fault`；`budget` → `budget-fixture`。

`tools/invariant-checks.mjs` 校验：`seam` 的 passing 检查必须有 `mutation` 控制；`transcript:` 引用必须解析到 `tests/acceptance/transcripts/suites.mjs` 的静态注册表，suite/claim 恰好出现一次；`fault` 按 lane 使用自己的注册表（E2E 用 `tests/e2e/support/faults.mjs`，transcript 用 `tests/acceptance/transcripts/faults.mjs`），`expectedFailure` 必须与 fault 的 claim 键一致。

### 2. 接缝检查（H1/L3）

`tests/acceptance/seams/` 的检查只替换宿主、模型、网络、时钟，生产方与消费方使用真实模块：

- `inbox-actor.test.mjs`：真实 `src/client/api.ts` 发请求，真实 `src/panel/api.ts` 注册的收件箱路由与真实 store 消费；主区会话不是卡片的 topic 成员时，客户端拿到 `inbox/not-member`，路由状态 403。
- `artifact-reply.test.mjs`：真实 `src/panel/artifact-api.ts` 评论路由产生派发批次，真实 `src/platform/artifact-dispatch.ts` 交付，真实 `src/tools/artifact.ts` 回复工具消费批次里的 id。回复 id 被工具拒绝，回合结束后批次以 `artifact/reply-missing` 失败。

两条都登记为 reproduction（`inbox-actor`、`artifact-reply-in-thread`），同名检查保持 `missing`，不变量状态由证据重算为 `violated`。

### 3. transcript 快照（H3/H4/L9/L11）

`tests/acceptance/transcripts/suites.mjs` 静态声明 suite 与 claim（`presets#role-tool-isolation`、`presets#master-no-unsolicited-followup`），供契约层校验引用。`tests/acceptance/transcripts/snapshot.mjs` 拥有快照格式、归一化、漂移比较与结构守卫，`npm run check` 通过它校验结构，不启动宿主。

`scripts/evidence/transcripts.mjs` 复用 `scripts/evidence/dsh-host-session.mjs` 与 E2E 的脚本模型端点，为 `cowork-master`、`cowork-topic`、`cowork-reviewer` 各建一个真实会话，捕获 system prompt（归一化后哈希与长度）、可见工具名、每个工具 schema 的 SHA-256 和角色：

- `--check` 与 `tests/acceptance/transcripts/snapshots.json` 比较，漂移即非零退出；
- `--record --decision <path> --reason <text>` 只在显式接受漂移时更新快照，并写入决策路径、理由与时间；没有决策记录或理由时拒绝；
- `--json <path>` 输出每条 claim 的结果，供 release 证据与 reproduction runner 使用；
- `--fault <id>` 在捕获层注入已登记 fault，要求命名 claim 失败并打印 `EXPECTED-FAILURE`。

系统提示词中的临时仓库路径与绝对时间戳在哈希前替换为占位符；其余字节（包括工具名与 schema）逐字比较。完整 prompt 不进入快照，只保存哈希、长度和 schema 哈希。

`npm run transcripts:check` 进入 heavy lane 的阻塞命令列表（`heavy-contract.mjs` 的 `transcripts`），`npm run transcripts:record` 只在带决策记录时使用。

### 4. 状态机枚举与属性测试

`tests/acceptance/properties/` 用真实 domain 模块与临时 store 做确定性枚举（不使用随机数）：

- `topic-workitem.test.mjs`：topic 的 active/idle/resolved 合法转换、block/unblock 还原、resolve/reopen 幂等；work-item 词表、在途计数与可合并判定；`abandoned` 没有公开 producer；评审通过后工作项停在 reviewing，主题仍可带未合并工作项归档。
- `review.test.mjs`：pass/needs_revision/reject 的 reviewStatus、blocked、awaitingReview、收件箱 kind 与合并需求；真实 verdict 工具拒绝第二个 verdict，首个投影保持不变。
- `inbox.test.mjs`：同一 resolve 动作重放不产生第二条记录或第二条活动行；不同动作在已解决请求上被拒绝。
- `store.test.mjs`：外部直接改写 `index.json` 后，插件读回不一致记录且不写检测事件。

新增 passing 检查全部配 `mutation` 元测试；L5/L6 与外部改写以 reproduction 固定，不伪造负控。

### 5. 证据管道

`tests/acceptance/reproductions/index.mjs`：unit 与 seam 共用 node:test 路径；transcript reproduction 读取 `transcripts --json` 的 claim 结果并匹配 `expectedFailure`；browser/live/budget 仍返回 unsupported。`scripts/evidence/verification-report.mjs`：seam 与 unit 合并按 test file 运行，transcript 运行捕获，`commands[]` 记录实际命令。

`tools/invariant-evidence.mjs` 接受新 lane 与 `mutation` kind，不放宽 summary、负控或 freshness 规则。`npm run check`、`check:self-test`、`verify:negative`、`reproduce`、`evidence:record`、`verify:evidence` 都覆盖新 lane，`release.json` 在最终 HEAD 重录。

## Invariant impact

不新增、放宽或删除任何 `statement`；只补证据与状态：

- `INV-UI-1`：新增 L3 seam reproduction `inbox-actor`；`inbox-actor` check 保持 `missing`，`status` 由证据重算为 `violated`。
- `INV-COMM-2`：新增 H1 seam reproduction `artifact-reply-in-thread`；check 保持 `missing`，`status` 重算为 `violated`。
- `INV-COST-1`：新增 transcript reproduction `role-tool-isolation`（H4/L11）；`tools-by-role` 保持 `missing`，`status` 重算为 `violated`。
- `INV-COMM-1`：新增 transcript reproduction `master-no-unsolicited-followup`（H3/L9）；`preset-promises-match-tools` 保持 `missing`，`master-claims-live` 保持 live `missing`，`status` 重算为 `violated`。
- `INV-FLOW-3`：新增 `topic-state-enumeration`、`workitem-status-consistency` 两条 passing 检查，以及 L5/L6 reproductions `workitem-abandon-missing`、`acceptance-does-not-advance-workitem`；`status` 重算为 `violated`。
- `INV-FLOW-2`、`INV-NOISE-1`：新增 review/inbox 状态与幂等 property checks（passing；不变量仍为 `unverified`，因为仍有 missing 检查）。
- `INV-STATE-1`：新增 external-edit-undetected reproduction（L5），`status` 重算为 `violated`。
- 其余不变量不变；`INV-SAFE-1`、`INV-PERF-1` 保持 `unverified`。

## Alternatives considered

**把 seam 和 transcript 检查塞进现有的 unit/keyless-e2e lane。** seam 测试确实用 node:test，但它证明的是两个真实模块之间的接缝，不是单模块行为；混进 unit 会让 `reach` 与负控的 lane 归属失真。transcript 需要真实宿主，更不能伪装成 keyless E2E：它的证据是 prompt/tool 快照，不是一次业务流程。独立 lane 让负控、报告和 release 命令各自可命名。

**只写一个 `transcripts:check` 脚本，不进入不变量目录。** 快照会变成没有 owner 的脚本产物：没有 check 名、没有负控、没有 reproduction 语义，也无法进入 release 证据与状态重算。V4 把它纳入同一套 check/negative/reproduction 契约。

**现在就把 H1/L3/L5/L6 修掉，让检查直接变绿。** 产品修复属于 R10/R13/R2/R4/R9，会扩大 V4 的范围并把两个工作流混在一个 PR；V4 的职责是先把错误行为固定成可执行证据，修复落地时删除 reproduction 并恢复同名 passing 检查。

**用 fake/stub 模块测 seam。** 只替换宿主、模型、网络、时钟，生产方和消费方保持真实，是 seam 的定义；替换任一侧都会证明一个不存在的接缝。V4 用注入端口而不是替换模块。

**让 transcript 快照自动更新。** 自动更新会把漂移变成静默变更；V4 要求 `--decision` 显式接受，并由 guard 校验 decision 引用，保持"变更必须显式更新并关联决策记录"。

**只按预设源码推断工具集。** 预设行只是插件清单，宿主实际挂载的工具由运行时组合决定；V4 用真实宿主的模型请求捕获，工具名与 schema 都来自运行时。

## Consequences

- 证据矩阵从 unit/keyless-e2e 扩到 seam/transcript/property；`npm run check` 仍不启动宿主，`transcripts:check` 与 transcript reproduction 需要真实 `dsh`。本地缺 `dsh` 时相关命令失败并说明原因，不用 skip 充当通过。
- 真实宿主上 reviewer 仍能看到合并/路由工具，master prompt 仍承诺 verdict 会回来；两者都是 reproduction，状态为 `violated`，删除条件写在 reproduction 的 `description` 里。
- `release.json` 现在包含 seam 与 transcript reproduction 行；`summary` 的 `violated` 数增加。发布仍依赖 `npm run verify:evidence`。
- 快照漂移是预期信号：宿主或插件升级会改变 prompt/tool 哈希，更新必须由决策记录接受，否则 heavy lane 红。
- 新增 heavy 阻塞命令 `transcripts`，属于交接 inScope 之外的增量（`.github/workflows/heavy.yml` 与 `scripts/lib/heavy-contract.mjs`）；没有它无法把真实宿主快照接入 remote gate。
- 若某个 seam/reproduction 在不改产品代码时无法构造真实测试，登记 `blocked` + KI 并写退出条件；V4 的两条 seam 都能构造，没有 blocked 项。

## Testing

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
