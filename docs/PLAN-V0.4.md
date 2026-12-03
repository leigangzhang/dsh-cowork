# dsh-cowork PLAN-V0.4：交付效率与门禁编排

- 文档状态：V0.4，工程程序计划；2026-12-03 两次修订（W1 复盘、降载期、E13、E14；#114、#115 已合并，fallow 暂停，见 §2.2）
- 日期：2026-12-03
- 关系：产品范围仍由 [PLAN-V0.2](PLAN-V0.2.md) 拥有；不变量、证据和发布门禁的契约仍由 [PLAN-V0.3](PLAN-V0.3.md) 拥有。本文件只拥有 Agent 交付协议、检查的编排与去重、门禁位置和数字门槛的调整
- 执行方式：E1–E14，每一步一个决策提案、一个长会话、一个分支和一个 PR；按 §6 的调度 DAG 分波次执行，同一波内允许有限并行
- 依据：本地手册《CI 与测试体系手册》第 12–15 章对 `main` @ `d9882f5` 和 V7/V8/V9 三个会话的分析；第 16 章对 AgentTeams 规则、配置与 W1 团队（会话 `b7ac9c48`）的分析（本地文件 `~/dsh-playgroud/deepseek-harness-test-canvas/handbook/`，不入库；章节对照见附录 A）

## 1. 决策与优先级

- 本计划不修复产品行为，不放宽任何 PLAN-V0.3 的契约：不变量状态计算、严重度规则、evidence-only 规则、negative control 和 reproduction 的语义保持不变。凡是改动 V0.3 契约字段的步骤（E3、E6、E8、E10），都只做“扩展并保持同等或更严的校验”。
- 优先解决实测成本最高的问题，而不是增加关卡。V7–V9 的数据显示，写代码只占可合并前时长的 6%–20%，证据录制和等待占大头，同一通道在一次交付里被重复运行 4–8 遍（手册第 14 章）。
- 检查清单只保留一份。§4.1 的门禁图是“该跑什么、按什么顺序、谁依赖谁”的唯一来源；workflow、发布门禁、技能和文档改为引用它。
- 高敏感规则沿用：触碰 `tools/**`、`tests/guards/**`、`tests/e2e/**`、`.github/**`、`docs/testing.md`、`.agents/skills/**` 的步骤，合并前需要用户明确批准；不使用自动合并。
- 并行开发只在 §6 声明的波次内、满足文件所有权不相交时允许，并且事先固定合并顺序。V0.3 的 V7/V8 并行开工带来两次 rebase、三次额外录制和约 3 小时的会话外对齐（手册第 14 章），这是本计划要避免的代价。
- 本计划不包含：已暴露在会话日志中的 API 密钥的轮换（用户决定暂不轮换，见 §12）；Python 组件。
- W1 实测（§2.2）后先降载（§6.4），E13、E14 收紧团队与重负载规则，再按 R1、R2 恢复。

## 2. 总目标

把一次交付从“很多条命令、分散的清单、反复的录制和轮询等待”改成“少量聚合命令、单一门禁图、一次录制、事件驱动等待”：

1. Agent 按统一的交付协议工作：默认串行，证据最后录，等待不轮询，机器可读格式由脚本生成，秘密不进入输出。
2. 所有检查登记在一张门禁图里，切出 `quick`、`pr`、`record`、`ci-unit`、`pre-merge`、`heavy` 等聚合；同一 HEAD 上同一通道只运行一次。
3. 录制证据直接使用同一次门禁运行的通道结果，并在输入未变时复用通道结果。
4. heavy 只对触及宿主接线面的 PR 必需，主分支每晚补跑；宿主版本覆盖“最低支持版本”和“最新版本”。
5. 数字门槛（延迟预算、浏览器覆盖率下限）只能按规则收紧，放宽必须有结构化例外。
6. 失败有统一的分类与复盘路径，transcript 变化可读。
7. 团队交付有成本上限：token、成员上下文与机器负载可度量，重负载在机器层面排队。

### 2.1 基线与目标

| 指标 | 基线（V7–V9 实测） | V0.4 目标 | 度量来源 |
|---|---|---|---|
| 评审前本地检查耗时 | PR #112 清单单遍串行约 43 分钟（估算） | `gates pr` ≤ 8 分钟 | 门禁运行账本（§4.2） |
| 一次完整录制耗时 | 11–20 分钟（`evidence:record`，串行 10 段） | `gates record` ≤ 12 分钟；只改评审修复时 ≤ 5 分钟 | 门禁运行账本 |
| 可合并前“测试 + 证据”总耗时 | V9：109 分钟 | ≤ 30 分钟 | 结果文档 `## 交付度量` |
| 每次交付的完整录制次数 | V8：4；V9：3 | ≤ 2；无代码返工时为 1 | 结果文档 |
| 同一 HEAD 上同一通道的重复运行 | V9：浏览器 8、负控 5、live 4 | 每条通道 ≤ 1（代码变化后重跑不计） | 账本去重报告 |
| 等待期间的轮询式模型调用 | V7 约 50 步、V8 约 40 步 | 0 | 结果文档 + 评审抽查会话 |
| 评审标记格式导致的门禁误报 | V7：1 次 | 0 | `gate-artifact` 失败原因 |
| heavy 对 core-only PR | 必需 | 不必需；`main` 每晚运行 | `gate-artifact` 决策日志 |
| `INV-PERF-1` 目标 / 基线 | 100–300 倍 | ≤ 3 倍 | `invariants.json` + 守卫 |
| 每步 token（全部会话） | W1：约 109M / 步 | ≤ 40M | `session:cost`（§4.8） |
| 成员平均每步上下文 | W1：最高约 40 万 | ≤ 20 万 | `session:cost` |
| 成员报完成后 CI `code-health` 变红（R2 后计） | W1：2 次 | 0 | 任务记录 + CI |
| 验证者在同一 HEAD 重跑重负载 | W1：约 34 分钟 | 0 | 验证者命令记录 |

“目标”是本计划的完成标准之一（§3 G8），不是对单次运行的硬门禁；耗时类目标在同一台 heavy Mac 上、空载条件下测量。

### 2.2 W1 实测与本次修订

W1（会话 `b7ac9c48`，2026-12-03 03:30–06:45）用 AgentTeams 并行交付 E1、E8、E3：三个 PR 均已合并（#114、#115 由用户以 bypass 合并，合并后的树没有录制）。三个 PR 共消耗 326.7M token（99% 为缓存读），其中队长 65.1M、E3 实现者 125.4M；逐会话数据见 [降载期交接](handoff/ENGINEERING_REDUCED_LOAD_HANDOFF.md)。

1. 成本约等于“步数 × 当时上下文”：成员会话可续，上下文只增不减（E3 实现者平均每步约 40 万）。
2. 返工链长：E3、E8 都在报完成后才被 CI `code-health` 打回，整条链重走；27 个任务中 5 个是单独的冻结任务。
3. 重负载重复且争用：验证者重跑约 34 分钟；E8、E3 各录制 3 次；`budget.mjs --fault` 挂起 11 分钟；本机负载曾到 28。
4. 递归深度（`delegationDepth: 1`）不是原因：成员的首字延迟和生成速度不比主会话差。

