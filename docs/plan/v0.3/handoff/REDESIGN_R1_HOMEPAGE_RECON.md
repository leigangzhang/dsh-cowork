# R1 输入：真实使用侦察（个人主页项目与真实宿主测试）

- 日期：2026-11-30
- 上级交接：[REDESIGN_R1_ACCEPTANCE_HANDOFF.md](./REDESIGN_R1_ACCEPTANCE_HANDOFF.md)（阶段 2 的输入）
- 来源（只读，未修改任何文件）：
  - 项目数据：`~/Workspace/github_homepage/.dsh-cowork/`
  - 会话日志：`~/.dsh/sessions/--Users-ray-Workspace-github_homepage--/`，共 10 个会话，`session.v4.jsonl.zstd` 由多个 zstd 帧拼接而成
- 时间范围：2026-11-09 至 2026-11-30
- 插件版本：当时安装的 0.2.x；会话的模型配置为 `deepseek-flash`

本记录分两部分：前半部分来自个人主页项目的数据和日志（H 系列）；后半部分来自在真实宿主上的测试（L 系列）。每条都附有证据位置。

## 使用概况

| 项 | 数量 |
|---|---|
| master 会话 | 1 个（`session-b95948c9`），2 轮：初始化与第一次路由、一次复用路由 |
| 主题 | 1 个（`session-bb4d0785`），11 轮，169 步，167 次工具调用 |
| reviewer 会话 | 3 个：needs_revision、pass、被用户中止 |
| 工作项（隔离 clone） | 0 个 |
| artifact 工作项 | 1 个，7 条批注事件，4 次批注派发（3 次成功，1 次失败） |
| 通知账本 | 15 行，全部 `pending`，`attempts` 都是 0 |

主题会话承接了五件互不相关的事：迁移计划文件、分析本周待办、写 GitHub Bio、找个人站风格参考、在参考文档上来回批注。这五件事都发生在同一个主题里，主题标题始终是第一句需求被截断后的样子。

## 发现

「确定」表示看过源码，能说明原因并可以稳定复现；「观察」表示日志里出现过，但原因还没有确认。

