# GitHub 协作流程

本文说明一次代码改动如何从本地分支进入 `main`，以及测试、审查、证据检查和合并在什么时候发生、由谁执行、覆盖什么范围；默认人工路径，`agent/redesign-*` 例外见 [AGENTS.md](../AGENTS.md)。PR（Pull Request，拉取请求）是这里的合并入口。内容以 2026-11-17 的 `origin/main` 和仓库当前 GitHub 设置为准。

本文只讲代码如何通过 GitHub 进入 `main`。插件内部的 topic、work item 与 review request 如何协作，见 [subsystems/routing.md](subsystems/routing.md)；测试命令和证据选择见 [testing.md](testing.md)；审查方法见 [code-review](../.agents/skills/code-review/SKILL.md)。

## 1. 问题描述

一次改动从本地提交进入 `main`，需要同时回答四个问题：

1. 哪些测试和检查必须通过，而且必须针对同一个提交？
2. 谁审查代码和测试，怎样证明结论没有过期？
3. 哪个动作真正允许合并，失败后应该回到哪一步？
4. 哪些测试当前没有自动执行，PR 中怎样如实说明？

测试和审查不是同一件事。测试回答“某条命令是否在当前提交上实际运行并通过”；审查回答“代码、测试设计和证据是否足以支持合并”。两者都要在当前提交上成立，不能互相替代。

如果只看某一个 workflow 或某一份说明，容易把“本地跑过”“GitHub 上的检查通过”“有人评论过”和“允许合并”混成一件事。本文把当前实际流程按执行顺序连接起来，并分别说明测试和审查的自动部分与人工部分。

## 2. 适用范围与当前状态

| 项目 | 当前值 |
|---|---|
| 仓库 | `leigangzhang/dsh-cowork` |
| 默认分支 | `main` |
| 分支约定 | 一个工作流使用一个 `agent/<topic>` 分支；GitHub 不强制分支名 |
| 合并方式 | 默认人工合并提交（merge commit）；例外见 [AGENTS.md](../AGENTS.md)；不使用 merge queue |
| 合并前必需检查 | 当前 `main` ruleset 要求 `pr-gate`（check run）和 `gate-artifact`（commit status，GitHub Actions 来源）。`gate-artifact` 只由 `Policy V2` 发布；block mode 用 v2 + `pre-merge` + 非 docs、非 core-only 的 `heavy-gate` 身份校验。 |
| GitHub 自动测试 | `pr-gate` 的 docs lane 运行 `check`；非 docs 改动再运行 `test:coverage`。`pr-gate` 另用 merge-base 运行 `invariant-delta`。`npm test` 不再在 `pr-gate` 中重复执行 |
| 合并结果测试 | `Pre-Merge` 在 `pull_request_target` 中把当前 `main` 合到 PR HEAD，运行路径相关检查，并发布 `pre-merge` 检查 |
| Base 前进 | 不更新 PR 分支；`Policy Base` 把旧 `gate-artifact` 写成 `pending`，并把 `gate-artifact-v2` 标成 `action_required`，维护者给 PR 加 `recheck` 标签后重新运行 pre-merge |
| 本机扩展测试 | 同仓库 `agent/*` PR 在 CI 成功后自动运行，维护者也可加 `heavy` label 或手动 dispatch；docs-only head 在安装依赖前结束，其他 head 运行 `typecheck`、`build`、host smoke、分层覆盖率、keyless E2E 和 host-bash，并从可信 main 树发布 `heavy-gate` 身份和 `heavy-result.json`。docs-only 与 core-only 不要求 heavy-gate；`main` 每晚自动跑同一 heavy 聚合 |
| 发布证据 | `npm run evidence:record` 在干净工作区生成 `tests/acceptance/evidence/release.json`；`npm run verify:evidence` 校验 freshness；`verify:release` 在 publish 前按 severity 与 lane 判定；`docs/**` 和 `.agents/notes/**` 的后续改动不会使证据失效；`test:e2e:live` 是固定评测，`test:e2e:bash` 只做观测 |
| 代码审查 | 独立 review 给出 `review-verdict:v2`；required `gate-artifact` 在 report mode 校验 legacy 身份，在 block mode 校验 v2 + pre-merge |
| 自动发布 | 无（合并后不自动发布）；推送 `v*` tag 触发 `release.yml`，发布 HEAD 必须已有 `heavy-gate` success，详见第 7 节 |

**当前状态（2026-12-04）：** report mode（`MERGE_POLICY_MODE=report`、`HEAVY_AUTO=false`）；required `gate-artifact` 由 `Policy V2` 写成 commit status，校验 legacy review、`pr-gate` 与 main ancestor。R2 切 block mode（`MERGE_POLICY_MODE=block`、`HEAVY_AUTO=true`）后改校验 v2 review、`pre-merge` 与非 docs、非 core-only 的 heavy 身份。`Heavy Comment` 用 `workflow_dispatch` 触发 `Policy V2` 重算，ruleset 仍只要求 `gate-artifact`。详见 §4.7、§4.8。

**待验证（2026-11-19）：** status-only ruleset acceptance 尚未在合并后的 Policy V2 run 上验证。首个合并后运行应确认 `gate-artifact` status 的 creator 是 `github-actions[bot]`，且 merge box 接受它；在此之前不要把这条当作已验证事实。

## 3. 总流程概览

图 1 从作者建立分支开始，到合并为止；图中只画默认人工路径，`agent/redesign-*` 的授权例外见 [AGENTS.md](../AGENTS.md)。失败时通常回到提交，而不是直接改 `main`。

```mermaid
flowchart TD
  A["确认需求、范围和 main 基线"] --> B["建立 agent/topic 分支"]
  B --> C["小步提交，使用 Conventional Commits"]
  C --> D["本地测试、检查和证据"]
  D --> E{"本地测试和检查通过？"}
  E -- 否 --> C
  E -- 是 --> F["push 分支并创建 PR"]
  F --> G["CI / pr-gate<br/>docs lane 或 source coverage lane"]
  F --> P["Pre-Merge<br/>merge(current main, PR HEAD)"]
  G --> H{"pr-gate 通过？"}
  P --> Q{"pre-merge 通过？"}
  H -- 否 --> C
  Q -- 否 --> C
  H -- 是 --> I["独立审查者<br/>审查代码和测试，必要时复跑"]
  Q -- 是 --> I
  I --> J{"审查结论是 pass？"}
  J -- 否 --> C
  J -- 是 --> K["提交 review-verdict:v2 标记"]
  K --> L["Policy V2 / gate-artifact<br/>report: legacy gate；block: v2 + pre-merge"]
  L --> M{"gate 通过？"}
  M -- 否 --> C
  M -- 是 --> N{"main 规则集要求满足？"}
  N -- 否 --> C
  N -- 是 --> O["默认人工 merge commit"]
  O --> R["main 增加合并提交，来源分支自动删除"]

  F -. 同仓库 agent/* PR 自动触发 .-> X["Heavy / heavy-gate<br/>发布 head-bound 结果；非 docs 的 gate-artifact 消费它"]
```