修订：新增 E13、E14、§6.4、§6.5、G9、G10、§4.8 与成本指标；E11 移到 W4；fallow 在降载期暂停，R2 恢复并结算；R0 先于所有 AgentTeam 改动。

## 3. 总体完成标准

### G1. 交付协议可执行

- 交接与结果文档有固定小节：交接写明并行关系与合并顺序，结果写明交付度量；缺失时 `npm run check` 报红。
- `pre-push-checks`、`code-review` 技能和 `docs/github-workflow.md` 写明：证据最后录、等待不轮询、秘密不打印、并行的前置条件。

### G2. 单一门禁图

- `tools/gates/graph.mjs` 是唯一的检查清单；`heavy.yml`、`scripts/ci/heavy-contract.mjs`、`tools/release-gate.mjs` 的阻塞通道、`tools/workflow.json` 的代码类证据、`pre-push-checks` 技能和 `docs/testing.md` 都引用聚合名或从图中导出。
- 门禁图在运行前校验：id 唯一、依赖存在、无环、资源名已声明；`npm run check:self-test` 为每条图规则提供合成反例。

### G3. 跑一次，得到多个结论

- 单元测试在一次门禁运行中只跑一次且带覆盖率；`layered` 只合并，不重跑。
- `record` 聚合用同一次运行写下的通道结果组装 `release.json`；同一 HEAD 上不再有“先单跑、再被录制重跑”。

### G4. 顺序与资源

- 静态检查排在所有构建和宿主通道之前；CI 中 fail-fast 开启，本地可用 `--no-fail-fast`。
- 宿主通道受资源上限约束；预算测量独占机器；release 构建排在所有读取 `lib/` 的检查之后。

### G5. 复用不放宽

- 通道结果只在声明的输入未变化时复用；复用记录可追溯到原始运行与 HEAD；输入变化后复用的证据被 `verify:evidence` 判为过期。
- 预算通道永不复用；负向控制在任何测试文件变化后不复用。

### G6. 门禁位置正确

- core-only PR 不需要 heavy；`main` 每晚 heavy，失败自动开 issue；发版要求发布 HEAD 有 heavy 成功记录。
- 宿主地板版本与最新版本都在 nightly/release 中运行，发布证据记录被测宿主版本。

### G7. 门槛只能收紧

- 预算 `targetMs ≤ baselineMs × 3`；浏览器覆盖率下限下调必须有结构化例外和退出条件。
- 每条棘轮规则都有负向控制或自测反例。

### G8. 度量与回滚

- 每个 E 步骤的结果文档包含 §2.1 中与该步相关的度量，前后对比；没有改善的门禁位置调整（E7）按提案回退。
- 每个步骤可单独 revert；门禁图、账本、通道结果格式都有版本号。
- 不得用延长超时、重试、跳过、降低阈值或删除断言换取变绿（沿用 V0.3 G8）。

### G9. 交付经济性

- `## 交付度量` 附 `session:cost` 输出；团队只按 §6.5 使用，成员一个实现任务加一次修复后轮换。
- 成员报完成前已跑过当期轻量集（R2 后含 code-health）；验证者不重跑同一 HEAD 上已有结果的重负载通道；重负载经同一把机器锁排队（E14）。

### G10. 降载期可逆

- 降载期的每个开关都写在 §6.4，开、关各有可复核的命令输出；降载期内合并的 PR 在 `Not run` 写明未跑项，R1、R2 在 `main` 上补齐，失败按 E12 处理。
- 降载期内不发版；R2 后各开关（含 `CODE_HEALTH`）恢复到降载前或更严。

## 4. 契约设计

### 4.1 门禁图

`tools/gates/graph.mjs` 导出 `GATES`（全部检查）和 `MODES`（聚合名 → 检查 id 集合）。每个 gate：

- `id`：稳定 ID，例如 `unit-coverage`、`browser`、`negative`；不得重命名，改名按删除 + 新增处理并更新所有引用。
- `label`：人读名称。
- `command`、`args`、`env`：实际执行的命令，原则上是一个现有 npm script，方便单独调试。
- `needs`：上游通过才运行；上游失败或被跳过则本 gate 被跳过（等价于 Airflow `all_success`）。
- `after`：上游结束即可运行，不论成败；只决定顺序，不传递失败（等价于 `all_done`）。
- `resource`：共享资源名（`host`、`live`）；同一资源同时运行数受 `RESOURCES` 上限约束，初值 `host: 1`（E4 观察期后调到 2）、`live: 1`。
- `exclusive`：运行时不允许任何其他 gate 并行（预算测量）。
- `reach`：适用的不变量 reach；`--affected` 时据此选择（§4.6）。
- `inputs`：决定该通道结果的路径 glob，供复用判断（E6）。
- `shards`：可切分的 gate 数量（负向控制）。
- `allowFailure`：观察性 gate；失败照常报告，不让聚合失败（`coverage-gaps`、`e2e-bash`）。
- `retries`：只允许用于远程下载类失败，且必须写 `retryReason`；测试类 gate 不得设置。
- `releaseLane`：对应 `verify:release` 的阻塞通道名；`tools/release-gate.mjs` 的阻塞通道清单由此导出。

聚合（初版）：

| 聚合 | 用途 | 包含 |
|---|---|---|
| `quick` | 改代码的内循环、pre-push 钩子 | 静态组 + `--affected` 选中的 `node --test` 文件 |
| `pr` | 开 PR、请求评审之前 | 静态组 → `unit-coverage`、`build` → 受影响的宿主通道 → `layered` 合并 |
| `record` | 评审通过后的最后一次运行 | `pr` 全部 + `negative`（分片）+ `reproduce` + `live` + `budget`（独占）+ `release-build` → `compose` → `verify` |
| `ci-unit` | 托管 runner 的 `unit` 任务 | 静态组 + `unit-coverage`，上传 `unit.lcov` 与身份 |
| `pre-merge` | 合并结果上的预检 | `check` + `unit-coverage` |
| `heavy` | 本机 heavy runner | `typecheck` ‖ `build` → `host-smoke`、`e2e`、`transcripts`、`browser` → `layered`（使用 CI 的 `unit.lcov`）；`coverage-gaps`、`e2e-bash` 为 `allowFailure` |

### 4.2 门禁运行账本

每次运行写 `.dsh-cowork/gates/<runId>.json`（已在 `.gitignore` 范围内）：

- `formatVersion`、`runId`、`mode`、`argv`、`failFast`
- `identity`：`headSha`、`baseSha`、`diffSha256`、`porcelain`
- `gates[]`：`id`、`state`（`passed | failed | skipped | not-selected | reused`）、`exitCode`、`startedAt`、`finishedAt`、`durationMs`、`skipReason`、`reusedFrom`
- `summary`：关键路径、总耗时、按资源的占用时间
- `duplicates[]`：同一 `headSha` + `diffSha256` 下，此前已有通过记录却再次运行的 gate（只报告，不阻断）

结果文档的 `## 交付度量` 由 `npm run gates -- report --since <base>` 从账本生成摘要后粘贴。

### 4.3 通道结果与录制组装

