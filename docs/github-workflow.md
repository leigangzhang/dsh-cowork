# GitHub 协作流程

本文说明一次改动如何从本地分支进入 `main`：为什么当前流程这样设计，以及测试、审查、证据检查和合并分别在什么时候发生、覆盖什么范围。默认人工合并；会话可合并的两种情形见 [dispatcher-sessions](../.agents/skills/dispatcher-sessions/SKILL.md#review-and-merge)。PR（Pull Request，拉取请求）是这里的合并入口。

本文只讲代码如何通过 GitHub 进入 `main`。插件内部的 topic、work item 与 review request 如何协作，见 [subsystems/routing.md](subsystems/routing.md)；测试命令和证据选择见 [testing.md](testing.md)；heavy 本机运行的端到端说明见 [heavy-run.md](heavy-run.md)；各 workflow、六个 job 与跳过规则的速查索引见 [development.md](development.md#github-actions-与-ci)。

## 1. 问题描述

一次改动从本地提交进入 `main`，需要同时回答四个问题：

1. 哪些测试和检查必须通过，而且必须针对同一个提交？
2. 谁审查代码和测试，怎样证明结论没有过期？
3. 哪个动作真正允许合并，失败后应该回到哪一步？
4. 哪些测试当前没有自动执行，PR 中怎样如实说明？

测试和审查不是同一件事。测试回答“某条命令是否在当前提交上实际运行并通过”；审查回答“代码、测试设计和证据是否足以支持合并”。两者都要在当前提交上成立，不能互相替代。

当前流程把自动检查收敛到 [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) 的六个 job，并以唯一 required check `pr-gate`（显示名 `Require all checks to pass`）表达自动部分的结果；独立审查和合并决定仍由人负责，不编码成 CI 输入。早期流程曾把 `pre-merge`、`gate-artifact`、`review-verdict` 驱动的派生检查、Report/block 双模式和 Bootstrap 拆成多个 workflow 与 commit status；它们解决了当时的问题，也让审查、状态和基础检查互相耦合。PR #202 将它们收敛为单一 `ci.yml` 流程，旧机制只在 3.4 的演变说明中一笔带过。

## 2. 适用范围与当前状态

| 项目 | 当前值 |
|---|---|
| 仓库与默认分支 | `leigangzhang/dsh-cowork`，`main` |
| 分支约定 | 一个工作流使用一个 `agent/<topic>` 分支；Plan 用 `plan/<KEY>-<slug>`，Task 用 `task/<KEY>-<n>-<slug>`，见 4.1；GitHub 不强制分支名 |
| 合并方式 | 默认人工 merge commit；会话可合并的两种情形见 [dispatcher-sessions](../.agents/skills/dispatcher-sessions/SKILL.md#review-and-merge)；不使用 merge queue 或 merge train |
| 合并前必需检查 | 当前 `main` ruleset 只要求 `pr-gate` 的显示名 `Require all checks to pass`；它由 [require-jobs.mjs](../scripts/ci/require-jobs.mjs) 汇总 `scope`、`static`、`unit`、`heavy` |
| GitHub 自动测试 | 指向 `main` 或 `plan/**` 的 PR 触发 `ci.yml`：`scope` 分类路径，`static` 跑静态 gate，`unit` 跑 unit 覆盖率、`code-health` 与 `dev:fallow-health`，`heavy` 在需要的同仓库 PR 上跑本机宿主通道；PR 的六个 job 详情见 [development.md](development.md#github-actions-与-ci) |
| 合并结果测试 | 所有 PR job 检出同一个合并提交 `refs/pull/N/merge`（`github.sha`）；`HEAD^1` 是当时 base，`HEAD^2` 是 PR head，不再单独运行 `pre-merge` |
| Base 前进 | 默认不因 base 前进更新 PR 分支，重叠时按 [dispatcher-sessions 基线同步](../.agents/skills/dispatcher-sessions/SKILL.md#baseline-sync-and-delta-review) 处理；只有 push 到 `main` 才由 `base-recheck` 给打开的非草稿 PR 摘挂 `recheck` 标签（PAT），触发新合并提交上的完整重跑。Plan 分支前进不会触发重跑；指向该分支的 PR 合并前由维护者手动摘下再挂上 `recheck` 标签，并确认新合并提交上的 `pr-gate` 成功 |
| 本机扩展测试 | 同仓库 PR 在 `scope` 判定 `heavy_run=true` 时进入 `[self-hosted, heavy]`；fork 不进入 heavy（见 [heavy-run.md](heavy-run.md)）；每夜另有 Heavy Nightly 在 `main` 上兜底 |
| 发布证据 | `npm run evidence:record` 在干净工作区生成 `tests/acceptance/evidence/release.json`；`evidence-verify` gate 跑 `evidence:verify` 校验 freshness；`release-verify` gate 在发布前按 severity 与 lane 判定 |
| 代码审查 | 推送后立即派发独立审查，与 CI 并行。审查结论写在 PR review 评论里，适用条件见 [合并核对](../.agents/skills/dispatcher-sessions/references/review-and-merge.md#merge-handoff)。`review-verdict:v2` 是本地记录 |
| 自动发布 | 无；推送与 `package.json` 版本匹配的 `v*` tag 触发 [release.yml](../.github/workflows/release.yml)：校验提交在 main、来自合并且 PR head 必需检查成功、main push CI 无失败、Heavy Nightly 成功，只跑 `gates release` 后发布。本地 `npm publish` 被 `prepublishOnly` 拒绝；`workflow_dispatch` 的 `dry_run` 默认 true 可演练不发布 |

当前设置以仓库 workflow、脚本和 `main` ruleset 页面为准；本文不把某个提交的 run id 当作长期事实。

## 3. 总流程概览

图 1 只画默认人工路径；会话可合并的两种情形见 [dispatcher-sessions](../.agents/skills/dispatcher-sessions/SKILL.md#review-and-merge)。失败时通常回到提交，而不是直接改 `main`。

```mermaid
flowchart TD
  A["确认需求、范围和 main 基线"] --> B["建立 agent/topic 分支"]
  B --> C["小步提交，使用 Conventional Commits"]
  C --> D["本地检查与证据：change-scope、gate-artifact、受影响测试"]
  D --> E{"本地检查通过？"}
  E -- 否 --> C
  E -- 是 --> F["push 分支并创建 PR"]
  F --> G["ci.yml 合并提交<br/>scope → static → unit / heavy"]
  F --> H["push: main 时 base-recheck<br/>给其他 PR 摘挂 recheck"]
  G --> I{"pr-gate 通过？"}
  I -- 否 --> C
  I -- 是 --> L
  F --> J["立即请求独立审查"]
  J --> K{"满足审查条件且无未解决 P0/P1？"}
  K -- 否 --> C
  K -- 是 --> L{"维护者确认当前 pr-gate 已通过<br/>且满足审查与 ruleset 条件"}
  L -- 否 --> C
  L -- 是 --> M["默认人工 merge commit"]
  M --> N["main 增加合并提交，来源分支自动删除"]
  H -. 新合并提交重跑 .-> G
  G -. heavy 需要本机环境时 .-> O["self-hosted heavy<br/>宿主、浏览器、分层覆盖率、keyless E2E"]
  O -. 只写 heavy-result artifact .-> G
```

图 1 中，推送后立即派发独立审查，与 CI 并行。维护者合并前同时核对当前 `pr-gate` 和 [审查条件](../.agents/skills/dispatcher-sessions/references/review-and-merge.md#merge-handoff)。heavy 通过 artifact 和日志提供结果。

### 3.1 自动检查与展示

| 层次 | 在哪里发生 | 回答的问题 | 记录 |
|---|---|---|---|
| 本地 | 作者从 `change-scope` 选择受影响证据并运行命令 | 本机当前改动是否通过 | PR 的 `Testing`、`Evidence`、`Not run` |
| CI 托管检查 | [ci.yml](../.github/workflows/ci.yml) 的 `scope`、`static`、`unit`、`pr-gate` | 合并提交上的静态检查、覆盖率、code-health 与是否满足必需 job | 运行日志、job summary、`pr-gate` check |
| 本机 heavy | [ci.yml](../.github/workflows/ci.yml) 的 `heavy` job，`[self-hosted, heavy]` | 真实宿主、浏览器、分层覆盖率和 keyless E2E | `heavy-result` artifact、日志；见 [heavy-run.md](heavy-run.md) |
| 每晚兜底 | [heavy-nightly.yml](../.github/workflows/heavy-nightly.yml)、[mutation-nightly.yml](../.github/workflows/mutation-nightly.yml) | `main` 上的 nightly 聚合（含 `test-unit` 与 `visual`）、宿主矩阵与完整变异测试 | Heavy Nightly issue、`baseline/mutation`、nightly run |
| 每晚兜底（已暂停） | [live.yml](../.github/workflows/live.yml)：live 已暂停（GitHub 手动停用：`gh workflow disable live.yml`）；触发条件保留不动，重新启用前先完成重新设计 | — | — |
| 独立审查 | 审查者在 PR 当前提交上阅读差异、测试和证据 | 代码、测试设计和证据是否足以合并 | PR review 评论；可选的本地 `review-verdict` 标记 |
| 合并与发布 | 维护者按 ruleset 手动合并；`v*` tag（或 `dry_run` dispatch）触发 [release.yml](../.github/workflows/release.yml) | 是否允许合并、是否允许发布 | merge commit、GitHub Release、npm 包、发布证据 |

`scope`、`static`、`unit`、`heavy` 各自只做一件事，并在 job summary 中写出自己的结论；需要逐项信息和跳过规则时查 [development.md](development.md#github-actions-与-ci)。

### 3.2 一次改动的时序

图 2 展示推送后并行启动的 CI 和独立审查。合并前须确认当前合并提交的 `pr-gate` 通过。`main` 前进时，`base-recheck` 会重新检查其他 PR。

```mermaid
sequenceDiagram
  autonumber
  participant A as 作者
  participant G as GitHub 分支与 PR
  participant C as ci.yml
  participant H as heavy（self-hosted）
  participant R as 独立审查者
  participant M as 维护者

  A->>G: push agent/topic，创建 PR
  A->>G: 写 PR 描述：Motivation / Changes / Testing / Evidence / AI usage
  par CI
    G->>C: pull_request / 新增标签，检出合并提交
    C->>C: scope 分类；static；unit 覆盖率 + code-health
    opt scope 判定 heavy_run=true
      C->>H: 下载同 run test-unit，准备 heavy
      H->>H: 宿主 smoke、browser/layered、keyless E2E
      H-->>G: 上传 heavy-result artifact
    end
    C->>C: pr-gate 校验 scope / static / unit / heavy
    C-->>A: 失败时返回日志和 job summary
  and 独立审查
    A->>R: 推送并创建 PR 后立即请求审查
    R->>R: 核对当前 PR head 的差异、测试设计和可用证据
    R->>G: 在 PR review 评论中给出结论
  end
  opt 版本或 E2E 范围变化
    A->>G: 干净工作区重录 release.json
  end
  M->>G: 确认 pr-gate 通过并核对审查结论后手动 merge commit
  G->>C: push: main 触发 base-recheck，其他 PR 重挂 recheck
```

### 3.3 测试和审查的分工

测试和审查回答不同问题，不能互相替代：

- 测试：某条命令是否在当前提交上实际运行，结果是什么。
- 审查：代码、测试设计和证据是否足以支持合并；断言是否验证外部结果；`Not run` 是否如实。

图 3 展示作者、GitHub 托管检查、本机 heavy、独立审查、`pr-gate` 与发布证据之间的关系。

```mermaid
flowchart LR
  subgraph AUTH[作者]
    A["按改动范围选择测试"]
    B["记录实际命令、结果和 Not run"]
  end
  subgraph HOST[GitHub 托管检查]
    S["scope<br/>路径分类与跳过条件"]
    ST["static<br/>静态 gate"]
    U["unit<br/>覆盖率 + code-health"]
  end
  subgraph LOCAL[本机 heavy]
    H["heavy<br/>同仓库、heavy_run"]
    L["发布证据<br/>npm run evidence:record"]
  end
  subgraph REVIEW[独立审查]
    D["读需求、差异和测试设计"]
    E["核对断言与证据，必要时复跑"]
    F["给出审查结论"]
  end
  P["pr-gate<br/>唯一 required"]
  M["维护者核对后合并"]
  A --> B
  B --> S
  B --> ST
  B --> U
  A -. 需要真实环境 .-> H
  S --> P
  ST --> P
  U --> P
  H --> P
  H -. heavy 结果 .-> D
  L -. 发布证据 .-> D
  P --> D
  D --> E --> F
  P --> M
  F --> M
```

注：默认路径；会话可合并的两种情形见 [dispatcher-sessions](../.agents/skills/dispatcher-sessions/SKILL.md#review-and-merge)。合并需要两者都成立：`pr-gate` 由 ruleset 强制，审查由维护者核对。

| 环节 | 测试行为 | 审查行为 | 记录位置 | 是否自动强制 |
|---|---|---|---|---|
| 本地 | 作者按改动范围运行命令 | 作者自查，不是独立审查 | PR 的 `Testing`、`Evidence`、`Not run` | 否 |
| `ci.yml` | `scope` 分类，`static` 静态 gate，`unit` 覆盖率与 code-health | 不审查代码质量 | check run、日志、job summary | 由 `pr-gate` 汇总 |
| `heavy` | 真实宿主、浏览器、分层覆盖率、keyless E2E | 不审查代码 | `heavy-result` artifact、日志 | 不单独 required；通过 `pr-gate` 的 need 判定 |
| 独立审查 | 审查者按范围复跑针对性检查；不能运行时声明静态审查 | 给出通过或需要修改的结论；实现者不能担任终审 | PR review 评论；可选本地 marker | 否，由维护者核对 |
| 合并 | 不运行测试 | 维护者核对审查、检查与规则 | merge commit | 是（ruleset 只要求 `pr-gate`） |
| 发布 | 发布 head 前置校验（main、合并 PR head 必需检查、main push CI、Heavy Nightly）与 `gates release` | 维护者核对发布证据 | `release.json`、release run | tag 触发的 release workflow |

审查者不需要不加选择地重跑所有 CI 命令，而要按改动范围选择针对性验证。重点是确认测试是否覆盖了 PR 声称的行为、断言是否验证外部结果、`Not run` 是否写明，以及测试结果是否属于当前提交。`review-verdict:v2` 标记只记录审查身份、提交和结论，不记录测试命令；测试行为仍要看 PR 描述、review 内容和运行日志。

### 3.4 设计论证：为什么改成现在这样

- **一个 `ci.yml`、六个 job、唯一 required `pr-gate`。** PR 的所有自动检查在同一个合并提交上运行，`scope`、`static`、`unit`、`heavy` 各自报告结果，`pr-gate` 只做聚合。以前的基础检查、合并结果检查、派生 gate、评论和 review 状态分散在多个 workflow 与 job 里，需要同步 `pre-merge`、`gate-artifact`、`review-verdict`、Report/block 和 Bootstrap；PR #202 移除旧的 `pre-merge`、`gate-artifact`/`gate-artifact-v2` 派生 gate、Policy V2 的 Report/block 双模式、Bootstrap 和由 `review-verdict` 驱动的派生检查，它们不再作为 CI 必需检查；`scripts/review/gate-artifact.mjs` 与 `npm run dev:gate-artifact` 仍保留为本地身份记录和 review marker 工具。代价是 PR 修改 `.github/workflows/ci.yml` 会改变自己运行的检查，因此 `.github/**` 始终人工审查和合并。
- **skipped 由 `scope` 统一判定（依赖失败导致的跳过除外）。** 哪些改动需要 `unit`、哪些需要 `heavy`、同仓库自动路径是否运行，由 [classify-change.mjs](../scripts/ci/classify-change.mjs) 用两点 `git diff <base> HEAD`（`HEAD` 为合并提交，`base` 为 `HEAD^1`，不依赖 merge base）比较路径，再结合目标分支 `base_ref`、来源分支 `head_ref`、仓库身份、标签和自动开关决定。其他 job 不再重复分类；`pr-gate` 只接受成功或 `scope` 明确允许的 skipped，避免同一规则在多个 job 中漂移。`heavy` 的 `needs` 还包含 `static`、`unit`：任一失败时 GitHub 自动跳过 `heavy`，这不是 `scope` 放宽，`pr-gate` 仍因 `static`/`unit` 失败而失败。
- **base 前进用 `base-recheck` 重挂 `recheck`（PAT）。** PR 检查的是合并提交，当前 `main` 前进后合并结果会变化，旧运行不再代表新的合并结果。仓库不因 base 前进自动更新 PR 分支；`push: main` 由 [base-recheck.mjs](../scripts/ci/base-recheck.mjs) 给每个打开的非草稿 PR 先摘再挂 `recheck` 标签，触发一次新合并提交上的完整重跑。`GITHUB_TOKEN` 打的标签不会触发 workflow，所以这一步使用 `secrets.RECHECK_LABEL_TOKEN`（PAT）。Plan 分支前进不触发自动重跑，指向该分支的 PR 合并前手动摘下再挂上 `recheck` 标签。目标分支前进触及已审路径或产生冲突时的分支合并与后续评审按 [dispatcher-sessions 基线同步](../.agents/skills/dispatcher-sessions/SKILL.md#baseline-sync-and-delta-review) 处理，不在此重述。
- **review 不再是 CI 输入。** CI 汇总自动检查。独立审查者在 PR 下发布结论，维护者按 [合并条件](../.agents/skills/dispatcher-sessions/references/review-and-merge.md#merge-handoff) 核对审查、未解决的讨论和 finding 去向。新 head 默认需要新结论，例外按 [复审规则](../.agents/skills/dispatcher-sessions/references/review-and-merge.md#review-rounds-and-fixes) 处理。目标分支前进见 [基线同步](../.agents/skills/dispatcher-sessions/SKILL.md#baseline-sync-and-delta-review)。
- **每台机器各一个 heavy runner。** 两台机器各有一个 `[self-hosted, heavy]` runner 和一个 `[self-hosted, mutation]` runner（mac-mini 的 mutation runner 带 `mutation-hub`）。macbook 掉线时，新任务会落到 mac-mini 的匹配 runner；heavy 跑到一半掉线可以在该 run 重跑一次。`release.json` 只由本地 `gates record` 写入。
- **heavy 放在同一 `ci.yml`，但只在同仓库可信协作者的分支上执行。** heavy 的 self-hosted runner 会运行 PR 合并提交里的代码和 `scripts/ci/*.mjs`，信任边界与成本取舍见 [heavy-run.md](heavy-run.md#3-触发条件与信任边界)。
- **保留的边界。** GitHub 托管 runner 负责可复现、无 secret 的基础检查；heavy 补充真实宿主、浏览器和 E2E；独立审查检查测试是否真的验证了行为；维护者负责最终合并。任何一层都不能替代另一层。

## 4. 分阶段流程

### 4.1 准备分支

普通工作流从当前 `main` 建立 `agent/<topic>` 分支；一个已授权工作流使用一个分支，不按提交或审查轮次重复开分支。Plan 分支模型是例外：每个 Plan 一个 `plan/<KEY>-<slug>` 分支，从 `main` 切出；每个 Task 一个 `task/<KEY>-<n>-<slug>` 分支，从所属 Plan 分支切出，Task PR 的 base 是该 Plan 分支；Plan 完成后用一个集成 PR 合进 `main`。同步 `main` 用 merge，不 rebase，按 [dispatcher-sessions 基线同步](../.agents/skills/dispatcher-sessions/SKILL.md#baseline-sync-and-delta-review) 处理；`sync/*` 分支把 `main` 合并进所属 Plan 分支，`snapshot/*` 分支只改该 Plan 的 `.plan/<KEY>.lock.json`。`check-plan-check` gate 校验受管 PR 的分支方向与快照规则（Task PR 还校验目标 Task 的 Finish、除 finish 外与 base 的快照差异、改动路径约束、高敏感路径批准、验收标准与 skill 引用的命令/测试存在、naming 维度只改名；Plan 集成 PR 校验全部 Task 完成、改动路径由 Task 覆盖、高敏感改动有已批准 Task、验收与 skill 引用存在，main 上同 KEY 旧快照只警告；Task PR 与集成 PR 改到热点文件时要求覆盖它的 Task 在 scope 里精确写明并对其他 Plan 的覆盖给警告，同步 PR 不适用；`sync/*` 校验带入 main 新提交且不改自己的快照和其他 `.plan` 路径，并给自动合并结果对照提示；受管 PR 的路径须为合法 UTF-8）；pre-push 对 `task/*`/`sync/*`/`snapshot/*` 用唯一匹配的完整 ref `refs/remotes/origin/plan/<KEY>-*`，对 `plan/*` 用 `origin/main`，`task/*`、`sync/*`、`snapshot/*` 运行时给 gate 设置 `PLAN_CHECK_HEAD_REF` 与 `PLAN_CHECK_BASE_REF`（`plan/*` 与其他分支清掉），本地检查用 merge-base 作为 base 且无唯一合并基时退出 2，受管分支必须指向当前 HEAD（否则先检出该分支再单独推送），匹配不到或不唯一时失败并提示 `git fetch origin`。开始前先读当前版本 PLAN、[tools/workflow.json](../tools/workflow.json) 与 [AGENTS.md](../AGENTS.md)。Issue 引用不是必需项，PR 的动机写清楚即可。

### 4.2 提交

提交信息使用 Conventional Commits，例如 `feat(scope): summary`、`fix(ci): ...`、`docs(workflow): ...`。行为变更和对应测试放在同一个分支；不要提交 `lib/`、`.env`、运行数据或密钥。每个逻辑工作单元在本地检查通过后独立提交。

### 4.3 本地测试并生成证据

先从实际改动范围和当前基线确定范围。以下两条本地身份命令的 `--base` 都用已核对的 PR 目标分支：Task 和 sync PR 用所属 Plan 分支，集成 PR 和直接合入 `main` 的 PR 用 `origin/main`。

```sh
npm run dev:change-scope -- --base <verified-base>
```

`dev:change-scope` 列出 committed、staged、unstaged、untracked 四组路径。测试范围由改动路径决定：

- **文档改动至少运行 `npm run check:repo-rules`；**
- **源码和测试改动按 [testing.md](testing.md) 选择单元测试、覆盖率和相关检查；**
- **客户端、打包、构建或 host 相关改动还要在具备环境时运行 browser、host smoke 或分层覆盖率；**
- **版本或 E2E 范围变化要按 [testing.md](testing.md) 运行 `npm run test:e2e`，并在干净工作区更新当前版本的证据；**
- 需要本机 DSH 环境、Chromium 或 bash sandbox 的测试由 heavy 运行。PR 的触发条件见第 5 节。PR heavy 没有手动 dispatch，host-bash 只作观测。live 是固定评测，在专用 secret workflow 运行。

**测试失败时先修复或补测试，不要通过放宽断言、跳过测试或删除覆盖来变绿；无法运行时，要在 PR 里写明原因，不能写成通过。**

记录当前提交对应的本地身份（仅用于本地身份记录，不是 CI 必需检查；`--base` 仍用上面已核对的 PR 目标分支）：

```sh
npm run dev:gate-artifact -- --base <verified-base>
```

`dev:gate-artifact` 输出候选 HEAD、合并 base、二进制 diff SHA-256、porcelain 和四组路径；任何一次编辑、暂存或新文件都会改变这些内容，改动后必须重新生成。按 [pre-push-checks](../.agents/skills/pre-push-checks/SKILL.md) 和 [tools/workflow.json](../tools/workflow.json) 选择最小但完整的证据。本地测试通过只证明本机运行过，不能替代 CI 的 `pr-gate`、heavy 和 4.6 的独立审查。

### 4.4 创建 PR

向目标分支创建 PR（Task 和 sync PR 选所属 Plan 分支，其余选 `main`），标题使用 Conventional Commits；正文按 [pr-description](../.agents/skills/pr-description/SKILL.md) 写 `## Motivation`、`## Changes`、`## Testing`、`## Evidence`、`## AI usage`。`Testing` 写实际命令和结果，未运行项写进 `Not run` 并说明原因；`Evidence` 放当前提交对应的记录，不能复制旧提交结果。`AI usage` 只写哪些步骤由 AI 做、哪些由人做、哪些结论没有人核实过，不写百分比、评分、等级或徽章；已在进行的 PR 不追溯。PR 标题和正文没有单独的自动校验 workflow，真实性由作者和审查者负责。

### 4.5 CI 与 `pr-gate`

指向 `main` 或 `plan/**` 的 PR 在更新（`opened`、`synchronize`、`reopened`、`ready_for_review`、`labeled`）时触发 `ci.yml`，所有 job 检出同一个合并提交。`scope` 先分类；`static` 始终运行；`unit` 在非 docs-only 时运行并包含 `code-health` 与 `dev:fallow-health`；`heavy` 在 `scope` 判定 `heavy_run=true` 时运行，除依赖 job `static`/`unit` 失败导致其被自动跳过外；`pr-gate` 在 `!cancelled()` 下汇总这些 needs，任一必需 job 失败或属于不允许的 skipped 就失败，`static`/`unit` 失败时即使 `heavy` 被依赖跳过，`pr-gate` 仍因 `static`/`unit` 失败而失败。

添加任何标签都会触发完整检查，`scope` 按当前标签重新判定。`recheck` 只触发重跑。要在同仓库的非 docs-only PR 上手动运行 heavy，添加 `heavy` 标签。`pr-gate` 本身被取消或跳过不算通过。各 job 的精确条件、跳过规则、本地命令和 job summary 要点统一见 [development.md](development.md#github-actions-与-ci)；heavy 的完整流程见 [heavy-run.md](heavy-run.md)。

以前 `pre-merge` 在临时合并结果上测试、`gate-artifact` 汇总判定；现在 CI 直接检出合并提交，判定由 `pr-gate` 承担。

只有 push 到 `main` 时，`base-recheck` 才会给打开的非草稿 PR 重挂 `recheck`。Plan 分支前进、修改 PR 目标分支或移除 `heavy` 标签都不会自动触发 CI。维护者须在合并前手动重挂 `recheck`。已有该标签时先摘下，再添加。核对新运行的 `base_ref`、合并提交和 `pr-gate` 结果。

### 4.6 独立审查

推送并创建 PR 后立即派发独立审查，与 CI 并行。审查结论对应当前 PR head，合并前须确认当前合并提交的 `pr-gate` 通过。实现者不能担任自己改动的最终审查者。项目内使用 AgentTeams 时，审查者使用新上下文和只读方式工作；详细规则见 [dispatcher-sessions 的评审与合并](../.agents/skills/dispatcher-sessions/references/review-and-merge.md) 和 [code-review](../.agents/skills/code-review/SKILL.md)。

审查的范围包括**代码是否正确、失败时如何处理、状态如何变化、安全、兼容性、测试设计、断言质量和文档是否一致**。审查者不直接修改代码；发现问题时提出审查意见，由作者修复。审查对象是 **PR 当前 head 及其合并提交上的证据**，包括差异、调用方、测试设计、断言是否验证外部结果、失败场景、资源清理、文档一致性，以及 `Testing`/`Not run` 与日志是否一致。

审查者至少要做这些事：

> - **用 `dev:change-scope` 固定审查范围，确认 committed、staged、unstaged、untracked 四组路径；**
> - **先读需求和验收，再读代码差异、调用方和测试；**
> - **检查测试是否覆盖了 PR 声称的行为，断言是否验证外部结果，以及测试是否会在修复前失败；**
> - **核对 PR 的 `Testing`、实际测试命令、结果和 `Not run` 是否一致；**
> - **E2E 范围或版本变化时，核对 `tests/acceptance/evidence/release.json` 与当前 HEAD、catalog 和测试清单；`test:e2e:live` 的 trials 与失败轨迹进入 `release.json` 的 `live` 段，`test:e2e:bash` 不能当作发布证据；**
> - **对必要的行为变更在隔离副本中运行针对性测试；不能运行时说明这是静态审查，不能把别人的运行结果写成自己运行；**
> - **检查失败场景的测试、资源清理，以及涉及打包或加载时是否走真实启动路径；**
> - **给出 `路径:行号`、影响和修复要求；**
> - **在同一提交上给出结论。**

**GitHub 的 review 不要求审查者把所有测试不加选择地重跑一遍。审查者按 [code-review](../.agents/skills/code-review/SKILL.md) 选择最小但完整的验证：文档改动运行 `npm run check:repo-rules`；行为变更运行覆盖率、构建和 host smoke；交付、浏览器或 E2E 变更再核对分层覆盖率与当前版本证据。对这类改动，heavy 运行时核对同次 E2E 结果，跳过时确认 `scope` 的理由。**AgentTeams 的独立验证任务会另外运行仓库检查，见 [dispatcher-sessions 的 AgentTeam 规则](../.agents/skills/dispatcher-sessions/references/agent-team.md)。

新提交默认需要新审查结论，P0/P1 修复仍须复审。若只修 P2/P3，或仅为复杂度和行数限制拆分函数且行为不变，由调度会话核对已审提交到当前 head 的差异并在 PR 下评论。按 [复审规则](../.agents/skills/dispatcher-sessions/references/review-and-merge.md#review-rounds-and-fixes) 判断是否需要当前 head 的标记。审查结论发布在 PR review 评论中。可选的 `npm run dev:review-marker` 生成本地 `review-verdict:v2` 标记，记录 head、base、diffSha、审查者和结论。CI 不读取该标记。`main` 前进后，维护者确认审查仍适用于当前 PR 改动，并核对新合并提交的 `pr-gate`。

### 4.7 `main` 规则集与合并

`main` 使用 GitHub ruleset 保护。当前规则以远端 Rules 页面为准，仓库内可核对的要点是：

| 设置 | 当前值 |
|---|---|
| 必须通过 PR | 是 |
| GitHub 要求的批准数 | 0（独立审查由流程与维护者负责，不用第二个账号的 `Approve` 代替） |
| 必需检查 | 只要求 `pr-gate` 的显示名 `Require all checks to pass` |
| 必须解决所有 review conversation | 是 |
| 分支必须包含最新 `main` | 否（base 前进由 `recheck` 触发重跑） |
| 允许的合并方式 | 仅 merge commit |
| 阻止 force push、阻止删除 `main` | 是 |
| 自动合并 / merge queue | 关闭 |
| 合并后删除来源分支 | 开启 |

ruleset 不能判断测试覆盖、审查独立性或证据质量；维护者在合并前要读 review 内容、`Testing`/`Not run`、heavy 结果或跳过原因，以及 `pr-gate`，并确认没有未解决的 review conversation；finding 的阻塞与去向按 [合并条件](../.agents/skills/dispatcher-sessions/references/review-and-merge.md#merge-handoff) 核对。默认手动合并；会话可合并的两种情形见 [dispatcher-sessions](../.agents/skills/dispatcher-sessions/SKILL.md#review-and-merge)。

## 5. Heavy 本机测试

heavy 解决的是 GitHub 托管 runner 无法提供真实宿主、Chromium、机器本地 visual baselines 和较慢真实环境测试的问题；它不替代 `static`/`unit`，也不审查代码。

- **解决什么问题。** GitHub 托管 runner 没有真实 DSH 宿主、Chromium 和机器本地 visual baselines，heavy 在只能在自托管机器上运行的测试中补充证据。
- **触发条件。** 同仓库的 Task、sync 或其他 PR 只要指向 `plan/**`，默认就跳过 heavy。集成 PR 和直接指向 `main` 的 PR 按路径分类。除下述 docs-only 和 core-only 外，指向 `main` 的代码改动必须通过 heavy。来源为 `agent/**`、`task/**` 或 `plan/**` 且 `HEAVY_AUTO` 未设为 `false` 时自动运行。其他来源或关闭自动运行时，须加 `heavy` 标签，否则 `pr-gate` 因必需的 heavy 被跳过而失败。
- **PR heavy 一次运行。** 内联 checkout → 复用同一合并提交的 `test-unit` 或本地回退 → `npm run gates -- heavy` → 上传 `heavy-result` artifact → `pr-gate` 校验 need。
- **PR heavy mode 的检查。** `build`、`test-host-smoke`、`test-e2e`、`check-transcripts`、`test-browser`、`test-visual`、`coverage-layered`、`test-mutation`、`coverage-gaps`、`test-e2e-bash`；其中 `coverage-gaps` 与 `test-e2e-bash` 是观察项、不阻断；unit 复用同 run 的 CI `test-unit` artifact。
- **nightly mode 的检查。** `gates nightly` 在同一个聚合里跑 `test-unit`（`build` 之后、`coverage-layered` 合并之前），同样包含 `test-visual`，不含 `test-mutation` 与 `coverage-gaps`（nightly 的 `origin/main` 指向被测提交本身，changed-line 列表恒为空），另跑 `check-typescript` 与 floor 宿主通道；没有单独的 unit 步骤。workflow 在 `Run nightly mode` 前用 `Prepare visual baselines` 从 `HEAVY_REPO_PATH` 镜像 darwin baselines，失败步骤会进入 issue 和 summary。
- **风险分层。** docs-only 始终跳过 unit 和 heavy。core-only 未加 `heavy` 标签时跳过 heavy。对同仓库的非 docs-only PR，`heavy` 标签可覆盖 Plan 目标、core-only 和自动开关的限制。fork 始终不进入自托管 runner。fork 的 docs-only 和未加 `heavy` 标签的 core-only 可按路径跳过 heavy，其余情况下 `pr-gate` 因必需的 heavy 被跳过而失败。

触发条件的设计、信任边界、身份与 `--full-index`、action 归档缓存、宿主矩阵、排查和回滚详见 [heavy-run.md](heavy-run.md)。审查者引用 heavy 结果时要核对 head/base/current main/diff、命令退出码和日志，不能引用其他提交或其他 run 的结果。

## 6. 合并前检查清单

- [ ] PR 指向目标分支（Task 和 sync PR 选所属 Plan 分支，其余选 `main`），标题符合 Conventional Commits，正文包含 `## Motivation`、`## Changes`、`## Testing`、`## Evidence`、`## AI usage`。
- [ ] `## Testing` 记录了实际运行的命令和结果，`Not run` 写明未运行项和原因。
- [ ] `pr-gate` 在当前合并提交上成功；失败项已修复，而不是绕过。
- [ ] 已核对 `scope` 的 `base_ref` 和 heavy 判定。`heavy=skip` 时确认跳过原因。`heavy=required` 时确认 `heavy_run=true` 且运行成功，审查者核对同次运行的 `heavy-result` 与日志。
- [ ] 已核对 [合并条件](../.agents/skills/dispatcher-sessions/references/review-and-merge.md#merge-handoff)，包括 sync PR 的审查规则。实现者没有担任自己的最终审查者。review 对话已处理，没有未解决的 P0/P1，其余 finding 已记录去向。
- [ ] 若审查后 head 改变，已重新运行 CI，并取得新审查结论或按 [复审例外](../.agents/skills/dispatcher-sessions/references/review-and-merge.md#review-rounds-and-fixes) 在 PR 下记录调度会话核对的差异。
- [ ] 若 `main` 前进，已由 `base-recheck` 触发新合并提交重跑并确认 `pr-gate` 绿；若所属 Plan 分支前进、PR 目标变更或移除 `heavy` 标签，已手动摘下再挂上 `recheck` 标签并确认新合并提交上的 `pr-gate` 绿；必要时维护者重新确认审查适用性。
- [ ] E2E 范围或版本变化时，`npm run test:e2e` 已通过，`tests/acceptance/evidence/release.json` 对应当前提交；`npm run release:verify` 的 blocker 已逐条解释。
- [ ] 默认由维护者核对后手动 merge commit，不使用 auto-merge、merge queue 或 merge train；会话可合并的两种情形见 [dispatcher-sessions](../.agents/skills/dispatcher-sessions/SKILL.md#review-and-merge)。

## 7. 合并之后与发布

合并到 `main` 产生一个 merge commit，来源分支自动删除；`push: main` 上的 `base-recheck` 会给其他打开的非草稿 PR 摘挂 `recheck`，使它们测试新的合并提交。合并后没有单独的 `main` 测试 workflow 兜底 PR 之外的变化；Heavy Nightly 负责每夜在 `main` 上验证 nightly 聚合（含 `test-unit` 与 `visual`）与宿主矩阵。

合并到 `main` 不等于发布。与 `package.json` 版本匹配的 `v*` tag 触发 [release.yml](../.github/workflows/release.yml)：前置 [release-precheck.mjs](../scripts/ci/release-precheck.mjs) 确认发布 head（tag 指向的提交）在 `main` 上、到 `/commits/<sha>/pulls` 找到产生该合并提交的 PR 且其 PR head 上的 `Require all checks to pass` 是 success、该提交在 main 上的 push CI（`base-recheck` 等）没有失败、以及 [require-heavy-nightly.mjs](../scripts/ci/require-heavy-nightly.mjs) 检查的最新 Heavy Nightly 成功（`head_sha == RELEASE_SHA`）；不在 PR 里产生的提交（例如直接 push）一律 fail closed，skipped 不算通过。Heavy Nightly 的前置校验只按 `head_sha == RELEASE_SHA` 匹配，不区分 run 由哪个 ref 触发；这已经足够，因为 heavy-nightly 按 `$GITHUB_SHA` 检出并用 `rev-parse HEAD == $GITHUB_SHA` 断言同一提交，任何 ref 上成功的 run 验证的都是同一个 SHA。任何一项不满足就失败并给出补法。若该提交没有成功的 Heavy Nightly 记录，先在指向该提交的 tag 或分支上 dispatch [heavy-nightly.yml](../.github/workflows/heavy-nightly.yml)：`gh workflow run heavy-nightly.yml --ref <tag 或分支>`。`--ref` 只接受分支或 tag 名，不能直接传任意提交 SHA；run 的 `head_sha` 是该 ref 当前指向的提交，workflow 内也按 `github.sha` 检出并记录同一提交。等待该 ref 的 Heavy Nightly 成功后再重跑 release；nightly 未覆盖该提交时不要发版。前置校验通过后只运行 `npm run gates -- release`（`build`、`evidence-verify`、`release-verify`、`release-pack-check`），不再重跑 check:typescript、单测或 `npm run check:repo-rules`。`workflow_dispatch` 的 `dry_run` 默认 true：照常跑前置校验与 `gates release`，跳过 publish、provenance、打 tarball 与创建 GitHub Release。发布前需要当前 HEAD 的 `tests/acceptance/evidence/release.json`（`npm run evidence:record` 录制，`evidence-verify` 与 `release-verify` 校验）。本地 `npm publish` 被 `prepublishOnly` 拒绝；发布只在 tag 上发生，不随合并发生。

## 8. 失败后从哪里继续

图 3 展示常见状态和返回位置；默认人工路径，会话可合并的两种情形见 [dispatcher-sessions](../.agents/skills/dispatcher-sessions/SKILL.md#review-and-merge)。

```mermaid
stateDiagram-v2
  state "本地测试、修改与证据" as Local
  state Pushed <<fork>>
  state "ci.yml：scope / static / unit / heavy" as CI
  state "pr-gate" as Gate
  state "独立审查" as Review
  state Checked <<join>>
  state "可以合并" as Ready
  state "新合并提交上重跑 CI" as Recheck
  state "已合并" as Merged

  [*] --> Local
  Local --> Pushed: push 并创建或更新 PR
  Pushed --> CI
  Pushed --> Review: 立即派发，按规则处理免审
  CI --> Local: job 失败或跳过规则不满足
  CI --> Gate: 各 need 完成
  Gate --> Local: pr-gate 失败
  Gate --> Checked: pr-gate 通过
  Review --> Local: 需要修改
  Review --> Checked: 满足审查条件
  Checked --> Ready: 核对 CI 与审查均满足条件
  Ready --> Recheck: 目标分支前进、改目标或移除 heavy 标签，重挂 recheck
  Recheck --> Ready: pr-gate 通过且审查仍适用
  Recheck --> Local: 检查失败或需更新 PR
  Ready --> Merged: 维护者手动 merge
  Merged --> [*]
```

| 情况 | 结果 | 下一步 |
|---|---|---|
| 本地测试或 `npm run check:repo-rules` 失败 | 没有当前提交证据 | 修复后重新运行受影响命令 |
| `scope` 失败 | `pr-gate` 只报 scope 结论，下游标为 `not evaluated (scope failed)` | 修复路径、base 或分类脚本；下游不会逐项误报 |
| `static` 或 `unit` 失败 | `pr-gate` 失败 | 修复并 push；新合并提交重跑所有 job |
| `unit` 的 `code-health` 发现 introduced 或 worsened | `unit` 失败 | 拆函数/降复杂度/去重或补覆盖；不要改阈值、基线或加 ignore |
| `heavy` 失败或 required 但 skipped | `pr-gate` 失败；重跑需要新的 push 或添加标签（如 `recheck`） | 核对 `scope` 判定和日志。已运行时查 `heavy-result`，同仓库必需但未调度时加 `heavy` 标签 |
| 审查要求修改或未通过 | 不应合并 | 修复后 push，重跑 CI 并按 [复审规则](../.agents/skills/dispatcher-sessions/references/review-and-merge.md#review-rounds-and-fixes) 处理 |
| `main` 前进 | 旧运行对应旧 base | 等 `base-recheck` 自动触发 `recheck` 重跑；维护者确认审查仍适用 |
| 解决冲突改变 PR head | 旧审查和旧 CI 不再对应当前 head | push 新提交，重新运行 `pr-gate` 和独立审查 |
| 有未解决 review conversation 或未解决 P0/P1 | 合并被阻止 | 解决对话、修复 P0/P1，其余 finding 记录去向，按 [合并条件](../.agents/skills/dispatcher-sessions/references/review-and-merge.md#merge-handoff) 确认 |
| E2E 或版本变化但证据过期 | `evidence:verify` 或 `release:verify` 失败 | 在干净工作区重新 `evidence:record` 并核对 blocker |
| 直接 push、force push 或删除 `main` | ruleset 拒绝 | 改用 PR 流程 |

## 9. 当前流程的优点

1. **只有一个必需检查。** `pr-gate` 聚合同一合并提交上的所有自动检查，ruleset 只需维护一个 required check；不再有 commit status 与 check run 双写或同名 check 落旧 suite 的问题。
2. **分类只有一个所有者。** `scope` 同时决定 docs-only、core-only、同仓库自动路径和主动跳过（依赖 job 失败导致的自动 skipped 除外），`pr-gate` 只校验结果；规则和测试集中在一个脚本及其 guard。
3. **合并结果与 base 前进处理一致。** 每个 PR 运行都检出当前合并提交；`base-recheck` 用 PAT 重挂 `recheck`，默认不需要更新 PR 分支或把 `main` 合入 PR；目标分支前进触及已审路径或产生冲突时的处置见 [dispatcher-sessions 基线同步](../.agents/skills/dispatcher-sessions/SKILL.md#baseline-sync-and-delta-review)。
4. **审查不再伪装成 CI。** CI 只证明测试和检查；审查者在当前 PR head 上给出结论，维护者核对独立性；`review-verdict` 只是本地记录，不再有跨 workflow 的 stale review 状态机。
5. **测试分层清楚。** 本地按路径选证据，GitHub 托管 runner 跑可复现的静态/覆盖率/code-health，heavy 补充真实宿主、浏览器和 E2E，nightly 兜底 `main`。
6. **文档与日志有单一格式。** 每个 job 通过 [job-summary.mjs](../scripts/lib/job-summary.mjs) 输出统一 summary，失败和无 fragment 的步骤也有明确结论；索引与格式说明集中在 [development.md](development.md#job-summaries)。
7. **发布与合并解耦。** 合并后不自动发布；`v*` tag 的 release workflow 验证证据和 nightly 后才发布。

## 10. 可能存在的挑战

| 挑战 | 当前影响 | 可以做的处理 |
|---|---|---|
| 独立审查是流程要求而非 ruleset 强制 | ruleset 批准数为 0，不能证明审查独立或覆盖当前 head | 实现者不担任终审；审查者用新上下文；维护者合并前读 review 与 `Testing` |
| PR 可以修改自己的 `.github/workflows/ci.yml` | PR 运行的是合并提交中的 workflow，改变自己的检查 | `.github/**` 始终人工审查和合并；不要把检查改动当作纯配置 |
| review 不进入 CI | 没有自动 stale review 提示 | 维护者按 [复审规则](../.agents/skills/dispatcher-sessions/references/review-and-merge.md#review-rounds-and-fixes) 核对当前 head 的审查结论或小修差异记录 |
| `heavy` 依赖自托管 runner 与本地环境 | runner 离线、路径或 Node 漂移会使 heavy 失败或跳过 | 按 [heavy-run.md](heavy-run.md) 维护 runner、缓存和宿主矩阵；读 job 日志和已生成的 `heavy-result` |
| heavy 准备阶段仍会下载 action | codeload 慢时可能卡在 `Set up job` | 按 [heavy-run.md](heavy-run.md#6-action-下载与归档缓存) 预填 runner 归档缓存并定期检查 |
| `pr-gate` 只验证命令结果，不能证明行为被覆盖 | 行覆盖率可以通过，但断言可能只查实现细节 | 审查者检查测试是否覆盖 PR 声称的行为、是否会在修复前失败 |
| PR 标题与正文没有自动化校验 | `Testing`/`Evidence` 可能与当前提交不一致 | 审查者对照命令和日志；维护者合并前阅读 |
| E2E 证据会随运行时变化 | 证据过期会阻塞发布 | 证据放在最后录制；不要手工改证据头 |
| 主机地板与最新版本可能相同 | 不能据此宣称双版本已验证 | 维护者发版前确认 `release:verify` 的 matrix warning 与 KI-95 |

## 11. 如何核对和维护

1. workflow 与 job：[.github/workflows/](../.github/workflows/ci.yml)、[tools/workflow.json](../tools/workflow.json)、[tools/gates/graph.mjs](../tools/gates/graph.mjs)；
2. 分类与 `pr-gate`：[classify-change.mjs](../scripts/ci/classify-change.mjs)、[require-jobs.mjs](../scripts/ci/require-jobs.mjs)、[ci-workflow.test.mjs](../tests/guards/ci-workflow.test.mjs)、[require-jobs.test.mjs](../tests/guards/require-jobs.test.mjs)；
3. heavy：[heavy-run.md](heavy-run.md)、[ci.yml](../.github/workflows/ci.yml)、[heavy-nightly.yml](../.github/workflows/heavy-nightly.yml)；
4. 每晚与发布：[heavy-nightly.yml](../.github/workflows/heavy-nightly.yml)、[mutation-nightly.yml](../.github/workflows/mutation-nightly.yml)、[live.yml](../.github/workflows/live.yml)、[release.yml](../.github/workflows/release.yml)；
5. 本地证据：[change-scope.mjs](../scripts/review/change-scope.mjs)、[gate-artifact.mjs](../scripts/review/gate-artifact.mjs)；
6. GitHub 远端设置：仓库 Settings → Rules → `main` 规则集；只有 `Require all checks to pass` 是必需检查，合并方式为 merge commit，核对页面而不是假定仓库文件会修改设置。

workflow、脚本或 ruleset 改动后同步更新 [development.md](development.md#github-actions-与-ci) 的速查索引和本文；只改文档时至少运行 `npm run check:repo-rules`，改 guard 后追加 `npm run check:rules-self-test` 与受影响 guard。

## 12. 事实来源

| 事实 | 来源 |
|---|---|
| PR 检查、跳过与 required check | [ci.yml](../.github/workflows/ci.yml)、[classify-change.mjs](../scripts/ci/classify-change.mjs)、[require-jobs.mjs](../scripts/ci/require-jobs.mjs) |
| 合并提交身份与 base 前进 | [ci.yml](../.github/workflows/ci.yml)、[base-recheck.mjs](../scripts/ci/base-recheck.mjs) |
| heavy 运行、信任边界与结果 | [heavy-run.md](heavy-run.md)、[ci.yml](../.github/workflows/ci.yml) |
| 每晚与发布 | [heavy-nightly.yml](../.github/workflows/heavy-nightly.yml)、[mutation-nightly.yml](../.github/workflows/mutation-nightly.yml)、[live.yml](../.github/workflows/live.yml)、[release.yml](../.github/workflows/release.yml) |
| 本地证据记录 | [gate-artifact.mjs](../scripts/review/gate-artifact.mjs)、[change-scope.mjs](../scripts/review/change-scope.mjs) |
| 测试分层与命令 | [testing.md](testing.md) |
| 审查方法 | [code-review](../.agents/skills/code-review/SKILL.md) |
| workflow YAML 规则与 job summary 约束 | [.github/AGENTS.md](../.github/AGENTS.md) |
