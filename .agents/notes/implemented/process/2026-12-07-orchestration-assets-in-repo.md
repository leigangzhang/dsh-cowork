# Decision: 编排资产进仓库，开发以 web profile 为准

Status: implemented
Date: 2026-12-07
Class: process

## Problem

V0.5 之前，编排资产放在仓库外的 `~/dsh-playgroud/dsh-config`：调度提示词、阶段执行提示词和 AgentTeams profile 源文件靠 17 个 `.bak` 与两个手写 python 脚本管版本。后果有四类：

- profile 源文件没有评审、预算和漂移检查。V0.4 结束时 desktop 的轮换阈值与 web 不同，直到 AgentTeams 升级才发现（KI-87、PLAN §2.3）。
- 调度提示词每轮现写，机器路径、调试端口、600 秒定时巡检和旧的 60 万上限被复制进新会话，换一台机器或换一个宿主就失效（D7、A6）。
- 没有阶段模板，预先授权与「仓库外写入排在 PR 之后」只能靠人记得（A1、PC13）。
- 两处各自演化：`docs/agent-teams.md` 写 30 万 / 40 万，部署 profile 还写 50 万 / 80 万。

## Decision

`.agents/skills/dispatcher-sessions/assets/` 是编排资产的唯一源文件目录，`.agents/skills/dispatcher-sessions/scripts/` 是安装与观察入口：

- [`dispatcher.md`](../../../../.agents/skills/dispatcher-sessions/assets/dispatcher.md) 是可选用的调度会话提示词：职责、宿主 inspector 发现、`targets` / `where` / `list` / `inspect` / `create` / `prompt` 用法、一阶段一执行会话、30 万换会话 / 40 万硬停、审批转交、阶段边界只读复核、报告格式和停止条件。它不复述执行阶段的规则，也不带具体机器路径、端口或阶段列表。
- [`stages/TEMPLATE.md`](../../../../.agents/skills/dispatcher-sessions/assets/stages/TEMPLATE.md) 固定五个字段（目标、输入、预先授权的动作、完成检查、报告格式），并把「仓库内改动与 PR 在前，仓库外写入在后」写成固定顺序（PC13）。模板只引用仓库里存在、现在能跑的命令；计划中的检查不写成已存在（PC12）。
- [`profiles/agent-teams.patch.yml`](../../../../.agents/skills/dispatcher-sessions/assets/profiles/agent-teams.patch.yml) 从 `dsh-config` 的 `- id: agent-teams` 条目迁入，保留 provider、模型档位、tool policy、当时 9 个 profile 和协议语义（provider、fallback 与名单后来由 [2026-12-26 的 profile 收尾记录](2026-12-26-agentteam-profile-tuning.md) 调整）；去掉机器路径、会话编号、`.bak` 约定和 50 万 / 80 万旧阈值，轮换阈值改为 30 万 / 40 万，与 [docs/agent-teams.md](../../../../docs/agent-teams.md) 一致。
- [`apply-profile.mjs`](../../../../.agents/skills/dispatcher-sessions/scripts/apply-profile.mjs) 是 `apply-agent-teams.py` 的 Node ESM 重写：默认只写 web profile，`--profile desktop|all` 才写 desktop，`--profile-file <path>` 指向副本；写入前备份为 `<path>.bak-sync-<时间戳>`；只替换 agent-teams 条目自身区间，其他顶层条目与它们的注释保持原样。`--check` 解析条目的 YAML 值再比较，不做文本比较，因此 DSH 重排注释不影响结论。解析器只覆盖该条目用到的 YAML 子集（块映射 / 序列、`|` 与 `|-` 块标量、单行与多行 flow 集合、注释、引号、布尔、null、数字），遇到其他写法直接失败而不是猜测。
- [`dsh-orch.mjs`](../../../../.agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs) 从 `dsh-config` 迁入：只通过宿主 Node inspector 调用根 `sessionController`，保留 `targets`、`where`、`list`、`inspect`、`create`、`prompt`、`cancel` 与退出码 0/1/2/3；去掉旧会话 id、固定时区和示例端口；`where` 返回 pid、execPath、cwd、profile 与包路径，不返回 argv。
- [`event-watch.mjs`](../../../../.agents/skills/dispatcher-sessions/scripts/event-watch.mjs) 取代 600 秒定时巡检：有界轮询加退避，正常时不输出、不投递；异常（新的 `turn/end`、审批挂起、20 分钟无新事件、上下文到 30 万 / 40 万）才用 `sc.prompt` 给调度会话发一条有界摘要。只用已核实的 `list`、`inspect`、`prompt`；上下文占用读与 `session:cost` 相同的只读投影缓存。宿主目前没有会话事件订阅，文件头写明何时重估这一实现。
- 开发以 web profile 为准：仓库只保存源文件，不保存安装后的副本；desktop 跟随，但只有显式参数才写。安装后用 `--check` 证明副本与源文件语义一致。
- 三种运行模式、30 万 / 40 万上限的唯一规则写处仍是 [docs/agent-teams.md](../../../../docs/agent-teams.md)；本记录只在 profile 源文件里对齐这组数，运行模式本身的决策见 [N5-2](2026-12-07-three-run-modes-and-context-cap.md)。

