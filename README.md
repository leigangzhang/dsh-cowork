# dsh-cowork

> 给 DSH 加一层项目协作：主会话负责分派与决策，主题会话持续推进，独立评审人复核，插件管理收件箱、隔离工作项和合并链路。

> **内部测试版**：`v0.2.1` 为内部测试版，计划在本次改名合并后发布，不建议作为生产依赖。

项目名仍是 `dsh-cowork`；npm 安装包名是 `dsh-project-cowork`。

一个仓库一个项目。主题、工作项、评审、记忆、活动和通知记录都保存在仓库内的 `.dsh-cowork/`，换会话后还能接着看。

**主要功能** · **一次需求的流转** · **快速安装** · **第一次使用** · **更多文档**

## 主要功能

dsh-cowork 把“提出需求 → 分派主题 → 隔离执行 → 独立评审 → 合并”做成一条可追踪的协作链。主会话不必接管每个实现细节，主题会话也能保留自己的上下文和交付物。

> 以下界面图来自设计演示页，用于说明布局和交互；实际界面以安装版本为准。

### 1. 一个主会话，管理多个长期主题

主会话（master）负责接收需求、分派、例外决策和验收。每个主题对应一个可以继续打开的会话，同一主题的后续需求继续进入原会话，不必反复新建。

- 已解决主题不会误接新需求，也可以从主题卡恢复。
- 主题按阻塞 / 运行中 / 空闲 / 已解决分组。
- 点击主题卡进入对应会话；`⋯` 菜单提供归档或恢复。

<img src="docs/plan/v0.2/design/topic/assets/topic-demo.png" alt="主会话左侧展示事件记录，右侧主题列表按阻塞、运行中、空闲、已解决分组" width="760">

*图 1：主题页设计演示。左侧是会话记录，右侧主题列表负责导航和状态概览。*

### 2. 一个收件箱，集中处理需要拍板的事

用户评审、权限审批、提问和计划确认四类请求集中在一个收件箱里。需要你决定的事项不用在多个会话之间来回找。

- 请求带行动卡，可以直接通过、退回、回答或确认。
- 自动评审结果只是会话记录，不混进“需要你处理”的计数。
- 宽侧栏显示主题列表和收件箱；窄侧栏改为面板内全宽收件箱。

<img src="docs/plan/v0.2/design/inbox/assets/topic-reminder-demo.png" alt="主题列表右侧的请求收件箱，包含待审核、待审批、待确认请求和对应行动按钮" width="760">

*图 2：收件箱设计演示。待处理请求和主题上下文放在同一屏，减少切换。*

### 3. 工作项隔离执行，评审通过才合并

每个工作项在独立 clone 和 `cowork/<id>` 分支里执行，可以并行推进。主题完成阶段性工作后提交评审请求，而不是直接把改动塞回主仓库。

- 插件校验评审范围、提交和验证信息后，创建独立 reviewer（评审人）。
- reviewer 自己读代码、复跑必要检查，给出“通过 / 需要修改 / 驳回”。
- 通过后由 master 决定是否合并；冲突保留现场，`main` / `master` 不会自动改动。

### 4. 交付物可以直接阅读、批注和修改

主题和工作项产生的文档、图表、画布和网页都可以在会话区打开，不必先下载到本地。

- Markdown 支持逐行阅读、行级批注、编辑、自动保存、冲突合并和附件预览。
- Mermaid 图、Excalidraw 画布和 HTML 页面有各自的查看器。
- HTML 页面支持静态和交互沙箱预览。
- 查看器在会话区的「Cowork」标签打开，可以随时切回对话。

<img src="docs/plan/v0.2/design/work-item/assets/work-item-demo.png" alt="工作项查看器展示 Markdown 正文、批注栏、附件和右侧工作项列表" width="760">

*图 3：工作项查看器设计演示。正文、批注、附件和版本信息在同一个工作区里。*

### 5. 活动记录（待实现）

活动记录页尚未实现，当前活动事件会先写入项目本地数据，界面仍是占位。设计中的活动记录是一条只追加、只读的时间线，用来回答“什么时候发生了什么”。

- 计划按天分组，并支持按事件类别筛选。
- 事件关联主题、工作项或评审请求，可以回到来源。
- 已发生的事件不编辑、不删除，作为项目审计链保留。

<img src="docs/plan/v0.2/design/artifact-studio/assets/activity-demo.png" alt="活动记录设计演示，展示按天分组的只读事件时间线和资料库" width="760">

*图 4：活动记录设计演示（待实现）。计划用只读时间线保留项目事件和来源。*

### 6. 项目记忆（待实现）

项目记忆页尚未实现，当前记忆通过工具写入项目本地文件。设计中的项目记忆会把项目里需要长期保留的偏好、上下文、规则和技能集中起来。