- 每个通道 runner 把结果写到 `.dsh-cowork/lanes/<runId>/<gate-id>.json`：`identity`（HEAD、diff、构建产物哈希）、`command`（命令、exitCode、起止时间）、`results`（检查行或指标）、`inputsSha256`。
- `npm run evidence:compose -- --run <runId>` 读取这些文件组装 `tests/acceptance/evidence/release.json`；任一必需通道缺失、身份不一致或通道失败，拒绝写入。
- `npm run evidence:record` 保留为兼容入口，内部等价于 `npm run gates -- record`。
- `release.json` 的命令记录增加可选 `reusedFrom: { runId, headSha }`（E6）和 `hosts[]`（E10）；V0.3 的其余字段和 evidence-only 规则不变。

### 4.4 交接与结果文档

- V0.4 的交接文件命名为 `docs/handoff/ENGINEERING_E<N>_HANDOFF.md`，结果文件为 `docs/handoff/ENGINEERING_E<N>_RESULT.md`。
- 交接必须有 `## 并行与合并顺序`：本步所在波次、并行的其他步骤、文件所有权、合并顺序，以及“后合并者在前者合并后再录证据”的确认。
- 结果必须有 `## 交付度量`：账本摘要、完整录制次数及原因、等待方式、评审轮次、可合并到合并的时长，以及与 §2.1 基线的对比。
- 以上由 `tools/workflow.json` 的 `required-sections` 检查约束，只匹配 `ENGINEERING_E*` 文件，不回溯修改 V0.3 的记录。

### 4.5 评审标记

- 评审标记的格式和语义仍以 `docs/github-workflow.md` §4.6 为准，不新增字段。
- 标记只能由 `npm run review:marker` 生成：它计算 HEAD、merge-base 和 diff SHA-256，与 `scripts/ci/publish-gate.mjs` 使用同一函数，输出一整行。
- `scripts/ci/review-verdict.mjs` 区分三种失败：没有标记、标记中有未知字段（报出字段名）、字段格式错误；三种都仍然拒绝。

### 4.6 受影响通道的选择

`--affected --base <ref>`：`change-scope` 得到的路径 → `journeys.json` 的 `paths` → 受影响的不变量 → 其 `reach` 按 PLAN-V0.3 G5 推导出必需通道 → 选中对应 gate；`tests/**`、`tools/**`、`scripts/**` 中由 `inputs` 命中的 gate 一并选中。未选中的 gate 在账本中记为 `not-selected`，不得显示为通过。`record` 聚合不使用 `--affected`，总是运行全图（复用见 E6）。

### 4.7 数字棘轮

- 预算：`targetMs ≤ baselineMs × BUDGET_RATCHET`，`BUDGET_RATCHET = 3`，定义在 `tools/invariant-rules.mjs`；基线只能在同环境三次测量后下调；上调需要新决策记录并附三次测量。
- 浏览器覆盖率下限：按 [coverage-floor-ratchet](../.agents/notes/proposed/testing/2026-11-24-coverage-floor-ratchet.md) 提案执行：新增、上调、下调、删除四类；下调只接受 `host-boundary` 或 `measurement-noise`，记录在 `tools/coverage-browser-floor-debt.json`，带 KI 或三次测量和退出条件。

### 4.8 交付成本度量

`npm run session:cost -- --team <name>` 或 `-- --session <id> ...`：读取 `~/.dsh/storages/session_projcache/sessions/<id>.json`（`DSH_PROJCACHE_DIR` 可覆盖）的 `tokenUsage.totals`、`sessionStats.steps`、`contextPressure.pressureTokens`；`--team` 从 `.agent-teams/[archive/]<team>/team.json` 取会话 id。输出每个会话的 token、步数、平均每步上下文与合计，可直接粘贴进 `## 交付度量`。只读数值字段；缺文件标 `missing`，不按 0 计。

## 5. 步骤总表

| 步骤 | 提案主题 | 对应手册路线 | 主要产物 | 依赖 |
|---|---|---|---|---|
| E1 | 交付协议 v2 | ① ② ③ ⑤ | 已交付（#113） | 当前 main |
| E2 | 评审标记生成与诊断 | ④ | `review:marker`、解析器三类错误 | E1（同改 `code-review` 技能） |
| E3 | 拆分通道命令 | ⑨ 前置、⑧ 前置 | 已合并（#115） | 当前 main |
| E4 | 门禁图与调度器 | ⑨ | `tools/gates/*`、`npm run gates`、账本、图校验与自测 | E3 |
| E5 | 收拢清单 | ⑨ | workflow 一行调用、导出 heavy/release 清单、`unit.lcov` 跨任务复用 | E4 |
| E6 | 通道结果复用 | ⑧ | `inputs` 键、`reusedFrom`、复用的新鲜度校验 | E4、E5 |
| E7 | 风险分层的 heavy | ⑥ | `core-only` 分类、每晚 heavy、发布 HEAD 的 heavy 要求、前后度量 | E5 |
| E8 | 数字棘轮 | ⑦ | 已合并（#114） | 当前 main |
| E9 | worktree 本地 git 钩子 | ⑩ | `.githooks/`、`hooks:install`、pre-push 调用 `gates quick` | E4 |
| E10 | 宿主版本：地板与最新 | ⑪ | 双宿主运行、`hosts[]` 证据、地板版本守卫 | E5、E7 |
| E11 | transcript 归一化全文 | ⑫ | 归一化文本快照、可读 diff | E3；R1（需要真实宿主） |
| E12 | 复盘与失败分类 | ⑬ | 复盘目录与模板、`failure-triage` 技能、KI-79 首个分类 | E1 |
| E13 | AgentTeam 交付经济性 | ⑤ 的延伸；手册第 16 章 | 团队使用规则、成员轮换、完成定义、验证范围、队长纪律、`session:cost`、profile 调整 | W1 收尾 |
| E14 | 重负载锁与预算通道稳健性 | ⑨ 前置 | `heavy-lock`、`HEAVY_AUTO` 开关、`budget.mjs` 挂起修复与负载预检、KI-80 | E13 |

手册路线第 ⑤ 项中的“轮换已暴露密钥”不在本计划内；第 ⑭ 项（Python 组件）不在本计划内。

## 6. 调度 DAG

### 6.1 依赖图

```mermaid
flowchart LR
  W1["W1 已合并：E1 E3 E8"] --> R0{{"R0 降载"}}
  R0 --> E13[E13 团队经济性] --> E14[E14 重负载锁]
  subgraph W2[波次 2]
    E2[E2 评审标记]
    E4[E4 门禁图]
  end
  subgraph W3[波次 3]
    E5[E5 收拢清单]
    E9[E9 git 钩子]
    E12[E12 复盘]
  end
  subgraph W4[波次 4]
    E6[E6 复用]
    E7[E7 分层 heavy]
    E11[E11 transcript]
  end
  E14 --> E2
  E14 --> E4
  E14 --> E12
  E4 --> E5
  E4 --> E9
  E5 --> R1{{"R1 按需 heavy"}}
  R1 --> E6
  R1 --> E7
  R1 --> E11
  E6 --> R2{{"R2 全量恢复"}}
  E7 --> R2
  E11 --> R2
  R2 --> E10[E10 宿主矩阵]
```

关键路径：R0 → E13 → E14 → E4 → E5 → R1 → E7 → R2 → E10。R0–R2 是检查点而非步骤：只切换开关并在 `main` 上补录（§6.4）。

### 6.2 波次与合并顺序

