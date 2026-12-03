# dsh-cowork PLAN-V0.4：交付效率与门禁编排

- 文档状态：V0.4，工程程序计划
- 日期：2026-12-03
- 关系：产品范围仍由 [PLAN-V0.2](PLAN-V0.2.md) 拥有；不变量、证据和发布门禁的契约仍由 [PLAN-V0.3](PLAN-V0.3.md) 拥有。本文件只拥有 Agent 交付协议、检查的编排与去重、门禁位置和数字门槛的调整
- 执行方式：E1–E12，每一步一个决策提案、一个长会话、一个分支和一个 PR；按 §6 的调度 DAG 分波次执行，同一波内允许有限并行
- 依据：本地手册《CI 与测试体系手册》第 12–15 章对 `main` @ `d9882f5` 和 V7/V8/V9 三个会话的分析（本地文件 `~/dsh-playgroud/deepseek-harness-test-canvas/handbook/`，不入库；章节对照见附录 A）

## 1. 决策与优先级

- 本计划不修复产品行为，不放宽任何 PLAN-V0.3 的契约：不变量状态计算、严重度规则、evidence-only 规则、negative control 和 reproduction 的语义保持不变。凡是改动 V0.3 契约字段的步骤（E3、E6、E8、E10），都只做“扩展并保持同等或更严的校验”。
- 优先解决实测成本最高的问题，而不是增加关卡。V7–V9 的数据显示，写代码只占可合并前时长的 6%–20%，证据录制和等待占大头，同一通道在一次交付里被重复运行 4–8 遍（手册第 14 章）。
- 检查清单只保留一份。§4.1 的门禁图是“该跑什么、按什么顺序、谁依赖谁”的唯一来源；workflow、发布门禁、技能和文档改为引用它。
- 高敏感规则沿用：触碰 `tools/**`、`tests/guards/**`、`tests/e2e/**`、`.github/**`、`docs/testing.md`、`.agents/skills/**` 的步骤，合并前需要用户明确批准；不使用自动合并。
- 并行开发只在 §6 声明的波次内、满足文件所有权不相交时允许，并且事先固定合并顺序。V0.3 的 V7/V8 并行开工带来两次 rebase、三次额外录制和约 3 小时的会话外对齐（手册第 14 章），这是本计划要避免的代价。
- 本计划不包含：已暴露在会话日志中的 API 密钥的轮换（用户决定暂不轮换，见 §12）；Python 组件。

## 2. 总目标

把一次交付从“很多条命令、分散的清单、反复的录制和轮询等待”改成“少量聚合命令、单一门禁图、一次录制、事件驱动等待”：

1. Agent 按统一的交付协议工作：默认串行，证据最后录，等待不轮询，机器可读格式由脚本生成，秘密不进入输出。
2. 所有检查登记在一张门禁图里，切出 `quick`、`pr`、`record`、`ci-unit`、`pre-merge`、`heavy` 等聚合；同一 HEAD 上同一通道只运行一次。
3. 录制证据直接使用同一次门禁运行的通道结果，并在输入未变时复用通道结果。
4. heavy 只对触及宿主接线面的 PR 必需，主分支每晚补跑；宿主版本覆盖“最低支持版本”和“最新版本”。
5. 数字门槛（延迟预算、浏览器覆盖率下限）只能按规则收紧，放宽必须有结构化例外。
6. 失败有统一的分类与复盘路径，transcript 变化可读。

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

“目标”是本计划的完成标准之一（§3 G8），不是对单次运行的硬门禁；耗时类目标在同一台 heavy Mac 上、空载条件下测量。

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

## 5. 步骤总表

