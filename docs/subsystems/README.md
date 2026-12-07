# 子系统参考

每个子系统一页：词汇、数据结构、接线与失败边界。这里写当前行为；为什么这样设计见 [.agents/notes/](../../.agents/notes/README.md) 与各版本的 `plan/v0.x/design/`，不在这里复述。

| 子系统 | 回答什么 |
|---|---|
| [context.md](context.md) | 项目状态落在哪里、记忆何时注入、handoff 与通知账本怎么上下行、四类会话如何隔离 |
| [routing.md](routing.md) | 一次需求怎样被三层路由选择或新建主题，副作用顺序与失败处理 |
| [decision-and-handoff.md](decision-and-handoff.md) | 主题怎样记录决策、结束或阻塞时怎样交接给 master |
| [topic.md](topic.md) | 主题的词汇、v2 索引记录、三态生命周期与会话接线 |
| [work-item.md](work-item.md) | 隔离工作项的 clone、分支、状态机与合并闸门 |
| [inbox.md](inbox.md) | 用户请求、master 收件箱与主题通知三套投递账本 |
| [artifact.md](artifact.md) | 工作项制品、附件、评论、编辑与事件流 |

改 `src/` 前先读 [architecture.md](../architecture.md)；文档归属与预算见 [docs/AGENTS.md](../AGENTS.md)。