| 波次 | 可并行步骤 | 合并顺序 | 理由 |
|---|---|---|---|
| W1 | E1 ‖ E3 ‖ E8 | E1 → E8 → E3 | 已合并（#114、#115 为 bypass） |
| W1b | E13 → E14 | E13 → E14 | R0 之后；改交付方式本身，单会话，不建团队 |
| W2 | E2 ‖ E4 | E2 → E4 | 降载期内；E4 改动面最大，最后合并 |
| W3 | E5 ‖ E9 ‖ E12 | E12 → E9 → E5 | 降载期内；全部合并后到 R1 |
| W4 | E6 ‖ E7 ‖ E11 | E7 → E11 → E6 | R1 之后；E6 最后录制验证复用；全部合并后到 R2 |
| W5 | E10 | — | R2 之后，在全量门禁下进行 |

规则：

1. 一个波次内的步骤从同一个 `main` HEAD 开工，各用独立 worktree `.dsh-cowork/wt/e<N>`。
2. 合并顺序在开工前写进每个交接文件的 `## 并行与合并顺序`；不得临时改变，改变需要用户确认。
3. 后合并的步骤在前一个合并后 rebase，跑 `pr`，再做唯一一次 `record`（降载期按 §6.4）；rebase 前已评审的，只对新差异做 delta 评审。
4. 下一波次只有在本波次全部合并且 `main` 绿之后开始。
5. 任何波次都可以退化为串行（按合并顺序执行）。
6. 是否建团队由 §6.5 决定；允许并行不等于必须建团队。

### 6.3 文件所有权

同一波次内，下列“主要路径”不得重叠。共享登记文件（`package.json` 的 `scripts`、`docs/README.md`、`docs/KNOWN_ISSUES.md`、`docs/handoff/README.md`）允许并行追加，由后合并者在 rebase 时解决。

| 步骤 | 主要路径 |
|---|---|
| E1、E3、E8 | 已交付，见各自交接文件 |
| E2 | `scripts/review/verdict-marker.mjs`、`scripts/ci/review-verdict.mjs`、`.agents/skills/code-review/**`、对应 `tests/guards/*` |
| E4 | `tools/gates/**`、`tests/guards/gates*.test.mjs`、`tools/invariant-catalog-selftest.mjs`（追加图规则反例） |
| E5 | `.github/workflows/{ci,pre-merge,heavy}.yml`、`scripts/ci/heavy-contract.mjs`、`tools/release-gate.mjs`、`tools/workflow.json`（代码类 surface）、`docs/testing.md`、`.agents/skills/pre-push-checks/**` |
| E6 | `tools/gates/graph.mjs`（`inputs` 字段）、`scripts/evidence/{evidence-compose,verification-report}.mjs`、`tools/invariant-evidence.mjs` |
| E7 | `scripts/ci/{classify-change,publish-gate}.mjs`、新 `.github/workflows/heavy-nightly.yml`、`.github/workflows/release.yml` |
| E9 | `.githooks/**`、`scripts/dev/hooks-install.mjs` |
| E10 | `scripts/evidence/{dsh-host-session,host-smoke}.mjs`、`tools/gates/graph.mjs`（宿主矩阵参数）、`docs/heavy-runner.md` |
| E11 | `scripts/evidence/transcripts.mjs`、`tests/acceptance/transcripts/**` |
| E12 | 新 `docs/postmortem/**`、新 `.agents/skills/failure-triage/**`、`docs/kinds.json`、`docs/publish.json` |
| E13 | `docs/agent-teams.md`、新 `scripts/dev/session-cost.mjs` 及其守卫；仓库外 profile 的 `agent-teams` 块 |
| E14 | 新 `scripts/dev/heavy-lock.mjs`、`scripts/evidence/budget.mjs`、`heavy.yml`（只加 `HEAVY_AUTO` 条件）、`package.json` 的锁包装及对应守卫 |

W3 的 E5 与已合并的 E1 都改 `pre-push-checks`，E14 与 E5 都改 `heavy.yml`，均为先后关系；同波次其余步骤不重叠。

### 6.4 降载期与恢复检查点

降载期从 R0 到 R2：在门禁图、复用、分层和机器锁落地前，不让每个 PR 付出完整的重负载代价。仓库设置的每次切换需用户批准，命令输出写进当期结果文档。逐条命令见 [降载期交接](handoff/ENGINEERING_REDUCED_LOAD_HANDOFF.md)。

| 阶段 | 进入条件 | 开关 | 在 `main` 上要做的事 |
|---|---|---|---|
| W1 收尾 | 已完成 | #114、#115 以 bypass 合并 | 无录制；`release.json` 仍绑定 #115 合并前的 head，R1 补录 |
| R0 | 现在，先于 E13 | `MERGE_POLICY_MODE=report`；`CODE_HEALTH=off`（需 R0 小 PR）；禁用 Heavy、Heavy Comment、Live evaluation | 合并后冒烟：轻量集一次；`test:budget` 与预算故障注入在锁内各一次（E3、E8 都改过 `budget.mjs`） |
| R1 | E4、E5、E14 合并，`main` 绿 | `HEAVY_AUTO=false`；启用 Heavy、Heavy Comment | 锁内 `gates record` 一次并提交；heavy dispatch 一次作为基线 |
| R2 | E6、E7、E11 合并，每晚 heavy 成功一次 | `HEAVY_AUTO=true`；`MERGE_POLICY_MODE=block`；`CODE_HEALTH` 删除；启用 Live evaluation | code-health 结算 PR；`gates record`、heavy dispatch、`verify:release` 各一次；确认新 PR 在 block 模式下变绿 |

降载期规则：

- 每个 PR 跑轻量集：`check`、`check:self-test`、`COVERAGE_JOBS=6 test:coverage`（含全部单元测试）、`invariant-delta`；R1 后改为 `gates pr --skip` fallow 类 gate。
- 默认不跑暂停集：`fallow:audit`、`fallow-gate`、`fallow:health`、`evidence:record`、`test:coverage:layered`、`test:browser`、`test:e2e*`、`test:budget`、`verify:negative`、`reproduce`、`transcripts:check`、`typecheck`、`build`、host smoke、`verify:release`。步骤自己改了其中某条通道时，在锁内单独跑那一条一次。PR 的 `Not run` 写明“降载期（PLAN-V0.4 §6.4）”与未跑项。
- 改 heavy 接线面的步骤（E14、E5）经用户批准开一次验证窗口：临时启用 Heavy，手动触发一次后再禁用。
- report 模式下 `gate-artifact` 不要求 pre-merge 与 heavy；合并前看一次 Pre-Merge 结论。
- R0 小 PR 只改 `ci.yml` 与其守卫：`code-health` job 和 `pr-gate` 的“Require code health”检查加 `vars.CODE_HEALTH != 'off'` 条件；高敏感路径，用户批准后合并。
- R2 的 code-health 结算：在 `main` 上以 R0 的提交为 base 跑 `fallow:audit` 与 `fallow:health`，降载期引入或恶化的项在一个 PR 里修掉；基线刷新只走独立维护 PR。
- 任一检查点之后出现无法解释的门禁失败：开关退回上一个检查点，写复盘（E12），不删除已录证据。

### 6.5 团队使用规则