| 步骤 | 提案主题 | 对应手册路线 | 主要产物 | 依赖 |
|---|---|---|---|---|
| E1 | 交付协议 v2 | ① ② ③ ⑤ | 交接/结果小节、技能与协作文档规则、秘密卫生 | 当前 main |
| E2 | 评审标记生成与诊断 | ④ | `review:marker`、解析器三类错误 | E1（同改 `code-review` 技能） |
| E3 | 拆分通道命令 | ⑨ 前置、⑧ 前置 | 覆盖率 worker 池、`coverage:merge`、通道结果文件、`evidence:compose`、负控分片 | 当前 main |
| E4 | 门禁图与调度器 | ⑨ | `tools/gates/*`、`npm run gates`、账本、图校验与自测 | E3 |
| E5 | 收拢清单 | ⑨ | workflow 一行调用、导出 heavy/release 清单、`unit.lcov` 跨任务复用 | E4 |
| E6 | 通道结果复用 | ⑧ | `inputs` 键、`reusedFrom`、复用的新鲜度校验 | E4、E5 |
| E7 | 风险分层的 heavy | ⑥ | `core-only` 分类、每晚 heavy、发布 HEAD 的 heavy 要求、前后度量 | E5 |
| E8 | 数字棘轮 | ⑦ | 预算倍数规则、覆盖率下限例外清单 | 当前 main |
| E9 | worktree 本地 git 钩子 | ⑩ | `.githooks/`、`hooks:install`、pre-push 调用 `gates quick` | E4 |
| E10 | 宿主版本：地板与最新 | ⑪ | 双宿主运行、`hosts[]` 证据、地板版本守卫 | E5、E7 |
| E11 | transcript 归一化全文 | ⑫ | 归一化文本快照、可读 diff | E3 |
| E12 | 复盘与失败分类 | ⑬ | 复盘目录与模板、`failure-triage` 技能、KI-79 首个分类 | E1 |

手册路线第 ⑤ 项中的“轮换已暴露密钥”不在本计划内；第 ⑭ 项（Python 组件）不在本计划内。

## 6. 调度 DAG

### 6.1 依赖图

```mermaid
flowchart LR
  subgraph W1[波次 1]
    E1[E1 交付协议]
    E3[E3 拆分通道命令]
    E8[E8 数字棘轮]
  end
  subgraph W2[波次 2]
    E2[E2 评审标记]
    E4[E4 门禁图与调度器]
    E11[E11 transcript 全文]
  end
  subgraph W3[波次 3]
    E5[E5 收拢清单]
    E9[E9 git 钩子]
    E12[E12 复盘与失败分类]
  end
  subgraph W4[波次 4]
    E6[E6 通道结果复用]
    E7[E7 风险分层 heavy]
  end
  subgraph W5[波次 5]
    E10[E10 宿主版本矩阵]
  end
  E1 --> E2
  E1 --> E12
  E3 --> E4
  E3 --> E11
  E4 --> E5
  E4 --> E9
  E4 --> E6
  E5 --> E6
  E5 --> E7
  E5 --> E10
  E7 --> E10
```

关键路径是 E3 → E4 → E5 → E7 → E10，共 5 步；全部 12 步分 5 个波次，而不是 12 个串行步骤。

### 6.2 波次与合并顺序

| 波次 | 可并行步骤 | 合并顺序 | 理由 |
|---|---|---|---|
| W1 | E1 ‖ E3 ‖ E8 | E1 → E8 → E3 | E3 的录制最贵，最后合并，一次录制同时覆盖 E8 的目录变化 |
| W2 | E2 ‖ E4 ‖ E11 | E2 → E11 → E4 | E4 改动面最大，最后合并并录制 |
| W3 | E5 ‖ E9 ‖ E12 | E12 → E9 → E5 | E12 只改文档与技能；E5 改 workflow，最后合并 |
| W4 | E6 ‖ E7 | E7 → E6 | E7 改 workflow 会使证据过期；E6 在其后录制并验证复用 |
| W5 | E10 | — | 依赖 E5 的 heavy 聚合和 E7 的每晚 heavy |

规则：

