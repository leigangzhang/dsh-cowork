# Decision: 完全授权模式加固

Status: implemented
Date: 2026-12-09
Class: architecture

## Problem

V0.5 的完全授权运行（执行会话 `danger-full-access` + approval `never`，调度会话自动合并、代答审批）暴露了四类问题：禁止项只是任务文字；执行会话能经 inspector 自行提权、改名，也能自批审批；会话结束后没有权限切回的记录；K6 抬高预算后 KI-49 没有更新。

两句说法本身也不准确：`danger-full-access` 去掉的是文件沙箱，approval `never` 去掉的是宿主审批。两者叠加后，插件只剩执行点拦截与任务文字两道约束。V0.5 K6 已有 sleep/轮询、直接 `gh run rerun`、只读成员写操作与重复被拒四类执行点拦截；S2 补上完全授权时最危险的一组动作，并让权限切换与评审来源可以核对。

## Decision

- **说法改正。** [docs/agent-teams.md](../../../../docs/agent-teams.md)、[dispatcher-sessions 技能](../../../skills/dispatcher-sessions/SKILL.md) 与 [dispatcher 提示词](../../../skills/dispatcher-sessions/assets/dispatcher.md) 写明：`danger-full-access` 去掉文件沙箱，`never` 去掉宿主审批；完全授权模式只剩插件执行点拦截与任务文字两道约束，不是沙箱。
- **受监督会话的硬拒绝。** [execution-policy.ts](../../../../src/domains/context/execution-policy.ts) 新增 `supervisedFindingOf` 与 `supervisedDenial`，[execution-guard.ts](../../../../src/platform/execution-guard.ts) 在原有四类拒绝之后检查标题带 `【执行】` 的会话（宿主 `title` projection）与委派成员（公开 header）。拒绝对象：`gh pr merge`；`gh api` 的 PUT/PATCH/DELETE 与 merges 端点；带 `--force`/`-f`/`--force-with-lease`/`+refspec` 的 `git push`；指向已发布 ref 的 `git reset --hard`；`git branch -D`/`--delete` 与 `git push --delete`/`-d`/`:ref`；工作目录外或 `.dsh-cowork` 下的 `rm -r`/`rm -rf`；`.env`、`~/.ssh`、`~/.dsh/**` 与凭据/token 文件（shell 与 `read`/`write`/`edit` 工具两部分）；`launchctl`/`systemctl`/`crontab`；宿主 inspector（`127.0.0.1:9230`、`ws://`/`wss://`）；`.agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs`；`.dsh-cowork/gates/approvals.json`。拒绝文案以 `【cowork:execution-policy】` 开头，给出原因并把「交给调度会话或用户」写成替代动作。原有四类拒绝与用例保留。
- **审批不能自批。** [approval.ts](../../../../src/tools/approval.ts) 的 `cowork_approval_decide` 新增两个稳定错误码：`approval/self-decision`（`requestedBy` 等于调用者）与 `approval/caller-not-allowed`（`【执行】` 会话或委派成员调用）；[rerun.mjs](../../../../tools/gates/rerun.mjs) 的 `gates heavy:rerun` 也拒绝由请求者自己批准的账本行，作为手改账本的第二道防线。
- **权限切换可核对。** [dsh-orch.mjs](../../../../.agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs) 的 `permission` 每次调用向 `.dsh-cowork/orchestration/permission-log.jsonl` 追加一行：时间、会话 id、标题、旧值、新值、阶段 id（从标题取）、调用者（第 4 个位置参数）。会话关闭时用 `permission <WS> <sessionId> archived <caller>` 只写归档行；日志写入失败使命令以 exit 3 失败。[closeout-verify.mjs](../../../../tools/closeout-verify.mjs) 新增 `permissionLogProblems`：收尾记录列出的会话如果最后一条仍是 `danger-full-access`，检查失败；切回 `workspace-write` 或记为 `archived` 才通过。
- **自动合并单独成规。** dispatcher-sessions 技能新增「调度会话自动合并（Auto-merge by the dispatcher）」一节：只有用户当次授权点名允许，且当前 head 的 `pr-gate`、非 docs 的 `heavy-gate`、`gate-artifact` 成功、独立评审 `pass` 的 head 等于当前 head、PR `MERGEABLE` 时才自动合并；提高任何预算/阈值/覆盖率下限/分数下限、删除或放宽检查、改 `docs/KNOWN_ISSUES.md` 人工决策行、评审结论不是评审会话自己发布的 PR，一律交用户。
- **评审结论的来源。** [review-verdict.mjs](../../../../scripts/ci/review-verdict.mjs) 新增 `repostProvenanceWarning`/`reviewProvenanceWarnings`：评审结论由评审会话发布；只读评审者的结论由调度会话转贴时，正文写「转贴自 <会话 id>」；`publish-gate.mjs`（已删除） 把缺来源的转贴在 `gate-artifact` 输出里报警告，不改变通过/失败决定。
- **AgentTeam 不使用完全授权模式。** 在真实成员会话验证 PC15 与 `danger-full-access` 继承之前，技能与 docs/agent-teams.md 写明队长与成员都跑 `workspace-write`。
- **调度日志定位置与字段。** dispatcher-sessions 技能新增「Dispatch log」：位置 `.dsh-cowork/orchestration/<run-id>/dispatch-log.md`；字段为运行头（run id、日期、宿主 pid 与 inspector WS、仓库根）、阶段表（阶段、会话、标题、分支、worktree、PR、最终 head、评审 marker head、合并提交、状态）、决定（时间、内容、原因、决定人）、权限切换（时间、会话、旧值→新值、调用者）、例外与批准（动作、时间、范围）以及失败检查。机器可读的权限记录仍是 `permission-log.jsonl`。
- **KI-49 与预算夹具。** [KNOWN_ISSUES.md](../../../../docs/KNOWN_ISSUES.md) 的 KI-49 改为 29 个工具、21433 B，并写明 K6 的第三次提高未经人工决策、本步补记；`evidence-compose.test.mjs` 与 `evidence-gate.test.mjs` 的 `schemaBudgetBytes` 夹具同步到 21433 并注释为冻结样本。
- **残余风险。** 命令文本匹配可被 `bash -c`、命令替换、运行时拼接、编码或 alias 绕过，`rm -rf` 边界取会话 cwd 而不是本步 worktree，也没有网络层；登记为 KI-97，重估条件是宿主提供按会话的命令或网络策略。

