# Documentation index

What the documents are, and what each one answers. This page only routes: the rules and the facts live in the homes it links to, and nothing is restated here.

| Your question | Where to go |
|---|---|
| 这个插件是什么、怎么安装和卸载 | [README.md](../README.md) |
| 产品由什么组成、一次请求经过哪些层、新行为应该加在哪 | [architecture.md](architecture.md) |
| 某个子系统的词汇、数据结构、状态机与接线 | [subsystems/README.md](subsystems/README.md) |
| 当前是哪个版本、各版本的计划与交接记录 | [plan/README.md](plan/README.md) |
| 怎么从新环境搭建开发环境、构建、本地 link 安装 | [development.md](development.md) |
| UI 设计系统有哪些规则、组件、几何和评审方法 | [client-ui-ux](../.agents/skills/client-ui-ux/SKILL.md) 与 [references](../.agents/skills/client-ui-ux/references/README.md) |
| Cowork 面板现在有哪些界面、样式落在哪、怎么验 | [cowork-ui.md](../.agents/skills/client-ui-ux/references/cowork-ui.md)；响应式规则见 [responsive-ui](../.agents/skills/responsive-ui/SKILL.md) |
| 文档怎么写、放哪里、预算、发布、kind | [docs/AGENTS.md](AGENTS.md)；执行步骤见 [write-docs](../.agents/skills/write-docs/SKILL.md) |
| 行文里哪些契约/覆盖要保留，哪些叙述该删 | [prose-standard](../.agents/skills/prose-standard/SKILL.md) |
| 怎么删掉行文里的 CoT/会话残留、变更叙述 | [trim-cot-leakage](../.agents/skills/trim-cot-leakage/SKILL.md) |
| 怎么审查改动、判断 review finding 是否修好 | [code-review](../.agents/skills/code-review/SKILL.md) |
| 推送前应该选哪些检查、怎么确认 lib 同步 | [pre-push-checks](../.agents/skills/pre-push-checks/SKILL.md) |
| 怎么写 PR 的动机、改动、测试和证据 | [pr-description](../.agents/skills/pr-description/SKILL.md) |
| 怎么找可安全删除的死代码、重复和遗留义务 | [find-simplifications](../.agents/skills/find-simplifications/SKILL.md) |
| 这个词在这个仓库里是什么意思 | [glossary.md](glossary.md) |
| 怎么向没读过术语表的人解释 | [plain-language.md](../.agents/skills/write-docs/references/plain-language.md) |
| 怎样才算“验证过” | [testing.md](testing.md) |
| 代码改动怎么从分支经过测试、审查和证据检查进入 `main` | [github-workflow.md](github-workflow.md) |
| 怎么自动/手动触发 heavy、核对 head-bound 结果、排查派生 gate 阻断 | [heavy-run.md](heavy-run.md) |
| 一次失败为什么发生、怎么分类并复现 | [postmortem/README.md](postmortem/README.md) |
| 哪些问题明确不修、什么时候重估 | [KNOWN_ISSUES.md](KNOWN_ISSUES.md) |
| 工程规则与命令 | [AGENTS.md](../AGENTS.md) |
| 哪个文件可以发布、每个文件的 kind | [publish.json](../tools/publish.json)、[kinds.json](../tools/kinds.json) |
| 决策记录怎么写、为什么写 | [.agents/notes/README.md](../.agents/notes/README.md) |
| 一个改动欠哪些证据 | [tools/workflow.json](../tools/workflow.json) |
| 一个需求怎么被路由、新建 topic、经评审与工作项合并 | [subsystems/routing.md](subsystems/routing.md) |
| AgentTeams 的 DAG、门禁、worktree 与交付规则 | [agent-teams.md](agent-teams.md) |
| 按功能划分的设计文档、前后端方案与模板资产 | [plan/v0.2/design/README.md](plan/v0.2/design/README.md) |
| 主题、工作项、收件箱、制品分别怎么工作 | [topic.md](subsystems/topic.md)、[work-item.md](subsystems/work-item.md)、[inbox.md](subsystems/inbox.md)、[artifact.md](subsystems/artifact.md) |
| 主题怎么记录决策、怎么把结果交接给 master | [subsystems/decision-and-handoff.md](subsystems/decision-and-handoff.md) |
| master 与 topic 怎么共享项目上下文、记忆何时注入、handoff/通知账本如何上下行 | [subsystems/context.md](subsystems/context.md) |

## Every home, and what it owns

| Home | Kind | It owns |
|---|---|---|
| `README.md` | guide | 插件是什么、怎么装、怎么检查 |
| `AGENTS.md` | standing rules | 常驻工程规则与命令入口 |
| `docs/architecture.md` | guide | 跨子系统的行为地图：组成、生命周期、扩展点、新行为放哪 |
| `docs/subsystems/` | reference | 每个子系统一页：词汇、数据结构、接线与失败边界 |
| `docs/plan/README.md` | index | 当前版本指针与全部版本记录索引 |
| `docs/plan/v0.x/PLAN.md` | plan | 该版本的范围、顺序、里程碑与验收 |
| `docs/plan/v0.x/contract.md` | contract | 该版本要守住的过程契约与验收位置 |
| `docs/plan/v0.x/design/` | records | 该版本产出的设计过程与模板资产 |
| `docs/plan/v0.x/handoff/` | records | 该版本的交接、结果与侦察记录 |
| `docs/testing.md` | guide | 测试分层、证据、flake 政策 |
| `docs/development.md` | guide | 开发者环境搭建、构建与本地 link 安装 |
| `docs/github-workflow.md` | guide | 从分支到 `main` 的 GitHub 测试、审查、证据校验和合并流程 |
| `docs/heavy-run.md` | guide | heavy runner 的自动/手动触发、head-bound 结果核对与派生 gate 消费规则 |
| `docs/AGENTS.md` | guide | 文档种类、命名、目录架构、单一事实源、预算、发布开关与防劣质清单 |
| `docs/agent-teams.md` | guide | 项目级 AgentTeams DAG、影响扫描、门禁、worktree、审查与交付规则 |
| `.agents/skills/` | skill | 按 `description` 触发的写作、审查与运行流程 |
| `docs/glossary.md` | reference | 术语含义与拼写 |
| `.agents/skills/write-docs/references/plain-language.md` | reference | 面向人的说法替换 |
| `docs/KNOWN_ISSUES.md` | reference | 遗留问题的唯一清单：状态、归属与重估触发条件 |
| `docs/postmortem/` | records | 事故复盘与其索引、模板 |
| `.agents/skills/client-ui-ux/references/` | reference | 可复用的 UI 设计规则、面板当前 UI 事实与评审案例 |
| `.agents/skills/client-ui-ux/SKILL.md` | skill | 改 Cowork UI 的取事实顺序、影响范围、规则 owner、证据与判红口径 |
| `.agents/skills/responsive-ui/SKILL.md` | skill | 390px、触摸、截断、图标按钮、tooltip 和宽度变化焦点规则 |
| `tools/publish.json` | switch | 唯一发布开关 |
| `tools/kinds.json` | switch | 每个 Markdown 的唯一 kind 与 skeleton 检查映射 |
| `tools/workflow.json` | machinery | surface、check 配置与证据命令 |
| `.agents/notes/` | records | 决策记录与模板 |