1. 一个波次内的步骤从同一个 `main` HEAD 开工，各用独立 worktree `.dsh-cowork/wt/e<N>`。
2. 合并顺序在开工前写进每个交接文件的 `## 并行与合并顺序`；不得临时改变，改变需要用户确认。
3. 后合并的步骤在前一个合并后 rebase，运行 `gates pr`，再做唯一一次 `record`；评审在 rebase 前完成的，只对 rebase 引入的差异做 delta 评审。
4. 下一波次只有在本波次全部合并且 `main` 绿之后开始。
5. 用户可以把任何波次退化为串行（按合并顺序依次执行）；这总是安全的。

### 6.3 文件所有权

同一波次内，下列“主要路径”不得重叠。共享登记文件（`package.json` 的 `scripts`、`docs/README.md`、`docs/KNOWN_ISSUES.md`、`docs/handoff/README.md`）允许并行追加，由后合并者在 rebase 时解决。

| 步骤 | 主要路径 |
|---|---|
| E1 | `docs/github-workflow.md`、`docs/decision-and-handoff.md`、`.agents/skills/pre-push-checks/**`、`AGENTS.md`、`tools/workflow.json`（只加 `ENGINEERING_E*` 的 required-sections） |
| E2 | `scripts/review/verdict-marker.mjs`、`scripts/ci/review-verdict.mjs`、`.agents/skills/code-review/**`、对应 `tests/guards/*` |
| E3 | `scripts/evidence/{test-coverage,coverage-layered,verification-report,negative-controls}.mjs`、各通道 runner 的结果写出点、新 `scripts/evidence/{coverage-merge,evidence-compose}.mjs` |
| E4 | `tools/gates/**`、`tests/guards/gates*.test.mjs`、`tools/invariant-catalog-selftest.mjs`（追加图规则反例） |
| E5 | `.github/workflows/{ci,pre-merge,heavy}.yml`、`scripts/ci/heavy-contract.mjs`、`tools/release-gate.mjs`、`tools/workflow.json`（代码类 surface）、`docs/testing.md`、`.agents/skills/pre-push-checks/**` |
| E6 | `tools/gates/graph.mjs`（`inputs` 字段）、`scripts/evidence/{evidence-compose,verification-report}.mjs`、`tools/invariant-evidence.mjs` |
| E7 | `scripts/ci/{classify-change,publish-gate}.mjs`、新 `.github/workflows/heavy-nightly.yml`、`.github/workflows/release.yml` |
| E8 | `tools/invariant-rules.mjs`、`tests/acceptance/invariants.json`（预算字段）、`scripts/evidence/budget.mjs`、`tools/coverage-browser-floors.json`、新 `tools/coverage-browser-floor-debt.json` |
| E9 | `.githooks/**`、`scripts/dev/hooks-install.mjs` |
| E10 | `scripts/evidence/{dsh-host-session,host-smoke}.mjs`、`tools/gates/graph.mjs`（宿主矩阵参数）、`docs/heavy-runner.md` |
| E11 | `scripts/evidence/transcripts.mjs`、`tests/acceptance/transcripts/**` |
| E12 | 新 `docs/postmortem/**`、新 `.agents/skills/failure-triage/**`、`docs/kinds.json`、`docs/publish.json` |

W1 中 E1 与 E3、E8 不重叠；W2 中 E2、E4、E11 不重叠；W3 中 E5 与 E1 都改 `pre-push-checks`，但 E1 属于 W1，已在 E5 开工前合并；W4 中 E6 与 E7 不重叠。

## 7. 分步计划

### E1. 交付协议 v2

**提案类**：process。**手册**：第 14 章“时间花在哪里”“token 花在哪里”，第 15 章问题 1–3。

**实现**

