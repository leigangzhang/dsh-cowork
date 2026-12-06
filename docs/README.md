# Documentation index

What the documents are, and what each one answers. This page only routes: the rules and the facts live in the homes it links to, and nothing is restated here.

| Your question | Where to go |
|---|---|
| 这个插件是什么、怎么安装和卸载 | [README.md](../README.md) |
| 怎么从新环境搭建开发环境、构建、本地 link 安装 | [development.md](development.md) |
| UI 设计系统有哪些规则、组件、几何和评审方法 | [ui/README.md](ui/README.md)；执行步骤见 [client-ui-ux](../.agents/skills/client-ui-ux/SKILL.md) |
| Cowork 面板现在有哪些界面、样式落在哪、改 UI 该看哪份规则、怎么验 | [cowork-ui.md](cowork-ui.md)；响应式规则见 [responsive-ui](../.agents/skills/responsive-ui/SKILL.md) |
| UI 复刻的历史记录、来源研究和旧规范快照 | [handoff/README.md](handoff/README.md) |
| 产品范围、架构、里程碑、验收（V0.1，M0–M4） | [PLAN.md](PLAN.md) |
| 主题会话模型重构的阶段计划（V0.2，M6–M12） | [PLAN-V0.2.md](PLAN-V0.2.md) |
| R2–R13 对 V2 验证契约的 conformance 清单（暂停步骤的 rebaseline 入口） | [handoff/REDESIGN_CONFORMANCE_HANDOFF.md](handoff/REDESIGN_CONFORMANCE_HANDOFF.md) |
| 不变量优先验证框架的目标、阶段与完成标准（V0.3，V1–V9） | [PLAN-V0.3.md](PLAN-V0.3.md)；执行入口见 [V1 交接](handoff/VERIFICATION_V1_HANDOFF.md)、[V2 交接](handoff/VERIFICATION_V2_HANDOFF.md)、[V2 结果](handoff/VERIFICATION_V2_RESULT.md)、[V3 交接](handoff/VERIFICATION_V3_HANDOFF.md)、[V3 结果](handoff/VERIFICATION_V3_RESULT.md) 与 [V4 交接](handoff/VERIFICATION_V4_HANDOFF.md)、[V4 结果](handoff/VERIFICATION_V4_RESULT.md)、[V5 交接](handoff/VERIFICATION_V5_HANDOFF.md)、[V5 结果](handoff/VERIFICATION_V5_RESULT.md)、[V6 交接](handoff/VERIFICATION_V6_HANDOFF.md)、[V6 结果](handoff/VERIFICATION_V6_RESULT.md)、[V7 交接](handoff/VERIFICATION_V7_HANDOFF.md)、[V7 结果](handoff/VERIFICATION_V7_RESULT.md)、[V8 交接](handoff/VERIFICATION_V8_HANDOFF.md)、[V8 结果](handoff/VERIFICATION_V8_RESULT.md)、[V9 交接](handoff/VERIFICATION_V9_HANDOFF.md)、[V9 结果](handoff/VERIFICATION_V9_RESULT.md) |
| 交付效率与门禁编排的目标、调度 DAG 与完成标准（V0.4，E1–E16） | [PLAN-V0.4.md](PLAN-V0.4.md) |
| Super-Agent 从 lab 迁回的拆分、顺序、门禁与验收（V0.7，L0–L14） | [PLAN-V0.7.md](PLAN-V0.7.md) |
| 文档怎么写、放哪里、预算、发布 | [AGENTS.md](AGENTS.md)；执行步骤见 [write-docs](../.agents/skills/write-docs/SKILL.md) |
| 行文里哪些契约/覆盖要保留，哪些叙述该删 | [prose-standard](../.agents/skills/prose-standard/SKILL.md) |
| 怎么删掉行文里的 CoT/会话残留、变更叙述 | [trim-cot-leakage](../.agents/skills/trim-cot-leakage/SKILL.md) |
| 怎么审查改动、判断 review finding 是否修好 | [code-review](../.agents/skills/code-review/SKILL.md) |
| 推送前应该选哪些检查、怎么确认 lib 同步 | [pre-push-checks](../.agents/skills/pre-push-checks/SKILL.md) |
| 怎么写 PR 的动机、改动、测试和证据 | [pr-description](../.agents/skills/pr-description/SKILL.md) |
| 怎么找可安全删除的死代码、重复和遗留义务 | [find-simplifications](../.agents/skills/find-simplifications/SKILL.md) |
| 这个词在这个仓库里是什么意思 | [glossary.md](glossary.md) |
| 怎么向没读过术语表的人解释 | [plain-language.md](plain-language.md) |
| 怎样才算“验证过” | [testing.md](testing.md) |
| 代码改动怎么从分支经过测试、审查和证据检查进入 `main` | [github-workflow.md](github-workflow.md) |
| 怎么自动/手动触发 heavy、核对 head-bound 结果、排查派生 gate 阻断 | [heavy-runner.md](heavy-runner.md) |
| 各阶段的 handoff、result 与 recon 记录 | [handoff/README.md](handoff/README.md) |
| 一次失败为什么发生、怎么分类并复现 | [postmortem/README.md](postmortem/README.md) |
| 哪些问题明确不修、什么时候重估 | [KNOWN_ISSUES.md](KNOWN_ISSUES.md) |
| 工程规则与命令 | [AGENTS.md](../AGENTS.md) |
| 哪个文件可以发布 | [publish.json](publish.json) |
| 决策记录怎么写、为什么写 | [.agents/notes/README.md](../.agents/notes/README.md) |
| 一个改动欠哪些证据 | [tools/workflow.json](../tools/workflow.json) |
| 一个需求怎么被路由、新建 topic、经评审与工作项合并 | [routing.md](routing.md) |
| AgentTeams 的 DAG、门禁、worktree 与交付规则 | [agent-teams.md](agent-teams.md) |
| 按功能划分的设计文档、前后端方案与模板资产 | [design/README.md](design/README.md) |
| 主题怎么记录决策、怎么把结果交接给 master | [decision-and-handoff.md](decision-and-handoff.md) |
| master 与 topic 怎么共享项目上下文、记忆何时注入、handoff/通知账本如何上下行 | [context.md](context.md) |