自 W2 起生效，由 E13 写进 `docs/agent-teams.md`。

| 情况 | 做法 |
|---|---|
| 只有一个代码步骤，或主要改文档、配置且预计 diff < 400 行 | 不建团队：主会话串行完成，评审交给独立的 reviewer 子代理 |
| 波次有 ≥ 2 个代码步骤，且文件所有权不相交 | 建团队：每步一个实现者、一个共享验证者、一个共享 reviewer（pro） |
| 任何团队 | 不单独建“冻结候选与 gate 身份”任务；成员会话只承担一个实现任务和第一次修复，之后交给新成员会话 |

## 7. 分步计划

### E1. 交付协议 v2

**状态**：PR #113，已交付（2026-12-03 合并）。实现与完成标准以 [交接](handoff/ENGINEERING_E1_HANDOFF.md)、[结果](handoff/ENGINEERING_E1_RESULT.md) 为准；修订前的完整步骤描述见 `git show abe2c9b:docs/PLAN-V0.4.md`。

### E2. 评审标记生成与诊断

**提案类**：process。**手册**：第 12 章“最终裁决”，第 14 章 V7，第 15 章问题 4。

**实现**

- 新增 `scripts/review/verdict-marker.mjs` 与 `npm run review:marker -- --base <ref> --verdict <pass|needs_revision|reject> --model <name>`：拒绝脏工作区；计算 HEAD、merge-base、diff SHA-256，复用 `scripts/ci/publish-gate.mjs` 的同一函数（必要时抽到共享模块）；输出一整行 `review-verdict:v2` 标记，不含其他文字。
- `scripts/ci/review-verdict.mjs` 的解析失败改为三类具名错误：`no review-verdict marker`、`unknown marker field: <name>`、`malformed marker field: <name>`；三类都仍然判为无评审。
- `.agents/skills/code-review` 与给 reviewer 的委派模板要求用该命令生成标记，并在评论首行原样粘贴。

**完成标准**

- 往返测试：生成的标记被 `review-verdict.mjs` 解析出相同的 head、base、diffSha、verdict、model。
- 带 `effort=high` 的标记得到 `unknown marker field: effort`，`gate-artifact` 的失败原因包含该文本。
- 生成器在脏工作区非零退出；与 `publish-gate` 计算的 diff SHA-256 一致（同一夹具）。
- `npm test`、`npm run test:coverage`（100%）、`npm run check`、`npm run check:self-test` 通过。

### E3. 拆分通道命令

**状态**：PR #115，2026-12-03 以 bypass 合并（合并后的树未录制，见 §6.4）。实现与完成标准以 [交接](handoff/ENGINEERING_E3_HANDOFF.md)、[结果](handoff/ENGINEERING_E3_RESULT.md) 为准；修订前的完整步骤描述见 `git show abe2c9b:docs/PLAN-V0.4.md`。

### E4. 门禁图与调度器

**提案类**：process。**手册**：第 03 章全章（调度、needs/after、fail-fast、图校验），第 15 章“聚合方案”。参考 deepseek-harness `scripts/run-gates.ts` 与归档记录《Parallel pre-push gates》《Gate-runner fail-fast》。

**实现**

- 新增 `tools/gates/graph.mjs`（§4.1 的声明）、`tools/gates/runner.mjs`（调度）、`tools/gates/cli.mjs` 与 `npm run gates -- <mode> [--base <ref>] [--affected] [--no-fail-fast] [--max <n>] [--skip <id,...>] [--dry-run]`；起点可以是手册第 03 章附带的 90 行最小实现，加上 `resource`、`exclusive`、`shards`、`reach`。
- 调度规则：按声明顺序挑选就绪 gate，直到达到全局上限 `--max`（默认 `min(cpu, 6)`）和资源上限；`exclusive` gate 等所有运行中的 gate 结束后单独运行；`needs` 失败或跳过则下游记为跳过并写明原因；任何阻断性 gate 失败或被跳过，整体退出码为 1。
- fail-fast：子进程以独立进程组启动；第一个阻断性失败后终止所有运行中 gate 的整个进程组，未开始的记为 `skipped`（原因：fail-fast）。CI 聚合默认开启，`quick` 默认关闭。
- 运行前校验图：id 唯一、`needs`/`after` 引用存在、无环（报出环路径）、资源名已声明、`retries` 只出现在带 `retryReason` 的非测试 gate 上；`--dry-run` 打印选中的 gate 和层次。
- 写 §4.2 的账本；`npm run gates -- report --since <ref>` 汇总账本。
- 实现 `--affected`（§4.6），复用 `scripts/review/change-scope.mjs` 与 `tools/invariant-journeys.mjs`、`tools/invariant-rules.mjs` 的现有函数，不复制规则。
- 本步只新增入口，不改 workflow；heavy、CI、发布门禁仍走旧路径（E5 切换）。宿主资源上限先设为 1。
- `host` 资源与 `exclusive` gate 还要获取 E14 的机器锁，使门禁运行、独立命令和 heavy 在机器层面排队；`gates` 内部借 `DSH_HEAVY_LOCK_HELD` 避免自锁。

**完成标准**

- 调度器单元测试覆盖：就绪顺序、`needs` 跳过传播、`after` 不传递失败、`allowFailure`、资源上限、`exclusive`、fail-fast 终止孙进程（夹具中的子进程再派生一个进程）、图校验四类错误；调度器在 100% 覆盖范围内。
- `npm run check:self-test` 包含“依赖名拼错”“环”“未知资源”“测试 gate 设了 retries”四个合成反例。
- 两个并发的 `gates` 运行在机器层面串行，账本记录排队时长（守卫测试）。
- `--skip <id,...>` 跳过的 gate 在账本中记为 `skipped`（原因：用户跳过），整体结论注明跳过项，不得显示为通过。
- 对比运行：在 `d9882f5` 和本步分支 HEAD 上，各跑一次旧清单与 `gates pr`、`gates record`，每个 gate 的结论一致；结果文档记录两种方式的耗时。降载期内按 §6.4 例外在锁内跑。
- 在 heavy Mac 空载条件下，`gates pr` ≤ 8 分钟、`gates record` ≤ 12 分钟（宿主资源上限为 1 时若未达到，记录实际值，并在结果文档中给出调到 2 的观察计划）。
- `gates record` 生成的 `release.json` 通过 `npm run verify:evidence` 和 `npm run verify:release`（后者按当前产品状态预期为红，阻塞项与 V9 一致）。

### E5. 收拢清单

**提案类**：process。**手册**：第 12 章“8 个 workflow 一览”“同一批检查……跑了几遍”，第 13 章“测试逻辑分散在哪里”。

**实现**