图 1 把 review 和测试拆成两个身份：PR HEAD 上的 review 绑定作者改动；pre-merge 绑定当前 main 的临时合并结果。`main` 前进不会改变 PR HEAD，也不会自动让 review 失效；旧 `gate-artifact` 会被标成 stale，重新运行 pre-merge 后再由派生 gate 重算。

### 3.1 自动检查与展示

| 检查 | 触发方式 | 运行位置 | 是否阻止合并 | 测试和审查范围 |
|---|---|---|---|---|
| `CI / pr-gate` | PR 创建或更新，目标为 `main` | GitHub 提供的 Ubuntu 运行器 | 是 | `docs-check` 始终运行 `npm run check`；非 docs 改动再运行 `npm run test:coverage`；`invariant-delta` 比较 merge-base。不运行 `npm test`、`typecheck`、`build`、host smoke、browser 或分层覆盖率 |
| `Pre-Merge / pre-merge` | PR 创建、更新、ready 或 `recheck` 标签 | GitHub 提供的 Ubuntu 运行器；`pull_request_target` | 否，供派生 gate 使用 | 把当前 `main` merge 到 PR HEAD，在临时合并结果上运行 `check` 和按路径选择的 coverage |
| `Policy V2 / policy-gate` | PR 更新、review 事件、CI/Pre-Merge 完成、`Heavy Comment` 的 `workflow_dispatch` | GitHub 提供的 Ubuntu 运行器；从受信任的 `main` 执行脚本 | 是；由它发布唯一 required `gate-artifact` commit status | report mode 校验 legacy review、`pr-gate`、main ancestor；block mode 校验 v2 review、`pre-merge`、非 docs 且非 core-only 的 heavy 身份、metadata 和 reviewed paths；docs-only 与 core-only 豁免 heavy |
| `gate-artifact-v2`（display check） | 同一 Policy V2 运行 | 同上 | 否，永不加入 required checks | 镜像 required 决策；report mode 同时记录 v2 would-fail 原因 |
| `Heavy / heavy-gate` | 同仓库 `agent/*` PR 的 CI 成功后自动触发；`heavy` label 或 `workflow_dispatch` 也可触发 | 标记为 `self-hosted, heavy` 的本机运行器；fork PR 跳过；docs-only head 只做分类 | 仅作为 `gate-artifact` 的输入；非 docs、非 core-only PR 缺少有效 heavy 会 blocked；core-only 的结果不参与 gate | 非 docs head 运行 `typecheck`、`build`、host smoke、分层覆盖率、keyless E2E 和 host-bash；从可信 main 树发布 head-bound `heavy-gate` 状态和 `heavy-result.json`；不审查代码 |
| `Heavy Comment / heavy-comment` | `Heavy` 完成后由 `workflow_run` 触发 | GitHub 提供的 Ubuntu 运行器；checkout 受信任的 `main`，不执行 PR 代码 | 否 | 解析本次 run 的 open PR 和测试 head，读取已发布的 heavy status/check，创建或更新摘要和 coverage gap 评论；无 PR 或 docs-only 无结果时跳过；失败运行也写摘要；最后用 `workflow_dispatch` 触发 `Policy V2` 重算 |

`gate-artifact-v2` 只做展示，永不加入 required checks；required context 始终是 `gate-artifact`，由 commit status 承载并按 context 原地覆盖，所以重复运行不会留下多个同名 required check。切换前先验证 `pre-merge` 能稳定发布当前 base、base-recheck 能把旧绿色 gate 标成 stale。

`pr-gate` 变绿只表示它选中的 hosted 命令在当前提交上运行成功，不表示所有行为都已被测试覆盖。测试是否覆盖了目标行为、断言是否验证外部结果，仍要由审查者检查。

`npm run check` 校验 manifest、公开面覆盖、`release.json` 的结构与精确引用，但不运行 E2E 场景。heavy 运行 `npm run test:e2e` 和观测性的 `npm run test:e2e:bash`；`invariant-delta` 由同一 head 的 `pr-gate` 运行，不加入 heavy，避免同一结论在宿主通道上重复（KI-83 的决定）。发布前在最终 HEAD 用 `npm run evidence:record` 重录，`npm run verify:evidence` 绑定 HEAD/catalog/tarball，`npm run verify:release` 按 severity 与 lane 判定。`test:e2e:live` 是固定评测，需要 `DEEPSEEK_API_KEY`。

### 3.2 一次改动的时序

图 2 展示测试、pre-merge、审查和派生 gate 分别在哪些步骤产生结果。

```mermaid
sequenceDiagram
  autonumber
  participant A as 作者
  participant G as GitHub 分支与 PR
  participant C as CI / pr-gate
  participant PM as Pre-Merge
  participant R as 独立审查者
  participant P as Policy V2 / gate-artifact
  participant H as Heavy / heavy-gate
  participant E as E2E 证据录制
  participant M as 维护者

  A->>G: push agent/topic，创建 PR
  A->>G: 在 PR 写入实际测试命令、结果和 Not run
  G->>C: pull_request 触发
  C->>C: docs check 或 coverage lane
  C-->>G: pr-gate 结果
  G->>PM: pull_request_target 触发
  PM->>PM: merge(current main, PR HEAD)，测试临时结果
  PM-->>G: pre-merge check
  C-->>A: 失败时返回日志
  opt 改动需要本机环境
    C->>H: 同仓库 agent/* PR 成功后 workflow_run
    H->>H: typecheck、build、host smoke、分层覆盖率、keyless E2E、host-bash
    H-->>G: head-bound heavy-gate 结果
  end
  opt 版本或 E2E 范围变化
    A->>E: npm run evidence:record
    E-->>A: 场景结果和当前版本证据
  end
  A->>R: 请求审查，并提供测试证据
  R->>R: 读需求、差异和测试设计；核对断言和 E2E 证据；必要时复跑
  R->>G: 对 PR 当前提交给出 review-verdict:v2
  G->>P: PR/review/CI/pre-merge/heavy 事件触发
  P->>P: 校验 review、pr-gate、pre-merge、heavy 身份、metadata 和 reviewed paths
  P-->>G: required gate-artifact 结果
  M->>G: 核对测试证据、审查结果和规则后默认人工 merge commit
```

注：默认路径；授权例外见 [AGENTS.md](../AGENTS.md)。

### 3.3 测试和审查的分工

测试和审查回答不同问题：

- 测试：某条命令是否在当前提交上实际运行，结果是什么。
- 审查：代码、测试设计和证据是否足以支持合并。

图 3 展示作者、GitHub 自动检查、独立审查、本机 heavy 检查和证据校验之间的关系。

