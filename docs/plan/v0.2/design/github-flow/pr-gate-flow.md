# GitHub PR 门禁与 Review 流程设计

Status: implemented（2026-11-19；block mode active；required `gate-artifact` 是唯一 publisher 写的 commit status）

本文件定义从 `agent/<topic>` 到 `main` 的交付流程。为什么这样选、放弃了什么，见[gate 决策记录](../../../../../.agents/notes/implemented/process/2026-11-17-pre-merge-derived-gate.md)和[commit status 决策记录](../../../../../.agents/notes/implemented/process/2026-11-19-gate-artifact-commit-status.md)。唯一 publisher 在 report/block 两种 mode 下写 required `gate-artifact` commit status：report mode 用 legacy 校验，block mode 用 v2 + pre-merge 校验；`gate-artifact-v2` 是非 required 的展示 check。`MERGE_POLICY_MODE=block` 已激活。旧 `.github/workflows/gate-artifact.yml` 已删除；`gate-artifact-v2.yml` 是唯一写 required `gate-artifact` 的 workflow。

## 目标与边界

目标：把本地检查、GitHub Actions、独立 review、当前 main 的合并结果检查和 merge（默认人工，授权例外见 [AGENTS.md](../../../../../AGENTS.md)「Manual merge」）串成一条可回退的流程。review 绑定作者 HEAD，集成测试绑定临时 merge result，两者不再要求同一个 SHA。

边界：

- 不引入第二个 GitHub 账号，不配置 required approvals；review 是程序性约束，不是 GitHub 强制审批。
- 不引入 auto-merge、merge queue 或 merge train；合并默认人工，授权例外见 [AGENTS.md](../../../../../AGENTS.md)「Manual merge」。
- 不改变单工作流分支、Conventional Commits 和现有 PR 描述技能的所有权。
- 不把 Codex 或 DSH Desktop 作为第二意见兜底；第二意见只使用当前 DSH web 会话可路由的非 DeepSeek 模型。模型选定为 `kimi-k2.7-code` high；本机需要在 subagent model allow-list 中加入 `kimi` provider 并设置 `KIMI_API_KEY`，不可路由时记录 `not run`。
- Issue 策略 v1 不强制引用 Issue；只校验 PR 标题和正文结构。

## 流程

```mermaid
flowchart LR
  A["agent/topic 分支"] --> B["小步提交"]
  B --> C["本地 change-scope<br/>+ 受影响检查"]
  C --> D["push + 开 PR"]
  D --> E["CI / pr-gate<br/>docs check 或 coverage"]
  D --> F["Pre-Merge<br/>merge(current main, PR HEAD)"]
  E --> G{"pr-gate 通过?"}
  F --> H{"pre-merge 通过?"}
  G -- 否 --> B
  H -- 否 --> B
  G -- 是 --> I["主审<br/>DSH web AgentTeams reviewer<br/>fresh context / 只读"]
  H -- 是 --> I
  I --> J{"verdict = pass?"}
  J -- 否 --> B
  J -- 是 --> K{"高风险变更?"}
  K -- 否 --> L["review-verdict:v2<br/>head + base + diffSha"]
  K -- 是 --> M["第二意见<br/>非 DeepSeek 模型<br/>fresh context / 只读 / advisory"]
  M --> N{"发现 blocker?"}
  N -- 是 --> B
  N -- 否 --> L
  L --> O["gate-artifact<br/>legacy 或 v2 + pre-merge"]
  O --> P{"gate 通过?"}
  P -- 否 --> B
  P -- 是 --> Q{"ruleset<br/>pr-gate + gate-artifact<br/>对话已解决"}
  Q -- 否 --> B
  Q -- 是 --> R["merge commit（默认人工）"]
  R --> S["main + 自动删分支"]
```

### 节点说明

