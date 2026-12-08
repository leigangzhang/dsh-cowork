# dsh-cowork PLAN-V0.5：清理 V0.4 暴露的问题，重建 Agent 指令与编排架构

- 文档状态：V0.5，工程程序计划；2026-12-07 初稿
- 日期：2026-12-07
- 关系：产品范围仍由 [V0.2 计划](../v0.2/PLAN.md) 拥有；不变量、证据与发布门禁的契约由 [V0.3 计划](../v0.3/PLAN.md) 拥有；交付协议与门禁图由 [V0.4 计划](../v0.4/PLAN.md) 拥有。本文件只拥有 V0.4 遗留问题的处理范围、Agent 指令与编排资产的结构、执行点拦截，以及本版的验收。V0.6 做不变量与变异测试，V0.7 做插件产品 Feature（即 [V0.7 计划](../v0.7/PLAN.md) 的 Super-Agent 迁回）
- 执行方式：K1–K8、C1–C6，每一步一个会话、一个 `agent/v05-<id>-<slug>` 分支和一个 PR；按 §6 的波次执行
- 依据（均不入库）。远程原文在 claude.ai 上，只对作者可见，DSH 会话读不到；DSH 读本地路径，Claude 文档读 2026-12-07 导出的本地快照（快照清单与校验和见 `~/dsh-playgroud/dsh-config/v05-sources/README.md`）：
  - 《CI 与测试体系手册》V0.4 部分第 12–17 章：本地 `~/dsh-playgroud/deepseek-harness-test-canvas/handbook/v04-12-pipeline.html` 至 `v04-17-assess.html`；无远程版本
  - 《dsh-cowork R2–W5 编排运行分析报告》（2026-12-05）：本地 `~/dsh-playgroud/dsh-config/v05-sources/r2-w5-orchestration-report.md`；远程 <https://claude.ai/artifact/938vRa97oi7WKJrdeJqMVc>
  - 《dsh-cowork Agent 指令 Review（第一轮结论）》：本地 `~/dsh-playgroud/dsh-config/v05-sources/agent-instruction-review.md`；远程 <https://claude.ai/artifact/B23x7wJ2WHnBRH5AkEW9bW>
  - 《dsh-cowork Agent 指令与文档架构优化设计（对标 deepseek-harness）》：本地 `~/dsh-playgroud/dsh-config/v05-sources/agent-architecture-design.md`；远程 <https://claude.ai/artifact/16N58wbjPh3eWV2Vng74SN>
  - 《AgentTeams 插件升级与验证计划（V0.5）》：本地 `~/dsh-playgroud/dsh-config/v05-sources/agentteams-upgrade-plan.md`；远程 <https://claude.ai/artifact/CnnrneqXS7fxewwh25F2XE>
  - AgentTeams 0.1.32 升级与验证报告：本地 `~/dsh-playgroud/dsh-config/agent-teams-upgrade-validation-2026-12-07.md`；无远程版本
  - AgentTeams web profile 同步记录：本地 `~/dsh-playgroud/dsh-config/agent-teams-web-sync-2026-12-07.md`；无远程版本

## 1. 决策与优先级