- 在 `docs/github-workflow.md` 的交付流程中写明唯一顺序：`quick`（内循环）→ `pr`（评审前）→ 开 PR → 独立评审 → 修复 → `record`（只一次）→ delta 确认。E4 之前用现有命令实现同样的顺序：先跑静态检查（`check`、`check:self-test`、`fallow:health`、`fallow:audit`、`invariant-delta`），再跑受影响通道，最后 `evidence:record`。
- 并行规则：默认串行；并行只在 §6 的波次内，开工即用独立 worktree，合并顺序写入交接，后合并者推迟录证据。
- 等待规则：预计超过 2 分钟的等待不得用 `sleep` 轮询。评审交给 AgentTeams 或 subagent，主会话结束本轮，等消息唤醒；CI 交给后台任务（例如一次 `gh run watch <id> --exit-status`），完成后作为任务结果返回。
- 秘密卫生：不得打印完整进程命令行（禁止无过滤的 `ps aux`、`ps -ef`、`pgrep -fl`、`pgrep -a`）；查进程只取 PID 和可执行名；密钥只通过 `.env` 和环境变量注入，不出现在命令参数中；工具输出中出现疑似密钥时立即停止使用该输出，并在汇报中说明。
- `docs/handoff/README.md` 增加 V0.4 交接与结果的必填小节（§4.4）；`tools/workflow.json` 增加对 `docs/handoff/ENGINEERING_E*_HANDOFF.md` 和 `*_RESULT.md` 的 `required-sections` 检查。
- `.agents/skills/pre-push-checks` 写入证据最后录与静态检查优先；`AGENTS.md` 只加一行链接，不复述规则。

**完成标准**

- 合成的缺少 `## 并行与合并顺序` 或 `## 交付度量` 的 `ENGINEERING_E*` 文件让 `npm run check` 变红；doc-gate 自测覆盖这两种反例。
- 技能、协作文档与 `AGENTS.md` 中的规则只有一个来源（其他位置是链接），由 review 和现有 slop 检查确认。
- 本步结果文档自身包含 `## 交付度量`；E2 及之后每一步都按此填写。
- `npm run check`、`npm run check:self-test` 通过。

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

**提案类**：testing。**手册**：第 12 章“同一批检查，在一个 PR 里被跑了几遍”，第 15 章“聚合方案”。

**实现**

- `scripts/evidence/test-coverage.mjs`：把逐文件的 `spawnSync` 改为有上限的异步 worker 池（`--jobs` 或 `COVERAGE_JOBS`，默认 `min(cpu - 1, 6)`）；每个测试文件仍在独立进程中运行；按文件路径排序后合并 LCOV，保证输出与并发度无关。
- 从 `scripts/evidence/coverage-layered.mjs` 拆出 `scripts/evidence/coverage-merge.mjs` 与 `npm run coverage:merge`：只读取已有的 `coverage/unit.lcov` 和浏览器覆盖率，校验两者身份一致后合并；`test:coverage:layered` 保留，内部调用“运行 + 合并”。
- 各通道 runner（单元引用文件、keyless E2E、transcript、浏览器、live、预算、负向控制、复现）按 §4.3 写出通道结果文件；`runId` 取 `DSH_GATE_RUN`，缺省时生成。
- 从 `scripts/evidence/verification-report.mjs` 的 `record()` 拆出 `scripts/evidence/evidence-compose.mjs` 与 `npm run evidence:compose -- --run <runId>`；`evidence:record` 改为“依次运行各通道（仍串行）+ compose”。
- `scripts/evidence/negative-controls.mjs` 支持 `--shard <i>/<n>`：按控制 id 稳定分片。

**完成标准**

- `COVERAGE_JOBS=1` 与 `COVERAGE_JOBS=6` 生成的 `coverage/unit.lcov` 与摘要哈希相同；在 heavy Mac 上 6 个 worker 的耗时不超过串行的 40%（结果文档记录两次测量）。
- 新 `evidence:record` 生成的 `release.json` 通过 `npm run verify:evidence`，与旧实现相比只有时间戳不同（结构对比脚本写进结果文档）。
- 身份不一致或缺少必需通道的通道结果被 `evidence:compose` 拒绝；这两种情况各有一条负向控制。
- 负控分片的并集等于全集、两两不相交（守卫测试）。
- `npm test`、`npm run test:coverage`、`npm run test:coverage:layered -- --base <verified-base>`、`npm run check`、`npm run check:self-test`、`npm run verify:negative`、`npm run evidence:record`、`npm run verify:evidence` 通过。