| 节点 | 机制 |
|---|---|
| 本地检查 | `change-scope` 固定范围；按 [tools/workflow.json](../../../../../tools/workflow.json) 选择受影响检查；GitHub-hosted CI 负责 docs check 或 coverage，typecheck/build 与 host/browser 在 heavy lane |
| PR Gate | `.github/workflows/ci.yml` 的 `pr-gate` 聚合 job；docs lane 始终运行，unit lane 只对非 docs 改动运行 |
| Pre-Merge | `.github/workflows/pre-merge.yml`；把当前 main merge 到 PR HEAD，在临时结果上测试；不更新 PR 分支 |
| 主审 | DSH web AgentTeams reviewer；fresh context；只读 |
| 第二意见 | 仅高风险；当前 DSH web 的 AgentTeams member 或 subagent；非 DeepSeek 模型；advisory |
| 派生 gate | 唯一 publisher 写 required `gate-artifact` commit status；report 用 legacy 校验，block 用 review v2、pr-gate、pre-merge、metadata 和 reviewed paths。`gate-artifact-v2` 是非 required 的展示 check |
| Base stale | `Policy Base` 在 main push 后把旧 gate 写成 `pending`，并把展示 check 标成 `action_required`；加 `recheck` 标签重跑 pre-merge |
| 强制层 | repository ruleset 要求 `pr-gate` + gate；对话解决；strict up-to-date 已移除（由 `pre-merge` 测试当前 main） |
| 合并 | merge commit，默认人工（授权例外见 [AGENTS.md](../../../../../AGENTS.md)「Manual merge」）；关闭 auto-merge、merge queue 和 merge train；合并后自动删分支 |

## 1. 本地阶段

从 `main` 拉一个 `agent/<topic>` 分支，按 Conventional Commits 小步提交。推送前：

```sh
npm run change-scope -- --base <verified-base>
```

范围以该报告的 committed、staged、unstaged、untracked 四组路径为准，不猜 base。按 [tools/workflow.json](../../../../../tools/workflow.json) 选择最小证据；不要默认重复全量测试。

本地 review 与 CI 不是串行两轮：

1. reviewer 先用 `change-scope` 对 diff 做语义和正确性 review；
2. GitHub-hosted CI 在同一个 HEAD 上产出 test、coverage 证据；typecheck/build 由 heavy lane 补充；
3. 最终 `verdict=pass` 必须在 CI 绿后、对同一个 HEAD 给出，并同时核对 diff 与 CI 结果。

`lib/` 是本地构建产物；`test:host-smoke` 前先 `npm run build`，并设置 `DSH_HOST_SMOKE_STRICT=1`，缺 `dsh` 时失败而不是 skip。

## 2. PR Gate

目标文件：`.github/workflows/ci.yml`，workflow 名 `CI`，聚合 job 名 `pr-gate`。

- 触发：`pull_request`，目标 `main`；
- 权限：`contents: read`，不接收 secret；
- 并发：同 PR 新 push 取消旧 run；
- checkout：PR head，`fetch-depth: 0`；
- `classify`：运行 `scripts/ci/classify-change.mjs`，判断是否只有 `docs/**` 和 `README.md`；
- `docs-check`：始终 `npm ci` + `npm run check`；
- `unit`：非 docs 改动才 `npm ci` + `npm run test:coverage`；
- `pr-gate`：聚合 lane、拒绝错误 skip，并上传 `review-context.json`。

`npm test` 不再在 `pr-gate` 中重复执行；`test:coverage` 已经逐文件运行全部测试。`typecheck` 和 `build` 需要 DSH source checkout 与已安装 app 的 runtime 包，GitHub-hosted runner 不具备；它们属于 heavy lane，不能在这里伪装成通过。

`pr-gate` 仍是唯一 required check run（workflow 名 `CI`，GitHub UI 可能显示为 `CI / pr-gate`），不把内部 lane 逐个写进 ruleset；required `gate-artifact` 由 commit status 承载。docs lane 只影响测试范围，不豁免 review。

## 3. Review

### 主审

- 载体：当前 DSH web 会话的 AgentTeams reviewer；fresh context；只读 tool policy；
- 模型：`deepseek-v4-pro`；
- 顺序：先 `change-scope`，再读需求、diff、调用方、测试和 CI 证据；
- 实现者不得担任主审，主审不继承实现者的对话和结论；
- finding 格式：`path:line + 严重度 + 影响 + requiredFix`；
- 输出 `review-verdict`，至少包含 `baseSha`、`headSha`、`diffSha256`、`verdict`、`findings`；
- 新 commit 后旧 verdict 失效，只对 delta 重审，最多 2–3 轮。

