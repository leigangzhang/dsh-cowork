# V0.5 过程契约

每条契约对应 V0.4 的一起违规事件，验收方式是负向用例。可执行的检查仍归 `tests/` 与 `tools/`；本文件只登记契约、机制、负向用例与落地步骤。

## 契约

| 编号 | 契约 | 机制 | 负向用例 | 步骤 |
|---|---|---|---|---|
| PC1 | 成员上下文到上限时被换下 | 上限 hook + `handoffProgress` 改派 | 30 万收到提示，40 万推送被拒 | K5、K6 |
| PC2 | 会话超上限后不能推送、开 PR、派评审 | 上限 hook | 40 万后 `git push` 被拒 | K5 |
| PC3 | 成本按执行会话自己的 id 计量 | 运行时上下文段 + 调度端记录 | 报告 id 与运行时段不一致时 `closeout-verify` 失败 | K5、K7 |
| PC4 | 一次授权只放行被问到的那个动作 | `approval` 接口 allowed-once | 用另一个审批的结果去重跑被拒 | K6 |
| PC5 | 同一 heavy 运行最多重跑 1 次，再多需审批 | `gates heavy:rerun` 计数，拦截直接 `gh run rerun` | 第二次重跑无审批被拒 | K6 |
| PC6 | 等待不用 `sleep` 轮询 | 工具执行前拦截 + 等待工具 | `sleep 60; gh run view` 被拒 | K6 |
| PC7 | 收尾数字与账本一致 | `closeout-verify` | 改错失败次数后检查失败 | K7 |
| PC8 | KI 关闭必须有已提交的证据 | `ki-evidence` | 只引用未提交文件时检查失败 | K7 |
| PC9 | 被拒的请求不原样重提 | 重复被拒拦截 | 同一被拒调用第二次直接拒绝 | K6 |
| PC10 | 完成定义只有 `npm run gates pr` 一处，含 fallow | 门禁图 | 复杂度超阈值时 `gates pr` 报告 | K2、C2 |
| PC11 | 推送前检查只在 `pre-push-checks` 一处 | 复述检查 | 在 `AGENTS.md` 复述命令清单时检查失败 | K2、K7 |
| PC12 | 阶段模板只引用存在的命令与机制 | `orchestration-lint` | 引用不存在的工作流时检查失败 | K4、K7 |
| PC13 | 仓库外写入排在 PR 之后 | 阶段模板固定顺序 | 模板顺序错误时 `orchestration-lint` 失败 | K4、K7 |
| PC14 | 评审任务必须带 `reviewedTaskId` | AgentTeams 0.1.32（V4） | 已验证 | — |
| PC15 | 只读成员不能写文件、提交或推送 | 工具执行前 hook | repair 派给只读成员后，写操作被拒 | K6 |
| PC16 | 实现成员默认 flash，评审用 pro | profile 模型路由 | 状态显示的实际路由与 profile 不一致时 `orchestration-lint` 失败 | K4、K7 |

## 验收

C6 汇总本版每条契约的负向用例：插件类给出被拒的调用与提示，闸门类给出失败的检查输出。未补齐的契约登记为遗留问题，并在 C6 的汇总里标明。