### E4. 门禁图与调度器

**提案类**：process。**手册**：第 03 章全章（调度、needs/after、fail-fast、图校验），第 15 章“聚合方案”。参考 deepseek-harness `scripts/run-gates.ts` 与归档记录《Parallel pre-push gates》《Gate-runner fail-fast》。

**实现**

- 新增 `tools/gates/graph.mjs`（§4.1 的声明）、`tools/gates/runner.mjs`（调度）、`tools/gates/cli.mjs` 与 `npm run gates -- <mode> [--base <ref>] [--affected] [--no-fail-fast] [--max <n>] [--dry-run]`；起点可以是手册第 03 章附带的 90 行最小实现，加上 `resource`、`exclusive`、`shards`、`reach`。
- 调度规则：按声明顺序挑选就绪 gate，直到达到全局上限 `--max`（默认 `min(cpu, 6)`）和资源上限；`exclusive` gate 等所有运行中的 gate 结束后单独运行；`needs` 失败或跳过则下游记为跳过并写明原因；任何阻断性 gate 失败或被跳过，整体退出码为 1。
- fail-fast：子进程以独立进程组启动；第一个阻断性失败后终止所有运行中 gate 的整个进程组，未开始的记为 `skipped`（原因：fail-fast）。CI 聚合默认开启，`quick` 默认关闭。
- 运行前校验图：id 唯一、`needs`/`after` 引用存在、无环（报出环路径）、资源名已声明、`retries` 只出现在带 `retryReason` 的非测试 gate 上；`--dry-run` 打印选中的 gate 和层次。
- 写 §4.2 的账本；`npm run gates -- report --since <ref>` 汇总账本。
- 实现 `--affected`（§4.6），复用 `scripts/review/change-scope.mjs` 与 `tools/invariant-journeys.mjs`、`tools/invariant-rules.mjs` 的现有函数，不复制规则。
- 本步只新增入口，不改 workflow；heavy、CI、发布门禁仍走旧路径（E5 切换）。宿主资源上限先设为 1。

**完成标准**

- 调度器单元测试覆盖：就绪顺序、`needs` 跳过传播、`after` 不传递失败、`allowFailure`、资源上限、`exclusive`、fail-fast 终止孙进程（夹具中的子进程再派生一个进程）、图校验四类错误；调度器在 100% 覆盖范围内。
- `npm run check:self-test` 包含“依赖名拼错”“环”“未知资源”“测试 gate 设了 retries”四个合成反例。
- 对比运行：在 `d9882f5` 和本步分支 HEAD 上，各跑一次旧清单与 `gates pr`、`gates record`，每个 gate 的结论一致；结果文档记录两种方式的耗时。
- 在 heavy Mac 空载条件下，`gates pr` ≤ 8 分钟、`gates record` ≤ 12 分钟（宿主资源上限为 1 时若未达到，记录实际值，并在结果文档中给出调到 2 的观察计划）。
- `gates record` 生成的 `release.json` 通过 `npm run verify:evidence` 和 `npm run verify:release`（后者按当前产品状态预期为红，阻塞项与 V9 一致）。

### E5. 收拢清单

**提案类**：process。**手册**：第 12 章“8 个 workflow 一览”“同一批检查……跑了几遍”，第 13 章“测试逻辑分散在哪里”。

**实现**