| id | 类别 | 现象 | 证据 | 确定性 | 对应 |
|---|---|---|---|---|---|
| H1 | 缺陷 | 用户在已有讨论串里**回复**后，模型永远无法回答。派发批次里放的是回复的 id，`cowork_artifact_reply` 却只接受根批注 id，并要求 id 在批次内。模型连续 5 次调用都失败，派发以 `artifact/reply-missing` 结束，artifact 的 `activeDispatch` 停在 `failed`，错误文本还进了主题摘要 | `dispatch.jsonl` 中 `dispatch-f16534ea` 的 `commentIds` 为回复 id `comment-3cf34302`；主题会话 11-23 04:30:06–04:30:32 的 5 次失败调用；[src/tools/artifact.ts](../../../../src/tools/artifact.ts) 的 `replyTargetFailure` | 确定 | 新矩阵行 `artifact-reply-in-thread` |
| H2 | 缺陷 | reviewer 被用户中止后，评审请求永久 `pending`：没有取消、超时或重新发起的入口。主题的 `reviewStatus` 是 `pending`，但 `awaitingReview` 是 `false`，两个字段互相矛盾；reviewer 会话没有归档，仍然留在侧栏 | `reviews/...-ce03f596-....json` 的 `status: pending`；`session-bcdf38ff` 的 `turn/end` 原因为 `aborted/user`；`index.json` | 确定（状态可直接读到） | 新矩阵行 `review-reviewer-aborted`；R2 事件、R4 |
| H3 | 机制 | master 告诉用户「分析结果回来后我再同步给你」，但通知通道在当前宿主上不可用：15 条通知全部是 `pending`。master 之后再也没有被唤醒，用户只能自己去主题会话里看结果 | master 第 2 轮的回复文本；`notices.json`；[notices.ts](../../../../src/domains/notices/notices.ts) 模块注释中的 `NoopTopicNoticePort` | 确定 | master 预设的提示词不能承诺回传；R2 |
| H4 | 机制 | 会话挂载的 `cowork_*` 工具为 15–25 个（各会话首个 `request/header`；当前 `main` 源码去重为 26 个，多出 `cowork_artifact_attach`），外加 `agent_teams_*`、`dev_*`、`ws_*`、`worktree_*` 等，共 68–79 个工具，每次请求的工具 schema 约 67–80 KB。reviewer 能看到 `cowork_checkout_merge`、`cowork_route`；master 能看到 `dev_*` | 各会话首个 `request/header` 中的 `tools` | 确定 | KI-10 扩大；R3 宿主端口，或者按角色注册工具 |
| H5 | 机制 | 主题直接在主仓库的 `main` 上提交，没有使用工作项隔离，评审只能事后进行。master 自己说明「没有可合并的 work item，我直接接受了这次提交」，于是「评审通过 → master 合并」这一环没有实际作用 | 三份评审请求的 `workItemId: null`、`branch: main`；master 第 2 轮回复 | 确定 | 新矩阵行 `review-shared-tree`；R9 |
| H6 | 成本 | 一次只改文档和截图的评审，reviewer 抓取 8 个外部站点、启动 headless Chrome（沙箱崩溃后改用 `--no-sandbox`），约 3 分钟后被用户中止 | `session-bcdf38ff` 第 4–11 步 | 观察 | R4（评审改为用户验收，AI 复核改为手动） |
| H7 | 体验 | 一个主题承接了五件不相关的事。路由只在 master 中发生，用户直接在主题里提出新需求不会触发新建主题，主题标题也不会更新 | 主题会话第 4–7 轮的用户消息 | 观察 | R8 第 5 点 |
| H8 | 体验 | 主题标题直接取用户原话的前 24 个码点（`TOPIC_TITLE_MAX_CHARS`），截断在词中间（「……这是我的初期计」）；master 回复里给出的标题与实际标题不一致 | `index.json` 的 `title`；[routing.ts](../../../../src/domains/routing/routing.ts) 的 `TOPIC_TITLE_MAX_CHARS`；master 第 1 轮回复 | 确定 | 新矩阵行 `route-title`；R8 第 2 点 |
| H9 | 噪音 | 每次回应批注后，主题都会写一次 `cowork_handoff done`（9 次）。如果同时调用 `cowork_topic_report`，就会产生两条几乎相同的 `topic-reported` 活动（11-21 07:18:17 与 07:18:27） | `activity.jsonl`；`handoffs/` 下的 9 个文件 | 确定 | 主题预设的提示词，或者对 handoff 去重 |
| H10 | 边界 | 第一次评审请求以空树（`4b825dc…`）作为 base，被拒绝（`review/request-invalid`，`baseFound: false`）。新仓库的第一个提交无法完整纳入评审范围 | 主题会话 11-09 11:15:51 | 确定 | 新矩阵行 `review-initial-commit` |
| H11 | 体验 | 主题在 11-11 00:49:44 被误点归档（用户已确认），16 秒后手动恢复。归档会同时归档宿主会话，并写一条只发给 master 的通知，但没有二次确认，也没有撤销入口 | `activity.jsonl` | 确定（用户确认误点） | 新矩阵行 `topic-archive-undo` |

## 对验收矩阵的输入

按 R1 交接阶段 2 的格式，新增以下行（`source: homepage`）：

| id | 分支 | 初始 level | 备注 |
|---|---|---|---|
| `artifact-reply-in-thread` | 用户在已有讨论串里回复后，模型能够回复 | none | H1，可以写成单元测试来复现 |
| `review-reviewer-aborted` | reviewer 中止或失败后，请求可以被取消或重新发起，主题状态一致 | none | H2，需要登记新的 KI |
| `review-shared-tree` | 主题不能直接在主仓库提交；主仓库的直接改动以知会卡片告知用户 | none | H5，R9 |
| `review-initial-commit` | 新仓库的第一个提交可以被评审 | none | H10 |
| `route-title` | 新建主题的标题完整可读，并与 master 的回复一致 | none | H8 |
| `topic-archive-undo` | 误点归档可以撤销，或者归档前需要确认 | none | H11 |

H3、H4、H6、H7、H9 是机制或成本问题，不适合放进分支矩阵，在结果文档中转给对应的提案（R2、R3、R4）或者登记为 KI。

## 真实宿主测试（2026-11-30，`cowork-livetest`）