### 第二意见

只在高风险变更上启用，例如认证/授权、持久化或迁移、公共 API/tool schema、review/merge 流程、发布/打包、安全边界。

- 载体：当前 DSH web 会话的 AgentTeams member 或 `subagent`；fresh context；只读 tool policy；
- 模型：`kimi-k2.7-code`，`reasoning_effort: high`（provider `kimi`，经 `dsh-llm-pi-ai`）；model id 以部署注入的 provider 配置为准。它满足非 DeepSeek 独立性目标；provider 不可路由或未设置 `KIMI_API_KEY` 时记录 `not run`，不能默认通过；
- 输出与主审相同的 head/base/diff 绑定字段，并标记 `advisory: true`；
- 它不进入 required checks，只作为高风险变更的附加证据；
- 无法路由非 DeepSeek 模型时记录 `not run`，不能默认通过；
- 不使用 Codex 或 DSH Desktop 兜底。

### GitHub 侧

单人账号不配置 required approvals；GitHub 原生 approval 不是硬门禁。review 的独立性由 AgentTeams 的 fresh context、独立 reviewer 和 `review-verdict` 保证，属于程序性约束。merge 默认由人负责，授权例外见 [AGENTS.md](../../../../../AGENTS.md)「Manual merge」。

## 4. Derived gate

目标文件：`.github/workflows/gate-artifact-v2.yml`，workflow 名 `Policy V2`，job 名 `policy-gate`。

- 触发：PR 更新、review 事件、`CI` 或 `Pre-Merge` 完成，以及 `Heavy Comment` 发出的 `workflow_dispatch`；
- 权限：`contents: read`、`pull-requests: read`、`checks: write`；
- 从受信任的 base 分支检出脚本；PR head 只作为 git 数据 fetch，不执行 PR 代码；
- review marker：

```text
<!-- review-verdict:v2 head=<40-char head> base=<40-char base> diffSha=<64-char sha256> verdict=pass reviewer=agentteam model=<model> -->
```

- 校验：
  1. 当前 head 最新的有效 review marker 是 `pass`；更晚的 `needs_revision`、`reject` 或 `CHANGES_REQUESTED` 都会阻止；
  2. marker base 是 head 和当前 main 的祖先；
  3. `base..head` 的二进制 diff SHA-256 匹配；
  4. `pr-gate` 在当前 head 上成功；
  5. `pre-merge` 成功，且 base 等于当前 main；
  6. PR 标题和四个正文段落合格；
  7. main 自 review base 以来未修改 reviewed paths；否则要求 delta review；
- report mode 写 required `gate-artifact` commit status 的 legacy 结论，并另发非 required 的 `gate-artifact-v2` 展示 check；block mode 用同一个 publisher 写 required `gate-artifact` 的 v2 + pre-merge 结论。当前 `MERGE_POLICY_MODE=block`。

publisher 在评估前先把 `gate-artifact` 写成 `pending`，随后写 `success` 或 `failure`；意外错误写 `error` 并让 job 失败。gate 决策为 blocked 时 `policy-gate` job 仍以 success 结束，blocked 由 required commit status 表达。commit status 按 context 原地覆盖，不依赖 check suite，所以不会出现同名 check run 落在旧 suite、merge box 报 `expected` 的状态。

旧 workflow 的保留与退役顺序见[gate 决策记录](../../../../../.agents/notes/implemented/process/2026-11-17-pre-merge-derived-gate.md)，transport 变更见[commit status 决策记录](../../../../../.agents/notes/implemented/process/2026-11-19-gate-artifact-commit-status.md)。当前旧 workflow 已删除，`Policy V2` 是唯一 publisher；`Policy Base` 写 `pending`、patch 仍为绿色的 legacy `gate-artifact` check run，并把展示 check 标成 `action_required`，防止旧 base 成功被误合并。

## 5. Ruleset 与合并

`main` 使用 `main-pr-gate` repository ruleset；required context 始终是 `pr-gate` + `gate-artifact`：

