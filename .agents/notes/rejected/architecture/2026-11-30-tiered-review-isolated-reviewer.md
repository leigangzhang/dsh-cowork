# Rejected: 合并门禁改为用户验收，模型 reviewer 改为用户手动触发的辅助工具

Status: rejected
Date: 2026-11-30
Class: architecture

## Problem

模型 reviewer 被嵌在闭环中，并且是自动触发的：

- 主题预设要求主题在工作完成后自行调用 `cowork_review_request`（[src/platform/presets.ts](../../../../src/platform/presets.ts) 的 topic 行：`Request an independent review yourself with cowork_review_request when the work is ready`）。这个工具每次都会新建一个模型 reviewer 会话（[src/tools/review.ts](../../../../src/tools/review.ts)）。
- 合并门禁 `mergeGate` 要求 `reviewStatus` 为 `pass`（[src/domains/review/review-request.ts](../../../../src/domains/review/review-request.ts)），所以没有模型评审就无法合并。

个人主页项目的真实使用（[侦察记录](../../../../docs/plan/v0.3/handoff/REDESIGN_R1_HOMEPAGE_RECON.md)）暴露了这个设计的代价：

- **H2**：用户中止 reviewer 后，评审请求永久 `pending`，没有取消或重新发起的入口，主题的状态字段互相矛盾，reviewer 会话留在侧栏。
- **H5**：主题直接在共享工作树的 `main` 上提交，评审只能事后进行，「通过后合并」这一环没有起作用。
- **H6**：一次只改文档的评审，reviewer 抓取外部站点、启动 headless Chrome，约 3 分钟后被中止。

此外还有：KI-15（reviewer 可以用 bash 写文件）、KI-28（reviewer 出现在侧栏）、KI-30（每个请求都起 reviewer，不分级）。

2026-11-30 用户决定：评审属于用户，而不是流程内的自动步骤。具体有两点：

- **A**：主题必须在隔离环境中工作。用户在同日稍后收紧为「所有主题会话都在独立分支上工作，再合并到 `main`」，具体规则见 [R9](../../implemented/architecture/2026-11-30-topic-branch-merge-to-main.md)。
- **B**：模型 reviewer 保留，作为用户手动触发的辅助工具。

## Proposal

1. **评审请求改为待验收请求。** `cowork_review_request` 保留工具名和请求文件格式（`reviews/<topicId>-<requestId>.json`，version 1），但行为改变：
   - 不再创建 reviewer 会话；
   - 写入 `pending` 请求，同时写一条 `user-review` 收件箱记录，复用现有的用户评审卡片。
   
   工具描述和主题预设的措辞同步修改，不新增别名。
2. **用户结论。** 用户在收件箱卡片上选择通过、退回或驳回（退回时必须写说明）。插件把结论写回请求文件：`status` 取 `pass`、`needs_revision` 或 `reject`，同时写 `decidedBy: "user"`。之后沿用 `deriveReviewOutcome` 的去向：
   - `needs_revision`：用户的说明作为 finding 投回主题；
   - `pass`：写入 `merge-needed`，合并对象是主题分支（见 R9）；
   - `reject`：主题 blocked。
3. **合并门禁。** `mergeGate` 只承认 `decidedBy: "user"` 的 `pass`。旧请求文件中由模型 reviewer 写入的 `pass` 继续有效，只用于迁移兼容。
4. **工作区规则（决定 A，2026-11-30 收紧）。** 所有主题都在自己的分支上工作，以主题分支为单位提交验收，合并目标是 `main`。这些规则由 [主题分支提案（R9）](../../implemented/architecture/2026-11-30-topic-branch-merge-to-main.md) 规定，本提案只负责验收门禁。主仓库上出现的直接改动以 `direct-change` 知会卡片告知用户，只有「已查看」一个动作，不参与门禁。
5. **确定性检查作为附件。** 新增项目配置 `Config.review.checks`：一组 `{ id, command: string[], timeoutMs }`，命令只来自配置，永远不来自请求。
   - 插件收到待验收请求后，在 `.dsh-cowork/reviews/<requestId>/checkout`（从 `headCommit` 做 `clone --local`）中运行这些检查，把结果附在卡片上，然后删除这个 checkout。
   - 检查结果不会自动改变请求状态。没有配置检查时跳过这一步。
6. **手动 AI 复核（决定 B）。**
   - 入口有两个：收件箱卡片上的「让 AI 复核」按钮（新增面板路由 `POST /api/cowork.review.assist`）；或者用户在主题中明确提出要求，由主题调用新工具 `cowork_review_assist`。主题的预设禁止它在用户没有要求时调用这个工具。
   - 每次触发时，插件新建一个 `cowork-reviewer` 会话，工作区是一次性 checkout（R0 P1 已确认宿主接受 `.dsh-cowork/` 子目录作为工作区；R0 P2 复测确认写入边界是「会话工作区 + 平台临时目录」，用户目录内的主仓库根写入被拒，见结果文档附录 9.1）。第 5 点的检查 checkout 在检查后已经删除，复核不能复用它；复核用 `.dsh-cowork/reviews/<requestId>/assist-checkout`，从请求的 `headCommit` 重新 `clone --local`，reviewer 会话归档后删除该目录和它的 workspace 登记（宿主不会自动清理空 workspace）。
   - reviewer 仍然调用 `cowork_review_verdict`，但它的结论只写入请求文件的 `advice` 数组（`verdict`、`summary`、`findings`、`sessionId`），不改变 `status`。卡片上把这条意见展示给用户参考。
   - reviewer 会话结束后，或者被中止后，都会被归档。被中止时，`advice` 记为 `aborted`，请求照常等待用户（关闭 H2）。