- 环境：本机 DSH web profile（`127.0.0.1:3091`），插件为当时安装的 v0.2.1 构建，模型为 DeepSeek-V4.1-Flash。
- 测试仓库：`~/Workspace/cowork-livetest`，开始时是一个空目录，没有 git 仓库。
- 驱动方式：master 会话通过宿主 API 创建（web profile 中「添加工作区…」的目录选择器无法选到新目录，见 L14）。其余操作都在页面里完成：聊天框、Cowork 面板、收件箱按钮。批注用面板自己调用的同一组 HTTP 路由发出。
- 按用户的决定，没有触发模型 reviewer：需求中要求主题用 `cowork_user_review_request` 交付验收。

| id | 类别 | 现象 | 证据 | 确定性 | 对应 |
|---|---|---|---|---|---|
| L1 | 缺陷（严重） | 路由第 1 层按「最近一次路由」（`last-route`）把一条无关需求（写 `tools/wordcount.py`）投给了上一个主题（静态主页）。被投递的主题照做，另建了工作项 `10daa5d6`；master 事后发现不相关，又新建了主题 B，B 建了工作项 `50fc963d`。结果是同一个文件在两个分支上各实现一次。投递已经发生，无法撤回 | `activity.jsonl` 04:05:39 的 `route-reused`（`layer1`、`last-route`）；主题 A 的第 2 轮消息就是 wordcount 的 brief | 确定 | 新矩阵行 `route-last-route-misroute`；R8（用户决定去掉最近一次路由） |
| L2 | 缺陷（流程断点） | 普通的单分支仓库无法合并：主仓库停在 `main` 时，`cowork_checkout_merge` 一律以「受保护分支」拒绝。master 只能请用户自己执行 `git merge`，或者授权绕过保护。后续工作项只能以未合并的分支作为基线叠加（主题 C 的 brief 要求 `baseRef` 指向 `cowork/50fc963d…`） | master 第 4 轮回复和提问卡片；主题 C 的 brief | 确定 | 新矩阵行 `merge-on-main`；R9（用户决定：所有主题在独立分支上工作，验收后合并到 main） |
| L3 | 缺陷 | 收件箱以主区当前会话作为操作者鉴权：主区停在主题 A 时，点主题 B 卡片的「通过」返回 403 `inbox/not-member`。按钮照常可以点，错误原文（英文）直接显示在卡片下方。切回 master 后才能操作 | `POST /api/cowork.inbox.resolve` 403 的响应体 | 确定 | 新矩阵行 `inbox-actor` |
| L4 | 缺陷 | H1 在新项目中稳定复现：用户在讨论串内回复后，派发以 `failed` 结束，模型在回复中自己诊断出了这个插件缺陷。这一轮消耗约 298K tokens | 派发 `dispatch-b09d49e5` 的状态为 `failed`；master 第 7 轮回复 | 确定 | `artifact-reply-in-thread` |
| L5 | 缺陷 | 没有放弃工作项的工具。主题按「退回」意见放弃重复工作项时，手工把 `index.json` 中的状态改成 `abandoned`，并删除了 clone，绕过了插件的锁和校验；它自己在报告里写了「插件无放弃工具，手工改状态」 | `activity.jsonl` 04:10:17；`index.json` 中 `10daa5d6` 的 `status: abandoned`、`abandonedAt: null` | 确定 | 新矩阵行 `workitem-abandon`；R2（写入只走事件） |
| L6 | 缺陷 | 用户验收通过后，工作项状态不变（`50fc963d` 仍是 `active`）。随后主题 B 可以被直接归档，留下一个「已验收、未合并」的工作项，归档时没有任何提示。归档本身也没有确认（H11 复现），只在顶部显示可以在「已解决」中恢复 | `index.json`；面板归档操作 | 确定 | 新矩阵行 `workitem-status-after-acceptance`；R4 |
| L7 | 体验 | 面板不会实时刷新：master 新建主题后，主题列表仍显示「这个项目还没有主题」；路由新建主题 C 后，列表也没有出现 C，必须手动点「刷新」或重新打开面板。切换主区会话时，右侧 Cowork 面板会关闭 | 面板文本快照 | 观察 | 新矩阵行 `panel-live-refresh` |
| L8 | 体验 | H8 复现：路由新建的主题标题截断成「给 tools/wordcount.py 加一个」。master 用 `cowork_topic_create` 建的主题有完整标题、`scope` 和 `ownedPaths`；路由新建的主题 `scope` 和 `ownedPaths` 都为空，第 2 层结构化匹配因此无从命中，只剩第 1 层的 `last-route`（这正是 L1 的成因之一） | `index.json` | 确定 | `route-title` |
| L9 | 体验 | master 的叙述与事实不符：说「那 4 个 topic 各自在跑」（实际只有 1 个）；把用户手动归档说成「验收后被标记 resolved」；承诺「等它的 handoff 再决定」（H3） | master 第 2、8 轮回复 | 观察 | master 预设、H3 |
| L10 | 噪音 | H9 复现：每次交付产生两条 `topic-reported`。收件箱 10 条记录中多数是进度通知；验收卡片把同一段摘要显示了两遍，卡片头部只剩一个「题」字 | `activity.jsonl`；收件箱截图 | 确定 | 主题预设、收件箱卡片样式 |
| L11 | 成本 | 按会话页脚的用量：初始化（3 步）约 80K tokens；主题 B（12 步）约 439K；主题 A 两轮合计约 1.6M；失败的批注回复约 298K。每次请求都挂载约 70 个工具（H4） | 会话页脚 | 观察 | H4；R3 |
| L12 | 性能 | 空项目上 `/api/cowork.overview` 约 850 ms、`/api/cowork.inbox` 约 1.2 s；有 3 个主题时分别约 500–630 ms、500–800 ms（各测 3 次），而响应体只有几百字节 | 页面内 `fetch` 计时 | 确定 | 新矩阵行 `panel-api-latency`；需要定位耗时在哪里 |
| L13 | 正常 | 唯一命中已解决主题时，插件拒绝投递，并新建了主题 C；master 的处理是合理的（指出基线分支问题，避免两次修改同一文件） | `activity.jsonl` 04:13:39 | 确定 | `route-resolved-match` 在真实宿主上通过 |
| L14 | 宿主 | web profile 中「添加工作区…」调用 `directoryPicker/pick`，直接返回上次的目录（`github_homepage`），浏览器里无法选择新目录。通过 API 新建的会话，要等 `cowork_project_init` 登记 workspace 后才出现在侧栏（与 KI-39 有关） | `POST /api/directoryPicker/pick` 的响应 | 观察 | 宿主问题，记录备查 |

