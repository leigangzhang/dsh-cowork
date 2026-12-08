# Decision: 执行点拦截

Status: implemented
Date: 2026-12-07
Class: architecture

## Problem

V0.4 的复盘里，越权与违规不是“不知道规则”，而是规则只在提示词里：同一 heavy 运行被直接 `gh run rerun` 重跑多次，一次“1”被当成重跑授权，`sleep` 轮询占掉几十个模型轮次，只读成员被派到 repair 任务后仍能写仓库，同一个被拒绝的命令被原样重提。V0.5 的原则是“能拦就不靠写”：先在执行那一刻拒绝，再让规则解释为什么会被拒。

K5 已合并运行时上下文段与 40 万停止线 hook；K6 补齐其余执行点：轮询拦截、等待工具、一次性审批、`gates heavy:rerun` 计数、重复被拒拦截、只读成员写操作拦截。宿主只允许公开扩展点，不改宿主源码。

## Decision

- **一个同步守卫，四类拒绝。** [src/platform/execution-guard.ts](../../../../src/platform/execution-guard.ts) 经宿主 `ctx.tools.guard` 注册，按顺序检查：本会话已拒绝过的同一请求（PC9）、`sleep` 与含 sleep 的轮询循环（PC6）、直接 `gh run rerun`（PC5）、只读成员的写操作（PC15）。拒绝文案以 `【cowork:execution-policy】` 开头，点名原因与替代动作；守卫整体 fail-open，读不到信号时记日志放行。
- **等待在工具内发生。** `cowork_wait`（[src/tools/wait.ts](../../../../src/tools/wait.ts)）支持 GitHub run、PR checks 与会话事件，内部按配置间隔轮询，`timeoutMs` 被夹在 1 秒与 `execution.wait.maxTimeoutMs` 之间，结果或超时作为普通结果返回，不消耗模型轮次。`gh` 子进程有单次超时和 4 MiB 输出上限；会话事件走插件自己的 `session/event` 订阅。
- **一次性审批由插件账本承载。** 宿主 `ctx.approval` 只把审批请求交给发起会话的 answerer，没有跨会话决定 API；调度会话无法回答执行会话的请求。因此插件在 `.dsh-cowork/gates/approvals.json` 维护 pending 账本：执行侧 `gates heavy:rerun` 创建行，调度侧用 `cowork_approval_list` 读取、`cowork_approval_decide` 记 `allow-once` 或 `reject`。`allow-once` 与 action（`heavy-rerun:<runId>`）绑定，使用一次后变 `consumed`；不同 run id、不同轮次都不共用。没有把它伪装成宿主 UI 审批。
- **重跑计数在子命令里。** `npm run gates -- heavy:rerun <runId>`（[tools/gates/rerun.mjs](../../../../tools/gates/rerun.mjs)）按运行 id 记直接重跑次数：第一次直接执行并计数，第二次要求上述一次性审批；直接 `gh run rerun` 被守卫拒绝并提示改用该子命令。计数与审批账本都在 `.dsh-cowork/gates/`，CLI 与插件工具共享同一 JSON 字段名。
- **重复被拒只在同一会话内生效。** 拒绝记录由守卫和 prepend 到 `tools/pre-execute` 的观察者共同写入 [src/domains/context/denied-requests.ts](../../../../src/domains/context/denied-requests.ts)：每会话最多 32 条、最多 64 个会话。命中同一工具 + 规范化参数时直接拒绝，并引用上次原因；参数变了一律重新评估。
- **只读成员用宿主公开信号判定。** 委派会话的公开 header（`origin: 'subagent'` 或 `delegationDepth > 0`）且 `ctx.tools.schemas(agent)` 里没有 `write`/`edit`，才按只读成员拦 shell 写文件、`git commit`、`git push`。不读 `.agent-teams` 私有状态；`schemas` 不可用或抛错时判为“未知”并放行。普通会话与该信号无关。
- **配置进 `Config`，默认值只有一份。** `src/app/config.ts` 新增 `execution.guard`、`duplicateDenials`、`readOnlyMembers` 与 `execution.wait.*`；`handoffTokens`/`stopTokens` 仍是 K5 的两个上限。启动时校验等待窗口自洽，非法配置直接失败。
- **注入 seam 让负向用例确定。** 守卫、审批工具、等待工具都只依赖结构端口；单测用注入的 visible-tool 视图、`gh` 结果序列、会话事件订阅、时钟与 sleep 驱动全部状态，不依赖网络、真实 `gh` 或墙钟。真实宿主由 e2e 场景 `interception` 覆盖。

## Invariant impact

- INV-COST-1（成本按执行会话自己计量、不能靠轮询堆模型轮次）：等待从“每个 poll 一个模型轮次”变成工具内轮询，`sleep` 在执行点被拒；不改变 token 计量口径。
- INV-COMM-1（预设与工具描述只承诺工具真能做的事）：新增的 `cowork_wait`、`cowork_approval_*` 三个工具及其描述随实现进入 transcript 快照；没有新增无法兑现的承诺。
- 其余不变量不变。工具面从 26 增到 29，`tool-schema-bytes` 预算与 invariant 目录的 target 同步显式调整，不先放宽。
- 上下文 30 万 / 40 万两个上限仍是 K5 的配置事实源，本决策只补上执行侧其余拦截。