- `.github/workflows/ci.yml` 的 `unit` 改为 `npm run gates -- ci-unit`，并把 `coverage/unit.lcov` 与身份文件作为 artifact 上传；`pre-merge.yml` 改为 `npm run gates -- pre-merge`。
- `.github/workflows/heavy.yml` 的逐步命令改为一步 `npm run gates -- heavy --base <base>`；`heavy-commands.jsonl` 由 runner 按现有格式写出，`publish-heavy.mjs` 的契约不变。heavy 通过触发它的 CI 运行 id 下载 `unit.lcov`（`actions/download-artifact` 固定到 commit SHA）；artifact 缺失或身份不一致时，在 heavy 本地运行 `unit-coverage`，并在账本和 PR 评论中注明，不得静默通过。
- 页面上必须保持的 workflow 结构（触发条件、可信源准备、strict 环境变量、fork 过滤，以及 E14 加入的 `HEAVY_AUTO` 条件）不变；只替换“跑哪些命令”。
- `scripts/ci/heavy-contract.mjs` 的命令表、`tools/release-gate.mjs` 的阻塞通道清单改为从 `MODES.heavy` 与 `releaseLane` 导出；守卫断言两者与图一致。
- `tools/workflow.json` 中代码类 surface 的 `evidence` 改为 `gates:<mode>` 记号，doc-gate 校验记号指向存在的聚合；`docs/testing.md` 的命令表改为聚合表，并由 `npm run check` 校验每个聚合名都存在；`pre-push-checks` 技能改为引用聚合。

**完成标准**

- `heavy.yml` 中不再出现逐条测试命令；在图中重命名一个 heavy gate 会让 heavy 契约测试和 workflow 测试变红（负向控制）。
- 在一个非 docs PR 上，heavy 账本显示 `layered` 只执行合并，单元覆盖率没有在 heavy 重跑；heavy 耗时前后对比写入结果文档。
- `verify:release` 的阻塞通道与 `record` 聚合中的 `releaseLane` 一致，删除任一项都让守卫红。
- 本 PR 的 `pr-gate`、`gate-artifact` 通过，`heavy-gate` 在 §6.4 的验证窗口内通过一次；`npm run check`、`npm run check:self-test`、`npm test`、`npm run test:coverage` 通过。

### E6. 通道结果复用

**提案类**：testing。**手册**：第 13 章“发布证据”，第 15 章问题 2、路线 ⑧。

**实现**

- 在 `tools/gates/graph.mjs` 为每个通道声明 `inputs`；复用键 = gate id + `inputs` 内容哈希 + 构建产物哈希 + DSH/Node/模型版本。
- `gates record` 在键相同、原运行通过且原 HEAD 是当前 HEAD 祖先时复用通道结果，账本记 `reused`；`evidence:compose` 在命令记录中写 `reusedFrom`。
- 不复用：`budget`（环境敏感）；任何测试文件变化后的 `negative`；工作区不干净时一律不复用。`live` 只在 prompt、工具、transcript 输入和模型都未变时复用。
- `verify:evidence` 对每条复用记录检查：原 HEAD 到当前 HEAD 之间变化的路径与该通道 `inputs` 不相交，否则过期。这是在 V0.3 G3 之上增加的校验，不替代它。

**完成标准**

- 负向控制：录制后修改某通道 `inputs` 中的文件，再用复用结果 compose，`verify:evidence` 报该通道过期。
- 复现 V9 的场景：只修改 `scripts/ci/invariant-delta.mjs` 与它的测试后重录，账本显示只有受影响的通道重跑，`gates record` ≤ 5 分钟。
- `budget` 在任何情况下都不出现 `reused`（守卫测试）。
- `npm run verify:evidence`、`npm run verify:release`、`npm run check:self-test` 通过。

### E7. 风险分层的 heavy

**提案类**：process。**手册**：第 12 章“第三关”，第 15 章“你自己已经指出的问题”、路线 ⑥。执行 [risk-tiered-gates](../.agents/notes/proposed/process/2026-11-30-risk-tiered-gates.md) 提案的第 2、3 点（第 1 点已由 V0.3 V3 用 `release.json` 解决）。

**实现**

- `scripts/ci/classify-change.mjs` 增加 `core-only` 类别：路径集合以提案初稿为准，实施时按当前 `src/` 布局复核；`package.json`、`package-lock.json`、`cordis.patch.yml` 任何改动都不是 core-only。沿用 docs-only 的反向校验写法。
- `scripts/ci/publish-gate.mjs`：core-only 与 docs-only 一样不要求 `heavy-gate`。
- 新增 `.github/workflows/heavy-nightly.yml`：每晚在 `main` 上运行 `gates heavy`；失败时创建或更新带 `heavy-nightly` 标签的 issue。
- `release.yml`：发布 HEAD 必须有 `heavy-gate` 成功状态（查询 commit status），否则发布失败。
- 度量：落地前后各记录一个 docs PR、一个 core-only PR、一个宿主接线 PR 从推送到 `gate-artifact` 变绿的时长。

**完成标准**

- 分类器测试覆盖边界：只改 `package.json` 的 `version`、混合 core 与宿主接线路径、只改 `tests/domains/**` 等。
- `decideGate` 测试：core-only 无 heavy 通过；非 core-only 无 heavy 失败。
- 每晚 workflow 的失败路径会创建或更新 issue（workflow 测试中用替身 `gh`）。
- 没有 heavy 状态的 tag 发布失败（workflow 测试）。
- 结果文档给出前后时长；core-only PR 没有缩短时，按提案回退 `publish-gate` 的豁免（保留每晚 heavy）。

### E8. 数字棘轮

**状态**：PR #114，2026-12-03 以 bypass 合并。实现与完成标准以 [交接](handoff/ENGINEERING_E8_HANDOFF.md)、[结果](handoff/ENGINEERING_E8_RESULT.md) 为准；修订前的完整步骤描述见 `git show abe2c9b:docs/PLAN-V0.4.md`。

### E9. worktree 本地 git 钩子

**提案类**：process。**手册**：第 15 章路线 ⑩；参考 deepseek-harness `implemented/process/2026-07-27-worktree-local-lefthook.md`。

**实现**

- 新增 `.githooks/pre-commit`（`git diff --cached --check`）和 `.githooks/pre-push`（`npm run gates -- quick --affected --base <upstream>`）。
- 新增 `scripts/dev/hooks-install.mjs` 与 `npm run hooks:install`：在当前 worktree 启用 `extensions.worktreeConfig`，用 `git config --worktree core.hooksPath .githooks`；幂等；不引入新依赖。
- `docs/development.md` 写明安装方式与 `--no-verify` 的边界：钩子是提速手段，CI 仍是唯一权威。

**完成标准**

- 守卫测试在临时仓库与临时 worktree 中验证：安装幂等、钩子只作用于安装它的 worktree、静态检查失败时 push 被阻止。
- 在 heavy Mac 上测量 `gates quick` 的 p95 ≤ 60 秒；超过时把超出的 gate 移出 `quick`，并在结果文档说明。
- `npm run check`、`npm test`、`npm run test:coverage` 通过。

### E10. 宿主版本：地板与最新

**提案类**：testing。**手册**：第 08 章“版本阶梯”，第 15 章路线 ⑪；参考 deepseek-harness `implemented/process/2026-10-15-node-24-runtime-floor.md`。

**实现**

- 地板版本取 `package.json` 的 `engines.dsh`（当前 `>=0.2.1-rc.2`）；heavy runner 准备两份宿主，由 `DSH_BIN_FLOOR` 与 `DSH_BIN_LATEST` 指定，写进 [heavy-runner.md](heavy-runner.md)。
- 门禁图为 `host-smoke` 与 `e2e` 增加宿主参数；`heavy-nightly` 与 `record` 在两个宿主上运行，PR 的 `heavy` 只跑最新。
- `release.json` 增加 `hosts[]`（版本、二进制路径哈希、通过的 gate）；`verify:release` 要求两个宿主都有记录。
- 守卫：`engines.dsh` 变化而地板二进制版本未同步时报红；地板二进制缺失时 strict 预检失败，不跳过。