### 新增的矩阵输入

| id | 分支 | 初始 level | 备注 |
|---|---|---|---|
| `route-last-route-misroute` | 第 1 层复用必须与需求内容相关；不相关的需求不能投给最近一次路由的主题 | none | L1 |
| `merge-on-main` | 主题分支在用户验收后可以合并到 `main` | none | L2，R9 |
| `inbox-actor` | 无论主区停在哪个会话，用户都能处理收件箱卡片 | none | L3 |
| `workitem-abandon` | 工作项可以通过工具放弃，不需要手工改状态文件 | none | L5 |
| `workitem-status-after-acceptance` | 用户验收通过后工作项状态推进；归档带未合并工作项的主题时有提示 | none | L6 |
| `panel-live-refresh` | 主题和收件箱的变化无需手动刷新即可出现 | none | L7 |
| `panel-api-latency` | 小项目上 overview 和 inbox 接口在设定时限内返回 | none | L12，时限待定 |

### 测试留下的东西

- **会话**：web profile 中 `cowork-livetest` 工作区下有 4 个会话。主题 C（`session-8f1964e6`）在测试结束时仍在运行。
- **测试仓库中的分支**：`cowork/50fc963d…`（已验收、未合并）和主题 C 的新工作项分支。
- **主题 A 留下的文件和进程**：
  - 在 `/tmp/cowork-abandon-10daa5d6/` 留下了备份；
  - 报告里提到它启动过 `127.0.0.1:8123` 的本地静态服务，可能仍在运行。
- 用户决定：测试环境整体保留，作为之后复测的证据和基线；不要删除仓库、分支或会话。

## 没有覆盖的部分

- **收件箱的提问、计划、授权三类请求**：本次只覆盖了用户评审和宿主自带的提问卡片。
- **合并冲突**：合并环节在 `main` 上被整体拒绝（L2），走不到冲突分支。
- **评审结论与合并门禁的关系**：同样因为 L2，无法验证用户评审 `pass` 能否通过 `mergeGate`。
- **宿主重启后的恢复、跨进程并发合并、第 3 层模型路由**：没有测试。
- **工作项查看器的界面操作**：编辑、批注、附件只走了 HTTP 路由，没有在界面上点击。
