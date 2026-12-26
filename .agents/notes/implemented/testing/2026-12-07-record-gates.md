# Decision: 记录可回查的闸门

Status: implemented
Date: 2026-12-07
Class: testing

## Problem

V0.4 收尾与版本复盘暴露的同类问题是「数字与结论不可回查」（[PLAN](../../../../docs/plan/v0.5/PLAN.md) A4/G4）：收尾台账里的失败次数、耗时与 token 由执行会话自报或手抄，读的人只能相信作者；关闭的 KI 可以只引用一个未提交文件；阶段模板与 profile 引用不存在的命令、门禁 id 或工作流，要到派单时才暴露；常驻文档链接冻结的 `plan/v0.x/` 或写「将来」，让已关闭的版本读起来像当前计划。这些形态各需要一个能变红的检查，否则「一处归属」和「记录可回查」只能靠评审人的注意力。

## Decision

- 五个闸门挂在 `node tools/check-invariants.mjs` 的 `NAMED_GATES`，随完整 `npm run check` 运行，逐项打印 PASS 或 NOTE：
  - `orchestration-lint`：阶段模板五个必填字段齐全且有序；`.agents/skills/dispatcher-sessions/assets/` 资产引用的 `npm run` 脚本、`node` 路径、workflow 名、门禁 id 与聚合都存在；profile protocol 不超过插件可见长度（队长 240 / 成员 400）；每个 profile 成员写明 `provider`、`model`、`reasoning_effort` 且 provider 为 `deepseek-account`；`agent-team.md` 选择表与 profile 名单双向一致；资产里没有密钥形状的值。安装副本与本仓库源的漂移默认只 NOTE，`strictProfile` 才失败。
  - `ki-evidence`：`docs/KNOWN_ISSUES.md` 中状态为关闭的行必须引用一个已提交文件或 CI 运行 id；只引用缺失或未跟踪文件即失败。
  - `standing-links`：根与目录 `AGENTS.md`、`README.md`、`docs/AGENTS.md`、`docs/README.md`、`docs/architecture.md` 只通过 `docs/plan/README.md` 指向计划，且不出现「待实现」「将来」这类计划状态词。
  - `restatement`：推送前检查选择、重试次数、密钥与 `.env` 三条规则只在各自 owner 出现；作用域扩到 .agents/orchestration/**（这是当时的作用域路径），历史目录（`docs/plan/`、`.agents/notes/`、`docs/postmortem/`）豁免。
  - `closeout-verify`：收尾记录由 `scripts/dev/closeout-record.mjs` 从门禁账本与 `session:cost` 生成，`tools/closeout-verify.mjs` 重读同一来源比对次数、耗时与 token；记录写在 gitignored 的 `.dsh-cowork/closeout/`，没有记录时显式输出 `not-applicable`，CI 因此永远是该状态。
- `npm run session:cost` 接受没有 `sessionStats` 的 headless 会话：输出 `steps=missing`、token 与 context pressure 正常，损坏的 `sessionStats` 仍然是错误。这是 `closeout-verify` 的前提。
- 每个闸门同时有合成反例（`node tools/check-invariants.mjs --self-test`）与真实树守卫测试（`tests/guards/`）；生成器的输出必须能被验证命令回验。

## Invariant impact

不改变产品承诺。[tests/acceptance/invariants.json](../../../../tests/acceptance/invariants.json) 的 statement、severity、journeys、reach 与检查状态不变；新闸门只约束仓库文档、编排资产、KI 表与收尾记录，不改变插件行为、证据字段或发布门禁。

## Alternatives considered

**把收尾数字写进 PR 描述或交接文件，由评审人核对。** 否决：这正是要消除的形态——自报数字只能靠读的人相信；账本与投影缓存是机器可重读的来源，检查必须直接比对它们。

**`ki-evidence` 接受本地存在但未提交的文件。** 否决：未提交文件在下一个检出里不存在，读者无法验证；「已提交」是该检查的全部意义。运行 id 作为替代出口，是因为 CI 日志可以被独立读取。

**把 profile 漂移设为阻断。** 否决：CI 没有安装 profile，本机安装是仓库外写入；把漂移变成红会让两台机器得到不同结论，或逼执行会话在未授权时安装。严格语义留在 `.agents/skills/dispatcher-sessions/scripts/apply-profile.mjs --check`，`npm run check` 只报告漂移。

**把 closeout 记录提交进仓库。** 否决：它是随会话增长的过程证据，且 CI 没有投影缓存；提交会让 `not-applicable` 消失，并制造无法在 CI 复现的红。验证发生在阶段边界与调度端，不在 CI。

**把新闸门也接进 `--changed`。** 否决：这些规则读全树或跨文件（常驻文档集合、KI 表、账本与夹具），按改动子集跑会漏报；与 `project-rules` 一致，只在完整运行。

## Consequences

- `npm run check` 变长；新增输出让每个闸门的 verdict 单独可读，NOTE 只用于显式的不适用或仓库外状态。
- 常驻文档不能再链接任何 `docs/plan/v0.x/` 目录，冻结版本的入口只剩 `docs/plan/README.md` 的索引；这与 V0.5 G1 的方向一致。
- 本机在协议改动后会出现 profile 漂移 NOTE，直到有授权的会话执行 `node .agents/skills/dispatcher-sessions/scripts/apply-profile.mjs`；该 NOTE 不改变检查结论。
- `closeout-verify` 依赖执行会话或调度端本机的投影缓存，因此它是阶段边界检查，不是 CI 阻断项；CI 的 `not-applicable` 是设计状态，不是漏跑。
- 关闭 KI 必须带证据链接，`markdown-size` 因此提高 2,048 bytes；预算不能靠删掉证据来满足。
- 守卫测试与 self-test 都依赖同一批纯函数，规则改动只需改一处；反例证明检查能失败，真实树测试证明当前树通过。

## Testing

- [A1] 五个闸门在 `tools/check-invariants.mjs` 注册并在完整 `npm run check` 中打印 PASS — `tools/check-invariants.mjs`, `npm run check` — `workflow`
- [A2] `tests/guards/orchestration-lint.test.mjs` 覆盖五字段与顺序、引用、密钥、protocol 长度、漂移 strict 语义、真实资产树与 CLI — `tests/guards/orchestration-lint.test.mjs` — `tests`
- [A3] `tests/guards/closeout-verify.test.mjs` 覆盖夹具正例、改错失败次数的负例、headless `steps=null`、本地记录扫描、CLI 与生成器回验 — `tests/guards/closeout-verify.test.mjs` — `tests`
- [A4] `tests/guards/ki-evidence.test.mjs` 覆盖关闭行引用未跟踪文件即红、运行 id 通过、真实 KI 表与 git 跟踪集合 — `tests/guards/ki-evidence.test.mjs` — `tests`
- [A5] `tests/guards/standing-links.test.mjs` 与 `tests/guards/restatement.test.mjs` 覆盖版本目录链接、状态词、三条规则的负例与 owner 豁免 — `tests/guards/standing-links.test.mjs`, `tests/guards/restatement.test.mjs` — `tests`
- [A6] closeout 的生成与验证命令写进 [docs/agent-teams.md](../../../../docs/agent-teams.md) 的 Delivery and closeout，并在 2,000 词预算内说明 gitignored 与 CI `not-applicable` — `docs/agent-teams.md`, `npm run check` — `publication`
- [A7] [PLAN §8.2](../../../../docs/plan/v0.5/PLAN.md) 的 N5-5 指向本记录 — `docs/plan/v0.5/PLAN.md` — `plan-docs`