## Every home, and what it owns

| Home | Kind | It owns |
|---|---|---|
| `README.md` | guide | 插件是什么、怎么装、怎么检查 |
| `AGENTS.md` | standing rules | 常驻工程规则与命令入口 |
| `docs/PLAN.md` | plan | V0.1 产品范围、架构、M0–M4 完成记录 |
| `docs/PLAN-V0.2.md` | plan | V0.2 主题会话模型重构：M6–M12 阶段、架构与验收 |
| `docs/PLAN-V0.3.md` | plan | V0.3 不变量优先验证框架：V1–V9 阶段、契约与完成标准 |
| `docs/PLAN-V0.4.md` | plan | V0.4 交付效率与门禁编排：E1–E16 步骤、调度 DAG 与完成标准 |
| `docs/PLAN-V0.7.md` | plan | V0.7 Super-Agent 迁回：L0–L14 步骤、前置依赖、视觉通道与完成标准 |
| `docs/testing.md` | guide | 测试分层、证据、flake 政策 |
| `docs/development.md` | guide | 开发者环境搭建、构建与本地 link 安装 |
| `docs/ui/` | guide / reference | 可复用的 UI 设计系统：样式、组件、几何、评审和案例 |
| `docs/cowork-ui.md` | guide | Cowork 面板与工作项查看器的当前 UI 事实：界面、代码入口、样式落点、运行时 token 绑定与验证命令 |
| `docs/github-workflow.md` | guide | 从分支到 `main` 的 GitHub 测试、审查、证据校验和合并流程 |
| `docs/heavy-runner.md` | guide | heavy runner 的自动/手动触发、head-bound 结果核对与派生 gate 消费规则 |
| `docs/AGENTS.md` | guide | 文档种类、命名、目录架构、单一事实源、预算、发布开关与防劣质清单 |
| `docs/agent-teams.md` | guide | 项目级 AgentTeams DAG、影响扫描、门禁、worktree、审查与交付规则 |
| `.agents/skills/` | skill | 按 `description` 触发的文档撰写与行文清理流程 |
| `docs/routing.md` | guide | 三层路由、topic/工作项/评审请求的生命周期、改投与合并 |
| `docs/decision-and-handoff.md` | guide | 决策记录与会话交接的实现与用法 |
| `docs/context.md` | guide | 共享磁盘面、记忆注入、handoff/通知账本上下行与四类会话隔离矩阵 |
| `docs/glossary.md` | reference | 术语含义与拼写 |
| `docs/plain-language.md` | reference | 面向人的说法替换 |
| `docs/KNOWN_ISSUES.md` | reference | 遗留问题的唯一清单：状态、归属与重估触发条件 |
| `docs/handoff/README.md` | index | 所有 handoff、result、recon 记录的入口，包括 UI 复刻历史 |
| `docs/design/README.md` | index | 按功能划分的设计文档与当前模板资产入口 |
| `docs/design/<feature>/` | records | 当前设计文档及其直接引用的模板资产 |
| `docs/handoff/ui-replication/` | records | UI 复刻历史：来源研究、旧规范快照、执行结果与清理后的证据索引 |
| `.agents/skills/client-ui-ux/SKILL.md` | skill | 改 Cowork UI 的取事实顺序、影响范围、规则 owner、证据与判红口径 |
| `.agents/skills/responsive-ui/SKILL.md` | skill | 390px、触摸、截断、图标按钮、tooltip 和宽度变化焦点规则 |
| `docs/publish.json` | switch | 唯一发布开关 |
| `docs/kinds.json` | switch | 每个 Markdown 的唯一 kind 与 skeleton 检查映射 |
| `tools/workflow.json` | machinery | surface、check 配置与证据命令 |
| `.agents/notes/` | records | 决策记录与模板 |