## Invariant impact

不改变任何产品承诺，也不新增任何产品不变量：`tests/acceptance/invariants.json` 没有新增或改写条目，S2 加的是执行点拒绝与运行审计，不是不变量证据。工具面没有增删，schema 预算不变；KI-49 只是把 K6 已经发生的 26 → 29 工具提高补记为现况。

## Alternatives considered

**只写进 prompt 与任务文字。** 否决：V0.5 的问题正是规则只在文字里；执行会话不改文字也能绕开，且没有失败证据。

**在宿主侧做按会话的沙箱或命令策略。** 不可行：宿主只提供公开 `ctx.tools.guard` 与 `tools.schemas(scope)`，没有按会话的命令或网络策略 API；S2 只能做文本扫描，并把残余风险登记为 KI-97。

**把自批交给评审或人工复核。** 否决：审批是一次不可见的单行决定，没有第二个观察者；在工具执行点拒绝才会有可验证的错误码与负向用例。

**让 `dsh-orch permission` 只改状态、不写日志。** 否决：没有切回记录就无法自动核对；日志是收尾检查唯一能重放的事实。

**允许 AgentTeam 继续继承完全授权。** 否决：PC15 与 `danger-full-access` 继承尚未在真实成员会话验证；先禁用，等 C6 证据再重估。

## Consequences

- 完全授权模式仍可授权使用，但最危险的动作在执行点被拒；误拦的收窄入口是拒绝文案、测试反例与 `execution.guard` 开关，不整体关闭拦截。
- 文本扫描的边界与残余风险见 KI-97；任何文档不得把它描述成沙箱。
- `permission-log.jsonl` 是本地运行证据（gitignored），`closeout-verify` 只在存在本地收尾记录时读取它；CI 仍是 `not-applicable`。
- `cowork_approval_decide` 的行为变了：执行会话与委派成员此前理论上可以自批，现在返回 `approval/self-decision` 或 `approval/caller-not-allowed`；`gates heavy:rerun` 对自批账本行报错。
- 自动合并仍然默认关闭：只有用户在当次授权里点名允许才生效，且把提高阈值/放宽检查/人工决策行/转贴评审排除在外。
- 重估条件：宿主提供按会话的命令或网络策略；或 PC15 与继承在真实成员会话验证后，重新评估 AgentTeam 是否可以使用超级权限。

## Testing

- [A1] 睡眠/轮询、直接 `gh run rerun`、只读成员、重复被拒四类既有拒绝全部保留，旧用例不改 — `source`
- [A2] 受监督会话的每类硬拒绝都有命中用例与放行用例（合并、`gh api`、force push、reset、删分支、工作目录外/`.dsh-cowork` 递归删除、凭据路径、服务控制、inspector、`dsh-orch`、审批账本）— `source`
- [A3] 审批自批返回 `approval/self-decision`，执行会话与成员返回 `approval/caller-not-allowed`，账本保持 pending；`heavy:rerun` 拒绝自批账本行 — `source`
- [A4] `dsh-orch permission` 写出七字段日志行；`archived` 只写日志；`closeout-verify` 在缺少切回/归档记录时失败 — `source`
- [A5] `gate-artifact` 对缺来源的转贴告警；有「转贴自 <会话 id>」的转贴不告警 — `source`
- [A6] dispatcher-sessions 技能与 docs/agent-teams.md 的措辞、自动合并规则、AgentTeam 禁用与调度日志字段可被文档检查与评审读取 — `agent-skills`
- [A7] 工具 schema 预算为 29 工具/21433 B，KI-49 与两份夹具同步 — `tests`