```mermaid
flowchart LR
  subgraph AUTH[作者]
    A["按改动范围选择测试"]
    B["记录实际命令、结果和 Not run"]
  end
  subgraph HOST[GitHub 托管检查]
    C["pr-gate<br/>docs check 或 coverage"]
    PM["pre-merge<br/>current main + PR HEAD"]
  end
  subgraph REVIEW[独立审查]
    D["读需求、差异和测试设计"]
    E["核对断言和证据，必要时复跑"]
    F["给出审查意见或 pass"]
  end
  subgraph LOCAL[本机扩展检查]
    G["heavy<br/>typecheck、build、host smoke、分层覆盖率、keyless E2E、host-bash"]
    L["发布证据<br/>npm run evidence:record"]
  end
  subgraph GATE[派生检查]
    H["gate-artifact<br/>report: legacy；block: v2 + pre-merge"]
  end
  A --> B --> C
  A --> PM
  B --> D
  C --> D
  PM --> D
  D --> E --> F
  G -.-> D
  L -.-> D
  C --> H
  PM --> H
  F --> H
  H --> I["默认由维护者核对后合并"]
```

注：默认路径；授权例外见 [AGENTS.md](../AGENTS.md)。

| 环节 | 测试行为 | 审查行为 | 记录位置 | 当前是否自动强制 |
|---|---|---|---|---|
| 本地 | 作者按改动范围运行测试，失败先修复 | 作者自查，不是独立审查 | PR 的 `Testing`、`Evidence`、`Not run` | 否 |
| `pr-gate` | docs 改动运行 `check`；非 docs 改动再运行 `test:coverage`；`invariant-delta` 比较 merge-base | 不审查代码和测试质量 | GitHub check 结果和运行日志 | 是 |
| `pre-merge` | 把当前 `main` merge 到 PR HEAD，运行路径选择的测试 | 不审查代码 | `pre-merge` 检查的 JSON summary | report mode 否；block mode 供 gate 使用 |
| 独立审查 | 审查者读测试设计，核对断言和证据，并按改动范围复跑针对性检查 | 给出审查意见或 pass 结论；实现者不能做最终审查 | PR review 评论和 `review-verdict:v2` | review 标记和对话解决是；测试是否实际复跑不是 |
| `heavy-gate` | 宿主通道；非 docs、非 core-only 才需要；host-bash 只作观测 | 不审查代码 | 目标 head 上的 status/check、`heavy-result.json`、workflow 日志；PR 的 `Not run` | 间接：`gate-artifact` 消费它 |
| 本机 E2E | heavy 运行 keyless E2E；`invariant-delta` 在 `pr-gate` 中运行；发布前 `evidence:record` 录制、`verify:release` 判定；host-bash 只作观测 | 审查者核对场景清单和证据 | `tests/acceptance/evidence/release.json`；PR 的 `Testing`、`Not run` | 否；`check` 校验结构，`verify:evidence` 校验 freshness，`verify:release` 阻塞发布 |
| `gate-artifact` | 不运行测试 | report mode 校验 legacy review、`pr-gate`、main ancestor；block mode 校验 review v2、`pr-gate`、当前 base 的 `pre-merge`、非 docs 的 heavy 身份、PR metadata 和 reviewed paths | GitHub commit status | 是 |
| `gate-artifact-v2` | 不运行测试 | 镜像 required 决策；report mode 同时给出 v2 advisory 结果 | GitHub check run | 否，永不 required |

测试范围由改动路径决定：文档改动运行 `npm run check`；源码、测试、客户端、打包和覆盖率策略改动要按 [tools/workflow.json](../tools/workflow.json) 与 [testing.md](testing.md) 选择对应测试。E2E 范围变化还要运行 `npm run test:e2e`，发布前在干净树用 `npm run evidence:record` 重录。heavy 运行 keyless E2E 与 browser/layered，不写发布证据；负向控制与 reproduction 在 `npm run evidence:record` 中运行。证据绑定录制时的提交；`tests/acceptance/evidence/`、`docs/`、`.agents/notes/` 的后续改动不再使证据失效，其他文件变化（含 README）仍会要求重新录制。不要把“本地测试通过”写成 `pr-gate` 通过，也不要把 `pr-gate` 通过写成行为全覆盖。

审查者不需要不加选择地重跑所有 CI 命令，而要按改动范围选择针对性验证。重点是确认测试是否覆盖了 PR 声称的行为、断言是否验证外部结果、`Not run` 是否写明，以及测试结果是否属于当前提交。`review-verdict` 只记录提交、结论、审查者和模型，不记录测试命令；测试行为仍要看 PR 描述、review 内容和运行日志。

## 4. 分阶段流程

### 4.0 唯一交付顺序（V0.4）

一次改动只走这一条顺序；[PLAN-V0.4](./plan/v0.4/PLAN.md) 的 E4 会把它收拢为聚合命令，在那之前用下面的现有命令。

1. **静态检查组。** 依次运行 `npm run check`、`npm run check:self-test`、`npm run fallow:health`、`npm run fallow:audit -- --base <verified-base>`、`npm run invariant-delta -- --base <verified-base>`。静态组不通过时不进入构建或宿主通道。
2. **受影响通道。** 按 §4.3 与 [testing.md](testing.md) 从改动路径选出通道，同一 HEAD 上每条只运行一次。
3. **开 PR。** 本地检查全绿后推送并创建 PR，正文按 §4.4。
4. **独立评审。** PR 创建后立即派发（§4.6），不等用户提醒。
5. **修复。** 只按 finding 修复；每轮修复后重跑被影响的检查，同一个 HEAD 上已绿的通道不重复运行。
6. **只录一次证据。** 评审通过且全部检查在最终 HEAD 上通过后，在干净工作树运行一次 `npm run evidence:record`；录制前的重复运行不产生新证据。
7. **delta 确认。** 提交证据会改变 HEAD：确认这次提交只改 `tests/acceptance/evidence/`，在最终 HEAD 上重跑 `npm run invariant-delta -- --base <verified-base>`，并在新 HEAD 上重新记录 `review-verdict:v2`；录制前的评审不覆盖证据提交。