## Invariant impact

不改变任何产品承诺，也不新增产品不变量：本次变更新增编排文档、三个工具脚本和它们的单元测试，不修改 `tests/acceptance/invariants.json`、检查状态、严重度规则、negative control、journey 或 release evidence 通道。新增测试在 unit lane 运行，不进入 release-blocking 证据。

## Alternatives considered

**继续把 `dsh-config` 当事实源。** 否决：它没有评审、预算和漂移检查，KI-87 已经证明两处副本会分叉；git 历史也比 17 个 `.bak` 更可靠。

**保留 Python 安装脚本，Node 里 shell 出去调它。** 否决：安装脚本要在没有 python 的机器上也能跑；而且 YAML 语义比较必须能测，把逻辑留在 python 里会让 Node 测试只能覆盖子进程的一层壳。

**用文本比较判断 profile 是否同步。** 否决：DSH 会重写并重排补丁，连行内注释的位置都会变；文本永远不一致，`--check` 会失去意义。语义解析也顺带解释了为什么只替换条目区间：整文件重写会截断后面的顶层条目，这是旧脚本实际造成过的事故。

**给 event-watch 接入宿主事件订阅。** 否决（暂时）：宿主目前没有对外的会话事件订阅 API，发明一个会让脚本依赖未承诺的内部接口。有界轮询是当前能证实的最小实现；宿主提供订阅后重估，异常规则不变。

**默认同时写 web 和 desktop。** 否决：desktop 不是开发目标，两个目标都写会让一次安装变成两次写入；默认 web、显式 desktop 与 PLAN §1 的「开发以 web profile 为准」一致。

**把已完成阶段的提示词也放进 `stages/`。** 否决：一次运行的具体阶段任务是过程记录，不是可复用模板；模板只保留字段与占位示例，填好的文件随该次运行的记录保存。

## Consequences

收益：调度提示词、阶段模板和 profile 源文件进入同一个评审与检查面；30 万 / 40 万只有一处规则来源；`--check` 把「安装后的副本落后于源文件」从人工发现变成命令可判；602 秒巡检的成本与漏报问题由有界观察进程承担。

代价：`apply-profile.mjs` 自带一个 YAML 子集解析器，它是本仓库唯一需要随 profile 结构演进的部分；DSH 引入新的 YAML 写法时要显式扩展它并加测试。`event-watch.mjs` 是轮询实现，异常发现延迟上限等于当前退避间隔，不是实时订阅。

未落地：本 PR 不修改 `~/.dsh/profiles/**`；安装动作留给用户在 web profile 上执行一次，随后 `--check` 应为一致。profile 协议在插件里对队长只显示前 240 个字符，这个长度限制仍由插件决定，本记录不改变它。

重估条件：宿主提供会话事件订阅，或 profile 的 YAML 子集出现模板以外的新写法时。

## Testing

- [A1] 在 web profile 的临时副本上运行 node scripts/orchestration/apply-profile.mjs --profile-file <copy> --check（这是当时的脚本路径；现在位于 .agents/skills/dispatcher-sessions/scripts/）先报 mismatch，安装后报 consistent；安装前后其他顶层条目逐字节相同、条目数不变 — `source`（`tests/orchestration/apply-profile.test.mjs`）
- [A2] 语义比较忽略新增注释和键顺序，值从 8 改成 9 时报 mismatch；`--check` 不改文件、不写备份 — `source`（`tests/orchestration/apply-profile.test.mjs`）
- [A3] `node --test tests/orchestration/event-watch.test.mjs` 证明正常会话不产生 alert；新 `turn/end`、审批挂起、20 分钟停滞、30 万 / 40 万各自只产生一次 alert，上下文回落后可再次告警 — `source`
- [A4] 上下文占用从投影缓存读取；缺失或损坏时记为未知，不当作 0 — `source`（`tests/orchestration/event-watch.test.mjs`）
- [A5] `npm run check` 通过：文档页仍有六个必需小节、预算 ≤ 2,000 词；新 Markdown 文件各有一条 internal 分类和一种 kind — `plan-docs`、`workflow`
- [A6] node scripts/orchestration/dsh-orch.mjs targets <port> 与 where <WS>（这是当时的脚本路径；现在位于 .agents/skills/dispatcher-sessions/scripts/）实连当前宿主成功（`targets` exit 0、`where` 返回 pid 与 cwd）；CI 没有宿主，这一条在本地手工核对，标 unpinned — `source`