**完成标准**

- 负向控制：把 `DSH_BIN_FLOOR` 指向错误版本，预检非零退出并报出期望版本。
- 每晚运行和一次 `record` 的证据中有两个宿主版本；`verify:release` 在缺少地板记录时失败。
- `npm run test:host-smoke`、`npm run test:e2e`（两个宿主）、`npm run verify:evidence` 通过。

### E11. transcript 归一化全文

（修订：移到 W4，验证需要真实宿主。）

**提案类**：testing。**手册**：第 07 章“归一化”，第 15 章路线 ⑫；参考 deepseek-harness `archived/testing/2026-06-19-acp-snapshot-tests.md`、`docs/postmortem/0002`。

**实现**

- `scripts/evidence/transcripts.mjs` 在现有哈希之外，把各预设的系统提示词与工具 schema 按稳定顺序写成归一化文本 `tests/acceptance/transcripts/<preset>.txt`：绝对路径、版本号、时间戳、随机 id 替换为固定记号；经 `scripts/evidence/evidence-sanitize.mjs` 过滤密钥样式。
- `transcripts:check` 比较全文并输出统一 diff；更新快照仍需关联决策记录或不变量（V0.3 V4 规则不变）。
- 单文件大小上限写进检查，超出即红。

**完成标准**

- 修改一个工具描述后，`transcripts:check` 输出可读 diff 并非零退出（负向控制）。
- 归一化记号有单元测试：同一宿主在不同临时目录、不同时刻生成的文本完全相同。
- `npm run transcripts:check`、`npm test`、`npm run test:coverage`、`npm run verify:negative` 通过。

### E12. 复盘与失败分类

**提案类**：process。**手册**：第 11 章全章，第 15 章路线 ⑬；参考 deepseek-harness `docs/postmortem/README.md` 与 `.agents/skills/dsh-ci-test-reliability/references/ci-flake-diagnosis.md`。

**实现**

- 新增复盘记录家族 `docs/postmortem/`（`README.md` 索引 + `TEMPLATE.md`），在 `docs/kinds.json`、`docs/publish.json`、`docs/AGENTS.md` 的目录表中登记；触发条件：问题隐蔽、系统性、重新发现代价高。
- 新增技能 `.agents/skills/failure-triage/`：先冻结证据（账本、通道结果、日志、HEAD），归入八类之一，在最小拓扑上复现，再决定修复、登记 KI 或写复盘。
- 以 KI-79（`npm pack` 180 秒超时）作为第一个分类对象，更新 KI 行的诊断结论或退出条件。

**完成标准**

- 技能通过技能守卫（触发式 `description` 与四个小节）；模板通过 kind 与 required-sections 检查。
- KI-79 有分类结论和下一步动作；若可复现，附最小复现命令。
- `npm run check`、`npm run check:self-test` 通过。

### E13. AgentTeam 交付经济性

**提案类**：process。**手册**：第 16 章全章；第 14 章“现场记录”。

**实现**

- 前提：R0 已完成；本步不切换仓库开关。
- `docs/agent-teams.md`：提交工作树中未提交的 `## Team creation and approval`；新增六个小节：团队使用（§6.5）、成员轮换、实现者完成定义、验证范围、队长纪律、重负载命令，要点见 [降载期交接](handoff/ENGINEERING_REDUCED_LOAD_HANDOFF.md)。
- `~/.dsh/profiles/web/cordis.patch.yml` 的 `agent-teams` 块（仓库外）：改动写进 `dsh-config/apply-agent-teams.py` 的同步输入（否则会被覆盖），执行前向用户展示 diff 并获批准，不打印密钥。内容：两条成员硬规则、两个并行 profile 的队长 protocol 开头、工具策略 `visual-review`（`verify-only` 加 `read_image`），见降载期交接。
- `~/.agents/AGENTS.md` 的 P18 不在本步修改（需用户单独同意）；需要对齐处只在结果文档中列出建议。
- 新增 `scripts/dev/session-cost.mjs` 与 `npm run session:cost`（§4.8），配守卫测试。

**完成标准**

- `npm run check`、`npm run check:self-test` 通过。
- `session-cost` 守卫：夹具给出正确的合计与平均；缺文件标 `missing`；输出只含数值与 id。在 W1 上运行 `npm run session:cost -- --team v04-w1`，合计与 §2.2 一致（误差 ≤ 1%）。
- profile 同步后 dsh 重新加载不报配置错误；用只含一名成员的试运行团队确认 `visual-review` 可选用，然后删除该团队。

### E14. 重负载锁与预算通道稳健性

**提案类**：testing。**手册**：第 16 章“子代理视角”。

**实现**

- 新增 `scripts/dev/heavy-lock.mjs`：`node scripts/dev/heavy-lock.mjs [--wait <秒>] -- <命令...>`。锁文件固定为 `/tmp/dsh-cowork-heavy.lock`（`DSH_HEAVY_LOCK` 可覆盖），与 self-hosted runner 共用；`open(path, 'wx')` 写入 pid 与命令，持有者不存在即接管；透传退出码，转发信号并释放锁；子进程带 `DSH_HEAVY_LOCK_HELD=1`，嵌套调用不自锁。
- `package.json`：`evidence:record`、`test:coverage:layered`、`test:browser`、`test:e2e*`、`test:budget`、`verify:negative`、`reproduce`、`transcripts:check` 经 `heavy-lock` 运行，本地录制与 heavy 工作流因此自动排队。
- `.github/workflows/heavy.yml`：`workflow_run` 自动触发增加 `vars.HEAVY_AUTO != 'false'`；手动与 `heavy` 标签路径不变。
- `scripts/evidence/budget.mjs`：启动脚本化模型后立即进入 `try/finally`，`startDshHost` 抛错也关闭模型服务器与临时目录（修复挂起）；测量前若 `loadavg[0] / availableParallelism()` 超过阈值（默认 0.7，`BUDGET_MAX_LOAD`），以退出码 3 和 `BLOCKED-ENV` 结束、不写结果行，录制记为 `blocked`。
- `docs/KNOWN_ISSUES.md` 登记 KI-80“`budget --fault` 在宿主启动失败后挂起”，写明 W1 现象与本步修复。

**完成标准**

- `heavy-lock` 守卫：并发两进程串行执行；陈旧锁被接管；嵌套调用直接执行；退出码透传；信号后锁释放。
- 预算守卫：宿主启动失败后 10 秒内非零退出（KI-80 负控）；负载被抬高时退出码 3、无结果行。
- workflow 守卫断言自动触发条件含 `HEAVY_AUTO`。
- 轻量集通过；`npm run test:budget` 在锁内、空载时跑一次通过；heavy 在验证窗口内对本分支通过一次。

## 8. 每一步的执行协议