**并行。** 默认串行，串行总是安全的。并行只在 [PLAN-V0.4 §6.2](./plan/v0.4/PLAN.md#62-波次与合并顺序) 的波次内、文件所有权不相交时允许：开工即从同一个 `main` HEAD 建独立 worktree；合并顺序在开工前写进每个交接的 `## 并行与合并顺序`；后合并者在前一个合并后 rebase，并推迟录制。波次表与文件所有权以 PLAN-V0.4 为准，不复制。

**等待。** 预计超过 2 分钟的等待不得用 `sleep` 轮询。评审交给 AgentTeams 或 subagent，当前会话结束本轮，等消息唤醒；CI 交给一次后台 `gh run watch <id> --exit-status`，结束后取回结果。

**秘密卫生。** 不得打印完整进程命令行：禁止无过滤的 `ps aux`、`ps -ef`、`pgrep -fl`、`pgrep -a`，查进程只取 PID 和可执行名。密钥只经 `.env` 和环境变量注入，不出现在命令参数中。输出出现疑似密钥时立即停止使用，并在汇报中说明。

### 4.1 准备分支

从最新的 `main` 拉出一个 `agent/<topic>` 分支。一个已授权的工作流使用一个分支，不按提交、审查轮次或子任务重复开分支。分支名是团队约定，GitHub 当前不校验它。

开始写代码前，先读：

- 当前产品范围和验收：[PLAN-V0.2.md](./plan/v0.2/PLAN.md)；
- 改动涉及的检查：[tools/workflow.json](../tools/workflow.json)；
- 常驻工程规则：[AGENTS.md](../AGENTS.md)。

Issue 引用不是必需项。PR 的动机应当写清楚，需要上下文时再用 `Refs #N` 或 `Fixes #N`。

### 4.2 提交

提交信息使用 Conventional Commits，例如 `feat(scope): summary` 或 `docs(process): explain the flow`。PR 标题必须使用同一套类型前缀，当前允许的类型是 `feat`、`fix`、`docs`、`test`、`refactor`、`chore`、`perf`、`build`、`ci`，类型后可以带一个括号范围。

行为变更应同时包含对应测试。测试可以和实现放在同一个分支的多个提交里，但不能把测试留到审查通过后再补。不要提交本地构建产物、`.env`、运行数据或密钥。`lib/` 是本地构建输出，已被忽略。

### 4.3 本地测试并生成证据

本阶段由作者执行。目标是让测试覆盖当前改动，并把实际运行结果带到 PR。

先从实际改动范围选择测试：

```sh
npm run change-scope -- --base origin/main
```

这个命令列出 committed、staged、unstaged、untracked 四组路径。按 [tools/workflow.json](../tools/workflow.json) 选择最小但完整的测试范围，不要把“跑过一次全量测试”当成所有改动的默认证据。

测试范围由改动路径决定：

> - **文档改动至少运行 `npm run check`；**
> - **源码和测试改动按 [testing.md](testing.md) 选择单元测试、覆盖率和相关检查；**
> - **客户端、打包、构建或 host 相关改动还要在具备环境时运行 browser、host smoke 或分层覆盖率；**
> - **版本或 E2E 范围变化要按 [testing.md](testing.md) 运行 `npm run test:e2e`，并在干净工作区更新当前版本的证据；**
> - **需要本机 DSH 环境、Chromium 或 bash sandbox 的测试由 heavy 运行：同仓库 `agent/*` PR 自动触发，其他同仓库 PR 用 `heavy` label 或手动 dispatch；其中 host-bash 只作观测；live 是固定评测，在专用 secret workflow 运行。**

**测试失败时先修复或补测试，不要通过放宽断言、跳过测试或删除覆盖来变绿。无法运行时，要在 PR 里写明原因，不能写成通过。**

记录当前提交对应的证据：

```sh
npm run gate-artifact -- --base origin/main
```

输出包含目标分支当前提交、PR 当前提交、差异的 SHA-256、工作区状态和四组路径。任何一次编辑、暂存或新文件都会改变这些内容；改动后必须重新生成。具体命令选择见 [testing.md](testing.md)。

本地测试通过只证明本机运行过。它不能替代 GitHub 上的 `pr-gate`，不能替代 heavy 本机测试，也不能替代 4.6 的独立审查。

### 4.4 创建 PR

向 `main` 创建 PR。标题使用 Conventional Commits；正文按 [pr-description](../.agents/skills/pr-description/SKILL.md) 的结构写，至少包含四个一级标题：

- `## Motivation`
- `## Changes`
- `## Testing`
- `## Evidence`

当前没有单独的 `.github/pull_request_template.md`，PR 结构由 [pr-description](../.agents/skills/pr-description/SKILL.md) 统一说明，自动校验脚本是 [pr-metadata.mjs](../scripts/ci/pr-metadata.mjs)。脚本当前只检查标题格式和四个一级标题是否存在，正文内容是否真实仍由审查者判断。

`## Testing` 要写测试设计、实际运行过的命令和结果；未运行的测试写进 `Not run` 并说明原因。`## Evidence` 要放当前提交对应的证据，不能把旧提交的结果复制过来。审查者会对照这些内容检查测试是否覆盖了 PR 声称的行为。

### 4.5 `pr-gate`：GitHub 上的基础检查

PR 创建或更新后，`.github/workflows/ci.yml` 触发 `CI` workflow。`pr-gate` 是一个稳定的聚合检查，内部拆成：

1. `classify`：运行 `scripts/ci/classify-change.mjs`，判断是否只有 `docs/**` 和 `README.md`；
2. `docs-check`：始终执行 `npm run check`；
3. `unit`：非 docs 改动才执行 `npm run test:coverage`；
4. `invariant-delta`：以 merge-base 拒绝受影响不变量丢失 passing 证据、`holds` 降级或删除不变量，未受影响的既有红色只进报告；
5. `pr-gate`：聚合上述结果，生成 `review-context.json` 并上传。

`npm test` 不再在 `pr-gate` 中重复执行；`test:coverage` 已经逐文件运行全部测试。`typecheck`、`build`、host smoke、browser 和分层覆盖率仍留在 heavy lane。

`pr-gate` 的 docs lane 只影响测试选择，不改变 review 要求。文档改动仍可能需要独立审查，尤其是它描述当前行为、接口或流程时。

任一步失败，`pr-gate` 就是失败。修改后重新 push，新的提交会重新运行检查，旧提交上的测试结果不再对应当前改动。

### 4.5.1 `pre-merge`：当前 main 的临时合并结果

`.github/workflows/pre-merge.yml` 使用 `pull_request_target`，workflow 定义来自受信任的 `main`。它检出 PR HEAD，把当前 `origin/main` merge 到工作区，然后在临时合并结果上运行：

- `npm run check`；
- 非 docs 改动再运行 `npm run test:coverage`。

它不会把合并结果 push 回 PR 分支。测试结果由受信任的 publisher job 发布为 `pre-merge` check，summary 记录 `head`、`base`、`currentBase`、`docsOnly` 和 `result`。

测试 job 会创建临时 git 仓库并提交，而 GitHub 提供的 runner 没有全局 git identity。因此 `pre-merge-test` 显式设置 `GIT_AUTHOR_*`、`GIT_COMMITTER_*` 和 `init.defaultBranch main`，与 `CI` 的 `unit` job 保持一致；`tests/guards/pre-merge-workflow.test.mjs` 钉住这些配置，缺任一项都会让非 docs 改动的 coverage lane 在 hosted runner 上失败。

publisher job 的 display name 是 `pre-merge-publish`，不能与它发布的 `pre-merge` check 同名：`readPreMerge` 按完成时间取最新的 `pre-merge` check 并解析 summary，同名 job check 的空 summary 会让解析失败。

`pull_request_target` 的 workflow 定义来自 `main`，所以修改 `pre-merge.yml` 的 PR 无法用自己的 `pre-merge` 运行验证修复；修复合入后由下一个非 docs PR 的 coverage lane 实证。

`main` 前进后，旧 `pre-merge` 的 base 已经不是当前 main。`Policy Base` 会把旧的绿色 `gate-artifact` 写成 `pending`，并把 `gate-artifact-v2` 标成 `action_required`。维护者给 PR 加 `recheck` 标签后重新运行 `pre-merge`；通常不需要更新 PR 分支或重审。唯一例外是 gate 报 reviewed-path overlap：此时必须把当前 main 合入 PR 分支，产生新 HEAD，再对新 merge-base 做 delta review，`recheck` 本身不能解除该状态。

### 4.6 独立审查

审查在 `pr-gate` 针对当前提交通过后进行。实现者不能担任自己改动的最终审查者。项目内使用 AgentTeams 时，审查者应使用新上下文和只读方式工作；详细规则见 [agent-teams.md](agent-teams.md) 和 [code-review](../.agents/skills/code-review/SKILL.md)。

审查的范围包括**代码是否正确、失败时如何处理、状态如何变化、安全、兼容性、测试设计、断言质量和文档是否一致**。审查者不直接修改代码；发现问题时提出审查意见，由作者修复。

审查者至少要做这些事：

> - **用 `change-scope` 固定审查范围，确认 committed、staged、unstaged、untracked 四组路径；**
> - **先读需求和验收，再读代码差异、调用方和测试；**
> - **检查测试是否覆盖了 PR 声称的行为，断言是否验证外部结果，以及测试是否会在修复前失败；**
> - **核对 PR 的 `Testing`、实际测试命令、结果和 `Not run` 是否一致；**
> - **E2E 范围或版本变化时，核对 `tests/acceptance/evidence/release.json` 与当前 HEAD、catalog 和测试清单；`test:e2e:live` 的 trials 与失败轨迹进入 `release.json` 的 `live` 段，`test:e2e:bash` 不能当作发布证据；**
> - **对必要的行为变更在隔离副本中运行针对性测试；不能运行时说明这是静态审查，不能把别人的运行结果写成自己运行；**
> - **检查失败场景的测试、资源清理，以及涉及打包或加载时是否走真实启动路径；**
> - **给出 `路径:行号`、影响和修复要求；**
> - **在同一提交上给出结论。**

**GitHub 的 review 不要求审查者把所有测试不加选择地重跑一遍。审查者按 [code-review](../.agents/skills/code-review/SKILL.md) 选择最小但完整的验证：文档改动运行 `npm run check`；行为变更运行覆盖率、构建和 host smoke；交付、浏览器或 E2E 变更再核对分层覆盖率和 heavy 的 E2E 结果，并检查当前版本证据。**AgentTeams 的独立验证任务会另外运行仓库检查，见 [agent-teams.md](agent-teams.md)。

PR 创建后，交付方立即派发一个独立 review，不要等用户发现 gate 被 blocked 后再要求；新提交会让旧结论失效，必须在新 head 上重新派发 review。审查结论通过 GitHub review 评论提交，当前使用评论形式的标记，不使用 GitHub 的批准（`Approve`）：

```text
<!-- review-verdict:v2 head=<40 位提交 SHA> base=<40 位 merge-base SHA> diffSha=<64 位 diff SHA-256> verdict=pass reviewer=agentteam model=<模型名> -->
```

`reviewer` 只能是 `agentteam` 或 `human`，`model` 不能为空。v2 额外记录 review 时的 merge-base 和二进制 diff 的 SHA-256。新的单一 publisher 在 report mode 接受 v1 或 v2 marker；推荐使用 v2，因为它同时记录 base 和 diffSha。新提交会让旧结论失效；base 前进但 PR HEAD 不变时，只要 main 没有修改 PR 也修改的路径，review 仍然有效。审查循环通常控制在 2–3 轮内。

### 4.7 `gate-artifact`：commit status + 展示 check

派生 gate 在 `.github/workflows/gate-artifact-v2.yml` 中运行，从受信任的 `main` 检出脚本，不执行 PR 代码。required context 是 `gate-artifact` commit status；同一个 publisher 另发非 required 的 `gate-artifact-v2` 展示 check。transport 从 check run 改为 commit status 的原因和取舍见[决策记录](../.agents/notes/implemented/process/2026-11-19-gate-artifact-commit-status.md)。它监听 PR 更新、review 事件、`CI`/`Pre-Merge` 完成事件，以及 `Heavy Comment` 发出的 `workflow_dispatch`；因此 review 早于 CI 或 heavy 晚于 CI 都不会永久卡住。对同一个仓库的分支，`workflow_run.pull_requests` 直接给出 PR；fork PR 该字段可能为空，workflow 会用 `head_sha` 查唯一 open PR，无法唯一解析时 fail closed。当前流程默认使用同仓库的 `agent/<topic>` 分支；fork PR 需要先转成同仓库分支。

它检查：

1. 最新的有效 `review-verdict` marker 是 `pass`；更晚的 `needs_revision`、`reject` 或 `CHANGES_REQUESTED` 都会阻止；
2. marker 的 `base` 是当前 PR HEAD 和当前 main 的祖先；
3. `base..head` 的二进制 diff SHA-256 与 marker 一致；
4. `pr-gate` 在当前 PR HEAD 上成功；
5. `pre-merge` 成功，且它的 `base` 等于当前 main；
6. PR 标题符合 Conventional Commits，正文包含 `## Motivation`、`## Changes`、`## Testing`、`## Evidence`；
7. main 自 review base 以来修改的路径，与 PR 修改的路径没有重叠；有重叠时要求 delta review。

### Report / block 模式

- `MERGE_POLICY_MODE` 未设置时按 `report` 处理。
- report mode 由唯一 publisher 写 required `gate-artifact` commit status，使用 legacy 校验：当前 head 的 review marker（v1 或 v2）、`pr-gate`、当前 main 是 head 的祖先、PR metadata。
- block mode 由同一个 publisher 写同一个 required status，使用最新 review marker + v2 `base`/`diffSha` + 当前 base 的 `pre-merge` + metadata + reviewed-path overlap；latest marker 不是 `pass` 时写 `failure`。
- 两种 mode 都写非 required 的 `gate-artifact-v2` 展示 check，镜像 required 决策；report mode 同时记录 v2 would-fail 原因。`gate-artifact-v2` 永远不能加入 required checks。

publisher 在评估前先把 `gate-artifact` 写成 `pending`，再用 `success` 或 `failure` 覆盖；最终写入前会重新读取 main，若 main 已前进则写 `failure` 而不是旧 base 的 success。意外错误写 `error` 并让 job 失败。gate 决策为 blocked 时 `policy-gate` job 仍以 **success** 结束，因为 blocked 已由 required commit status 表达。status 按 context 原地覆盖，不依赖 check suite，因此不会出现“同名 check run 落在旧 suite、merge box 报 expected”的状态。

`Policy Base` 在 main push 时把旧的绿色 `gate-artifact` 写成 `pending`，把仍为绿色的 legacy `gate-artifact` check run patch 成 `action_required`，并把 `gate-artifact-v2` 标成 `action_required`，防止旧 base 上的成功被误合并。它只更新状态，不评论、不打标签、不修改 PR 分支。`gate-artifact-v2` 是非 required 展示项，可能同时存在 App token 和 job token 创建的同名 run；这不影响合并判断。

### Bootstrap（历史）

旧 `.github/workflows/gate-artifact.yml` 的保留/退役顺序和 PR #57 的失败模式记录在[旧决策记录](../.agents/notes/implemented/process/2026-11-17-pre-merge-derived-gate.md)；transport 改为 commit status 的原因记录在[新决策记录](../.agents/notes/implemented/process/2026-11-19-gate-artifact-commit-status.md)。当前配置以上面的 §4.7 为准，不要把这个小节当作当前 workflow 列表。

实现细节见 [gate-artifact-v2.yml](../.github/workflows/gate-artifact-v2.yml)、[publish-gate.mjs](../scripts/ci/publish-gate.mjs)、[base-recheck.yml](../.github/workflows/base-recheck.yml)。required context 只能有一个 success/decision writer；`base-recheck` 只写 `pending` 和 `action_required`，不写 success。

### 4.8 `main` 规则集与合并

`main` 使用名为 `main-pr-gate` 的 GitHub 分支保护规则集（ruleset）。当前设置如下：

| 设置 | 当前值 |
|---|---|
| 必须通过 PR | 是 |
| GitHub 要求的批准数 | 0 |
| 必需检查 | `pr-gate`（check run）、`gate-artifact`（commit status，GitHub Actions 来源）；`gate-artifact-v2` 是非 required 展示 check，永不加入 required checks |
| 必须解决所有 review 对话（conversation） | 是 |
| 分支必须包含最新 `main` | 否（已移除；`pre-merge` 测试当前 main 的临时合并结果） |
| 允许的合并方式 | 仅合并提交（merge commit） |
| 阻止强制推送（force push） | 是 |
| 阻止删除 `main` | 是 |
| 绕过规则的角色 | 无 |
| 自动合并 | 关闭 |
| 合并后删除来源分支 | 开启 |
| 允许更新分支 | 开启 |
| 要求线性历史 | 否 |

批准数为 0 表示 GitHub 不会用第二个账号的 `Approve` 来强制独立审查；独立审查由 `review-verdict` 和派生 gate 共同记录。默认维护者手动合并，不使用 auto-merge、merge queue 或 merge train；例外见 [AGENTS.md](../AGENTS.md)。

pre-merge 模型、required context 与 base 失效的处理见 §4.5.1 和 §4.7；`gate-artifact-v2` 不能被列为 required。

规则集不能判断测试覆盖和审查质量；审查者仍需按 §4.6 阅读 `## Testing`、`Not run`、review 内容和 heavy 结果。


## 5. Heavy 本机测试

`Heavy` workflow 在本机运行，有三个入口：同仓库 `agent/*` PR 的 CI 成功后由 `workflow_run` 自动触发；维护者给同仓库 PR 加 `heavy` label；有写权限的人手动 `workflow_dispatch`。fork PR 不进入 self-hosted job。主要步骤是：

```text
npm ci
npx playwright install chromium
npm run test:coverage          # 仅当本次运行无法复用 CI 的 unit 工件
npm run gates -- heavy --base <resolved-base>
```

workflow 从 `repo_path` 的本地仓库 clone `HEAD_SHA`，先刷新 `refs/remotes/origin/*` 并记录 main SHA；本地 checkout 不含目标 head 时，按 SHA 从真实 origin fetch 后 checkout `FETCH_HEAD`（KI-88）。base 解析为一个固定 SHA 并贯穿 identity、layered 与 publisher；可信脚本从导出的 `origin/main` 执行，PR checkout 只跑测试和提供 git 数据。详见 [heavy-run.md](./heavy-run.md)。

每条命令的退出码写入临时 JSONL；publisher 重算 `base..HEAD` 的 gate artifact、比对运行前身份、读取当前 `main`，写出 gitignored 的 `heavy-result.json`，发布 `heavy-gate` status 与 `heavy-gate-result` check（字段见 [heavy-run.md](./heavy-run.md)）。脏工作区、head/diff 不匹配、base 不是 head 祖先、阻塞命令缺失或失败都是 failure；host-bash 失败只记录；docs-only 在安装依赖前结束。

`gate-artifact` 在非 docs、非 core-only PR 上读取同一 head 的 `heavy-gate` success 和 `heavy-gate-result` summary，校验 base 同时是 head 与 current main 的祖先、diff SHA 匹配、worktree clean、blocking 命令全绿。docs-only 与 core-only PR 豁免 heavy。`Heavy Comment` 在发布摘要后用 `workflow_dispatch` 触发 `Policy V2`，避免 CI 先完成、heavy 后完成造成永久 blocked。ruleset 仍只要求 `gate-artifact`，不直接要求 `heavy-gate`。

**风险分层。** [classify-change.mjs](../scripts/ci/classify-change.mjs) 输出 `docsOnly` 与 `coreOnly`；core-only 只允许 `src/domains/**`、`src/store/**`、`tests/domains/**`、`tests/store/**`、`docs/**`、`README.md`、`.agents/**`，且不含 `package.json`、`package-lock.json`、`cordis.patch.yml`；空 diff 与宿主接线路径都不是 core-only。block mode 对 docs-only 与 core-only 都不要求 `heavy-gate`（core-only 仍可被 label 或 dispatch 触发），分类失败即阻塞。

**每晚与发布。** [heavy-nightly.yml](../.github/workflows/heavy-nightly.yml) 每日 09:27 UTC 在 `main` 跑 `npm run gates -- heavy --base origin/main`，失败创建或更新 `heavy-nightly` issue，恢复后评论并关闭。[release.yml](../.github/workflows/release.yml) 要求发布 HEAD 的最新 `heavy-gate` 状态为 `success`，否则失败；nightly 未覆盖该提交时先手动 dispatch `Heavy`。

`Heavy Comment` 是独立 workflow，在 `Heavy` 完成后从受信任的 `main` 运行 `resolve-heavy-pr.mjs` 与 `publish-heavy-comment.mjs`，只持有 `pull-requests: write` 和 `actions: write`，不执行 PR 代码。自动 Heavy 的 `workflow_run.head_sha` 是默认分支而不是 PR head，解析出的测试 head 与 PR 号同时用于读取 heavy status/check 和触发 `Policy V2`；两条评论（`<!-- heavy-gate-summary -->` 与 `<!-- coverage-gap-report -->`）只做审计，不参与 gate。详见 [heavy-run.md](./heavy-run.md)。

`heavy-gate` 覆盖上述宿主通道，`coverage:gaps` 只记录不参与判定；它不运行 `pr-gate`、不审查代码。需要本机 DSH、Chromium 或 bash sandbox 才能发现的问题，只能由 heavy 或等价真实环境提供证据。

审查者引用 heavy 结果时，要核对 status 绑定的 head、base、current main、diff、命令退出码和日志；不能引用在 `main`、其他提交或另一个 diff 上的结果。触发、观察和回滚步骤见 [heavy-run.md](./heavy-run.md)。

## 6. 合并前检查清单

- [ ] PR 指向 `main`，标题符合 Conventional Commits。
- [ ] 正文包含 `## Motivation`、`## Changes`、`## Testing`、`## Evidence`。
- [ ] `## Testing` 记录了实际运行的测试命令和结果，`Not run` 写明了未运行项和原因。
- [ ] `pr-gate` 在 PR 当前提交上成功，失败项已经修复，而不是被跳过。
- [ ] 审查者检查了测试设计、断言和证据，而不只是看 `pr-gate` 是否通过。
- [ ] 独立审查在同一个提交上给出 `review-verdict:v2 verdict=pass`。
- [ ] `pre-merge` 在当前 main 上成功；main 前进后已经重新运行 `recheck`。
- [ ] required `gate-artifact` 成功；`gate-artifact-v2` 是非 required 展示 check，不作为合并条件。
- [ ] 所有 review 对话（conversation）已解决。
- [ ] `pre-merge` 的 base 等于当前 main；ruleset 不再要求分支包含 `origin/main`。
- [ ] heavy 检查已在该提交上运行，或在 `Not run` 中写明原因。
- [ ] E2E 范围或版本变化时，`npm run test:e2e` 已通过，`tests/acceptance/evidence/release.json` 对应当前提交；录制后只有 evidence-only 路径变化时不需要重录；`test:e2e:live` 是固定评测，host-bash 未当作发布证据；`npm run verify:release` 的 blocker 已逐条解释。
- [ ] 默认由维护者核对后手动合并，不使用 auto-merge、merge queue 或 merge train；例外见 [AGENTS.md](../AGENTS.md)。

## 7. 合并之后与发布

合并后，`main` 得到一个 merge commit，来源分支自动删除。`Policy Base` 会在 main push 时使其他 PR 的旧派生 gate 失效；`pre-merge` 负责重新验证当前 main 的临时合并结果。合并后仍没有单独的自动测试或审查 workflow，因此合并后的真实结果不等于 PR 阶段的临时合并结果。

合并到 `main` 不等于发布。仓库的 [release.yml](../.github/workflows/release.yml) 在推送与 `package.json` 版本匹配的 `v*` tag 时发布 npm 包并附上 GitHub Release tarball；`v0.2.0` 已作为内部测试版发布，`v0.2.1` 计划在包名迁移合并后发布。发布仍由 tag 独立触发，不随合并发生；发布 HEAD 的 `heavy-gate` 要求见 §5「每晚与发布」。

发布前需要当前 HEAD 的 `release.json`：`evidence:record` 在干净工作区生成，`verify:evidence` 校验 freshness，`verify:release` 在 publish 前按 severity 与 lane 判定。

手工复现 tarball 时按 [README.md](../README.md) 执行 `npm run build` 和 `npm pack`。

## 8. 失败后从哪里继续

图 4 展示常见状态和返回位置；图中只画默认人工路径，授权例外见 [AGENTS.md](../AGENTS.md)。

```mermaid
stateDiagram-v2
  state "本地测试、修改与证据" as Local
  state "pr-gate" as PRGate
  state "pre-merge" as PreMerge
  state "独立审查" as Review
  state "派生 gate" as Gate
  state "可以合并" as Ready
  state "已合并" as Merged

  [*] --> Local
  Local --> PRGate: push 并创建 PR
  Local --> PreMerge: push 并创建 PR
  PRGate --> Local: pr-gate 失败
  PreMerge --> Local: 冲突或测试失败
  PRGate --> Review: pr-gate 通过
  PreMerge --> Review: pre-merge 通过
  Review --> Local: 代码或测试审查意见
  Review --> Gate: review-verdict:v2 pass
  Gate --> Local: 新提交或 review 失效
  Gate --> Ready: gate-artifact 通过
  Ready --> Local: main 前进，旧 pre-merge 过期
  Ready --> Merged: 默认人工 merge
  Merged --> [*]
```

| 情况 | 结果 | 下一步 |
|---|---|---|
| 本地测试失败 | 没有新的本地测试证据 | 修复后重新运行受影响测试 |
| `pr-gate` 失败 | 当前提交不能合并 | 修复并 push；新提交重新运行 |
| 审查发现测试不足或断言不验证行为 | 没有通过的 review 标记 | 补测试或改断言，重新运行 `pr-gate` 后再审查 |
| 审查结论为 `needs_revision` 或 `reject` | 没有通过的 review 标记 | 按审查意见修复，再审查 |
| PR 描述中的测试结果与日志不一致 | 派生 gate 不会自动发现 | 重新运行命令，修正 `Testing`、`Evidence` 或 `Not run`，再审查 |
| 审查者没有运行测试却给出 pass | 派生 gate 仍可能通过 | 这是审查质量问题；维护者要读 review 内容，必要时要求重新审查 |
| `pr-gate` 还没通过就提交 review | required `gate-artifact` 先报 waiting，CI 完成后自动重算 | 不需要重新提交 review；等 CI 完成后看 gate 结果 |
| 审查后又 push 新提交 | 旧 review v2 不再对应当前提交 | 重新运行 `pr-gate`，重新审查 |
| `main` 前进 | PR HEAD 不变；旧 `pre-merge` 的 base 过期 | 加 `recheck` 标签重跑 `pre-merge`；通常不需要更新分支或重审 |
| 有未解决的 review 对话（conversation） | 合并被阻止 | 解决对话并确认结果 |
| heavy 没运行 | 没有本机测试证据 | 在需要的提交上运行，或在 PR 写 `Not run` |
| `npm run test:e2e` 失败 | E2E 范围没有通过 | 修复后重新运行；从干净工作区重新录制证据 |
| `npm run test:e2e:bash` 失败 | host-bash 观测没有通过，但不等于 keyless E2E 没有通过 | 记录为观测结果；修复环境或代码后重跑；不要把它当成 keyless E2E 证据 |
| 发布证据与当前清单或提交不一致 | `npm run check` 校验结构，`npm run verify:evidence` 校验 freshness | 在最终 HEAD 重新运行 `npm run evidence:record`，确认证据对应干净提交 |
| 直接推送、强制推送或删除 `main` | 规则集拒绝 | 改用 PR 流程 |

## 9. 当前流程的优点

1. **Review 和集成测试分开。** `review-verdict:v2` 绑定作者 HEAD 和 diff；`pre-merge` 绑定当前 main 的临时合并结果。base 前进不会自动让 review 失效。
2. **测试分层清楚。** 作者在本地运行受影响测试，`pr-gate` 在 GitHub 上运行 docs 或 coverage lane，heavy 本机测试补充真实环境、真实浏览器、keyless E2E 和 host-bash。
3. **审查范围包含测试本身。** 审查者不只看实现，还检查测试设计、断言、失败场景测试和 `Not run`，因此可以发现“代码能跑但测试没有验证目标行为”的问题。
4. **`main` 不靠人工记忆保护。** 直接推送、强制推送、删除分支、未通过测试、未解决对话和旧 base gate 都会被规则集或派生 gate 阻止。
5. **GitHub 上的基础测试可重复。** Node 版本来自 `.node-version`，依赖使用 `npm ci`，GitHub Actions 固定到具体版本，`pr-gate` 只读仓库内容且不使用 secret。
6. **合并决定权与授权例外。** 默认由维护者核对测试证据后合并，GitHub 自动合并、merge queue 和 merge train 仍然关闭；`agent/redesign-*` 的授权例外见 [AGENTS.md](../AGENTS.md)。
7. **文档改动有单独测试范围。** docs-only 只跑 `npm run check`，不再重复执行全部测试；review 仍然存在。
8. **E2E 证据绑定版本和运行时变更。** `npm run verify:evidence` 会拒绝版本不符、场景缺失或录制后运行时文件变化的证据；`docs/**` 不触发重录。
9. **合并后自动清理来源分支。** 减少遗留分支，规则集同时阻止删除 `main`。

## 10. 可能存在的挑战

下表只列默认人工路径的挑战；`agent/redesign-*` 的授权例外见 [AGENTS.md](../AGENTS.md)。

| 挑战 | 当前影响 | 可以做的处理 |
|---|---|---|
| 批准数为 0，独立审查是程序性要求 | gate 只校验 marker、提交、diff 和检查状态，不能证明审查独立 | 实现者不担任终审；审查用新上下文、只读方式；维护者合并前读 review |
| `pr-gate` 只运行 docs、coverage 与 `invariant-delta` | 类型检查、构建、host smoke、browser、分层覆盖率由 heavy 补充 | 同仓库 agent PR 自动触发；核对 head-bound status；`Not run` 写原因 |
| 测试通过不等于行为被覆盖 | 行覆盖率可以通过，但断言只查实现细节 | 审查者检查测试是否在修复前失败、是否验证外部结果 |
| `review-verdict` 没有测试记录字段 | gate 无法判断审查者是否运行过测试 | 审查正文写实际命令与结论；高风险改动用 AgentTeams 独立验证 |
| PR 正文校验只检查四个一级标题 | `Testing`/`Evidence` 可能与当前提交不一致 | 审查者对照命令和日志；维护者合并前阅读 |
| `heavy-gate` 不是 ruleset required context | 它是 `gate-artifact` 的输入；runner 离线会让非 docs、非 core-only PR blocked | 核对 head-bound 身份；不要加进 ruleset |
| E2E 不在 GitHub 托管运行 | `pr-gate` 只读清单与证据结构；heavy 在本机运行 | heavy 自动跑 keyless E2E；发布前重录证据；审查者核对 |
| 发布证据绑定运行时变更 | 证据后改运行时文件会让 `verify:evidence` 失败 | 证据录制放最后；不要手工改证据头 |
| host-bash 依赖本机沙箱 | 只作观测，不能替代 keyless E2E | 写明观测结果或 `Not run` |
| 本地与 CI 环境不同 | 本地通过可能在托管环境失败，或反之 | 以 `pr-gate` 为 GitHub 结果；真实 host/浏览器用 heavy |
| PR 测试证据会过期 | 旧 `Testing`、`change-scope`、`gate-artifact` 不能续用 | 最后修改后重跑并更新 PR |

## 11. 如何核对和维护

本文只记录当前状态，GitHub 上的实际设置仍以远端页面为准。核对时按下面顺序看：

1. workflow 和命令：`.github/workflows/`、[tools/workflow.json](../tools/workflow.json)；
2. review 和 PR 校验：`.github/workflows/gate-artifact-v2.yml`、`.github/workflows/pre-merge.yml`、`.github/workflows/base-recheck.yml`、[review-verdict.mjs](../scripts/ci/review-verdict.mjs)、[publish-gate.mjs](../scripts/ci/publish-gate.mjs)、[pr-metadata.mjs](../scripts/ci/pr-metadata.mjs)；
3. heavy 本机测试：`.github/workflows/heavy.yml`、[heavy-run.md](./heavy-run.md)；
4. E2E 和 host-bash：`tests/e2e/manifest.json`、`tests/e2e/scenarios/topic-bash.mjs`、`tests/acceptance/evidence/release.json`、[package.json](../package.json)、[testing.md](testing.md)；
5. GitHub 远端设置：仓库 Settings → Rules → `main-pr-gate`；
6. 测试策略和审查规则：[testing.md](testing.md)、[agent-teams.md](agent-teams.md)、[code-review](../.agents/skills/code-review/SKILL.md)。

workflow、脚本或 ruleset 改动后，同步更新本文，并按 [tools/workflow.json](../tools/workflow.json) 运行对应检查；只改文档时至少运行 `npm run check`。测试分层或审查要求变化时，先更新 [testing.md](testing.md) 或 [code-review](../.agents/skills/code-review/SKILL.md)，再同步本文。如果新流程引入了新的文档页面，还要在 [docs/README.md](README.md)、[tools/kinds.json](../tools/kinds.json) 和 [tools/publish.json](../tools/publish.json) 中登记。

## 12. 事实来源

| 事实 | 来源 |
|---|---|
| PR 基础检查 | [.github/workflows/ci.yml](../.github/workflows/ci.yml) |
| 合并结果检查 | [.github/workflows/pre-merge.yml](../.github/workflows/pre-merge.yml)、[publish-pre-merge.mjs](../scripts/ci/publish-pre-merge.mjs) |
| 派生 gate 和 base stale | [.github/workflows/gate-artifact-v2.yml](../.github/workflows/gate-artifact-v2.yml)、[.github/workflows/base-recheck.yml](../.github/workflows/base-recheck.yml)、[publish-gate.mjs](../scripts/ci/publish-gate.mjs)、[review-verdict.mjs](../scripts/ci/review-verdict.mjs) |
| PR 标题和正文结构 | [pr-metadata.mjs](../scripts/ci/pr-metadata.mjs)、[pr-description](../.agents/skills/pr-description/SKILL.md) |
| 本地证据记录 | [gate-artifact.mjs](../scripts/review/gate-artifact.mjs)、[change-scope.mjs](../scripts/review/change-scope.mjs) |
| heavy 本机测试 | [.github/workflows/heavy.yml](../.github/workflows/heavy.yml)、[heavy-run.md](./heavy-run.md) |
| heavy 每晚兜底与发布要求 | [heavy-nightly.yml](../.github/workflows/heavy-nightly.yml)、[release.yml](../.github/workflows/release.yml) |
| heavy 审计评论 | [.github/workflows/heavy-comment.yml](../.github/workflows/heavy-comment.yml)、[resolve-heavy-pr.mjs](../scripts/ci/resolve-heavy-pr.mjs)、[publish-heavy-comment.mjs](../scripts/ci/publish-heavy-comment.mjs)、[heavy-run.md](./heavy-run.md) |
| 版本化 E2E 和 host-bash | [.github/workflows/heavy.yml](../.github/workflows/heavy.yml)、[tests/e2e/manifest.json](../tests/e2e/manifest.json)、`tests/e2e/scenarios/topic-bash.mjs`、`tests/acceptance/evidence/release.json`、[package.json](../package.json)、[testing.md](testing.md) |
| 测试分层和命令 | [testing.md](testing.md) |
| 审查流程和独立审查 | [agent-teams.md](agent-teams.md)、[code-review](../.agents/skills/code-review/SKILL.md) |
| 分支到合并的设计背景 | [pr-gate-flow.md](./plan/v0.2/design/github-flow/pr-gate-flow.md) |
| 合并和发布设置 | GitHub 仓库的 Rules、General 和 Actions 页面；[README.md](../README.md) 的安装与构建说明 |