7. **预设。**
   - topic 预设删除「自己请求独立评审」，改为第 4 点的工作区规则和「完成后提交待验收」。
   - master 预设把合并条件改为「用户已验收通过」。
   - reviewer 预设说明它只给出意见。
8. **迁移。**
   - 已有的 `pending` 请求如果带 `reviewerSessionId`，视为等待用户验收，并补写收件箱记录。
   - [PLAN-V0.2](../../../../docs/plan/v0.2/PLAN.md) §2.1 的 reviewer 行和 §2.2「评审」小节加一句说明，指向本决策记录。
   - [KNOWN_ISSUES.md](../../../../docs/KNOWN_ISSUES.md) 中：KI-28、KI-30 关闭；KI-15 缩小为「手动复核时 reviewer 的写入范围」。

## Alternatives considered

**保留自动 reviewer，只按风险分级（本提案的上一版）。** 能降低成本，但评审仍然是流程替用户做的决定，H2、H5 这类状态问题依然存在。这一版与用户「评审属于用户」的决定冲突。

**彻底删除模型 reviewer。** 用户选择保留它作为手动工具：改动大、用户没时间细看时，它仍然有价值。只要它只给意见、从不自动出现，它的成本和风险就由用户逐次决定。

**不强制隔离，保持现状，只加知会卡片。** 用户选择所有主题都在独立分支上工作（决定 A 与 R9），所以这个方案不成立。

**新建一套「验收请求」工具和文件格式，替换评审请求。** 现有的请求文件已经包含范围、提交、改动路径和验证，正是用户验收需要的材料。换名只会带来公开面的变化和迁移成本。

## Acceptance criteria

- [A1] `cowork_review_request` 不创建任何会话；调用后请求文件为 `pending`，收件箱出现 `user-review` 记录 — `tests`
- [A2] 用户在收件箱选择通过、退回、驳回后，请求文件的 `status` 和 `decidedBy: "user"` 正确写入，主题和工作项按原有去向变化；退回不带说明时被拒绝 — `tests`
- [A3] `mergeGate` 拒绝只有 `advice` 而没有用户 `pass` 的请求；接受用户 `pass` 的请求 — `source`
- [A4] 主仓库上的直接改动只产生 `direct-change` 知会卡片，不产生 `merge-needed`，也不参与门禁 — `tests`
- [A5] 手动复核把 reviewer 结论写进 `advice`，不改变 `status`；reviewer 被中止时 `advice` 记为 `aborted`，会话被归档，请求仍可由用户决定 — `tests`
- [A6] 配置的检查在一次性 checkout 中运行，结果附在卡片上，checkout 随后被删除；请求中的 `verification` 永远不会被执行 — `tests`
- [A7] keyless E2E：`review-merge` 场景改为「主题提交待验收 → 面板中用户通过 → master 合并」；新增 `review-assist` 场景：用户触发复核，意见出现在卡片上，请求状态不变 — `e2e`
- [A8] [不变量目录](../../implemented/testing/2026-12-01-verification-contract.md)中的 `INV-FLOW-2` 由 `violated`（或 `unverified`）转为 `holds`；`INV-FLOW-3` 的 L6 部分（验收通过后工作项状态推进，不再停留在 `active`）与 R2 的 L5 部分一起使该不变量转为 `holds`；两者在 `default` 环境中的检查全部通过 — `tests`

## Risks

- **用户成为合并的必经环节。** 用户长时间不处理收件箱，工作项就会积压。收件箱需要显示等待时长；这是有意的取舍，不加自动通过。
- **知会卡片可能被忽略**，主仓库上的直接改动因此没人看过。卡片会保留到用户点「已查看」为止。
- **手动复核的工作区隔离依赖 R0 P1/P2。** R0 P1 已确认子目录工作区可用；R0 P2 的写入边界是会话工作区根目录加 `/tmp` 与 `os.tmpdir()`，不是「一次性 checkout」本身：主仓库在正常用户路径下时，reviewer 写主仓库被拒（2026-12-01 复测直接确认，见结果文档附录 9.1）；项目本身位于临时目录时，它的根目录本来就在允许根内，因此不能把隔离寄托在 checkout 上。reviewer 仍可以写 `/tmp`，但那里不承载被审代码。宿主无法启动 bash 沙箱时会按 fail-closed 拒绝执行，不会降级为无沙箱。
- 当用户反馈验收负担过重时，重新评估「低风险改动免验收」一类的选项。

## Delivery stages

1. 请求不再拉起 reviewer；用户结论写回；`mergeGate` 只认用户 `pass`；预设措辞；迁移。
2. `direct-change` 知会卡片（工作区规则随 R9 交付）。
3. 配置检查与一次性 checkout。
4. 手动 AI 复核（依赖 R0 P1/P2）。

## Why rejected

被 lab 的合并许可取代（D1，2026-12-09 用户定）。这条裁决取代本提案记录的「2026-11-30 用户决定：评审属于用户，而不是流程内的自动步骤」，也取代它「`mergeGate` 只承认 `decidedBy: "user"` 的 pass」这一核心要求：低风险主题在锁内自行合并，高风险主题交给用户，由合并许可而不是评审请求的状态决定。旧评审路径在 V0.7 L14 之前行为不变；评审挂起的终止路径（KI-74、KI-75）转给 V0.7 `J-WATCH` 的不变量。

具体去向：决定 A（主题在独立分支工作）由 R9 阶段 1（V0.6 T6）与 V0.7 L7 承接；决定 B（手动 AI 复核）随提案放弃，新层不提供 AI 复核入口；配置检查与一次性 checkout 不再实现。要让本提案重新成立，需要证明 lab 的合并许可无法覆盖高风险主题的验收，或 L14 退役旧路径时缺少评审挂起的终止路径。