## Alternatives considered

**用宿主 `ctx.approval` 直接做一次性审批。** 否决：`approval.request()` 的 answerer 在当前会话的 waterfall 上，调度会话没有跨会话回答路径；把它接到插件账本又会把两种审计语义混在一起。插件账本明确是替代方案，PR 记录宿主缺少该 API 的局限。

**让 `tools.guard` 异步等待审批。** 否决：宿主 guard 是同步的，阻塞会挂住工具管线；改用 pre-execute 的 `ask` 又需要宿主 answerer。K6 采用“执行侧被拒 → 调度侧决定 → 执行侧重试同一命令”的一次性账本，命令本身不变，授权绑定 action。

**在守卫里直接执行 `gh run rerun` 并计数。** 否决：工具守卫不应有仓库外的副作用，也不该把 CLI 的计数与错误处理复制一份；计数放在 `gates heavy:rerun`，守卫只保证唯一入口。

**把只读成员的判定写成 profile/prompt 约定。** 否决：V0.4 的 V2 缺陷正是 repair 被派给只读成员后 prompt 约束失效；判定必须取宿主或 AgentTeams 的公开事实。当前信号是公开 header + 公开可见工具视图，拿不到时只拦可确定的情况。

**把审批与重跑计数合进 `.dsh-cowork/index.json`。** 否决：gates 状态属于本机交付证据，不属于项目业务索引；混入会让 store 迁移和评审都背上一次无关的模式变更。

## Consequences

- 规则从“写在 prompt 里”变成“执行点会拒绝”。误拦的入口是配置开关与守卫日志；守卫抛错或信号缺失时放行并记日志。
- 一次性审批的账本是单调度会话假设：两个调度会话并发决定同一行时，后写覆盖前写；JSON 原子替换保证不出现半文档。宿主将来提供跨会话审批 API 时，`cowork_approval_*` 可以退役。
- `gates heavy:rerun` 是本地机器上的入口，依赖 `.dsh-cowork/gates/`；CI 不调用它。直接 `gh run rerun` 的拦截只覆盖经 `bash` 工具发出的命令，绕过方式（`bash -c "gh run rerun …"`）属文本扫描的已知边界，记录在子系统页。
- shell 扫描器只读命令位置并去掉引号，不解释命令替换、运行时拼接或 `bash -c`；它不会误伤引号内数据，也不能当作沙箱。
- 只读成员信号依赖宿主 `tools.schemas(scope)`；旧宿主没有该方法时只拦可确定的情况（没有 write/edit 文件工具）并登记为局限。
- 新增 3 个业务工具，工具 schema 预算从 19,308 B 显式提高到 21,433 B；transcript 快照随工具面重录，`release.json` 的预算 target 同步到同一数字。

## Testing

- [A1] `sleep 60; gh run view` 被拒；`echo "sleep 60"` 放行；含 sleep 的轮询循环被拒，拒绝文案给出 `cowork_wait` 与后台 `gh run watch` — `tests/domains/context/execution-policy.test.mjs`, `tests/platform/execution-guard.test.mjs`, `tests/e2e/scenarios/interception.mjs` — `tests`
- [A2] 一次性审批：审批 A 放行 action A 一次；同一审批用于 action B 被拒；action A 第二次被拒；消费后新一轮创建新 id — `tests/domains/context/approvals.test.mjs`, `tests/guards/gates-rerun.test.mjs`, `tests/tools/approval.test.mjs` — `tests`
- [A3] `gates heavy:rerun` 第一次直接重跑并计数；第二次无审批返回 `approval-required` 且不调 `gh`；带有效审批的第二次放行且只放行一次；直接 `gh run rerun` 被守卫拦截 — `tests/guards/gates-rerun.test.mjs`, `tests/domains/context/execution-policy.test.mjs` — `tests`
- [A4] 同一被拒调用第二次直接拒绝并引用上次原因；不同参数不被误判为重复 — `tests/platform/execution-guard.test.mjs`, `tests/domains/context/denied-requests.test.mjs` — `tests`
- [A5] 只读成员（公开 header + 可见工具面）写文件、commit、push 被拒；普通会话不受影响；信号缺失 fail-open — `tests/platform/execution-guard.test.mjs`, `tests/acceptance/journeys.json` — `tests`
- [A6] 等待工具在 GitHub run、PR checks、会话事件三个目标上到达或超时返回；时钟/订阅/gh 失败都成为有界结果 — `tests/tools/wait.test.mjs`, `tests/domains/context/wait.test.mjs`, `tests/e2e/scenarios/interception.mjs` — `tests`
- [A7] 真实宿主：e2e 场景 `interception` 在真实会话里跑完 7 个工具调用并记录 14 条检查 — `tests/e2e/manifest.json`, `tests/e2e/scenarios/interception.mjs` — `e2e`