- `.github/workflows/ci.yml` 的 `unit` 改为 `npm run gates -- ci-unit`，并把 `coverage/unit.lcov` 与身份文件作为 artifact 上传；`pre-merge.yml` 改为 `npm run gates -- pre-merge`。
- `.github/workflows/heavy.yml` 的逐步命令改为一步 `npm run gates -- heavy --base <base>`；`heavy-commands.jsonl` 由 runner 按现有格式写出，`publish-heavy.mjs` 的契约不变。heavy 通过触发它的 CI 运行 id 下载 `unit.lcov`（`actions/download-artifact` 固定到 commit SHA）；artifact 缺失或身份不一致时，在 heavy 本地运行 `unit-coverage`，并在账本和 PR 评论中注明，不得静默通过。
- 页面上必须保持的 workflow 结构（触发条件、可信源准备、strict 环境变量、fork 过滤）不变；只替换“跑哪些命令”。
- `scripts/ci/heavy-contract.mjs` 的命令表、`tools/release-gate.mjs` 的阻塞通道清单改为从 `MODES.heavy` 与 `releaseLane` 导出；守卫断言两者与图一致。
- `tools/workflow.json` 中代码类 surface 的 `evidence` 改为 `gates:<mode>` 记号，doc-gate 校验记号指向存在的聚合；`docs/testing.md` 的命令表改为聚合表，并由 `npm run check` 校验每个聚合名都存在；`pre-push-checks` 技能改为引用聚合。

**完成标准**

- `heavy.yml` 中不再出现逐条测试命令；在图中重命名一个 heavy gate 会让 heavy 契约测试和 workflow 测试变红（负向控制）。
- 在一个非 docs PR 上，heavy 账本显示 `layered` 只执行合并，单元覆盖率没有在 heavy 重跑；heavy 耗时前后对比写入结果文档。
- `verify:release` 的阻塞通道与 `record` 聚合中的 `releaseLane` 一致，删除任一项都让守卫红。
- 本 PR 的 `pr-gate`、`pre-merge`、`heavy-gate`、`gate-artifact` 全部通过；`npm run check`、`npm run check:self-test`、`npm test`、`npm run test:coverage` 通过。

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

**提案类**：testing。**手册**：第 15 章问题 5、路线 ⑦；参考 deepseek-harness `implemented/testing/2026-09-04-session-open-performance-gate.md`。

**实现**

- `tools/invariant-rules.mjs` 增加 §4.7 的预算倍数规则；`tests/acceptance/invariants.json` 中 `INV-PERF-1` 的 `targetMs` 收紧到不超过 `baselineMs × 3`（当前基线 overview 10 ms、inbox 5 ms）。
- 预算通道增加一个 `budget-fixture` 负向控制：注入 3.1 倍基线的延迟，必须失败。
- 按 coverage-floor-ratchet 提案新增 `tools/coverage-browser-floor-debt.json` 与守卫：与 merge-base 比较 `tools/coverage-browser-floors.json`，下调必须有例外条目，删除只允许源文件已删除；提案迁到 `implemented/`。
- 本步修改目录，按 evidence-only 规则在最后重录证据。

**完成标准**

- 合成反例：`targetMs` 为基线 100 倍的目录让 `npm run check` 变红；无例外条目的下限下调让覆盖率守卫变红。
- `INV-PERF-1` 在收紧后的目标下仍为 `holds`（当前 p95 远低于新目标），状态由重录的证据计算得出。
- `npm run verify:negative` 包含新的预算负控且通过；`npm run check`、`npm run check:self-test`、`npm run test:budget`、`npm run evidence:record`、`npm run verify:evidence` 通过。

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

## 8. 每一步的执行协议