1. 从最新 `main` 新建 `agent/eng-e<N>-<slug>` 分支和独立 worktree；按 §6 的波次开工，只开一个 PR。
2. 先写决策提案：Problem、Proposal、Alternatives、Invariant impact（本计划的步骤通常写“不改变产品承诺”及理由；E8 写明收紧的预算目标）、Acceptance criteria、Risks、Delivery stages。同时写 `ENGINEERING_E<N>_HANDOFF.md`，含 `## 并行与合并顺序`。
3. 实现过程中只跑 `quick`；E4 之前按 E1 的顺序用现有命令。发现提案前提不成立时，先改提案并停下说明。
4. 请求评审前跑一次 `pr`（E4 之前为等价的命令组）；开 PR；用独立 reviewer 在目标 HEAD 评审，标记由 `review:marker` 生成（E2 之后）。等待评审与 CI 不轮询。
5. 修复评审意见，必要时 delta 评审；全部通过后只跑一次 `record`（或 `evidence:record`），提交证据。
6. 高敏感步骤在合并前停下，等待用户明确批准；并行波次中按 §6.2 的顺序合并。
7. 合并后写 `ENGINEERING_E<N>_RESULT.md`：实际改动、命令与 exitCode、未运行项、回滚方式、`## 交付度量`；同一 PR 把提案移到 implemented。
8. 本波次全部合并且 `main` 绿后，才开始下一波次。
9. 降载期内第 3–5 条的 `pr` 换成 §6.4 轻量集（R1 后为 `gates pr`），R1 前不做 `record`；`## 交付度量` 附 `session:cost` 输出。

## 9. 最终检查集

全部步骤完成后，在 heavy Mac 上运行并记录：

```sh
npm run gates -- record
npm run gates -- report --since <V0.4 起点>
npm run verify:evidence
npm run verify:release
npm run check
npm run check:self-test
npm run change-scope -- --base <verified-base>
```

并确认：

- `gates record` 的账本中每个通道恰好运行一次或被合法复用，`budget` 未被复用，两个宿主版本都有记录；
- `heavy.yml`、`heavy-contract.mjs`、`release-gate.mjs`、`workflow.json`、`pre-push-checks`、`docs/testing.md` 都引用门禁图，没有手抄的命令清单；
- §2.1 的每个指标在结果文档中有前后对比；未达标项写明原因和下一步。
- 降载开关全部恢复，`gh variable list` 与 `gh workflow list --all` 的输出写进最后一份结果；各步 token 与 §2.1 目标对比成表。

缺失宿主、Chromium、密钥或任何阻塞通道时，不得写“通过”；写 `blocked` 并在发布报告中列出。

## 10. 失败模式与处理

- **门禁图与实际运行走样**：所有消费方从图导出或引用聚合名，守卫断言一致；重命名 gate 即红。
- **并行导致宿主冲突**：宿主资源上限从 1 开始；每条宿主通道使用独立临时 `DSH_HOME`、动态端口和临时目录；出现冲突时回退到 1，按 E12 分类，不加重试。
- **fail-fast 隐藏其他失败**：CI 默认开启，本地排查用 `--no-fail-fast` 一次看全；账本记录被终止的 gate。
- **复用掩盖变化**：复用键包含输入内容哈希与构建产物哈希；`verify:evidence` 对复用记录做路径相交检查；预算永不复用。
- **受影响选择漏选**：`--affected` 只用于 `quick` 和 `pr`；`record`、`heavy-nightly` 和发版始终全图运行。
- **core-only 分类过宽**：分类器在可信 main 上运行，有反向校验；每晚 heavy 和发版 heavy 兜底；度量无改善时回退豁免。
- **棘轮误伤**：预算倍数以同环境三次测量为准；确需上调走新决策记录。
- **降载期掩盖回归或锁失效**：轻量集仍覆盖结构、单元覆盖率与不变量差异，R1、R2 在 `main` 上补齐；fallow 暂停期间累积的复杂度由 R2 结算 PR 处理；锁记录 pid，持有者不存在即接管。
- **秘密进入输出**：命令行打印规则写入技能；`evidence-sanitize` 过滤 transcript 与账本中的密钥样式。

## 11. 风险与回滚

- **改动面集中在高敏感路径**：每一步独立评审、用户批准合并；可单独 revert。
- **E3–E5 改变证据生成路径**：E3 保持 `release.json` 结构不变并做新旧对比；E4 只新增入口、并行验证结论一致；E5 才切换 workflow。任何一步回滚后，旧入口仍可用。
- **度量噪声**：耗时目标在同一台 Mac、空载条件下测量，至少两次；未达标不阻塞合并，但必须在结果文档说明。
- **计划本身过大**：波次可以退化为串行；E9–E12 可按需推迟，不影响 E1–E8 的收益。
- **仓库外配置**：profile 改动经同步脚本输入完成，E13 结果记录 diff，回滚即反向应用。
- **重估触发**：门禁图导致的误跳过、复用导致的过期证据未被发现、或并行宿主冲突无法定位根因时，先写新决策记录再调整。

## 12. 明确假设

- 产品范围以 [PLAN-V0.2](PLAN-V0.2.md) 和现有已实现行为为准；验证契约以 [PLAN-V0.3](PLAN-V0.3.md) 为准。本计划不新增产品功能，不修复 R2–R13 的行为缺陷；R2–R13 是否与 V0.4 交错由用户决定，交错时遵守 §6 的并行规则。
- 已暴露在 V8 会话日志中的 API 密钥按用户决定暂不轮换；本计划只加入防止再次暴露的规则（E1），不处理已发生的暴露。
- 不包含 Python 组件的 CI 与测试。
- heavy Mac 具备 `dsh`（E10 起为两个版本）、Chromium 和 live 密钥；缺失时阻塞不会伪装成通过。
- 不引入新的运行时依赖；门禁图、钩子与生成器都用 Node 标准库实现。如确需新依赖，提案中说明、锁定版本、更新锁文件。
- 计划的审批不等于每个高敏感 PR 的自动合并授权。
- 降载前 `MERGE_POLICY_MODE` 为 `block`；self-hosted runner 与交互式会话以同一用户运行、共用 `/tmp`；macOS 自带 `lockf`。

## 附录 A. 手册章节对照

手册位于本地 `~/dsh-playgroud/deepseek-harness-test-canvas/handbook/`，不入库。

| 步骤 | 主要依据章节 |
|---|---|
| E1 | 14 现场记录（时间、token、并行代价）；15 评估（问题 1–3） |
| E2 | 12 交付流水线（review-verdict:v2）；14 V7 标记事件；15 问题 4 |
| E3、E4、E5 | 03 Gate graph；05 测试分层；12 重复运行矩阵；13 测试逻辑分散在哪里；14 同一条通道跑了几遍；15 聚合方案 |
| E6 | 06 证据；13 发布证据；15 问题 2 |
| E7 | 10 合并策略与发布；12 heavy lane；15 你自己已经指出的问题 |
| E8 | 09 可靠性、性能与成本；13 证明矩阵；15 问题 5 |
| E9 | 01 全景（本地关卡）；15 路线 ⑩ |
| E10 | 08 E2E 阶梯；15 路线 ⑪ |
| E11 | 07 会话快照；15 路线 ⑫ |
| E12 | 11 可靠性反馈；15 路线 ⑬ |
| E13 | 16 AgentTeams 全章；14 现场记录 |
| E14 | 16 子代理视角；09 性能与成本 |
| §2.2、§6.4 | 16 子代理视角；12 heavy 与 Policy V2 |