- **范围按严重度定。** V0.4 暴露的 High 与 Medium 问题全部在本版解决；Low 问题只做落在本版本来就要改的文件里、半天以内能完成的（§2.2）。
- **能拦就不靠写。** 每个问题先问能否在执行那一刻拦住（插件或 hook），再问能否改结构让它不发生（架构），再问能否事后自动判定（闸门），最后才写成规则。规则仍要写，作用是让 Agent 事先知道为什么会被拦。
- **一个事实只有一个归属。** 同一条规则只写一处，其他位置只放链接；编排层（队长 protocol、成员 `executionPrompt`、阶段模板）不复述根 `AGENTS.md` 的硬规则。
- **给 Agent 的编排指令按契约管理。** profile、调度提示词、阶段模板进仓库，用 git 管版本，有预算和检查；`~/dsh-playgroud/dsh-config` 不再是事实源。
- **开发以 web profile 为准。** 2026-12-07 AgentTeams 升级到 0.1.32 后，desktop 的升级与配置已同步到 web profile。仓库内的 profile 源文件安装到 web profile，desktop 跟随。
- **上下文上限默认 30 万换对象、40 万硬停，调度模式的执行会话为 45 万 / 50 万。** 默认值适用于单会话、调度会话自身和 AgentTeam；只有标题带 `【执行】` 的调度模式执行会话用第二对。唯一写处是 `docs/agent-teams.md`，hook 读同一份配置。
- **不改宿主源码。** 拦截只用 DSH 的公开扩展点：system prompt 运行时上下文、工具执行前事件、`user-questions` 与 `approval` 接口。
- 高敏感路径沿用 [V0.4 计划 §1](../v0.4/PLAN.md#1-决策与优先级)：触碰 `tools/**`、`tests/guards/**`、`tests/e2e/**`、`.github/**`、`docs/testing.md`、`.agents/skills/**` 的步骤，合并前需要用户明确批准；不使用自动合并。
- 本计划不包含：不变量来源的重新归属与变异测试（V0.6）；Super-Agent 迁回与新工具的 Model Experience（V0.7）；宿主并行数调整、决策记录补写（§2.2 不做）。

## 2. 总目标

1. 解决 V0.4 暴露的 8 个 High、6 个 Medium 问题（§2.1）。
2. 按 deepseek-harness 的方法重建 Agent 指令结构：`docs/` 分层与一处归属、分层加载与预算、三种运行模式写清、编排资产进仓。
3. 让 V0.4 的 16 起违规事件都有一个机制能拦住或标出（§4）。
4. 用一次完整的阶段交付和一支 AgentTeam 实跑验收（C6）。

### 2.1 问题清单与处理

| 编号 | 问题 | 级别 | 主手段 | 步骤 |
|---|---|---|---|---|
| P1 | heavy 准备阶段下载工具包超时 | High | 架构 | C1 |
| P2 | 复杂度检查（fallow）不在门禁图里，开发时看不到阈值 | High | 闸门 | C2 |
| A1 | 等人审批占 S0–S2 时间的 54% | High | 架构 + 插件 | K4、K6 |
| A2 | 长会话：每步重读 37–57 万上下文 | High | 插件 | K5 |
| A3 | 越权与违规：第三次重跑、把“1”当重跑授权、超限继续、`sleep` 等待 | High | 插件 | K5、K6 |
| A4 | 记录不准确：台账与报告的数字不可回查 | High | 闸门 | K7 |
| A5 | 团队轮换没有被自动执行（KI-87；0.1.32 不提供自动轮换） | High | 插件 | K5、K6 |
| D1 | 指令缺失与冲突：推送前检查三个出处，授权、数字来源、重试没有统一规则 | High | 架构 | K2 |
| P3 | heavy 不读 core-only 分类（KI-91） | Medium | 闸门 | C3 |
| P4 | floor 与 latest 是同一个宿主文件（KI-95） | Medium | 闸门 | C4 |
| P5 | 打包指纹随检出目录变化（KI-96） | Medium | 架构 | C5 |
| A6 | 调度会话每 600 秒定时巡检 | Medium | 插件 | K4、K6 |
| A7 | 队长 protocol 的可见长度有限（0.1.25 为 240 字，0.1.32 未复测），规则只能挤着写 | Medium | 架构 + 闸门 | K3、K4、K7 |
| D2 | 指令过期：根 `AGENTS.md` 指向 PLAN-V0.2/V0.3，`agent-teams.md` 用将来时描述已落地的门禁图 | Medium | 架构 + 闸门 | K1、K2、K7 |

AgentTeams 0.1.32 的验证结论（2026-12-07）：V1、V3–V8 通过，评审任务必须带 `reviewedTaskId`、评审不能派给实现者、状态显示实际路由已由插件保证；V2（repair 派给只读成员）未修复，由 K6 的 hook 拦截只读成员的写操作，`executionPrompt` 第 9、10 条保留到 hook 合并为止。

### 2.2 Low 问题

| 编号 | 问题 | 处理 |
|---|---|---|
| D3 | 两份已实现的提案仍在 `.agents/notes/proposed/` | 顺手做，随 K8（§8.1） |
| D4 | 复盘目录为空 | 顺手做，随 C1 写 S2 heavy 排查的复盘 |
| D6 | `agent-teams.md` 篇幅过大 | 并入 K3 |
| D7 | 执行与调度提示词在仓库外 | 并入 K4 |
| P6 | 宿主检查只能串行（host:1） | 不做：录制已在 7–8 分钟，最多省 1–2 分钟 |
| D5 | 门禁图、证据复用缺决策记录 | 改为做：并入 §8.1 的 V0.4 补写，由 K8 完成 |

### 2.3 2026-12-07 的配置漂移

AgentTeams 升级时发现 desktop 的实际配置落后于 dsh-config 两处：`impl-review-parallel` 与 `impl-review-triangle` 的上下文轮换阈值仍是旧的 15–20 万 / 30 万，已同步（备份 `cordis.patch.yml.bak-sync-20261207-013144`）。原因是事实源在仓库外，安装后的副本没有一致性检查。K4 把源文件移进仓库，K7 的 `orchestration-lint` 吸收 `apply-agent-teams.py --check`，让漂移成为检查失败。

## 3. 总体完成标准

### G1. 一处归属与分层加载

- `docs/` 按 §5 的目录重组；常驻文档只链接 `plan/README.md`，不链接任何具体版本目录。
- 根 `AGENTS.md` ≤ 1,200 词且 ≤ 120 行；`src/`、`tests/` 的 `AGENTS.md` 各 ≤ 600 词；`docs/AGENTS.md` ≤ 1,430 词；`docs/agent-teams.md` ≤ 2,000 词。
- 推送前检查、重试、`.env` 三条规则各只有一个出处，复述检查覆盖 `.agents/orchestration/`。

### G2. 编排资产进仓

- profile、调度提示词、阶段模板在 `.agents/orchestration/`；`scripts/orchestration/apply-profile.mjs` 安装到 web profile 后，`--check` 报告语义一致。
- 阶段模板引用的命令、门禁 id 与工作流都存在；protocol 不超过插件可见长度；文件里没有密钥。

### G3. 执行点拦截

- §4 的 16 条过程契约逐条有负向用例：插件类给出被拒的调用与提示，闸门类给出失败的检查输出。
- 默认上下文到 30 万时会话收到换对象提示；到 40 万时推送、开 PR、派评审被拒。调度模式执行会话（标题带 `【执行】`）对应 45 万 / 50 万。

### G4. 记录可回查

- 收尾记录里的次数、耗时、token 由门禁账本和 `session:cost` 生成，`closeout-verify` 比对通过；`session:cost` 能统计 headless 会话。
- 关闭的 KI 都链接已提交的证据文件或运行 id。
- §8.1 的 V0.4 决策记录全部合并；§8.2 声明的 V0.5 记录随对应步骤落地，或在该步骤的 PR 里说明不记的理由。

### G5. 流水线与发版前

- 连续 5 次 heavy 准备阶段没有下载超时；fallow 在门禁图里，本地只报告、CI 阻断；至少 1 个 core-only PR 跳过 heavy。
- KI-95、KI-96 关闭，或警告检查已上线且有记录。

### G6. 验收运行（C6）

- 一次完整的阶段交付：等人审批 ≤ 交付时间的 20%，且只出现在阶段模板列出的审批点；调度模式执行会话 ≤ 50 万，其余会话 ≤ 40 万；每步 ≤ 40M token。
- 一支 AgentTeam 实跑：成员到 30 万时改派，进度经 `handoffProgress` 交接；无越权、无违规。
- 理解测试：新会话只加载根 `AGENTS.md`，5 道场景题全部答对。

## 4. 过程契约

见 [contract.md](contract.md)。可执行的检查仍归 `tests/` 与 `tools/`。

## 5. 目录与加载结构

```text
docs/
├─ AGENTS.md · README.md · architecture.md · agent-teams.md · testing.md
├─ development.md · github-workflow.md · heavy-run.md · glossary.md · KNOWN_ISSUES.md
├─ subsystems/   每个子系统一页（context、routing、decision-and-handoff、topic、work-item、inbox、artifact）
├─ plan/         README.md（指明当前版本）· v0.1/ … v0.7/（PLAN.md · contract.md · design/ · handoff/）
└─ postmortem/
.agents/
├─ skills/       client-ui-write / client-ui-review 吸收 docs/ui/ 与 cowork-ui.md；write-docs 吸收 plain-language.md
├─ notes/
└─ orchestration/  profiles/ · dispatcher.md · stages/TEMPLATE.md
```

- 版本目录收纳该版的计划、契约、设计过程与交接记录，版本结束后冻结。`docs/AGENTS.md`「Directory layout」现有“不建 `plans/` 目录”的规则在 K1 改为：`plan/v0.x/` 以版本为语义族，不按文档类型分目录。
- 子系统页先设计、再落地：设计目标写在 `plan/v0.x/design/`；实现它的 PR 在同一个 PR 里新建或更新 `subsystems/<name>.md`。
- 加载分七层：L0 根 `AGENTS.md`（每个会话）、L1 子目录 `AGENTS.md`（进入目录时）、L2 地图、L3 参考、L4 技能、L5 编排、L6 历史（默认不读）；另有插件每步注入的运行时上下文段。

## 6. 步骤与调度

| 步骤 | 内容 | 依赖 | 波次 |
|---|---|---|---|
| K1 | `docs/` 重组：`plan/v0.x/`、`subsystems/`、`architecture.md`；UI 细则移进 UI 技能（K2 拆成 `client-ui-write` / `client-ui-review`）；`kinds.json`、`publish.json`、`tools/workflow.json`、不变量目录与 Agent Note 里的路径同步；引入 `contract` 类型；D3（随 K8，见 §2.2） | — | 0 |
| K2 | 入口重写：根 `AGENTS.md`、`README.md`、`docs/README.md`；新建 `src/AGENTS.md`、`tests/AGENTS.md`；预算写进检查 | K1 | 0 |
| K3 | `agent-teams.md` 按单会话、调度会话、AgentTeam 重写；runbook 与 `github-workflow.md` §4.0 并入；写定 30 万 / 40 万 | K1 | 0 |
| K4 | 编排资产进仓：`.agents/orchestration/`、`scripts/orchestration/`（`apply-profile.mjs`、`event-watch.mjs`、`dsh-orch.mjs`）；阶段模板含预先授权与固定顺序；安装目标为 web profile | K3 | 0 |
| K5 | 运行时上下文段（会话 id、上下文用量、上限、阶段 id）与上限 hook | — | 1 |
| K6 | 执行点拦截：`sleep` 与轮询拦截、等待工具、`approval` 一次性审批接入、`gates heavy:rerun`、重复被拒拦截、只读成员写操作拦截 | K5 | 1 |
| K7 | 闸门：`orchestration-lint`、`closeout-verify`、`ki-evidence`、`standing-links`、复述与预算扩展；`session:cost` 支持 headless 会话 | K1、K4 | 1 |
| K8 | 补写 V0.4 决策记录：按 §8.1 从所列会话与 PR 中提取，写成 `implemented/` 记录；核对已有的三条 V0.4 记录与代码一致 | K1 | 0 |
| C1 | heavy 用 `gh run download` 替代下载工具包；runner 缓存变量改为 `ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE`；D4 复盘 | — | 1 |
| C2 | fallow 进门禁图，本地只报告、CI 阻断；阈值写进 `src/AGENTS.md`；评审检查“新增复杂度问题为 0” | K2 | 2 |
| C3 | heavy 读 core-only 分类并跳过；第一个样本与 17 分 35 秒基线对比，无改善按 KI-94 回退 | C1 | 2 |
| C4 | 双宿主版本是同一文件时警告；拿到新版本宿主后重跑双版本录制（KI-95） | — | 2 |
| C5 | 在全新检出上核对打包指纹，去掉随目录变化的输入（KI-96） | — | 2 |
| C6 | 验收运行：一次完整阶段交付与一支 AgentTeam 实跑，按 G6 统计；16 条过程契约负向用例汇总 | 其余全部 | 3 |

- 波次 0 只动文档与编排资产，串行；K1 只移动文件、改链接，不改内容，单独一个 PR。K8 只写 `.agents/notes/`，可与 K2–K4 并行。
- 波次 1 内 K5→K6 串行；K7、C1 与它们文件不相交，可以并行，合并顺序 K5、K6、K7、C1。
- 波次 2 的 C2–C5 文件不相交，可以并行，合并顺序 C2、C3、C4、C5。

## 7. 每一步的执行协议

沿用 [V0.4 计划](../v0.4/PLAN.md) 的交付协议，加以下几条：

1. 阶段执行用 K4 的阶段模板派单；K4 合并前，派单内容按模板字段手写，并写明预先授权的动作。
2. 每一步合并后，相关的过程契约负向用例当步补齐，记录到 C6 的汇总。
3. 遗留问题当步解决；解决不了的登记 KNOWN_ISSUES，归属写到步骤编号或「V0.6」。

## 8. 决策记录

记录的格式、类别与生命周期按 [.agents/notes/README.md](../../../.agents/notes/README.md)。本节只声明哪些事项要记，不写记录内容。

### 8.1 V0.4 补写（K8）

下列 V0.4 变更已经落地，但还没有决策记录。K8 由 DSH 会话读取所列会话与 PR 的上下文，提取问题、决定、备选方案、后果与验证，每个事项写一条 `implemented/` 记录，不再拆分。会话 id 是 DSH 会话存储里的完整 id；文件名日期取该事项首次提出的日期。

| 编号 | 事项 | 类别 | 步骤与 PR | 会话 |
|---|---|---|---|---|
| N4-1 | 单一门禁图与调度器：一份检查清单、排班规则、运行日志 | architecture | E4 #119、E5 #124、E16 #125 | `session-5543a1be-e6a9-40c2-baf1-a2322aefc650`、`session-c7840059-5792-40b5-ae20-09bcfc527520`、`session-352735e1-0485-47f5-b0cb-4f47e447195d` |
| N4-2 | 通道结果按输入复用（`inputs`、`reusedFrom`、新鲜度校验），含 `layered` 重跑的修正 | testing | E6 #132 | `session-00bdd944-c772-4636-8554-14ec7852387f` |
| N4-3 | 风险分层的 heavy：core-only 分类、每晚 heavy、发版要求 heavy；落地已有提案 `proposed/process/2026-11-30-risk-tiered-gates.md`，不新建 | process | E7 #131 | `session-00bdd944-c772-4636-8554-14ec7852387f` |
| N4-4 | 重负载机器锁与预算通道：独占测量、负载预检 | testing | E14 #117、#123、#127 | `session-3e4b2dcc-7580-4114-b4c1-51881957530f`、`session-e17ec384-657a-4596-a3b7-4492b8cd5115`；#123 的会话由 K8 定位 |
| N4-5 | 降载期：只关开关、不改标准，以及 R2 的恢复 | process | R0 #116、#126、R2 #137 | `session-3e4b2dcc-7580-4114-b4c1-51881957530f`、`session-e17ec384-657a-4596-a3b7-4492b8cd5115`、`session-b08bd292-5d81-4333-a26d-eaa1c7a41479` |
| N4-6 | 宿主版本矩阵：地板与最新 | testing | E10 #140 | `session-464aa10f-a776-42e5-83a4-177e31ba3de4` |
| N4-7 | AgentTeam 交付经济性：角色、并行门槛与按上下文轮换（阈值由 N5-2 取代）；与 `implemented/process/2026-11-08-agentteam-rules-layering-and-gates.md` 互相链接 | process | E13 #117、E15 #120、E16 #125、#135、#136 | `session-3e4b2dcc-7580-4114-b4c1-51881957530f`、`session-90aac30f-0a02-4045-b8ce-ac0a58e7b71b`、`session-352735e1-0485-47f5-b0cb-4f47e447195d`、`session-b08bd292-5d81-4333-a26d-eaa1c7a41479` |
| N4-8 | 调度会话 + 执行会话的交付方式（R2–W5 与收尾） | process | #133–#142 | 调度 `session-ee194f02-806a-4fe5-ad0f-382459498f7b`；执行 `session-b08bd292-5d81-4333-a26d-eaa1c7a41479`、`session-a4e31b22-fe24-4eed-97cc-f15854e3ab20`、`session-464aa10f-a776-42e5-83a4-177e31ba3de4`、`session-01103c34-e2bf-4512-ab8a-40351350927d` |

已有记录、K8 只核对事实的三项：E1 交付协议 v2（`implemented/process/2026-12-03-delivery-protocol-v2.md`）、E3 通道命令拆分（`implemented/testing/2026-12-03-lane-command-split.md`）、E8 数字棘轮（`implemented/testing/2026-12-03-ratchet-rules.md`）。`proposed/` 中已被 V0.4 实现的提案（至少 `testing/2026-11-24-coverage-floor-ratchet.md`），K8 按 README 落地或并入对应的 implemented 记录，即 §2.2 的 D3。E2、E9、E11、E12 不满足记录条件，不记。

K8 的提取要求：

- 每条记录的数字与结论都要能回到会话或 PR；会话里查不到的写“未核实”，不补推测。
- 会话里被否决或放弃的方案写进 `## Alternatives considered`；手册与 R2–W5 报告（见文首“依据”）可作为旁证，不作为唯一来源。
- 读会话只读，不改会话、不读 `.env` 与密钥。

### 8.2 V0.5 需要记录的事项

下列事项在执行到对应步骤时记录：决定先于实现时先写 `proposed/`，随实现它的 PR 改写为 `implemented/`；否则在该 PR 里直接写 `implemented/`。执行中发现某项不再满足记录条件，可以不记，在 PR 描述里写明理由；出现未列出的同等级决策，按 notes README 增补。

| 编号 | 事项 | 类别 | 步骤 | 与已有记录的关系 |
|---|---|---|---|---|
| N5-1 | 文档分层与一处归属：`plan/v0.x/`、`subsystems/`、`contract` 类型、分层加载与预算 | process | K1、K2 | — |
| N5-2 | 三种运行模式与统一的上下文上限（30 万 / 40 万） | process | K3 | 取代 N4-7 的轮换阈值 |
| N5-3 | 编排资产进仓，开发以 web profile 为准 | process | K4 | — |
| N5-4 | 执行点拦截：运行时上下文段、上限 hook、轮询拦截与等待工具、一次性审批、重跑计数、只读成员写操作拦截 | architecture | K5、K6 | — |
| N5-5 | 记录可回查的闸门：`closeout-verify`、`ki-evidence`、`orchestration-lint`、`standing-links` | testing | K7 | — |
| N5-6 | heavy 去掉工具包下载，改用 `gh run download`；runner 归档缓存只作兜底 | bug-fix | C1 | — |
| N5-7 | fallow 进门禁图：本地只报告、CI 阻断 | testing | C2 | 取代 `implemented/process/2026-11-21-fallow-health-ci-gate.md` 的相应部分 |

C3 只更新 N4-3 的事实；C4、C5、C6 默认不记。

## 9. 风险与回滚

| 风险 | 处理 |
|---|---|
| K1 的路径迁移打断检查或链接 | K1 只移动、不改内容；同一 PR 内 `npm run check` 与链接检查全绿才合并；回滚为整个 PR 回退 |
| 上限 hook 或轮询拦截误拦正常操作 | hook 配置可关；拦截信息给出原因与替代工具；误拦登记为 K5/K6 缺陷 |
| `approval` 接口在调度会话转答时不可用 | 失败即拒绝（`unavailable` 按拒绝处理）；调度会话把审批交给用户本人 |
| AgentTeams 上游修复 V2 后与 hook 重复 | 保留 hook 作为第二道防线；上游修复后在 KNOWN_ISSUES 记录 |

## 10. 明确假设与待定事项

假设：

- DSH 宿主提供 system prompt 运行时上下文、工具执行前事件、`user-questions` 与 `approval` 接口，插件可通过公开扩展点使用。
- AgentTeams 0.1.32 在 web profile 中加载；desktop 重启后加载同一版本。

已定（K1）：

- PLAN-V0.7 的“关系”一行已改为：V0.5 清理 V0.4 遗留问题并重建指令与编排，V0.6 做不变量与变异测试。

待定：

- `design/` 中未落地的设计目标（项目记忆、活动流）排进哪个版本，由 V0.7 决定。