1. 从最新 `main` 新建 `agent/eng-e<N>-<slug>` 分支和独立 worktree；按 §6 的波次开工，只开一个 PR。
2. 先写决策提案：Problem、Proposal、Alternatives、Invariant impact（本计划的步骤通常写“不改变产品承诺”及理由；E8 写明收紧的预算目标）、Acceptance criteria、Risks、Delivery stages。同时写 `ENGINEERING_E<N>_HANDOFF.md`，含 `## 并行与合并顺序`。
3. 实现过程中只跑 `quick`；E4 之前按 E1 的顺序用现有命令。发现提案前提不成立时，先改提案并停下说明。
4. 请求评审前跑一次 `pr`（E4 之前为等价的命令组）；开 PR；用独立 reviewer 在目标 HEAD 评审，标记由 `review:marker` 生成（E2 之后）。等待评审与 CI 不轮询。
5. 修复评审意见，必要时 delta 评审；全部通过后只跑一次 `record`（或 `evidence:record`），提交证据。
6. 高敏感步骤在合并前停下，等待用户明确批准；并行波次中按 §6.2 的顺序合并。
7. 合并后写 `ENGINEERING_E<N>_RESULT.md`：实际改动、命令与 exitCode、未运行项、回滚方式、`## 交付度量`；同一 PR 把提案移到 implemented。
8. 本波次全部合并且 `main` 绿后，才开始下一波次。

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

缺失宿主、Chromium、密钥或任何阻塞通道时，不得写“通过”；写 `blocked` 并在发布报告中列出。

## 10. 失败模式与处理

- **门禁图与实际运行走样**：所有消费方从图导出或引用聚合名，守卫断言一致；重命名 gate 即红。
- **并行导致宿主冲突**：宿主资源上限从 1 开始；每条宿主通道使用独立临时 `DSH_HOME`、动态端口和临时目录；出现冲突时回退到 1，按 E12 分类，不加重试。
- **fail-fast 隐藏其他失败**：CI 默认开启，本地排查用 `--no-fail-fast` 一次看全；账本记录被终止的 gate。
- **复用掩盖变化**：复用键包含输入内容哈希与构建产物哈希；`verify:evidence` 对复用记录做路径相交检查；预算永不复用。
- **受影响选择漏选**：`--affected` 只用于 `quick` 和 `pr`；`record`、`heavy-nightly` 和发版始终全图运行。
- **core-only 分类过宽**：分类器在可信 main 上运行，有反向校验；每晚 heavy 和发版 heavy 兜底；度量无改善时回退豁免。
- **棘轮误伤**：预算倍数以同环境三次测量为准；确需上调走新决策记录。
- **秘密进入输出**：命令行打印规则写入技能；`evidence-sanitize` 过滤 transcript 与账本中的密钥样式。

## 11. 风险与回滚

- **改动面集中在高敏感路径**：每一步独立评审、用户批准合并；可单独 revert。
- **E3–E5 改变证据生成路径**：E3 保持 `release.json` 结构不变并做新旧对比；E4 只新增入口、并行验证结论一致；E5 才切换 workflow。任何一步回滚后，旧入口仍可用。
- **度量噪声**：耗时目标在同一台 Mac、空载条件下测量，至少两次；未达标不阻塞合并，但必须在结果文档说明。
- **计划本身过大**：波次可以退化为串行；E9–E12 可按需推迟，不影响 E1–E8 的收益。
- **重估触发**：门禁图导致的误跳过、复用导致的过期证据未被发现、或并行宿主冲突无法定位根因时，先写新决策记录再调整。

## 12. 明确假设

- 产品范围以 [PLAN-V0.2](PLAN-V0.2.md) 和现有已实现行为为准；验证契约以 [PLAN-V0.3](PLAN-V0.3.md) 为准。本计划不新增产品功能，不修复 R2–R13 的行为缺陷；R2–R13 是否与 V0.4 交错由用户决定，交错时遵守 §6 的并行规则。
- 已暴露在 V8 会话日志中的 API 密钥按用户决定暂不轮换；本计划只加入防止再次暴露的规则（E1），不处理已发生的暴露。
- 不包含 Python 组件的 CI 与测试。
- heavy Mac 具备 `dsh`（E10 起为两个版本）、Chromium 和 live 密钥；缺失时阻塞不会伪装成通过。
- 不引入新的运行时依赖；门禁图、钩子与生成器都用 Node 标准库实现。如确需新依赖，提案中说明、锁定版本、更新锁文件。
- 计划的审批不等于每个高敏感 PR 的自动合并授权。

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