- 用户记忆：偏好、反复要求和约束。
- 项目记忆：项目上下文和关键决策摘要。
- 规则与技能：项目规则、会话规则、内置技能和用户上传技能。
- 决策全文仍由资料库承载，记忆页只保留摘要和链接。

<img src="docs/plan/v0.2/design/memory/assets/memory-demo.png" alt="项目记忆设计演示，展示用户记忆、项目记忆、规则和技能的汇总与详情" width="760">

*图 5：项目记忆设计演示（待实现）。计划把长期上下文和项目规则集中到一个页面。*

### 7. 项目数据留在仓库里，上下文可以接着用

主题、工作项、评审请求、记忆、活动和通知记录保存在仓库内的 `.dsh-cowork/`，一个仓库一份。

- 跨会话保留决定与事实，master 可以在需要时读取项目状态和通知。
- 本地优先，不上传源码，不依赖云端托管。
- 换一个会话继续做同一件事时，不需要重新讲一遍项目背景。

## 一次需求的流转

```mermaid
flowchart TD
  A[master 收到需求] --> B{匹配已有主题?}
  B -->|是| C[投递到主题会话]
  B -->|否| D[新建主题会话]
  C --> E[创建隔离工作项]
  D --> E
  E --> F[提交评审请求]
  F --> G{reviewer verdict}
  G -->|需要修改| E
  G -->|通过| H[master 决定合并]
  H --> I[主题 handoff / 决策记录]
  I --> J{还有后续需求?}
  J -->|同一主题继续迭代| C
  J -->|收口| K[归档 / 进入下一个需求]
  K --> A
```

handoff 会把摘要、决策和验证证据交给下一轮；同一主题继续推进时回到主题会话，收口时归档并把下一个需求交回 master。这样复杂项目可以按主题持续迭代，而不是每次从零开始。

## 快速安装

准备发布的是 `v0.2.1` 内部测试版，通过 GitHub Release 提供 tarball，尚未发布到 npm。发布包已经包含构建好的 host/client 产物，安装时不需要 `npm install` 或 `npm run build`。

### 前置条件

- 已安装 DSH app 和 `dsh` CLI。
- Node.js >= 22.19。
- 一个可用的 DSH profile，下文以 `web` 为例。

### 安装

1. 打开 [GitHub Releases](https://github.com/leigangzhang/dsh-cowork/releases)，下载 `v0.2.1` 的 `dsh-project-cowork-0.2.1.tgz`（合并后发布）。
2. 安装到 profile：

   ```bash
   dsh plugin --profile web add ./dsh-project-cowork-0.2.1.tgz
   ```

3. 确认配置中出现 `dsh-cowork` 层：

   ```bash
   dsh --profile web --dump-config
   ```

4. 启动 DSH：

   ```bash
   dsh --profile web --port 3091 --no-open
   ```

建议把插件装进专用 profile。安装、升级或卸载后如果界面没有变化，重启 profile 进程。

### 更新 / 卸载

```bash
# 从 v0.2.0 的旧包名升级：先移除旧包，再安装新包
# .dsh-cowork/ 项目数据不会删除
dsh plugin --profile web remove @dsh-external/dsh-cowork
dsh plugin --profile web add ./dsh-project-cowork-<new-version>.tgz

# 已在新包名下更新
dsh plugin --profile web remove dsh-project-cowork
dsh plugin --profile web add ./dsh-project-cowork-<new-version>.tgz

# 卸载
dsh plugin --profile web remove dsh-project-cowork
```

卸载不会删除仓库内的 `.dsh-cowork/`。

## 第一次使用

1. 新建会话，选择「Cowork模式」。
2. 对 master 说“初始化这个项目”，它会调用 `cowork_project_init`。
3. 描述第一个需求，master 会复用已有主题或新建主题。
4. 打开右侧栏「Cowork」，在主题列表继续工作，在收件箱处理待拍板事项。
5. 需要并行时，让主题创建隔离工作项；完成后提交评审。

## 更多文档

| 想了解 | 看这里 |
|---|---|
| 当前产品范围、架构和阶段验收 | [V0.2 计划](./docs/plan/v0.2/PLAN.md)；V0.1 历史见 [PLAN](./docs/plan/v0.1/PLAN.md) |
| 需求如何路由、评审和合并 | [routing.md](docs/subsystems/routing.md)、[context.md](docs/subsystems/context.md) |
| 从源码搭建、构建和本地 link 安装 | [development.md](docs/development.md) |
| 测试分层与验证证据 | [testing.md](docs/testing.md) |
| 仍保留的限制和重估条件 | [KNOWN_ISSUES.md](docs/KNOWN_ISSUES.md) |
| 文档索引与文档规范 | [docs/README.md](docs/README.md)、[docs/AGENTS.md](docs/AGENTS.md) |
| 仓库常驻规则 | [AGENTS.md](AGENTS.md) |
| 许可 | [LICENSE](LICENSE) |