| 设置 | 当前值 |
|---|---|
| Require pull request | on |
| Required checks | `pr-gate`（check run）、`gate-artifact`（commit status，预期 GitHub Actions 来源）；`gate-artifact-v2` 是非 required 展示 check |
| Required approvals | 0（单人项目，review 为程序性约束） |
| Require conversation resolution | on |
| Require branches up to date | off（pre-merge 已接管当前 main 的合并结果测试） |
| Block force push / deletion | on |
| Bypass actors | 空 |

**验证状态（2026-11-19）：** status-only ruleset acceptance 尚未在合并后的 Policy V2 run 上验证。首个合并后运行需确认 `gate-artifact` status 的 creator 是 `github-actions[bot]`，且 merge box 接受它；在此之前不要写成已验证事实。

仓库设置：

- merge commit only；
- `allow_auto_merge=false`；
- `delete_branch_on_merge=true`；
- `allow_update_branch=true`。

不启用 required linear history，因为历史使用 merge commit。

## 6. Heavy lane

`npm run typecheck`、`npm run build`、`test:host-smoke`、`test:browser`、`test:coverage:layered` 依赖本机 DSH source/app 或 Chromium，不能直接放进 GitHub-hosted runner 的核心命令。

- 默认不在 GitHub-hosted runner 上跑。目标文件 `.github/workflows/heavy.yml`，workflow 名 `Heavy`，job 名 `heavy-gate`，使用 `runs-on: [self-hosted, heavy]`；核心 `pr-gate` 仍跑 GitHub-hosted。第二台机器作为可选扩容/兜底，不作为当前前提。
- 触发：同仓库 `agent/*` PR 在 `CI` 成功后由 `workflow_run` 自动触发；维护者给同仓库 PR 加 `heavy` label；有写权限的人仍可 `workflow_dispatch`。fork PR 的 job 被 job-level `if` 排除，不进入 self-hosted runner。并发按 head SHA。
- 本机准备 Node、`dsh`/DSH Desktop、Chromium；使用专用 workspace，每次 `npm ci`，安装 Chromium，依次运行 `npm run typecheck`、`npm run build`、`DSH_HOST_SMOKE_STRICT=1 npm run test:host-smoke`、`npm run test:coverage:layered -- --base <resolved-base>`、观测性的 `npm run coverage:gaps -- --base <resolved-base>`、`npm run test:e2e` 和观测性的 `npm run test:e2e:bash`。workflow 从 `repo_path` 指向的本地 checkout clone 目标 head，只依赖 runner 已安装的 Node，并用 `.node-version` 校验；不下载 `setup-node`/`upload-artifact`/checkout action。base 手动传入时解析为固定 SHA；未传时使用 `origin/main` 与 head 的 merge-base。
- head-bound publisher 把 `heavy-gate` commit status、`heavy-gate-result` display check 和 `heavy-result.json` 绑定到实际 head。派生 gate 读取 status 和 result summary，校验 head、base 祖先关系、diff、porcelain 和 blocking 命令；docs-only PR 直接豁免。
- `heavy-gate` 不是 ruleset 的 required context，也不加入 ruleset；它是 `gate-artifact` 在非 docs PR 上的输入。`gate-artifact` 仍是唯一 required context。`Heavy Comment` 发布摘要和 coverage gap 审计评论后用 `workflow_dispatch` 触发 `Policy V2`，由唯一 gate publisher 重算；`Policy V2` 不直接监听 `Heavy`。
- 可发布 green 的条件：workflow 在目标 head 上成功、`heavy-gate` status 为 `success`、pre-run 与 post-run 的 head/base/diff 一致、`porcelain` 为空、所有 blocking 命令退出码为 0。`coverage-gaps` 和 `e2e-bash` 只记录，不阻断。新 commit 或新 diff 必须重新运行，不能复用旧 head 的绿色结果。
- 本机休眠、离线或 runner 不可用时 job 会排队或失败；非 docs PR 会一直等一个有效 heavy 输入。PR 的 `Not run` 必须明确写出未运行的重型检查，不能把 workflow 未运行当成通过。

操作步骤（自动/手动触发、gate 消费、绿色周期与回滚）见 [heavy-runner.md](../../../../heavy-run.md)。

## 7. PR 元数据 v1

- PR 标题使用 Conventional Commits；
- 正文按 [pr-description](../../../../../.agents/skills/pr-description/SKILL.md) 的 `Motivation`、`Changes`、`Testing`、`Evidence` 结构；
- 不强制 Issue 引用；
- 不新增 `.github/pull_request_template.md`；PR 结构仍由 `pr-description` 技能单点拥有。派生 gate 负责最终校验；required context 始终是 `gate-artifact` commit status。`gate-artifact-v2` 只做展示，永不设为 required。

## 8. 失败与回环

| 事件 | 结果 | 回到 |
|---|---|---|
| 任一 hosted core 命令失败 | `pr-gate` 红 | 提交 |
| 主审 verdict 非 pass | 不生成成功 gate | 提交 |
| review 后 push 新 commit | 旧 verdict/旧 check 失效 | PR Gate |
| main 前进 | `Policy Base` 把旧 gate 标 stale | 加 `recheck` 重跑 pre-merge；若 main 改了 reviewed paths，合 main 产生新 HEAD 并 delta review |
| pre-merge 冲突 | `pre-merge` 失败，日志列出冲突路径 | 人在 merge 阶段处理 |
| 有未解决对话 | ruleset 阻止合并 | review |
| force push / 直接 push main | ruleset 拒绝 | — |

## 9. 落地顺序

1. 文档与决策记录（本次变更）。
2. `pr-gate` docs/unit 拆分和 `pre-merge` 先以 report 方式运行。
3. 接入单一 publisher 和非 required 的 `gate-artifact-v2` 展示 check，验证 review 早于 CI、main 前进和 recheck 的行为。
4. 验证 base-recheck 能让旧绿色 gate 变 stale。
5. 设置 `MERGE_POLICY_MODE=block`，验证同一 publisher 的 required `gate-artifact` 变红/变绿后，再移除 strict up-to-date。
6. heavy lane 先在目标 head 上发布 head-bound 结果并跑出一个绿色周期。
7. `gate-artifact` 对非 docs PR 消费 `heavy-gate` 身份，docs-only 豁免；`Heavy Comment` 发布摘要后触发 `Policy V2` 重算；同仓库 `agent/*` PR 自动触发，`heavy` label 和手动 dispatch 保留；不把 `heavy-gate` 加入 ruleset。

## 10. 验收

- docs-only：只跑 `check`，review 仍存在。
- 故意失败一个测试：`pr-gate` 红，merge 不可用。
- 没有 review verdict：派生 gate 不成功，merge 被阻止；CI 完成后自动重算。
- review 后 push 新 commit：旧 verdict 和旧 check 失效，必须重新 review。
- main 前进：PR HEAD 不变；旧 gate stale；加 `recheck` 重跑 pre-merge 后 gate 重算，通常不重审。reviewed-path overlap 时合 main 产生新 HEAD，再做 delta review。
- pre-merge 冲突：检查失败，不产生合并；冲突由人处理。
- 有未解决 conversation：merge 被阻止。
- 直接 push main、force push、删除 main：全部拒绝。
- `pre-merge` summary 的 base 等于当前 main，head 等于 PR head。
- 非 docs PR 缺少同 head 的 `heavy-gate`，或 status/result 的 base、diff、porcelain、blocking 命令不匹配，派生 gate blocked；docs-only PR 不要求 heavy。
- 同仓库 `agent/*` PR 在 CI 成功后自动进入 heavy；fork PR 被 job-level `if` 排除；`heavy` label 和手动 dispatch 可补跑；`Heavy Comment` 发布摘要后触发 `Policy V2` 重算。
- required context 始终是 `gate-artifact` commit status，由唯一 publisher 在 report/block 两种 mode 下写 success/failure；`base-recheck` 只写 pending；`gate-artifact-v2` 只做展示。
- 旧 workflow 的 bootstrap 历史见[决策记录](../../../../../.agents/notes/implemented/process/2026-11-17-pre-merge-derived-gate.md)；`tests/guards/review-gate.test.mjs` 断言旧 workflow 不存在且 publisher 唯一。
- 合并后分支自动删除，main 上是 merge commit。
